import { type Database, schema } from '@hale/db';
import { getFlag, parseEnvBoolean } from '@hale/flags';
import { and, eq, gt, sql } from 'drizzle-orm';

/**
 * Gmail kid-verdict stall, on the failure-page cron.
 *
 * A family with an active Gmail connection is paged when a Gmail event older than
 * six hours has no matching `kid_relevance_verdicts` row (`item_key` =
 * `source_external_id`). A judged email is quiet even when Jev wrote `decided_at`
 * before the events row's `received_at`. A family with no new mail is quiet,
 * including one that rarely gets mail.
 * In production, the email-alert env not exactly `true` is paged on its own: that
 * is the switch that held every verdict during the December outage. The read is
 * the catalog parser (`parseEnvBoolean`), so `true\n` still pages.
 *
 * Each pages once, and pages once when it clears. The claim is a rate_limits row
 * (count 1 = Slack accepted, a unix stamp = in progress). A refused post drops the
 * in-progress claim so the next sweep retries; a refused recovery puts the claim
 * back. Texts are ids and hours only (rule #1).
 */

export const GMAIL_VERDICT_STALL_ROUTE = 'ops:gmail-verdict-stall';
export const EMAIL_ALERT_LANE_ROUTE = 'ops:email-alert-lane';
export const GMAIL_VERDICT_STALL_MS = 6 * 60 * 60 * 1000;

const ALERTED_COUNT = 1;
const CLAIM_EPOCH = new Date(0);
const MAX_PER_RUN = 50;
const HOUR_MS = 60 * 60 * 1000;
const LANE_ID = 'email_alert';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GmailVerdictStallCounts {
  posted: number;
  deduped: number;
  failed: number;
}

export interface GmailVerdictStallResult {
  stalls: GmailVerdictStallCounts;
  lane: GmailVerdictStallCounts;
}

function emptyCounts(): GmailVerdictStallCounts {
  return { posted: 0, deduped: 0, failed: 0 };
}

function claimStamp(now: Date): number {
  return Math.floor(now.getTime() / 1000);
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: Record<string, unknown>[] }).rows;
  }
  return [];
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

async function claim(
  database: Database,
  route: string,
  identifier: string,
  stamp: number,
): Promise<boolean> {
  const inserted = await database
    .insert(schema.rateLimits)
    .values({ identifier, route, windowStart: CLAIM_EPOCH, count: stamp })
    .onConflictDoNothing({
      target: [
        schema.rateLimits.identifier,
        schema.rateLimits.route,
        schema.rateLimits.windowStart,
      ],
    })
    .returning({ id: schema.rateLimits.id });
  return inserted.length > 0;
}

async function finishClaim(database: Database, route: string, identifier: string): Promise<void> {
  await database
    .update(schema.rateLimits)
    .set({ count: ALERTED_COUNT })
    .where(
      and(
        eq(schema.rateLimits.route, route),
        eq(schema.rateLimits.identifier, identifier),
        eq(schema.rateLimits.windowStart, CLAIM_EPOCH),
      ),
    );
}

async function dropInProgress(
  database: Database,
  route: string,
  identifier: string,
): Promise<void> {
  await database
    .delete(schema.rateLimits)
    .where(
      and(
        eq(schema.rateLimits.route, route),
        eq(schema.rateLimits.identifier, identifier),
        eq(schema.rateLimits.windowStart, CLAIM_EPOCH),
        gt(schema.rateLimits.count, ALERTED_COUNT),
      ),
    );
}

async function postOnce(
  database: Database,
  post: (text: string) => Promise<string>,
  route: string,
  identifier: string,
  text: string,
  stamp: number,
  counts: GmailVerdictStallCounts,
): Promise<void> {
  if (!(await claim(database, route, identifier, stamp))) {
    counts.deduped += 1;
    return;
  }
  let outcome = 'failed';
  try {
    outcome = await post(text);
  } catch {
    outcome = 'failed';
  }
  if (outcome === 'sent') {
    await finishClaim(database, route, identifier);
    counts.posted += 1;
    return;
  }
  await dropInProgress(database, route, identifier);
  counts.failed += 1;
}

/** The standing claim is flipped to in progress, posted, then deleted. A refused
 * post puts count back to 1 so the next sweep tries the recovery again. */
async function recoverOnce(
  database: Database,
  post: (text: string) => Promise<string>,
  route: string,
  identifier: string,
  text: string,
  stamp: number,
  counts: GmailVerdictStallCounts,
): Promise<void> {
  const flipped = await database
    .update(schema.rateLimits)
    .set({ count: stamp })
    .where(
      and(
        eq(schema.rateLimits.route, route),
        eq(schema.rateLimits.identifier, identifier),
        eq(schema.rateLimits.windowStart, CLAIM_EPOCH),
        eq(schema.rateLimits.count, ALERTED_COUNT),
      ),
    )
    .returning({ id: schema.rateLimits.id });
  if (flipped.length === 0) {
    counts.deduped += 1;
    return;
  }
  let outcome = 'failed';
  try {
    outcome = await post(text);
  } catch {
    outcome = 'failed';
  }
  if (outcome === 'sent') {
    await database
      .delete(schema.rateLimits)
      .where(
        and(
          eq(schema.rateLimits.route, route),
          eq(schema.rateLimits.identifier, identifier),
          eq(schema.rateLimits.windowStart, CLAIM_EPOCH),
        ),
      );
    counts.posted += 1;
    return;
  }
  await finishClaim(database, route, identifier);
  counts.failed += 1;
}

interface Stall {
  familyId: string;
  oldest: Date;
}

async function stalledFamilies(database: Database, now: Date): Promise<Stall[]> {
  const cutoff = new Date(now.getTime() - GMAIL_VERDICT_STALL_MS);
  const result = await database.execute(sql`
    select i.family_id as family_id, min(e.received_at) as oldest
    from integrations i
    inner join events e
      on e.family_id = i.family_id
     and e.source = 'gmail'
    where i.provider = 'gmail'
      and i.status = 'active'
      and e.received_at < ${cutoff}
      and not exists (
        select 1
        from kid_relevance_verdicts v
        where v.family_id = e.family_id
          and v.source = 'gmail'
          and v.item_key = e.source_external_id
      )
    group by i.family_id
    order by min(e.received_at) asc
    limit ${MAX_PER_RUN}
  `);
  const stalls: Stall[] = [];
  for (const row of rowsOf(result)) {
    const familyId = row.family_id;
    const oldest = asDate(row.oldest);
    if (typeof familyId !== 'string' || !UUID_RE.test(familyId) || !oldest) continue;
    stalls.push({ familyId, oldest });
  }
  return stalls;
}

async function openClaims(database: Database, route: string): Promise<string[]> {
  const rows = await database
    .select({ identifier: schema.rateLimits.identifier })
    .from(schema.rateLimits)
    .where(
      and(
        eq(schema.rateLimits.route, route),
        eq(schema.rateLimits.windowStart, CLAIM_EPOCH),
        eq(schema.rateLimits.count, ALERTED_COUNT),
      ),
    )
    .limit(MAX_PER_RUN);
  return rows.map((row) => row.identifier);
}

export async function pageGmailVerdictStalls(
  database: Database,
  post: (text: string) => Promise<string>,
  now: Date,
): Promise<GmailVerdictStallResult> {
  const stalls = emptyCounts();
  const lane = emptyCounts();
  const stamp = claimStamp(now);
  const found = await stalledFamilies(database, now);
  const stalledIds = new Set(found.map((row) => row.familyId));

  for (const row of found) {
    const hours = Math.floor((now.getTime() - row.oldest.getTime()) / HOUR_MS);
    await postOnce(
      database,
      post,
      GMAIL_VERDICT_STALL_ROUTE,
      row.familyId,
      `Hale: gmail kid verdicts stalled. family ${row.familyId}. oldest ${hours}h.`,
      stamp,
      stalls,
    );
  }
  for (const identifier of await openClaims(database, GMAIL_VERDICT_STALL_ROUTE)) {
    if (stalledIds.has(identifier) || !UUID_RE.test(identifier)) continue;
    await recoverOnce(
      database,
      post,
      GMAIL_VERDICT_STALL_ROUTE,
      identifier,
      `Hale: gmail kid verdicts resumed. family ${identifier}.`,
      stamp,
      stalls,
    );
  }

  // Outside production the lane is not paged and a standing claim is left for the
  // production sweep, so a preview run cannot post or clear it.
  if (process.env.VERCEL_ENV === 'production') {
    if (!parseEnvBoolean(getFlag('email-alert'), process.env)) {
      await postOnce(
        database,
        post,
        EMAIL_ALERT_LANE_ROUTE,
        LANE_ID,
        'Hale: EMAIL_ALERT_ENABLED is not true.',
        stamp,
        lane,
      );
    } else {
      for (const identifier of await openClaims(database, EMAIL_ALERT_LANE_ROUTE)) {
        if (identifier !== LANE_ID) continue;
        await recoverOnce(
          database,
          post,
          EMAIL_ALERT_LANE_ROUTE,
          identifier,
          'Hale: EMAIL_ALERT_ENABLED is true.',
          stamp,
          lane,
        );
      }
    }
  }

  return { stalls, lane };
}
