import { type Database, schema } from '@hale/db';
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { stripAgedBillingNotices } from '~/lib/billing/notices/retention';
import { isUndefinedTable } from '~/lib/channel/linq/roster';

/**
 * Retention for the records that had no clock of their own. Runs on the hourly
 * delete sweep beside the twelve-month message retention (message-retention.ts),
 * and like it is not behind a feature flag.
 *
 * | Table | Clock | Approach | Why |
 * | --- | --- | --- | --- |
 * | `family_memory_episodes`, removed by the parent | 30 days after `deleted_at` | BLANK `summary` and `payload`, keep `occurred_at` and `episode_type` | The soft delete keeps the row so audit rows that point at it still resolve. The words are what the parent removed, and thirty days is the erasure window the site promises. An episode's audit rows carry its time and type, not its words (companion/log-write.ts). |
 * | `proactive_candidates`, any status | 365 days after `created_at` | DELETE the row | A text Hale considered sending, kept as long as a sent message is. A settled row already holds no composed text (proactive/review.ts `mark`); its ids, codes and source link go with it. |
 * | `ack_promises` | 7 days after `claimed_at`, or after `due_at` if never claimed | DELETE the row | It holds a chat id and a message id only so one late note can be threaded. A row the flag stopped sweeping is never claimed, and is past saying a week on. A database without the table answers `not_migrated`. |
 * | `billing_notices`, any status | 7 days after `last_event_at` | BLANK the amounts and Stripe ids, keep the row | Past that no refund event can still be compared with them. A payment keeps the subscription it was for while its payer holds a seat, so a later cancel or refund finds them (billing/notices/retention.ts). |
 * | `linq_handle_links` | pending: 24 hours after `last_inbound_at`; stopped: 365 days after `state_said_at` | DELETE the row | What Hale keeps of an Apple ID email that texted it (VIL-777): the handle's blind index and whether it was asked or said stop. It names nobody, so erasure does not look for it and these two clocks are the decision, whosever address it was. A stop is remembered as long as a message is kept. |
 *
 * `stranded_people` is not in this sweep: its rows go when their person is closed, and 29
 * days after the deletion was asked for while the account sweep's flag is off
 * (stranded-people.ts).
 *
 * What each clock leaves behind, decided:
 *
 * - A fact an inferencer derived from a removed episode: KEPT. A fact records no episode
 *   it came from, so the blank cannot find it. It is the household's record like any
 *   other fact, it is in the access export, and the parent can have it forgotten by name
 *   (memory/forget.ts). The inferencer stops reading the episode the moment it is
 *   removed (`episodesForContext` skips `deleted_at`).
 * - A reader that ignores `deleted_at`: NONE in production. Every reader of the table
 *   skips a removed episode or shows none of its words: export-memory.ts sends its time,
 *   type and removal date only, and timeline/replay.ts is the eval harness on its own
 *   pglite database. retention-reach.guard.test.ts lists each reader and fails on a new one.
 * - The (family_id, dedupe_key) slot a deleted candidate frees: SAFE. Most keys name a
 *   day, a week, a trip, a departure or a registration window, so no sweep writes them a
 *   year on. The weekday-care asks are keyed per prompt with no date: a year after a
 *   dropped ask Hale may weigh it once more, and a sent one stays claimed in
 *   `channel_messages`, which is never deleted and which the decider reads before any
 *   send. The same guard test lists every module that queues a candidate.
 *
 * Age is strict: a row exactly at the boundary is kept. Each table is capped at
 * {@link RECORD_RETENTION_BATCH} rows a run, and a second run is a no-op. Only
 * counts leave this function.
 */

export const REMOVED_EPISODE_RETENTION_DAYS = 30;
export const PROACTIVE_CANDIDATE_RETENTION_DAYS = 365;
export const ACK_PROMISE_RETENTION_DAYS = 7;
export const PENDING_HANDLE_RETENTION_HOURS = 24;
export const STOPPED_HANDLE_RETENTION_DAYS = 365;

/** Rows handled per table per hourly run, as the message sweep's own cap. */
export const RECORD_RETENTION_BATCH = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RecordRetentionSummary {
  removedEpisodesBlanked: number;
  proactiveCandidatesDeleted: number;
  ackPromisesDeleted: number | 'not_migrated';
  billingNoticesStripped: number;
  emailHandlesDeleted: number;
}

export async function sweepRecordRetention(
  database: Database,
  now: Date = new Date(),
  options: { batchSize?: number } = {},
): Promise<RecordRetentionSummary> {
  const batch = options.batchSize ?? RECORD_RETENTION_BATCH;
  if (!Number.isInteger(batch) || batch < 1) {
    throw new Error('sweepRecordRetention: batchSize must be a positive integer');
  }
  return {
    removedEpisodesBlanked: await blankRemovedEpisodes(
      database,
      new Date(now.getTime() - REMOVED_EPISODE_RETENTION_DAYS * DAY_MS),
      batch,
    ),
    proactiveCandidatesDeleted: await deleteAgedCandidates(
      database,
      new Date(now.getTime() - PROACTIVE_CANDIDATE_RETENTION_DAYS * DAY_MS),
      batch,
    ),
    ackPromisesDeleted: await deleteAgedAckPromises(
      database,
      new Date(now.getTime() - ACK_PROMISE_RETENTION_DAYS * DAY_MS),
      batch,
    ),
    billingNoticesStripped: await stripAgedBillingNotices(database, now, batch),
    emailHandlesDeleted: await deleteAgedEmailHandles(database, now, batch),
  };
}

async function deleteAgedEmailHandles(
  database: Database,
  now: Date,
  batch: number,
): Promise<number> {
  const links = schema.linqHandleLinks;
  const pendingBefore = new Date(now.getTime() - PENDING_HANDLE_RETENTION_HOURS * 3_600_000);
  const stoppedBefore = new Date(now.getTime() - STOPPED_HANDLE_RETENTION_DAYS * DAY_MS);
  const aged = or(
    and(eq(links.state, 'pending'), lt(links.lastInboundAt, pendingBefore)),
    and(eq(links.state, 'stopped'), lt(links.stateSaidAt, stoppedBefore)),
  );
  const due = await database.select({ id: links.id }).from(links).where(aged).limit(batch);
  if (due.length === 0) return 0;
  const ids = due.map((row) => row.id);
  // Asked again here: one that texted or said stop since the read above is kept.
  const deleted = await database
    .delete(links)
    .where(and(inArray(links.id, ids), aged))
    .returning({ id: links.id });
  return deleted.length;
}

async function deleteAgedAckPromises(
  database: Database,
  cutoff: Date,
  batch: number,
): Promise<number | 'not_migrated'> {
  const promises = schema.ackPromises;
  try {
    const due = await database
      .select({ id: promises.id })
      .from(promises)
      .where(
        or(
          lt(promises.claimedAt, cutoff),
          and(isNull(promises.claimedAt), lt(promises.dueAt, cutoff)),
        ),
      )
      .orderBy(asc(promises.dueAt), asc(promises.id))
      .limit(batch);
    if (due.length === 0) return 0;
    const deleted = await database
      .delete(promises)
      .where(
        inArray(
          promises.id,
          due.map((row) => row.id),
        ),
      )
      .returning({ id: promises.id });
    return deleted.length;
  } catch (err) {
    if (isUndefinedTable(err)) {
      console.warn({ outcome: 'not_migrated' }, 'record retention: ack_promises is missing');
      return 'not_migrated';
    }
    throw err;
  }
}

async function blankRemovedEpisodes(
  database: Database,
  cutoff: Date,
  batch: number,
): Promise<number> {
  const episodes = schema.familyMemoryEpisodes;
  const due = await database
    .select({ id: episodes.id })
    .from(episodes)
    .where(
      and(
        isNotNull(episodes.deletedAt),
        lt(episodes.deletedAt, cutoff),
        or(ne(episodes.summary, ''), sql`${episodes.payload} <> '{}'::jsonb`),
      ),
    )
    .orderBy(asc(episodes.deletedAt), asc(episodes.id))
    .limit(batch);
  if (due.length === 0) return 0;
  const updated = await database
    .update(episodes)
    .set({ summary: '', payload: {} })
    .where(
      inArray(
        episodes.id,
        due.map((row) => row.id),
      ),
    )
    .returning({ id: episodes.id });
  return updated.length;
}

async function deleteAgedCandidates(
  database: Database,
  cutoff: Date,
  batch: number,
): Promise<number> {
  const candidates = schema.proactiveCandidates;
  const due = await database
    .select({ id: candidates.id })
    .from(candidates)
    .where(lt(candidates.createdAt, cutoff))
    .orderBy(asc(candidates.createdAt), asc(candidates.id))
    .limit(batch);
  if (due.length === 0) return 0;
  const deleted = await database
    .delete(candidates)
    .where(
      inArray(
        candidates.id,
        due.map((row) => row.id),
      ),
    )
    .returning({ id: candidates.id });
  return deleted.length;
}
