import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import {
  type SQL,
  and,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { f14EnabledFor } from '~/lib/channel/f14';
import { laneEnabled } from '~/lib/channel/lanes';
import { proactiveCadence } from '~/lib/channel/proactive/flag';
import { anyPageSpotWatchEnabled, watchedSpotsEnabled } from '~/lib/channel/spots/flag';
import { assessCronHealth } from '~/lib/cron/deadman';
import { groupRemindersLive } from '~/lib/loop/reminders/group/flag';
import type { DropReason } from '~/lib/loop/reminders/schedule';
import { loopSendEnabled } from '~/lib/loop/send';
import type { OpsPage, OpsPagerOutcome } from '~/lib/monitoring/failure-page';
import vercelConfig from '~/vercel.json';

/**
 * VIL-739 · a loop whose cron runs but which has stopped doing anything. The dead-man
 * switch sees a cron that does not complete; this sees one that completes and leaves its
 * due work where it was.
 *
 * A loop is silent when work it could act on has been due for {@link LOOP_SILENCE_MS} and
 * none of its outcome rows (a send, a named skip, a hold) is newer than that. Each loop
 * below says which rows are due and which prove it did some. A row only someone else
 * writes (a parent cancelling, a calendar sync) proves nothing about the
 * loop and is never counted. A loop that looked and rightly did nothing leaves no due row
 * behind, so it is not silent.
 *
 * A loop whose flag is off, or whose cron is not completing (the dead-man switch owns
 * that), is never silent. Turning a loop on over a backlog older than the window can page
 * once, if this runs before the loop's first tick.
 *
 * Read-only: SELECTs and one #ops page. Counts and the loop's name only (rule #1). No
 * audit_log row: family_id is NOT NULL there and this is not one family's event, as in
 * linq-capacity.ts.
 */
export const LOOP_SILENCE_MS = 72 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Enough for #ops to see the size. A bound on the read, not on what is true. */
export const LOOP_DUE_SCAN_LIMIT = 1000;

/** How far back, by due time, an outcome row is looked for: it keeps the read on the due
 * index. A reminder is settled within days of coming due. */
const OUTCOME_LOOKBACK_MS = 30 * DAY_MS;

export type LoopName = Extract<OpsPage, { site: 'loop_silent' }>['facts']['loop'];

interface LoopMonitor {
  name: LoopName;
  /** The cron that runs it, as `cron_heartbeats` names it. */
  cron: string;
  enabled(): boolean;
  /** How much work came due at or before `cutoff` and still waits on the loop. */
  countDue(database: Database, cutoff: Date, now: Date): Promise<number>;
  /** Whether the loop left any outcome row after `cutoff`. */
  hasOutcomeSince(database: Database, cutoff: Date, now: Date): Promise<boolean>;
}

/** Written by a parent, a backfill or the calendar mirror, never by the reminder run. */
const REMINDER_REASONS_FROM_OUTSIDE: DropReason[] = [
  'parent_untracked',
  'kid_relevance_backfill',
  'calendar_mirror_dropped',
];

/**
 * Due: `scheduled` with `fire_at` past and no hold still on its clock. Every due event has
 * started inside the window, so a working run has sent it, suppressed it or re-anchored it
 * by then. The one row it leaves alone is a calendar copy while that lane is off.
 * Outcome: sent, suppressed, or a hold's next try. `cancelled` does not count (an event
 * deleted by a parent is cancelled without the fire pass running), and neither does
 * `updated_at` on a scheduled row, which every hourly converge moves.
 * Index: event_reminders_due_idx (status, fire_at).
 */
const reminders: LoopMonitor = {
  name: 'reminders',
  cron: 'reminders',
  enabled: loopSendEnabled,
  async countDue(database, cutoff, now) {
    const r = schema.eventReminders;
    const rows = await database
      .select({ id: r.id })
      .from(r)
      .innerJoin(schema.familyEvents, eq(schema.familyEvents.id, r.eventRef))
      .where(
        and(
          eq(r.status, 'scheduled'),
          lte(r.fireAt, cutoff),
          or(isNull(r.composeNextTryAt), lte(r.composeNextTryAt, now)),
          laneEnabled('parent_calendar_mirror')
            ? undefined
            : isNull(schema.familyEvents.googleEventId),
        ),
      )
      .limit(LOOP_DUE_SCAN_LIMIT);
    return rows.length;
  },
  async hasOutcomeSince(database, cutoff, now) {
    const r = schema.eventReminders;
    const rows = await database
      .select({ id: r.id })
      .from(r)
      .where(
        and(
          inArray(r.status, ['scheduled', 'sent', 'suppressed']),
          gte(r.fireAt, new Date(cutoff.getTime() - OUTCOME_LOOKBACK_MS)),
          lte(r.fireAt, now),
          or(
            and(
              ne(r.status, 'scheduled'),
              gt(r.updatedAt, cutoff),
              or(
                isNull(r.suppressReason),
                notInArray(r.suppressReason, REMINDER_REASONS_FROM_OUTSIDE),
              ),
            ),
            and(eq(r.status, 'scheduled'), gt(r.composeNextTryAt, cutoff)),
          ),
        ),
      )
      .limit(1);
    return rows.length > 0;
  },
};

/**
 * Whether any family holds one of these audit rows after `cutoff`. audit_log has no index
 * on time alone, so it is one probe of audit_log_family_time_idx per family. The OFFSET
 * keeps the planner from turning the probes into a scan of the whole log.
 */
async function anyFamilyAudit(database: Database, cutoff: Date, match: SQL): Promise<boolean> {
  const a = schema.auditLog;
  const rows = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(
      sql`exists (select 1 from ${a} where ${a.familyId} = ${schema.families.id} and ${gt(a.occurredAt, cutoff)} and ${match} offset 0)`,
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Due: a candidate queued by then, or a hold whose clock ran out by then. A hold the
 * decider left open has no clock and is offered again on the next local day, so it is due
 * a day after it was decided. An open hold the code made after `send_now` reopens only on
 * news, so it is never due. A row whose own lane is off is left alone by the review.
 * Outcome: the audit row of a decision, a hold or a named skip. Only the review's own
 * carry a mode; the city-registration sweep writes the same verb without one.
 * Index: proactive_candidates_open_idx (the open rows only).
 */
const proactiveReview: LoopMonitor = {
  name: 'proactive_review',
  cron: 'proactive-review',
  enabled: () => proactiveCadence() !== 'off',
  async countDue(database, cutoff) {
    const c = schema.proactiveCandidates;
    const rows = await database
      .select({ kind: c.kind, templateKey: c.templateKey, n: count() })
      .from(c)
      .where(
        and(
          sql`${c.status} IN ('queued', 'held')`,
          or(
            and(eq(c.status, 'queued'), lte(c.createdAt, cutoff)),
            and(eq(c.status, 'held'), lte(c.holdUntil, cutoff)),
            and(
              eq(c.status, 'held'),
              isNull(c.holdUntil),
              lte(c.decidedAt, new Date(cutoff.getTime() - DAY_MS)),
              or(isNull(c.decision), ne(c.decision, 'send_now')),
            ),
          ),
        ),
      )
      .groupBy(c.kind, c.templateKey)
      .limit(LOOP_DUE_SCAN_LIMIT);
    if (rows.length === 0) return 0;
    const { laneSwitchedOff } = await import('~/lib/channel/proactive/review');
    return rows
      .filter((row) => !laneSwitchedOff(row.kind, row.templateKey))
      .reduce((sum, row) => sum + row.n, 0);
  },
  hasOutcomeSince(database, cutoff) {
    const a = schema.auditLog;
    return anyFamilyAudit(
      database,
      cutoff,
      sql`${inArray(a.actionTaken, [
        'proactive_cadence_decision',
        'proactive_cadence_held',
        'proactive_cadence_skipped',
      ])} and ${a.after} ->> 'mode' is not null`,
    );
  },
};

/**
 * Due: a live watch past its next poll that nobody has read since. A healthy read leaves
 * `next_poll_at` alone, so the read stamp is what says how long it has waited. A watch
 * waiting for its text's delivery receipt is not read, and neither is one of a family that
 * is dark or one on an outside page while that flag is off.
 * Outcome: a read stamped on any live watch, or a release that a read or the send ended.
 * A parent's own ask to stop, and an expiry (which runs with the loop off), do not count.
 * Index: watched_spots_due_idx (the live rows only).
 */
const watchedSpots: LoopMonitor = {
  name: 'watched_spots',
  cron: 'watched-spots',
  enabled: watchedSpotsEnabled,
  async countDue(database, cutoff) {
    const w = schema.watchedSpots;
    const rows = await database
      .select({ familyId: w.familyId, n: count() })
      .from(w)
      .where(
        and(
          isNull(w.releasedAt),
          isNull(w.notifiedMessageId),
          lte(w.nextPollAt, cutoff),
          or(lte(w.lastPolledAt, cutoff), and(isNull(w.lastPolledAt), lte(w.createdAt, cutoff))),
          anyPageSpotWatchEnabled() ? undefined : isNull(w.sessionAnchor),
        ),
      )
      .groupBy(w.familyId)
      .limit(LOOP_DUE_SCAN_LIMIT);
    return rows.filter((row) => f14EnabledFor(row.familyId)).reduce((sum, row) => sum + row.n, 0);
  },
  async hasOutcomeSince(database, cutoff) {
    const w = schema.watchedSpots;
    const read = await database
      .select({ id: w.id })
      .from(w)
      .where(and(isNull(w.releasedAt), gt(w.lastPolledAt, cutoff)))
      .limit(1);
    if (read.length > 0) return true;
    const a = schema.auditLog;
    return anyFamilyAudit(
      database,
      cutoff,
      sql`${eq(a.actionTaken, 'watched_spot_released')} and ${a.after} ->> 'via' is null and ${a.after} ->> 'reason' <> 'expired'`,
    );
  },
};

/**
 * Due: armed, or claimed and never closed. Past its late limit the tick drops it by name,
 * so one still open after the window was never settled. A claim is not an outcome: a tick
 * that fails on every row claims them all every ten minutes and reaches nobody.
 * Outcome: closed sent, dropped or failed. `cancelled` is a person's, never the tick's.
 * Index: group_reminders_due_idx (status, deliver_at).
 */
const groupReminders: LoopMonitor = {
  name: 'group_reminders',
  cron: 'drain',
  enabled: groupRemindersLive,
  async countDue(database, cutoff) {
    const g = schema.groupReminders;
    const rows = await database
      .select({ id: g.id })
      .from(g)
      .where(
        and(inArray(g.status, ['scheduled', 'sending', 'in_flight']), lte(g.deliverAt, cutoff)),
      )
      .limit(LOOP_DUE_SCAN_LIMIT);
    return rows.length;
  },
  async hasOutcomeSince(database, cutoff, now) {
    const g = schema.groupReminders;
    const rows = await database
      .select({ id: g.id })
      .from(g)
      .where(
        and(
          inArray(g.status, ['sent', 'dropped', 'failed']),
          gte(g.deliverAt, new Date(cutoff.getTime() - OUTCOME_LOOKBACK_MS)),
          lte(g.deliverAt, now),
          gt(g.closedAt, cutoff),
        ),
      )
      .limit(1);
    return rows.length > 0;
  },
};

const LOOPS: readonly LoopMonitor[] = [reminders, proactiveReview, watchedSpots, groupReminders];

export type LoopOutcome =
  | { outcome: 'flag_off' | 'cron_dark' | 'nothing_due' | 'read_failed' }
  | { outcome: 'working'; due: number }
  | { outcome: 'silent'; due: number; page: OpsPagerOutcome };

export type LoopLivenessOutcome =
  | { skipped: 'flag_off' | 'read_failed' }
  | Record<LoopName, LoopOutcome>;

export interface LoopLivenessDeps {
  page(page: OpsPage): Promise<OpsPagerOutcome>;
}

export function loopLivenessAlertEnabled(): boolean {
  return isEnabled('loop-liveness-alert');
}

function logReadFailed(loop: LoopName | 'heartbeats', err: unknown): void {
  console.error(
    { loop, err: err instanceof Error ? err.name : 'unknown' },
    'loop liveness: read failed, loop not judged',
  );
}

async function checkLoop(
  database: Database,
  loop: LoopMonitor,
  liveCrons: ReadonlySet<string>,
  deps: LoopLivenessDeps,
  now: Date,
): Promise<LoopOutcome> {
  if (!loop.enabled()) return { outcome: 'flag_off' };
  if (!liveCrons.has(loop.cron)) return { outcome: 'cron_dark' };
  const cutoff = new Date(now.getTime() - LOOP_SILENCE_MS);
  let due: number;
  let worked: boolean;
  try {
    due = await loop.countDue(database, cutoff, now);
    if (due === 0) return { outcome: 'nothing_due' };
    worked = await loop.hasOutcomeSince(database, cutoff, now);
  } catch (err) {
    logReadFailed(loop.name, err);
    return { outcome: 'read_failed' };
  }
  if (worked) return { outcome: 'working', due };
  const page = await deps.page({ site: 'loop_silent', facts: { loop: loop.name }, count: due });
  return { outcome: 'silent', due, page };
}

/** One tick. Never throws on a read: it is the last step of a cron whose other steps
 * matter more, and an unread loop is named rather than called silent. */
export async function checkLoopLiveness(
  database: Database,
  deps: LoopLivenessDeps,
  now: Date,
): Promise<LoopLivenessOutcome> {
  if (!loopLivenessAlertEnabled()) return { skipped: 'flag_off' };
  let liveCrons: Set<string>;
  try {
    const heartbeats = await database.select().from(schema.cronHeartbeats);
    const { crons } = assessCronHealth(vercelConfig.crons, heartbeats, now);
    liveCrons = new Set(crons.filter((cron) => cron.status === 'ok').map((cron) => cron.name));
  } catch (err) {
    logReadFailed('heartbeats', err);
    return { skipped: 'read_failed' };
  }
  const outcomes = {} as Record<LoopName, LoopOutcome>;
  for (const loop of LOOPS) {
    outcomes[loop.name] = await checkLoop(database, loop, liveCrons, deps, now);
  }
  return outcomes;
}
