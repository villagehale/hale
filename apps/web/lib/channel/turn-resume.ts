import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { RegisteredTool } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { and, eq } from 'drizzle-orm';
import type { TurnOfferLedger } from '~/lib/channel/coach/tools';
import { decryptString, encryptString } from '~/lib/crypto/string-cipher';

/** Stored payloads larger than this are left uncached. The retry reruns that one step. */
const MAX_CHECKPOINT_CHARS = 256_000;
/** Marks a gzip-then-base64 body. JSON values never start with this prefix. */
const GZIP_PREFIX = 'gz1:';

export interface TurnCheckpointStore {
  get(input: {
    familyId: string;
    channelMessageId: string;
    stepKey: string;
  }): Promise<unknown | undefined>;
  put(input: {
    familyId: string;
    channelMessageId: string;
    stepKey: string;
    value: unknown;
  }): Promise<void>;
  list(input: {
    familyId: string;
    channelMessageId: string;
  }): Promise<Array<{ stepKey: string; value: unknown }>>;
}

export interface TurnResume {
  read<T>(stepKey: string, load: () => Promise<T>): Promise<T>;
  get(stepKey: string): Promise<unknown | undefined>;
  put(stepKey: string, value: unknown): Promise<void>;
  list(): Promise<Array<{ stepKey: string; value: unknown }>>;
}

/** Default off. Exact `true`. Env-only: PostHog cannot light a reply-path change. */
export function turnResumeEnabled(familyId?: string): boolean {
  return isEnabled('turn-resume', familyId);
}

/** The last queue attempt: this claim's retry count has reached the job's limit. */
export function inboundAttemptIsLast(job: {
  retry_count?: number;
  retry_limit?: number;
}): boolean {
  return (
    typeof job.retry_count === 'number' &&
    typeof job.retry_limit === 'number' &&
    job.retry_count >= job.retry_limit
  );
}

export function toolStepKey(name: string, input: unknown): string {
  return `tool:${name}:${hashInput(input)}`;
}

export function contextStepKey(loader: string): string {
  return `context:${loader}`;
}

/** Run a context read, or return the saved result from an earlier attempt. */
export function resumeThrough<T>(
  resume: TurnResume | null,
  loader: string,
  load: () => Promise<T>,
): Promise<T> {
  if (!resume) return load();
  return resume.read(contextStepKey(loader), load);
}

/**
 * Open resume for this inbound, or null when the flag is off, the inbound id is
 * missing, or the store was not wired. A missing store is named (rule #11).
 */
export function openTurnResume(input: {
  familyId: string;
  channelMessageId: string | null | undefined;
  store: TurnCheckpointStore | undefined;
}): TurnResume | null {
  if (!turnResumeEnabled(input.familyId)) return null;
  if (!input.channelMessageId) return null;
  if (!input.store) {
    console.error(
      { reason: 'not_configured', channelMessageId: input.channelMessageId },
      'turn resume: checkpoint store is not configured',
    );
    return null;
  }
  const store = input.store;
  const familyId = input.familyId;
  const channelMessageId = input.channelMessageId;
  return {
    async read<T>(stepKey: string, load: () => Promise<T>): Promise<T> {
      const cached = await store.get({ familyId, channelMessageId, stepKey });
      if (cached !== undefined) return cached as T;
      const value = await load();
      await store.put({ familyId, channelMessageId, stepKey, value });
      return value;
    },
    get(stepKey) {
      return store.get({ familyId, channelMessageId, stepKey });
    },
    put(stepKey, value) {
      return store.put({ familyId, channelMessageId, stepKey, value });
    },
    list() {
      return store.list({ familyId, channelMessageId });
    },
  };
}

/** Reuse a finished tool result. A miss runs the handler and saves a success. */
export function wrapToolsForResume(
  tools: RegisteredTool[],
  resume: TurnResume | null,
  ledger: TurnOfferLedger,
): RegisteredTool[] {
  if (!resume) return tools;
  return tools.map((tool) => ({
    ...tool,
    handler: async (input, ctx) => {
      const key = toolStepKey(tool.name, input);
      const cached = await resume.get(key);
      if (cached !== undefined) {
        restoreOfferLedger(tool.name, cached, ledger);
        return cached;
      }
      const result = await tool.handler(input, ctx);
      await resume.put(key, result);
      return result;
    },
  }));
}

/** Finds already saved on this inbound, for a last-resort reply with no tools. */
export function foundFromCheckpoints(
  steps: ReadonlyArray<{ stepKey: string; value: unknown }>,
): Array<{ title: string; venue: string | null; ref: string | null }> {
  const rows: Array<{ title: string; venue: string | null; ref: string | null }> = [];
  const seen = new Set<string>();
  for (const step of steps) {
    if (
      !step.stepKey.startsWith('tool:find_activities:') &&
      !step.stepKey.startsWith('tool:search_village:')
    ) {
      continue;
    }
    for (const row of findsIn(step.value)) {
      const key = `${row.title}\0${row.ref ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  }
  return rows;
}

export function memoryTurnCheckpoints(): TurnCheckpointStore & {
  rows: Map<string, unknown>;
} {
  const rows = new Map<string, unknown>();
  const id = (channelMessageId: string, stepKey: string) => `${channelMessageId}\0${stepKey}`;
  return {
    rows,
    async get({ channelMessageId, stepKey }) {
      return rows.has(id(channelMessageId, stepKey))
        ? rows.get(id(channelMessageId, stepKey))
        : undefined;
    },
    async put({ channelMessageId, stepKey, value }) {
      const key = id(channelMessageId, stepKey);
      if (!rows.has(key)) rows.set(key, value);
    },
    async list({ channelMessageId }) {
      const prefix = `${channelMessageId}\0`;
      return [...rows.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ stepKey: key.slice(prefix.length), value }));
    },
  };
}

export function postgresTurnCheckpoints(database: Database): TurnCheckpointStore {
  return {
    async get({ familyId, channelMessageId, stepKey }) {
      const rows = await database
        .select({
          payloadCiphertext: schema.channelTurnCheckpoints.payloadCiphertext,
        })
        .from(schema.channelTurnCheckpoints)
        .where(
          and(
            eq(schema.channelTurnCheckpoints.familyId, familyId),
            eq(schema.channelTurnCheckpoints.channelMessageId, channelMessageId),
            eq(schema.channelTurnCheckpoints.stepKey, stepKey),
          ),
        )
        .limit(1);
      const blob = rows[0]?.payloadCiphertext;
      if (!blob) return undefined;
      return decodePayload(blob);
    },
    async put({ familyId, channelMessageId, stepKey, value }) {
      const encoded = encodePayload(value);
      if (encoded === null) return;
      try {
        await database
          .insert(schema.channelTurnCheckpoints)
          .values({
            familyId,
            channelMessageId,
            stepKey,
            payloadCiphertext: encoded,
          })
          .onConflictDoNothing();
      } catch (err) {
        console.error(
          {
            channelMessageId,
            stepKey,
            fault: err instanceof Error ? err.name : typeof err,
          },
          'turn resume: checkpoint was not saved',
        );
      }
    },
    async list({ familyId, channelMessageId }) {
      const rows = await database
        .select({
          stepKey: schema.channelTurnCheckpoints.stepKey,
          payloadCiphertext: schema.channelTurnCheckpoints.payloadCiphertext,
        })
        .from(schema.channelTurnCheckpoints)
        .where(
          and(
            eq(schema.channelTurnCheckpoints.familyId, familyId),
            eq(schema.channelTurnCheckpoints.channelMessageId, channelMessageId),
          ),
        );
      const out: Array<{ stepKey: string; value: unknown }> = [];
      for (const row of rows) {
        const value = decodePayload(row.payloadCiphertext);
        if (value !== undefined) out.push({ stepKey: row.stepKey, value });
      }
      return out;
    },
  };
}

function restoreOfferLedger(name: string, result: unknown, ledger: TurnOfferLedger): void {
  if (!result || typeof result !== 'object') return;
  const row = result as Record<string, unknown>;
  if (name === 'find_activities' && row.found === true && Array.isArray(row.picks)) {
    const finds = row.picks.flatMap((pick) => {
      if (!pick || typeof pick !== 'object') return [];
      const item = pick as { name?: unknown; title?: unknown };
      const title =
        typeof item.name === 'string'
          ? item.name
          : typeof item.title === 'string'
            ? item.title
            : null;
      return title ? [{ title, url: null }] : [];
    });
    if (finds.length > 0) ledger.recordFinds(finds);
  }
  if (name === 'search_village' && Array.isArray(row.candidates)) {
    const offers = row.candidates.flatMap((candidate) => {
      if (!candidate || typeof candidate !== 'object') return [];
      const item = candidate as {
        title?: unknown;
        venue?: unknown;
        candidateId?: unknown;
        placeId?: unknown;
        civicVenueId?: unknown;
        url?: unknown;
      };
      if (typeof item.title !== 'string') return [];
      return [
        {
          title: item.title,
          venue: typeof item.venue === 'string' ? item.venue : '',
          candidateId: typeof item.candidateId === 'string' ? item.candidateId : '',
          placeId: typeof item.placeId === 'string' ? item.placeId : null,
          civicVenueId: typeof item.civicVenueId === 'string' ? item.civicVenueId : null,
          ...(typeof item.url === 'string' ? { url: item.url } : {}),
        },
      ];
    });
    if (offers.length > 0) ledger.record(offers);
  }
}

function findsIn(
  value: unknown,
): Array<{ title: string; venue: string | null; ref: string | null }> {
  if (!value || typeof value !== 'object') return [];
  const row = value as Record<string, unknown>;
  const picks = Array.isArray(row.picks)
    ? row.picks
    : Array.isArray(row.candidates)
      ? row.candidates
      : [];
  return picks.flatMap((pick) => {
    if (!pick || typeof pick !== 'object') return [];
    const item = pick as { name?: unknown; title?: unknown; venue?: unknown; ref?: unknown };
    const title =
      typeof item.name === 'string'
        ? item.name
        : typeof item.title === 'string'
          ? item.title
          : null;
    if (!title) return [];
    return [
      {
        title,
        venue: typeof item.venue === 'string' ? item.venue : null,
        ref: typeof item.ref === 'string' ? item.ref : null,
      },
    ];
  });
}

function hashInput(input: unknown): string {
  return createHash('sha256').update(stableStringify(input)).digest('hex').slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`;
}

function encodePayload(value: unknown): string | null {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    console.error(
      { fault: err instanceof Error ? err.name : typeof err },
      'turn resume: checkpoint was not serializable',
    );
    return null;
  }
  // A long thread's JSON repeats {"role","content"} on every turn, so the saved
  // transcript can pass the cap even when the words themselves fit. Gzip keeps
  // every turn; the retry gunzips back to the same JSON the model would reload.
  const stored =
    json.length > MAX_CHECKPOINT_CHARS
      ? `${GZIP_PREFIX}${gzipSync(Buffer.from(json, 'utf8')).toString('base64')}`
      : json;
  if (stored.length > MAX_CHECKPOINT_CHARS) {
    console.error(
      { chars: json.length, storedChars: stored.length },
      'turn resume: checkpoint too large to save',
    );
    return null;
  }
  return encryptString(stored);
}

function decodePayload(blob: string): unknown | undefined {
  try {
    const stored = decryptString(blob);
    const json = stored.startsWith(GZIP_PREFIX)
      ? gunzipSync(Buffer.from(stored.slice(GZIP_PREFIX.length), 'base64')).toString('utf8')
      : stored;
    return JSON.parse(json) as unknown;
  } catch (err) {
    console.error(
      { fault: err instanceof Error ? err.name : typeof err },
      'turn resume: checkpoint could not be read',
    );
    return undefined;
  }
}
