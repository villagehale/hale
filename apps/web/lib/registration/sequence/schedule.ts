import type { SpotPortal } from '~/lib/channel/spots/url';
import { addDaysToKey, dayKeyIn } from '~/lib/plan/spine';

/**
 * VIL-242 · M7 — the registration sequence's pure scheduling core. No DB, no LLM, no
 * `new Date()` of its own: `now` and a live state snapshot are passed in, so every
 * timing rule is deterministic under an injected clock.
 *
 * THE ONE PRIMITIVE: a leg is an INTERVAL, not an instant. D1's reminder engine fires
 * on an instant plus a fixed miss-grace, which is right for an event reminder — it has
 * a materialized ledger to converge and a batch to merge. This ladder has neither, and
 * an interval buys three properties a grace cannot:
 *
 *   1. SELF-HEALING. A dropped cron tick, or a family matched three days before the
 *      open rather than ten, still gets the heads-up: the interval has not closed.
 *   2. QUIET-HOURS DEFERRAL FOR FREE. A leg held at 04:00 is simply retried at the next
 *      tick and lands at 08:00. With a grace it would expire unsent, which for a
 *      waitlist guard means a family loses a spot because Hale was being polite.
 *   3. AN HONEST CEILING. `until` is where the message stops being TRUE. The go leg's
 *      is the open instant itself — "your link, it opens at 6:30" sent at 6:31 is a
 *      lie, and no grace period should be able to produce one.
 *
 * The intervals are contiguous and disjoint by construction (each leg's `until` IS the
 * next leg's `from`), so at most one leg is ever due and there is no priority order to
 * get wrong. Idempotency is NOT this file's job: the caller dedupes on
 * (family, window, leg) at the ledger, exactly as M4 does.
 *
 * VIL-338 · A LEG IS SPLIT OUT, NEVER APPENDED. The readiness checklist is carved from
 * the TAIL of the heads-up's interval rather than added beside it, because the property
 * above is the one that makes this scheduler safe: append a fifth interval over the
 * same hours and two legs are due at once, and the priority order this file exists not
 * to have comes back. The carve is invisible to the thirteen municipalities whose
 * portal Hale cannot read and to any household that has not approved — `dueLeg` returns
 * 'heads_up' throughout the old interval for both, so their dedupe key is already spent
 * and every tick in the tail stays `deduped`, exactly as it is today.
 *
 * VIL-338 · THE ANCHOR IS WHATEVER THE CALLER HANDS IN. `openAt` is the course page's
 * own clock (`course_opens_at`) once a course is bound and the M1 row's family-open
 * instant otherwise; every interval below is derived from that ONE instant, so a bind
 * that moves the morning moves the whole ladder with it.
 */

/**
 * Every leg, as a value rather than only a type — so a reader that has to ask "which
 * legs print X" (the readiness ask's open-question source) can enumerate them and be
 * broken by a new leg, instead of hand-listing two and silently missing the third.
 */
export const SEQUENCE_LEGS = [
  'heads_up',
  'readiness',
  'battle_plan',
  'go',
  'check_in',
  'waitlist_half',
  'waitlist_final',
] as const;

export type SequenceLeg = (typeof SEQUENCE_LEGS)[number];

/** How far ahead the heads-up leg opens. Matches M4's registration horizon: a date a
 * week out arrives while it still matters and does not need repeating. */
export const HEADS_UP_LEAD_DAYS = 7;

/** The family-local hour the heads-up may first land in. The same mid-morning slot
 * M4's nudge uses (NUDGE_SEND_HOUR_LOCAL) — Hale's unprompted messages should not
 * arrive at three different times of day depending on which surface produced them. */
export const HEADS_UP_MINUTE_LOCAL = 10 * 60;

/** How far ahead the readiness checklist opens. Three days is the shortest lead that
 * still leaves a weekend evening for the one job it asks for — making an account on a
 * municipal portal, which is a temporary password in an email inbox away — and it keeps
 * the ask off the same day as the battle plan, which has its own. */
export const READINESS_LEAD_DAYS = 3;

/** The family-local slot the readiness checklist may first land in. The same
 * mid-morning slot the heads-up uses, deliberately: they are the same KIND of message
 * (news a parent acts on this week), and Hale's unprompted texts should not arrive at
 * two different times of day depending on which rung of one ladder produced them. */
export const READINESS_MINUTE_LOCAL = HEADS_UP_MINUTE_LOCAL;

/** The family-local evening the battle plan may first land in. The evening before is
 * when a parent can actually act on it — bookmark the link, set an alarm, agree who
 * is on the laptop. D1 puts its evening-before reminder in the same slot. */
export const BATTLE_PLAN_MINUTE_LOCAL = 19 * 60;

/** How close to a published open the go leg fires. */
export const GO_LEAD_MINUTES = 15;

/**
 * Where a date-only go may first fire, as minutes since local midnight.
 *
 * Quiet hours end at 08:00 (`PROACTIVE_QUIET_HOURS.end`). A date with no printed
 * clock has no earlier minute that is both true and allowed, so the morning
 * reminder starts at that boundary and not fifteen minutes before the stored
 * midnight.
 */
export const DATE_ONLY_GO_MINUTE_LOCAL = 8 * 60;

/** How long after the open Hale asks how it went. Long enough that the queue has
 * cleared and the parent knows the answer; short enough to still be the same morning. */
export const CHECK_IN_LEAD_HOURS = 4;

/** How long the check-in question stays open — both for asking and for hearing an
 * answer. Past this the conversation has moved on and an unprompted "so did you get
 * in?" is Hale nagging about something the family has already lived through. */
export const CHECK_IN_REPLY_WINDOW_HOURS = 72;

/** How long before a waitlist offer expires the last guard fires. Two hours is enough
 * to answer an email and not so early that it is the same message as the half-life. */
export const WAITLIST_FINAL_LEAD_HOURS = 2;

export interface LegWindow {
  /** The first instant this leg may fire. */
  from: Date;
  /** The first instant it may NOT — where the message stops being true. */
  until: Date;
}

export type OpenLegWindows = Record<
  'heads_up' | 'readiness' | 'battle_plan' | 'go' | 'check_in',
  LegWindow
>;
export type WaitlistLegWindows = {
  /** Null when the response window is too short for two distinct guards. */
  waitlist_half: LegWindow | null;
  waitlist_final: LegWindow;
};

/** Whether the parent approved the shortlist Hale drafted for this window. Derived
 * LIVE from the actions row every tick (see run.ts) rather than mirrored onto the
 * sequence, so the approval spine stays the single source of truth for consent. */
export type SequenceOptIn = 'pending' | 'opted_in' | 'declined' | 'missing';

export type RegistrationOutcome = 'registered' | 'waitlisted' | 'missed';

export interface SequenceState {
  /** When THIS family can first register: the course page's own clock where a course is
   * bound (`course_opens_at`), and the M1 row's family-open instant otherwise. The
   * caller resolves that one instant; every interval is derived from it. */
  openAt: Date;
  timeZone: string;
  optIn: SequenceOptIn;
  outcome: RegistrationOutcome | null;
  /** When the parent TOLD us they were waitlisted — not when the municipality made
   * the offer, which Hale has no way to know. The clock is honest about its own
   * starting point, and the copy says so. */
  waitlistStartedAt: Date | null;
  /** The municipality's published response window (Toronto 36h, Markham 48h), or
   * null where none is published and no clock may be claimed. */
  waitlistResponseHours: number | null;
  /** The registry portal that registers for this window's municipality, or null for
   * the thirteen Hale has not learned to read. Required-but-nullable rather than
   * optional (rule #11): a checklist naming a portal Hale cannot read is a checklist
   * about nothing, and a caller that simply forgot to look one up would silently
   * withhold the leg from every household that should get it. */
  portal: SpotPortal | null;
}

/** The zone's UTC offset (ms) at `instant` — the machine's own zone cancels out of the
 * rendered-string difference. Mirrors D1's helper (lib/loop/reminders/schedule.ts):
 * a tiny pure calculation, duplicated rather than reached across domains for. */
function tzOffsetMs(instant: Date, timeZone: string): number {
  const inZone = new Date(instant.toLocaleString('en-US', { timeZone }));
  const inUtc = new Date(instant.toLocaleString('en-US', { timeZone: 'UTC' }));
  return inUtc.getTime() - inZone.getTime();
}

/** The UTC instant of `dayKey` at `minuteOfDay` family-local. The offset is measured at
 * the target WALL time rather than at local midnight, so a slot on a DST-transition day
 * lands on the correct side of the change — both of these slots are well clear of the
 * 02:00 gap itself. */
function zonedInstant(dayKey: string, minuteOfDay: number, timeZone: string): Date {
  const hh = String(Math.floor(minuteOfDay / 60)).padStart(2, '0');
  const mm = String(minuteOfDay % 60).padStart(2, '0');
  const guess = new Date(`${dayKey}T${hh}:${mm}:00Z`);
  return new Date(guess.getTime() + tzOffsetMs(guess, timeZone));
}

/**
 * The five pre- and post-open legs, as contiguous intervals in the family's own zone.
 *
 * The slots are anchored on the open's LOCAL DAY, never on `openAt` minus a fixed
 * number of milliseconds: seven days before a 6:30 a.m. open is 6:30 a.m., which is
 * inside quiet hours and would be held until the interval had almost run out — and one
 * day before is 6:30 a.m. too, which is nobody's idea of when to read a battle plan.
 */
export function openLegWindows(openAt: Date, timeZone: string): OpenLegWindows {
  const openDay = dayKeyIn(openAt, timeZone);
  const headsUpFrom = zonedInstant(
    addDaysToKey(openDay, -HEADS_UP_LEAD_DAYS),
    HEADS_UP_MINUTE_LOCAL,
    timeZone,
  );
  const readinessFrom = zonedInstant(
    addDaysToKey(openDay, -READINESS_LEAD_DAYS),
    READINESS_MINUTE_LOCAL,
    timeZone,
  );
  const battlePlanFrom = zonedInstant(
    addDaysToKey(openDay, -1),
    BATTLE_PLAN_MINUTE_LOCAL,
    timeZone,
  );
  // A published clock: the go is the fifteen minutes before it, and it ends at
  // the open, because "it opens at 6:30" sent at 6:31 is a lie.
  //
  // A date and no clock is stored as local midnight. Fifteen minutes before that
  // is 23:45 the night before — quiet hours, naming a minute nobody printed.
  // The go instead runs on the morning of that local day, from the end of quiet
  // hours until the check-in. The message names the day, so it stays true through
  // the morning, and a missed 08:00 tick still lands before Hale asks how it went.
  // The battle plan keeps its evening end (fifteen minutes before the stored
  // midnight). Stretching that urgent leg until 08:00 would text the plan at 3 a.m.
  const beforeStored = new Date(openAt.getTime() - GO_LEAD_MINUTES * 60_000);
  const published = openTimeIsPublished(openAt, timeZone);
  const morning = zonedInstant(openDay, DATE_ONLY_GO_MINUTE_LOCAL, timeZone);
  const goFrom = published ? beforeStored : morning;
  const checkInFrom = new Date(
    (published ? openAt : morning).getTime() + CHECK_IN_LEAD_HOURS * 3_600_000,
  );
  return {
    heads_up: { from: headsUpFrom, until: readinessFrom },
    readiness: { from: readinessFrom, until: battlePlanFrom },
    battle_plan: { from: battlePlanFrom, until: published ? goFrom : beforeStored },
    go: { from: goFrom, until: published ? openAt : checkInFrom },
    check_in: {
      from: checkInFrom,
      until: new Date(checkInFrom.getTime() + CHECK_IN_REPLY_WINDOW_HOURS * 3_600_000),
    },
  };
}

/**
 * Whether this anchor carries a MINUTE the source actually published (VIL-347).
 *
 * Where a municipality prints a date and no hour — Richmond Hill's whole calendar,
 * Oakville's rule-derived non-resident date, every preview — the row stores the start of
 * that local day, and the dataset's own rule says why: "start-of-day asserts no time the
 * town did not publish". Every leg but one is content with that, because every leg but
 * one names a DAY. The go leg is the single sentence in this ladder that is a claim
 * about a minute, and it fires fifteen minutes before the anchor with the quiet-hours
 * exemption in its pocket: on a start-of-day anchor that is a 23:45 text naming midnight.
 *
 * So the question is asked of the anchor's own value rather than of a list of towns, and
 * in the FAMILY's zone rather than UTC — the zone the start-of-day rule was applied in is
 * the only one that can recognise its own midnight. `openLegWindows` uses the same
 * answer: a published clock still goes fifteen minutes before the open, and a date with
 * no clock goes at the end of quiet hours on that morning, not at 23:45.
 */
export function openTimeIsPublished(openAt: Date, timeZone: string): boolean {
  return zonedInstant(dayKeyIn(openAt, timeZone), 0, timeZone).getTime() !== openAt.getTime();
}

/** When a waitlist offer reported at `startedAt` runs out, or null where the
 * municipality publishes no response window and Hale may not invent one. */
export function waitlistDeadline(startedAt: Date, responseHours: number | null): Date | null {
  if (responseHours === null) return null;
  return new Date(startedAt.getTime() + responseHours * 3_600_000);
}

/**
 * The two waitlist guards. The final one is anchored to the DEADLINE (two hours before
 * it) rather than to the start, because what matters is how long the family has left,
 * not how long they have had. The half-life guard is dropped where it would land after
 * the final one — a response window short enough for that is short enough for one
 * message.
 */
export function waitlistLegWindows(
  startedAt: Date,
  responseHours: number | null,
): WaitlistLegWindows | null {
  const deadline = waitlistDeadline(startedAt, responseHours);
  if (deadline === null) return null;
  const finalFrom = new Date(deadline.getTime() - WAITLIST_FINAL_LEAD_HOURS * 3_600_000);
  const halfFrom = new Date(startedAt.getTime() + (deadline.getTime() - startedAt.getTime()) / 2);
  return {
    waitlist_half:
      halfFrom.getTime() < finalFrom.getTime() ? { from: halfFrom, until: finalFrom } : null,
    waitlist_final: { from: finalFrom, until: deadline },
  };
}

/**
 * Whether this sequence has a portal Hale has learned to read.
 *
 * NULLISH rather than `!== null`, and only in this direction. `portal` is a required
 * member, so a caller that has not been taught to look one up is a compile error — but
 * between the type and the wiring there is a JavaScript gap, and the two ways to fall
 * into it are not symmetric. Reading an absent portal as "no portal" keeps today's
 * ladder, which is inert. Reading it as "portal" would send a leg that caller never
 * wired, to a household whose town Hale may not be able to read at all.
 */
function hasReadablePortal(state: SequenceState): boolean {
  return state.portal != null;
}

function inWindow(window: LegWindow, now: Date): boolean {
  return now.getTime() >= window.from.getTime() && now.getTime() < window.until.getTime();
}

function dueWaitlistLeg(state: SequenceState, now: Date): SequenceLeg | null {
  if (state.waitlistStartedAt === null) return null;
  const windows = waitlistLegWindows(state.waitlistStartedAt, state.waitlistResponseHours);
  if (!windows) return null;
  if (windows.waitlist_half && inWindow(windows.waitlist_half, now)) return 'waitlist_half';
  if (inWindow(windows.waitlist_final, now)) return 'waitlist_final';
  return null;
}

/**
 * The ONE leg due for this sequence right now, or nothing.
 *
 * Opt-in is a gate, not a filter, and it splits the ladder in a deliberate place. The
 * heads-up carries exactly the news M4's registration nudge would have carried, and the
 * sequence took that job over the moment it claimed the window — so withholding it from
 * a parent who has not yet opened their approvals queue would mean the claim SILENCED
 * the family rather than serving them. Everything after it presumes a yes: a battle
 * plan for a window nobody wants is noise, and the quiet-hours exemption those legs
 * carry is only defensible because the parent asked for them.
 */
export function dueLeg(state: SequenceState, now: Date): SequenceLeg | null {
  if (state.outcome === 'waitlisted') return dueWaitlistLeg(state, now);
  // Registered or missed: the window is finished and there is nothing left to say.
  if (state.outcome !== null) return null;
  if (state.optIn === 'declined' || state.optIn === 'missing') return null;

  const windows = openLegWindows(state.openAt, state.timeZone);
  for (const leg of ['heads_up', 'readiness', 'battle_plan', 'go', 'check_in'] as const) {
    if (!inWindow(windows[leg], now)) continue;
    if (leg === 'heads_up') return leg;
    // The checklist FALLS BACK to the heads-up rather than to nothing, which is what
    // keeps the split invisible: for a pending household and for a town with no
    // readable portal these hours are still the heads-up's, so its interval is
    // unchanged in effect and nobody loses a leg to a feature they cannot use.
    if (leg === 'readiness') {
      return state.optIn === 'opted_in' && hasReadablePortal(state) ? leg : 'heads_up';
    }
    return state.optIn === 'opted_in' ? leg : null;
  }
  return null;
}

/**
 * Whether a leg may cross the outbound gate's quiet hours.
 *
 * Only the two legs a parent explicitly signed up for, and only because they are
 * WORTHLESS late: a battle plan that waits until 08:00 arrives after a 06:30 open, and
 * a go leg that waits at all never fires. The check-in, the readiness checklist and
 * both waitlist guards have hours of slack, so they defer politely like everything
 * else — a checklist with a ~57-hour interval loses nothing by waiting for 08:00, and
 * spending the exemption on it would spend a privilege the parent granted for the two
 * messages that cannot survive a delay.
 */
export function legIsUrgent(leg: SequenceLeg): boolean {
  return leg === 'battle_plan' || leg === 'go';
}

/**
 * Whether an inbound message from this family should be read as an answer to the
 * check-in. Derived from the open instant rather than from a stored "we asked at…"
 * stamp: a parent who got in at 6:31 says so at 6:31, and a Hale that would not hear
 * that until it had asked its own question four hours later is not listening.
 */
export function awaitingOutcome(state: SequenceState, now: Date): boolean {
  if (state.outcome !== null || state.optIn !== 'opted_in') return false;
  const { check_in } = openLegWindows(state.openAt, state.timeZone);
  return now.getTime() >= state.openAt.getTime() && now.getTime() < check_in.until.getTime();
}
