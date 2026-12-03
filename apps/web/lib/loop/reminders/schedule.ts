import { dayKeyIn } from '~/lib/plan/spine';

/**
 * VIL-223 · D1 — the reminder engine's pure scheduling core. No DB, no LLM, no
 * `new Date()` of its own: `now` and the live event snapshot are passed in, so the
 * "don't-send matrix" (the trust test) is deterministic under an injected clock.
 *
 * The engine's whole point is everything it DOESN'T send. The classifier below is
 * that gate — given a scheduled reminder and the CURRENT live event, it decides
 * fire / cancel / stale / suppress, so a cancelled or moved event can never nag.
 * The engine materializes reminder rows for scheduling + audit, but the SEND is
 * always gated on a fresh classify against the live event — correctness holds even
 * if a recompute hook was missed.
 */

// The two default offsets (extensible — the column stores the ISO-8601 duration).
export type ReminderOffset = '-P1D' | '-PT1H';
export const REMINDER_OFFSETS: readonly ReminderOffset[] = ['-P1D', '-PT1H'];

/** How far ahead the hourly cron materializes reminder rows. A calendar mirror
 * uses the same window: an event Hale has not seen inside it has no reminder
 * yet, and the next sync's window list is what brings it in. */
export const REMINDER_HORIZON_MS = 8 * 24 * 60 * 60 * 1000;

export type ReminderStatus = 'scheduled' | 'sent' | 'suppressed' | 'cancelled' | 'stale';

/** T-1h is glanceable + time-sensitive (may cross quiet hours per the urgent toggle);
 * T-24h is the "evening before" heartbeat, a normal message that defers per A5. */
export function offsetUrgency(offset: ReminderOffset): 'normal' | 'time_sensitive' {
  return offset === '-PT1H' ? 'time_sensitive' : 'normal';
}

// The family-local evening slot the "evening before" (T-24h) reminder fires at. A
// fixed slot (not starts_at − 24h) is what lets every one of tomorrow's events share
// one fire_at and reach the model as one batch (it still splits the texts). Product-tunable; a pref can
// override later.
export const REMINDER_EVENING_MINUTE = 18 * 60; // 18:00 local
const HOUR_MS = 60 * 60 * 1000;

/**
 * Whether a reminder went out more than one hourly cron tick after its slot — held while
 * its lane was off, or caught up after a cron gap. Counting only: it decides nothing.
 */
export function isLateFire(fireAt: Date, now: Date): boolean {
  return now.getTime() - fireAt.getTime() > HOUR_MS;
}

/** The zone's UTC offset (ms) at `instant` — the machine's own zone cancels out of
 * the rendered-string difference. */
function tzOffsetMs(instant: Date, timeZone: string): number {
  const inZone = new Date(instant.toLocaleString('en-US', { timeZone }));
  const inUtc = new Date(instant.toLocaleString('en-US', { timeZone: 'UTC' }));
  return inUtc.getTime() - inZone.getTime();
}

/** The UTC instant of `dayKey` at `minuteOfDay` family-local. The offset is measured
 * at the target wall-time (not local midnight), so 18:00 lands correctly even on a
 * DST-transition day — the evening slot is well clear of the 02:00 gap. */
function zonedInstant(dayKey: string, minuteOfDay: number, timeZone: string): Date {
  const hh = String(Math.floor(minuteOfDay / 60)).padStart(2, '0');
  const mm = String(minuteOfDay % 60).padStart(2, '0');
  const guess = new Date(`${dayKey}T${hh}:${mm}:00Z`);
  return new Date(guess.getTime() + tzOffsetMs(guess, timeZone));
}

/** The calendar day before `dayKey` (YYYY-MM-DD), read at UTC (the key is bare). */
function previousDayKey(dayKey: string): string {
  const d = new Date(`${dayKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * When a reminder for an event starting at `startsAt` fires, family-local:
 * - T-1h: exactly one hour before the start instant (time-sensitive, precise).
 * - T-24h: the fixed evening slot (18:00 local) on the day BEFORE the event's local
 *   day — so all of a day's events share one fire_at and batch into one message.
 */
export function reminderFireAt(startsAt: Date, offset: ReminderOffset, timeZone: string): Date {
  if (offset === '-PT1H') return new Date(startsAt.getTime() - HOUR_MS);
  const eveBefore = previousDayKey(dayKeyIn(startsAt, timeZone));
  return zonedInstant(eveBefore, REMINDER_EVENING_MINUTE, timeZone);
}

export interface EventSnapshot {
  id: string;
  startsAt: Date;
  /** B3 soft-delete stamp — non-null means cancelled/UNDO-removed; never remind. */
  deletedAt: Date | null;
}

export interface ScheduledReminder {
  eventRef: string;
  offset: ReminderOffset;
  fireAt: Date;
}

export type SuppressReason =
  | 'started'
  /** Written by the retired grace window. Rows that already carry it keep it; nothing
   * writes it now. */
  | 'missed'
  | 'interacted'
  /**
   * The recipient may not see this event any more — a caregiver seat whose event turned
   * out to be a teenager's or health-flagged, or one whose membership is gone. Written by
   * the fire path rather than the converge, because scope is a question about the LIVE
   * row and a child has a birthday between the two (VIL-241 · M6). Not 'cancelled': the
   * event is perfectly real, it is the disclosure that is not allowed.
   */
  | 'out_of_scope'
  /** VIL-226. The parent said "that's mine" (untrack.ts). */
  | 'parent_untracked'
  /** VIL-226. Cancelled by the one-off backfill after an adult verdict. */
  | 'kid_relevance_backfill'
  /** The calendar mirror dropped this row's copy (not the kids', covered by a Hale row, or
   * gone from the calendar). Restoring that copy schedules these rows again. */
  | 'calendar_mirror_dropped'
  /** The parent's reminder text could not be written by the model (or no model client
   * is configured). Nothing is sent: there is no fallback copy. */
  | 'unwritten'
  /** VIL-586. The provider refused Hale's own request, or our code threw, while writing
   * it. The same request fails the same way every slot, so it is asked once. */
  | 'compose_rejected'
  /** VIL-562. Due inside the proactive quiet floor, which opens only after the event
   * starts, so it can never be sent in time. */
  | 'quiet_hours'
  /** VIL-625. Held for the writer COMPOSE_HOLD_MAX_ATTEMPTS times and it never answered. */
  | 'compose_retries_exhausted'
  /** VIL-661. Two kids overlap and nobody said who is driving. */
  | 'split_unassigned'
  /** VIL-661. This parent is not the driver for this kid. */
  | 'split_other_driver'
  /** VIL-586 · NOT a drop: the mark on a row left 'scheduled' because the writer could
   * not be reached. The drain asks again for a T-1h held this way, which the next hourly
   * slot would only find started. Sending or dropping the row overwrites it. */
  | typeof COMPOSE_HELD
  /** VIL-730 · NOT a drop: the mark on a row whose send job is queued and not yet settled.
   * The row stays 'scheduled' (it is not 'sent' until Linq accepts the text) and is not
   * offered again before its lease (`composeNextTryAt`) runs out. Only held-at-send.ts
   * settles it: 'sent' on an accepted ledger row, a retry hold or a drop otherwise. */
  | typeof SEND_PENDING
  /** VIL-730 · NOT a drop: the send was refused (a gate such as `unbacked_claim`, or Linq)
   * and the row is back to the run under the same bounded backoff as a compose hold
   * (nextComposeHold). The failure's own code is on the audit row. */
  | typeof SEND_FAILED_HELD
  /** VIL-730. The send was refused on every try (nextComposeHold); ops was paged. */
  | 'send_retries_exhausted'
  /** VIL-730. The dispatch found the parent's reminder category off at send time. */
  | 'send_suppressed_pref'
  /** VIL-730. The dispatch found no live SMS consent at send time. */
  | 'send_suppressed_consent'
  /**
   * VIL-937. This event starts when a registration the family already finished
   * opens. Not 'cancelled': the event is still there, and the reminder is the
   * part that no longer applies.
   */
  | 'already_registered';

export const COMPOSE_HELD = 'compose_unavailable';
export const SEND_PENDING = 'send_pending';
export const SEND_FAILED_HELD = 'send_failed';

/**
 * VIL-730 · how long a queued send may stay unsettled before the run may offer the row
 * again. Longer than the channel.send queue's whole retry arc, so a job still retrying is
 * never raced by a re-compose; the dead-letter consumer settles a job that gives up well
 * before this. If even that is lost, the re-offer meets the same dedupe key, so a text
 * that did leave is found, not sent twice.
 */
export const SEND_PENDING_LEASE_MS = 3 * 60 * 60_000;

/** The marks a row left 'scheduled' may carry. None of them is a reason it stopped. */
type HoldMark = typeof COMPOSE_HELD | typeof SEND_PENDING | typeof SEND_FAILED_HELD;

/** A reason a row stops: every SuppressReason but the hold marks, which only
 * `holdForCompose`, `markSendPending` (run.ts) and held-at-send.ts write. */
export type DropReason = Exclude<SuppressReason, HoldMark>;

/**
 * VIL-625 · how often a held row is put back to the writer. This bounds an internal
 * retry, not a send: whether and what a parent is told stays the model's call once it
 * answers. Four tries spaced 5, 10 then 20 minutes apart all land inside the hour a
 * T-1h has before its event, and stop the drain asking every minute.
 */
export const COMPOSE_HOLD_MAX_ATTEMPTS = 4;
export const COMPOSE_HOLD_FIRST_GAP_MS = 5 * 60_000;

export type ComposeHoldStep =
  | { action: 'hold'; attempts: number; nextTryAt: Date }
  | { action: 'exhausted' };

/** What a writer failure does to a row that had already been tried `attemptsSoFar` times. */
export function nextComposeHold(attemptsSoFar: number, now: Date): ComposeHoldStep {
  const attempts = attemptsSoFar + 1;
  if (attempts >= COMPOSE_HOLD_MAX_ATTEMPTS) return { action: 'exhausted' };
  const gapMs = COMPOSE_HOLD_FIRST_GAP_MS * 2 ** (attempts - 1);
  return { action: 'hold', attempts, nextTryAt: new Date(now.getTime() + gapMs) };
}

export type ReminderDecision =
  | { action: 'fire' }
  | { action: 'cancel' } // event erased or soft-deleted — the trust test
  | { action: 'stale' } // event moved — this row is for the old fire time
  | { action: 'suppress'; reason: DropReason }
  | { action: 'wait' }; // fire_at still in the future

export interface ClassifyOptions {
  /** The parent already engaged this event in-channel within the offset window (e.g.
   * rescheduled it an hour ago) — suppress the now-redundant reminder (rule #3). */
  recentInteraction?: boolean;
  /**
   * VIL-937. The event starts at an instant this family already registered for.
   * Checked before a move is re-anchored, so a shifted row cannot fire later.
   */
  alreadyRegistered?: boolean;
}

/**
 * The don't-send gate. Ordered so the strongest "never send" wins: a gone/cancelled
 * event beats everything; an event the family already registered for is suppressed
 * before a move can re-anchor it; a moved event is stale; an event that already
 * started is suppressed; a fresh in-channel interaction suppresses; a future fire
 * waits; otherwise fire. `event` is the CURRENT live row (null when it no longer
 * exists), re-read at send time — so this holds regardless of whether any recompute
 * hook ran.
 *
 * HOW LATE a due reminder is decides nothing. One held while its lane was off, or caught
 * up after a cron gap, is still useful while its event has not started, so it fires —
 * an evening-before one on the event's own day too: its lead is the event's date and its
 * model phrases the day from the event's local start and `now` (reminders/compose.ts).
 * Once the per-family send decider lands (#824) it owns that "still useful?" call, and
 * this rule becomes its input.
 */
export function classifyReminder(
  reminder: ScheduledReminder,
  event: EventSnapshot | null,
  now: Date,
  timeZone: string,
  opts: ClassifyOptions = {},
): ReminderDecision {
  if (event === null || event.deletedAt !== null) return { action: 'cancel' };
  if (opts.alreadyRegistered) return { action: 'suppress', reason: 'already_registered' };

  const expected = reminderFireAt(event.startsAt, reminder.offset, timeZone);
  if (expected.getTime() !== reminder.fireAt.getTime()) return { action: 'stale' };

  if (event.startsAt.getTime() <= now.getTime()) return { action: 'suppress', reason: 'started' };
  if (reminder.fireAt.getTime() > now.getTime()) return { action: 'wait' };
  if (opts.recentInteraction) return { action: 'suppress', reason: 'interacted' };
  return { action: 'fire' };
}

/**
 * The reminder rows a live event SHOULD have — one per offset, each with its computed
 * fire_at. The scheduler converges the materialized ledger to this set (upsert fire_at,
 * so a move re-anchors), and never materializes for a deleted event. Pure.
 */
export function expectedReminders(event: EventSnapshot, timeZone: string): ScheduledReminder[] {
  if (event.deletedAt !== null) return [];
  return REMINDER_OFFSETS.map((offset) => ({
    eventRef: event.id,
    offset,
    fireAt: reminderFireAt(event.startsAt, offset, timeZone),
  }));
}

export interface FiringReminder {
  eventRef: string;
  parentUserId: string;
  offset: ReminderOffset;
  fireAt: Date;
}

export interface ReminderBatch {
  parentUserId: string;
  offset: ReminderOffset;
  /** The family-local evening key the batch fires on (`YYYY-MM-DD`). */
  eveningKey: string;
  eventRefs: string[];
}

/**
 * Group same-evening T-24h reminders for one parent into one batch, so the model sees
 * the whole of tomorrow at once. The batch is one compose, not one text: the model
 * splits it into as many short texts as it judges right (reminder.md), and the
 * dispatch sends them in order. T-1h reminders are glanceable and never
 * batched — each fires on its own. Grouping key is (parent, offset, family-local
 * evening of fire_at); event order within a batch is the input order.
 */
export function batchReminders(
  firing: readonly FiringReminder[],
  timeZone: string,
): ReminderBatch[] {
  const batches = new Map<string, ReminderBatch>();
  for (const r of firing) {
    const eveningKey = dayKeyIn(r.fireAt, timeZone);
    // T-1h never merges: a unique key per event keeps each its own batch of one.
    const mergeKey =
      r.offset === '-P1D'
        ? `${r.parentUserId}|${r.offset}|${eveningKey}`
        : `${r.parentUserId}|${r.offset}|${eveningKey}|${r.eventRef}`;
    const existing = batches.get(mergeKey);
    if (existing) existing.eventRefs.push(r.eventRef);
    else
      batches.set(mergeKey, {
        parentUserId: r.parentUserId,
        offset: r.offset,
        eveningKey,
        eventRefs: [r.eventRef],
      });
  }
  return [...batches.values()];
}
