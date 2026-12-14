import { type Database, schema } from '@hale/db';
import { inArray, sql } from 'drizzle-orm';
import { previewRouteGate } from '~/lib/channel/preview-fake-inbound';
import { SYNTHETIC_PROBE_PREFIX } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';

/**
 * Preview-only release of old fictional test families.
 *
 * The harness joins on +14375550000..+14375559999 (the four digits after
 * SYNTHETIC_PROBE_PREFIX). Those ten thousand numbers are the whole fictional
 * range; this door does not widen it. +14375550100..+14375550199 and
 * +14375550201 / +14375550202 stay: the canary, the capture line, and the
 * fixed fixtures.
 *
 * Phones are stored as ciphertext plus a blind index (hale-phone-blind-index-v1,
 * the same HMAC as phoneBlindIndex). Matching hashes the candidate numbers and
 * compares those hashes. It does not decrypt the table (rule #1).
 *
 * A family is removed only when every channel hash on it is a releasable
 * candidate and its newest activity is older than keepSinceMinutes. The delete
 * is the one runDeletionSweep uses: DELETE the family and let ON DELETE CASCADE
 * remove dependent rows. The sweep itself is not called. It only erases a
 * family whose grace window has elapsed, and it also ends Stripe, Google, and
 * portal logins.
 *
 * Gated like the other Preview doors (VERCEL_ENV preview, capture on, no Linq
 * key or line, bearer). A connection string that contains the prod Supabase
 * project ref is an empty 404 before any query (rule #1).
 */

type Env = Readonly<Record<string, string | undefined>>;

/** Prod Supabase project ref. A connection string that contains it is refused. */
export const PROD_SUPABASE_PROJECT_REF = 'plcnrtgzddumtqjonffn';

export const DEFAULT_KEEP_SINCE_MINUTES = 120;
export const FREE_NUMBER_LIMIT = 2000;

const LINE_MIN = 0;
const LINE_MAX = 9999;
const RESERVED_BLOCK_START = 100;
const RESERVED_BLOCK_END = 199;
const RESERVED_EXTRA_LINES = [201, 202] as const;
const HASH_CHUNK = 400;
const DELETE_BATCH = 10;

const CONNECTION_KEYS = ['DATABASE_URL', 'DATABASE_DIRECT_URL'] as const;

const ACTIVITY_TABLES = [
  'families',
  'parent_channels',
  'messages',
  'conversations',
  'channel_messages',
  'channel_turn_answer_claims',
  'agent_runs',
] as const;

export interface PreviewReleaseSyntheticDeps {
  /** Used by tests. The route passes openDatabase so a refused call never connects. */
  database?: Database;
  openDatabase?: () => Database;
  env?: Env;
  now?: () => Date;
}

export interface PreviewReleaseSyntheticResult {
  matched: number;
  released: number;
  kept_recent: number;
  kept_reserved: number;
  freeNumbers: string[];
}

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status });
}

function plainNotFound(): Response {
  return new Response(null, { status: 404 });
}

/** +1437555 plus four digits, or null when the line is outside 0000..9999. */
export function syntheticProbeNumber(line: number): string | null {
  if (!Number.isInteger(line) || line < LINE_MIN || line > LINE_MAX) return null;
  return `${SYNTHETIC_PROBE_PREFIX}${line.toString().padStart(4, '0')}`;
}

/** Canary block 0100..0199, plus the two fixed fixtures 0201 and 0202. */
export function isReservedSyntheticLine(line: number): boolean {
  if (line >= RESERVED_BLOCK_START && line <= RESERVED_BLOCK_END) return true;
  return RESERVED_EXTRA_LINES.some((extra) => extra === line);
}

export function isReservedSyntheticNumber(phone: string): boolean {
  if (
    !phone.startsWith(SYNTHETIC_PROBE_PREFIX) ||
    phone.length !== SYNTHETIC_PROBE_PREFIX.length + 4
  ) {
    return false;
  }
  const line = Number(phone.slice(SYNTHETIC_PROBE_PREFIX.length));
  return Number.isInteger(line) && isReservedSyntheticLine(line);
}

/**
 * Numbers a release may match. Ascending. The reserved lines are absent.
 * Built only from SYNTHETIC_PROBE_PREFIX plus 0000..9999, minus those lines.
 */
export function releaseCandidateNumbers(): string[] {
  const numbers: string[] = [];
  for (let line = LINE_MIN; line <= LINE_MAX; line += 1) {
    if (isReservedSyntheticLine(line)) continue;
    const phone = syntheticProbeNumber(line);
    if (phone) numbers.push(phone);
  }
  return numbers;
}

/** The lines this door refuses to release. Ascending. */
export function reservedSyntheticNumbers(): string[] {
  const numbers: string[] = [];
  for (let line = LINE_MIN; line <= LINE_MAX; line += 1) {
    if (!isReservedSyntheticLine(line)) continue;
    const phone = syntheticProbeNumber(line);
    if (phone) numbers.push(phone);
  }
  return numbers;
}

/**
 * True when DATABASE_URL or DATABASE_DIRECT_URL contains the prod project ref.
 * The ref sits in the direct host (db.<ref>.supabase.co) and in the pooler
 * username (postgres.<ref>). Either one refuses. The string is not logged.
 */
export function previewConnectionPointsAtProd(env: Env): boolean {
  const ref = PROD_SUPABASE_PROJECT_REF;
  for (const key of CONNECTION_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && value.toLowerCase().includes(ref)) return true;
  }
  return false;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  if (result && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  }
  return [];
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return null;
}

interface HashedNumber {
  phone: string;
  hash: string;
}

type HashResult = HashedNumber[] | 'unconfigured' | 'collision';

function hashNumbers(numbers: readonly string[]): HashResult {
  const hashed: HashedNumber[] = [];
  const seen = new Map<string, string>();
  try {
    for (const phone of numbers) {
      const hash = phoneBlindIndex(phone);
      const prior = seen.get(hash);
      if (prior !== undefined && prior !== phone) return 'collision';
      seen.set(hash, phone);
      hashed.push({ phone, hash });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message.includes('APP_ENCRYPTION_KEY')) return 'unconfigured';
    throw err;
  }
  return hashed;
}

async function presentTables(database: Database): Promise<Set<string> | null> {
  try {
    const result = await database.execute(sql`
      select table_name
      from information_schema.tables
      where table_schema = 'public'
        and table_name in (${sql.join(
          ACTIVITY_TABLES.map((name) => sql`${name}`),
          sql`, `,
        )})
    `);
    const names = new Set<string>();
    for (const row of rowsOf(result)) {
      const name = row.table_name ?? row.tableName;
      if (typeof name === 'string') names.add(name);
    }
    return names;
  } catch (err) {
    console.error(
      { error: err instanceof Error ? err.name : 'unknown' },
      'preview release: schema unread',
    );
    return null;
  }
}

/** Newest of the activity sources that exist. A missing table is left out. */
function activityNewest(present: ReadonlySet<string>) {
  const familyId = schema.families.id;
  const updated = schema.families.updatedAt;
  const parts = [sql`${updated}`];
  if (present.has('messages') && present.has('conversations')) {
    parts.push(sql`(
      select max(greatest(m.created_at, coalesce(m.deleted_at, m.created_at)))
      from messages m
      inner join conversations c on c.id = m.conversation_id
      where c.family_id = ${familyId}
    )`);
  }
  if (present.has('channel_messages')) {
    parts.push(sql`(
      select max(greatest(
        cm.created_at,
        coalesce(cm.sent_at, cm.created_at),
        coalesce(cm.send_recorded_at, cm.created_at),
        coalesce(cm.handed_off_at, cm.created_at)
      ))
      from channel_messages cm
      where cm.family_id = ${familyId}
    )`);
  }
  if (present.has('channel_messages') && present.has('channel_turn_answer_claims')) {
    parts.push(sql`(
      select max(cl.claimed_at)
      from channel_turn_answer_claims cl
      inner join channel_messages cm on cm.id = cl.channel_message_id
      where cm.family_id = ${familyId}
    )`);
  }
  if (present.has('agent_runs')) {
    parts.push(sql`(
      select max(greatest(ar.started_at, coalesce(ar.completed_at, ar.started_at)))
      from agent_runs ar
      where ar.family_id = ${familyId}
    )`);
  }
  return sql<string>`greatest(${sql.join(parts, sql`, `)})`;
}

interface ChannelHit {
  familyId: string;
  phoneE164Hash: string;
}

async function channelsForHashes(
  database: Database,
  hashes: readonly string[],
): Promise<ChannelHit[]> {
  const hits: ChannelHit[] = [];
  for (const chunk of chunks(hashes, HASH_CHUNK)) {
    if (chunk.length === 0) continue;
    const rows = await database
      .select({
        familyId: schema.parentChannels.familyId,
        phoneE164Hash: schema.parentChannels.phoneE164Hash,
      })
      .from(schema.parentChannels)
      .where(inArray(schema.parentChannels.phoneE164Hash, [...chunk]));
    hits.push(...rows);
  }
  return hits;
}

async function channelsForFamilies(
  database: Database,
  familyIds: readonly string[],
): Promise<ChannelHit[]> {
  const hits: ChannelHit[] = [];
  for (const chunk of chunks(familyIds, HASH_CHUNK)) {
    if (chunk.length === 0) continue;
    const rows = await database
      .select({
        familyId: schema.parentChannels.familyId,
        phoneE164Hash: schema.parentChannels.phoneE164Hash,
      })
      .from(schema.parentChannels)
      .where(inArray(schema.parentChannels.familyId, [...chunk]));
    hits.push(...rows);
  }
  return hits;
}

async function newestActivity(
  database: Database,
  familyIds: readonly string[],
  present: ReadonlySet<string>,
): Promise<Map<string, Date> | null> {
  const newest = activityNewest(present);
  const out = new Map<string, Date>();
  try {
    for (const chunk of chunks(familyIds, HASH_CHUNK)) {
      if (chunk.length === 0) continue;
      const rows = await database
        .select({ id: schema.families.id, newest })
        .from(schema.families)
        .where(inArray(schema.families.id, [...chunk]));
      for (const row of rows) {
        const at = asDate(row.newest);
        if (!at) return null;
        out.set(row.id, at);
      }
    }
  } catch (err) {
    console.error(
      { error: err instanceof Error ? err.name : 'unknown' },
      'preview release: activity unread',
    );
    return null;
  }
  return out;
}

/**
 * DELETE families, in batches, each batch one transaction. Dependent rows leave
 * by ON DELETE CASCADE, which is the order the foreign keys declare and the
 * delete the account-erasure sweep runs. Returns how many family rows went.
 */
async function deleteFamilies(database: Database, familyIds: readonly string[]): Promise<number> {
  let deleted = 0;
  for (const batch of chunks(familyIds, DELETE_BATCH)) {
    if (batch.length === 0) continue;
    const gone = await database.transaction(async (tx) => {
      return tx
        .delete(schema.families)
        .where(inArray(schema.families.id, [...batch]))
        .returning({ id: schema.families.id });
    });
    deleted += gone.length;
  }
  return deleted;
}

function keepSinceMinutesOf(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_KEEP_SINCE_MINUTES;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return raw;
}

function databaseOf(deps: PreviewReleaseSyntheticDeps): Database | null {
  if (deps.database) return deps.database;
  if (!deps.openDatabase) return null;
  return deps.openDatabase();
}

/**
 * POST { dryRun: boolean, keepSinceMinutes?: number }.
 * dryRun counts and does not delete. keepSinceMinutes defaults to 120.
 */
export async function handlePreviewReleaseSynthetic(
  req: Request,
  deps: PreviewReleaseSyntheticDeps = {},
): Promise<Response> {
  const env = deps.env ?? process.env;
  // Not preview is an empty 404 before the connection string is read.
  if (env.VERCEL_ENV !== 'preview') return plainNotFound();
  // Prod project ref refuses before auth and before a connection is opened.
  if (previewConnectionPointsAtProd(env)) return plainNotFound();
  const shut = previewRouteGate(req, env);
  if (shut) return shut;

  let payload: { dryRun?: unknown; keepSinceMinutes?: unknown };
  try {
    payload = (await req.json()) as typeof payload;
  } catch {
    return json({ error: 'malformed' }, 400);
  }
  if (typeof payload.dryRun !== 'boolean') return json({ error: 'dry_run_required' }, 400);
  const keepSinceMinutes = keepSinceMinutesOf(payload.keepSinceMinutes);
  if (keepSinceMinutes === null) return json({ error: 'keep_since_invalid' }, 400);
  const dryRun = payload.dryRun;

  if (!(env.DATABASE_URL ?? '').trim()) return json({ error: 'database_unconfigured' }, 503);

  const releasable = hashNumbers(releaseCandidateNumbers());
  if (releasable === 'unconfigured') return json({ error: 'blind_index_unconfigured' }, 503);
  if (releasable === 'collision') return json({ error: 'blind_index_collision' }, 500);
  const reserved = hashNumbers(reservedSyntheticNumbers());
  if (reserved === 'unconfigured') return json({ error: 'blind_index_unconfigured' }, 503);
  if (reserved === 'collision') return json({ error: 'blind_index_collision' }, 500);
  const releasableHashes = new Set(releasable.map((pair) => pair.hash));
  for (const pair of reserved) {
    // A reserved line in the release set, or a hash collision onto one, stops the run.
    if (releasableHashes.has(pair.hash)) {
      console.error({ error: 'reserved_selected' }, 'preview release: reserved number selected');
      return json({ error: 'reserved_selected' }, 500);
    }
  }

  let database: Database;
  try {
    const opened = databaseOf(deps);
    if (!opened) return json({ error: 'database_unconfigured' }, 503);
    database = opened;
  } catch (err) {
    console.error(
      { error: err instanceof Error ? err.name : 'unknown' },
      'preview release: database unconfigured',
    );
    return json({ error: 'database_unconfigured' }, 503);
  }

  const present = await presentTables(database);
  if (!present || !present.has('families') || !present.has('parent_channels')) {
    return json({ error: 'schema_unread' }, 503);
  }

  const syntheticHits = await channelsForHashes(database, [
    ...releasable.map((pair) => pair.hash),
    ...reserved.map((pair) => pair.hash),
  ]);
  const familyIds = [...new Set(syntheticHits.map((hit) => hit.familyId))];
  const allHits = await channelsForFamilies(database, familyIds);
  const hashesByFamily = new Map<string, Set<string>>();
  for (const hit of allHits) {
    let hashes = hashesByFamily.get(hit.familyId);
    if (!hashes) {
      hashes = new Set();
      hashesByFamily.set(hit.familyId, hashes);
    }
    hashes.add(hit.phoneE164Hash);
  }

  const releasableFamilyIds: string[] = [];
  let keptReserved = 0;
  for (const familyId of familyIds) {
    const hashes = hashesByFamily.get(familyId);
    // No channel left, or any hash outside the releasable set (reserved line,
    // or a number that is not one of those candidates): do not delete.
    if (!hashes || hashes.size === 0 || [...hashes].some((hash) => !releasableHashes.has(hash))) {
      keptReserved += 1;
      continue;
    }
    releasableFamilyIds.push(familyId);
  }

  const now = deps.now?.() ?? new Date();
  const cutoffMs = now.getTime() - keepSinceMinutes * 60_000;
  const activity =
    releasableFamilyIds.length === 0
      ? new Map<string, Date>()
      : await newestActivity(database, releasableFamilyIds, present);
  if (!activity) return json({ error: 'activity_unread' }, 503);

  const toRelease: string[] = [];
  let keptRecent = 0;
  for (const familyId of releasableFamilyIds) {
    const newest = activity.get(familyId);
    // Unreadable age is kept. A family is old only when its newest stamp is
    // strictly before the cutoff.
    if (!newest || newest.getTime() >= cutoffMs) {
      keptRecent += 1;
      continue;
    }
    toRelease.push(familyId);
  }

  let released = toRelease.length;
  if (!dryRun && toRelease.length > 0) {
    try {
      const deleted = await deleteFamilies(database, toRelease);
      if (deleted !== toRelease.length) {
        console.error(
          { deleted, expected: toRelease.length },
          'preview release: delete incomplete',
        );
        return json({ error: 'delete_incomplete', deleted }, 500);
      }
    } catch (err) {
      console.error(
        { error: err instanceof Error ? err.name : 'unknown' },
        'preview release: delete failed',
      );
      return json({ error: 'delete_failed' }, 500);
    }
  } else if (dryRun) {
    released = toRelease.length;
  }

  const occupied = new Set(
    (
      await channelsForHashes(
        database,
        releasable.map((pair) => pair.hash),
      )
    ).map((hit) => hit.phoneE164Hash),
  );
  const freeNumbers: string[] = [];
  for (const pair of releasable) {
    if (occupied.has(pair.hash)) continue;
    freeNumbers.push(pair.phone);
    if (freeNumbers.length === FREE_NUMBER_LIMIT) break;
  }

  const body: PreviewReleaseSyntheticResult = {
    matched: familyIds.length,
    released,
    kept_recent: keptRecent,
    kept_reserved: keptReserved,
    freeNumbers,
  };
  return json(body);
}
