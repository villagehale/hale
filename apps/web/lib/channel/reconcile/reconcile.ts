import type { CommitmentKind } from '~/lib/commitments/ledger';
import type { ClaimKind, StateClaim } from './claims';
import { dayTimeConflict } from './day-time';
import type { Span } from './sentences';

/**
 * VIL-293 · THE RECONCILIATION PRIMITIVE, half two — is the claim TRUE?
 *
 * THE INVARIANT, in one line: no sentence claiming a row leaves Hale unless the row
 * exists, is about to exist, or can be made to exist right here.
 *
 * THREE OUTCOMES, and the middle one is the whole idea. Before this, a lane could only
 * check ("is there a row?") and refuse. Checking alone is why the 2026-08-21 turn was
 * unfixable in the direction anyone wanted: the parent asked Hale to watch a
 * registration morning, Hale said yes, and the honest gate would have DELETED that
 * sentence — turning a promise into a shrug. The parent wanted the watch. So the third
 * outcome is to KEEP the promise by minting the row in the same flow as the send.
 *
 *   MATCHED — a row already backs it, or this very send is going to write one.
 *   MINTED  — no row yet, but the facts in view make one mechanically: a matched
 *             municipal window plus an armed ladder IS the watch, and the ledger row is
 *             the part that was missing.
 *   REFUSED — neither, and nothing here can invent it. Typed, counted, never silent.
 *
 * PURE. It takes a view and returns verdicts; it opens no connection and writes no row.
 * The mint is DESCRIBED here and PERFORMED by the caller after the transport accepts,
 * because a promise is minted against the outbound message that carried it (MEM-10) and
 * that row does not exist yet at the moment this function runs.
 */

/** What a lane could read about this family before it decided to send. */
export interface ReconcileView {
  /** Hale's open promises on the MEM-10 ledger, by kind. */
  openKinds: ReadonlySet<CommitmentKind>;
  /**
   * What THIS send is already going to write once the transport accepts — the coach's
   * `onPromise`/`onOffer` registrations. Separate from {@link openKinds} rather than
   * unioned into it because "the row exists" and "the row is one send away" are
   * different facts, and a log that cannot tell them apart cannot tell a working tool
   * call from a stale debt (rule #11).
   */
  pendingKinds: ReadonlySet<CommitmentKind>;
  /**
   * The registration ladder is already running for this family: a live
   * `registration_sequences` row. It is what makes the ladder's own legs true — they
   * say Hale is on the morning because Hale is.
   */
  registrationLaddered: boolean;
  /**
   * A hand-verified municipal window this family still has time to act on, with the
   * ladder armed for them. The fact a watch promise can be minted AGAINST: null means
   * either no window matched or the sweep is dark for this household, and in both cases
   * there is nothing to watch with.
   */
  mintableWindow: MintableWindow | null;
  /**
   * Live, undeleted placements on this family's calendar — titles only. What a
   * "that's booked" is checked against. Empty means nothing is on the calendar at all,
   * which makes every booking claim false by inspection.
   */
  scheduledTitles: readonly string[];
  /**
   * The same placements with their start times, when the caller loaded them.
   * A claim that shares a word with a title and names a different day or clock
   * is not that row. Absent, the title-only match above is the whole test.
   */
  scheduled?: readonly { title: string; startsAt: Date }[];
  /** The family's zone, for reading a start time against a weekday or a clock. */
  timeZone?: string;
  /** The family's language, for weekday names. English is always read as well. */
  locale?: string;
  /**
   * Google Calendar for this family. Absent leaves today's title match. When it
   * is not connected, a first-person "I added it to your calendar" is unbacked.
   */
  calendar?: 'connected' | 'not_connected';
  /**
   * The appointments the PARENT told Hale are booked — what they said, kept as a row
   * (VIL-294; health/reply.ts loadStatedBookings).
   *
   * A SECOND FIELD RATHER THAN MORE TITLES, because they are different facts and a
   * verdict that could not tell them apart would be lying about which. `scheduledTitles`
   * is Hale's own calendar: rows Hale wrote, with times, that Hale can move. This is a
   * parent's sentence: an appointment Hale has never seen, holds no time for, and cannot
   * change. Hale may confirm it back and may not act on it, and the `matchedBy` is what
   * lets a reader downstream know which of the two backed a sentence.
   *
   * Empty is the ordinary case. A 13+ child's appointment is never in here (rule #1),
   * which fails closed: the claim simply goes unbacked and the gate drops the sentence.
   */
  statedBookings: readonly string[];
}

export interface MintableWindow {
  /** `Halton Hills`, as a parent says it. */
  town: string;
  /** When THIS family can first register — the instant the promise comes due, because
   * past it "I'll text you before it opens" is no longer a thing that can happen. */
  opensForFamilyAt: Date;
}

/** A ledger row the send flow is being asked to write, described but not yet written. */
export interface RegistrationWatchMint {
  kind: Extract<CommitmentKind, 'registration_watch'>;
  /** The promise in one short, parent-safe sentence. A town and a cycle, no child's
   * name — the same rule the ladder's own summary keeps (rule #1). */
  summary: string;
  dueAt: Date;
}

/** WHY a claim could not be backed. A closed vocabulary, because this string is the
 * only account anything downstream gets of a sentence Hale was not allowed to send. */
export type RefusalReason =
  /** A promise about Hale's own behaviour. No table exists and none could. */
  | 'self_referential'
  /** A watch promise with no live ladder and no window to arm one against. */
  | 'no_registration_watch'
  /** A watch sentence from a family whose only watch is one course page, in words that
   * page cannot back — the ack said "when it opens up" and never said what opens. */
  | 'spot_watch_unshaped'
  /** "I'll come back with what I find" and the promise tool was never called. */
  | 'no_activity_promise'
  /** A booking claim with nothing on the calendar it could be about. */
  | 'no_scheduled_row'
  /** "I added it to your calendar" when no calendar is connected. */
  | 'no_calendar_write'
  /** "I'll send an invite" — the invite path is the only thing that may say that. */
  | 'no_coparent_invite'
  /** VIL-581 · "she's registered", "you got the spot", "it's paid" with no confirmed
   * signup, no recorded booking and no word from the parent that she got in. */
  | 'no_registration_record'
  /** VIL-581 · "I sent it" with no send an action made to someone else. */
  | 'no_send_record'
  /** VIL-581 · "they got it" with no send the provider said was delivered. */
  | 'no_delivery_record'
  /** VIL-581 · "I cancelled it", "it's off your calendar" with nothing removed. */
  | 'no_cancel_record';

export type ClaimResolution =
  | {
      claim: StateClaim;
      status: 'matched';
      matchedBy:
        | 'open_commitment'
        | 'pending_commitment'
        | 'live_sequence'
        | 'scheduled_row'
        | 'parent_stated'
        | 'signup_confirmation'
        | 'booking_row'
        | 'parent_reported'
        | 'send_receipt'
        | 'cancellation_row'
        | 'billing_fact';
    }
  | { claim: StateClaim; status: 'minted'; mint: RegistrationWatchMint }
  | { claim: StateClaim; status: 'refused'; reason: RefusalReason };

export interface ReconcileVerdict {
  resolutions: readonly ClaimResolution[];
  /** The subset that could not be backed. Empty means the body may go on the wire. */
  refused: readonly Extract<ClaimResolution, { status: 'refused' }>[];
  /** The rows the caller must write once the send lands. */
  mints: readonly RegistrationWatchMint[];
}

/** The one sentence a model is told about each refusal, in the second person it will
 * act on. Named per reason rather than assembled from the claim, so a re-ask says what
 * is WRONG rather than quoting the sentence back and inviting a paraphrase of it. */
const VIOLATION: Record<RefusalReason, string> = {
  self_referential:
    'The message promises to change how Hale itself behaves. Nothing in the system can record or keep that promise, so it would be false the moment it was sent. Answer the question and say nothing about your own messages.',
  no_registration_watch:
    'The message says Hale is watching a registration, will text before one opens, or will text later about a registration date it does not have. No registration window is being watched for this family, and no ladder is running. Either say what the published date is, or say you do not have it and do not promise to text them later, and say nothing about watching.',
  spot_watch_unshaped:
    'The message says Hale is watching and will text when it opens, and what Hale is actually watching is ONE class page for one place in it — not a registration window and not a season. Say you are watching ONE class page for a spot, a seat, a space or the waitlist — not a registration morning.',
  no_activity_promise:
    'The message promises to come back with activities or finds, and no such promise was registered. Call promise_activity_followup so a sweep actually comes back, or hand over what you already have and stop.',
  no_scheduled_row:
    "The message says something is booked or on the calendar. Nothing on this family's calendar matches and the parent has not told you it is booked, so that is a claim about a row that does not exist. Say what would need to happen instead.",
  no_calendar_write:
    'The message says a class was added to the calendar. Nothing was written, because no calendar is connected. Say that in your own words. Do not say you added a class, and do not say a class is on the calendar.',
  no_coparent_invite:
    'The message says an invite was sent or will be sent. Only the co-parent invite path may say that, and only after the message has actually left. Do not say you will invite someone or that you already have.',
  no_registration_record:
    'The message says a child is registered, enrolled, has the spot, or that it is paid. No confirmed sign-up, no recorded booking and nothing the parent said backs that, so it would be false. Say what was actually done, or what still has to happen.',
  no_send_record:
    'The message says something was sent to someone. No send like that left Hale, so it would be false. Say what was actually done, such as a draft, or offer to do it.',
  no_delivery_record:
    'The message says someone got it or that it arrived. Nothing says it was delivered yet, so that would be false. Say only what is known: that it was sent, if it was.',
  no_cancel_record:
    'The message says something was cancelled or removed. Nothing like that was removed or called off, so it would be false. Say what was actually done, such as a change waiting for approval, or what still has to happen.',
};

/** What a `watched_spots` row is a row ABOUT: one place in one class. The words the
 * arming sentence uses for it, and the only ones an open spot watch may back. */
const SPOT_SHAPED = /\b(?:spot|seat|space|waitlist)s?\b/i;

/**
 * A town's cycle NAMED AS THE THING BEING WATCHED: a season's registration, the
 * registration morning, sign-ups opening, doors opening. The object, never the
 * vocabulary — "fall soccer", "summer camp" and "the Saturday morning swim" are one
 * class each, and "so you can register" is why the parent wants the text, not what Hale
 * is watching. Reading any season word or a bare "register" as the season refused every
 * one of those arming acks and steered the model off the watch it had just armed.
 */
const MUNICIPAL_OBJECT =
  /\b(?:(?:fall|winter|spring|summer)\s+(?:programs?\s+)?(?:registration|sign[-\s]?ups?)|registration\s+(?:morning|window|day|date|opens?|opening|goes?\s+live)|sign[-\s]?ups?\s+(?:open|opening|start|go\s+live)|watch(?:ing)?\s+(?:\w+\s+){0,2}?(?:registration|sign[-\s]?ups?)|(?:that|the|this)\s+morning|goes?\s+live|doors\s+open)\b/i;

/**
 * The sentence is about a TOWN'S CYCLE rather than one class, and no course page backs
 * one of those however it is worded.
 *
 * IT IS CHECKED BEFORE THE SPOT WORDS, because the spot words are borrowable: "I'm
 * watching Markham fall registration and I'll text you before a spot opens" carries the
 * whole municipal promise and one word from a class page, and matching it on that word
 * hands a season a 60-day row for one course. It is checked before the spot REFUSAL for
 * the same reason from the other side — the re-ask that asks for a spot word is exactly
 * the edit a model makes to a morning, and asking for it here would teach the bypass.
 */
function aboutTheSeason(sentence: string): boolean {
  return MUNICIPAL_OBJECT.test(sentence);
}

/** The watch row a matched window lets the send flow write. One per window, so a
 * reading that mints it twice still writes it once. */
export function registrationWatchMint(window: MintableWindow): RegistrationWatchMint {
  return {
    kind: 'registration_watch',
    summary: `${window.town} registration: a text before it opens.`,
    dueAt: window.opensForFamilyAt,
  };
}

function resolveOne(claim: StateClaim, view: ReconcileView): ClaimResolution {
  const kind: ClaimKind = claim.kind;
  if (kind === 'co_parent_invite') {
    return { claim, status: 'refused', reason: 'no_coparent_invite' };
  }
  if (kind === 'self_referential') {
    return { claim, status: 'refused', reason: 'self_referential' };
  }
  if (kind === 'registration_watch') {
    if (view.pendingKinds.has('registration_watch')) {
      return { claim, status: 'matched', matchedBy: 'pending_commitment' };
    }
    if (view.openKinds.has('registration_watch')) {
      return { claim, status: 'matched', matchedBy: 'open_commitment' };
    }
    // A WATCHED COURSE PAGE IS A WATCH (VIL-337), but only of the sentence it is
    // actually about. The reader may still name a class-page promise
    // `registration_watch`, so the town's whole season and one full class can arrive
    // here as the same kind — and a page in Markham says nothing about when Markham's
    // fall registration goes live. Matching on the kind alone would have handed a 60-day
    // spot row to the municipal-morning promise that started this primitive.
    const season = aboutTheSeason(claim.sentence);
    if (!season && SPOT_SHAPED.test(claim.sentence)) {
      if (view.pendingKinds.has('spot_watch')) {
        return { claim, status: 'matched', matchedBy: 'pending_commitment' };
      }
      if (view.openKinds.has('spot_watch')) {
        return { claim, status: 'matched', matchedBy: 'open_commitment' };
      }
    }
    if (view.registrationLaddered) {
      return { claim, status: 'matched', matchedBy: 'live_sequence' };
    }
    const window = view.mintableWindow;
    if (window) {
      return { claim, status: 'minted', mint: registrationWatchMint(window) };
    }
    // WHICH REFUSAL, and it decides what the model is told to do next. A family whose
    // only watch is a course page wrote a true sentence in the wrong words, and the
    // registration re-ask ("say nothing about watching") would steer it off the watch
    // this very turn armed. The narrowing above is kept — this is still a refusal — but
    // it asks for the missing word instead of the missing window. A SENTENCE ABOUT THE
    // SEASON gets the other one back: there is no word to add to a morning, so the only
    // honest re-ask is the one that sends the model off it.
    const watchingOneClass =
      !season && (view.pendingKinds.has('spot_watch') || view.openKinds.has('spot_watch'));
    return {
      claim,
      status: 'refused',
      reason: watchingOneClass ? 'spot_watch_unshaped' : 'no_registration_watch',
    };
  }
  if (kind === 'activity_followup') {
    if (view.pendingKinds.has('activity_followup')) {
      return { claim, status: 'matched', matchedBy: 'pending_commitment' };
    }
    if (view.openKinds.has('activity_followup')) {
      return { claim, status: 'matched', matchedBy: 'open_commitment' };
    }
    return { claim, status: 'refused', reason: 'no_activity_promise' };
  }
  if (kind === 'spot_watch') {
    if (view.pendingKinds.has('spot_watch')) {
      return { claim, status: 'matched', matchedBy: 'pending_commitment' };
    }
    if (view.openKinds.has('spot_watch')) {
      return { claim, status: 'matched', matchedBy: 'open_commitment' };
    }
    return { claim, status: 'refused', reason: 'no_registration_watch' };
  }
  if (kind === 'registration_done') {
    return { claim, status: 'refused', reason: 'no_registration_record' };
  }
  if (kind === 'send_done') {
    return { claim, status: 'refused', reason: 'no_send_record' };
  }
  if (kind === 'send_received') {
    return { claim, status: 'refused', reason: 'no_delivery_record' };
  }
  if (kind === 'cancelled') {
    return { claim, status: 'refused', reason: 'no_cancel_record' };
  }
  // A booking claim is matched on ITS OWN WORDS rather than on a kind, because the thing
  // it points at is a placement and placements have no kind — one content word shared
  // with a live title is the whole test. A family with nothing on the calendar therefore
  // fails it by inspection, which is the 2026-08-22 sentence.
  const shares = (candidate: string) => {
    const words = candidate.toLowerCase();
    return claim.words.some((word) => words.includes(word));
  };
  // "I've added it to your calendar" when Google was never connected. A Hale
  // placement row is not that write. The dentist ack that never says calendar
  // still matches its row below.
  if (
    claim.kind === 'scheduled_event' &&
    view.calendar === 'not_connected' &&
    /\bcalendar\b/i.test(claim.sentence) &&
    /\bI(?:'ve| have)?\s+(?:added|put|booked|scheduled)\b/.test(claim.sentence)
  ) {
    return { claim, status: 'refused', reason: 'no_calendar_write' };
  }
  // A shared word is not enough when the sentence names a different day or clock
  // than every row it could be. Saturday 3:30 is not the Thursday drop-in.
  if (
    claim.kind === 'scheduled_event' &&
    view.scheduled &&
    view.scheduled.length > 0 &&
    view.timeZone
  ) {
    const overlapping = view.scheduled.filter((row) => shares(row.title));
    if (overlapping.length > 0) {
      const fitting = overlapping.filter(
        (row) =>
          !dayTimeConflict(claim.sentence, row.startsAt, view.timeZone as string, view.locale),
      );
      if (fitting.length > 0) {
        return { claim, status: 'matched', matchedBy: 'scheduled_row' };
      }
      return { claim, status: 'refused', reason: 'no_scheduled_row' };
    }
  }
  // The calendar is asked FIRST, so a claim two things could back is attributed to the
  // stronger one — a row Hale wrote and can act on, rather than a sentence it was told.
  if (view.scheduledTitles.some(shares)) {
    return { claim, status: 'matched', matchedBy: 'scheduled_row' };
  }
  if (view.statedBookings.some(shares)) {
    return { claim, status: 'matched', matchedBy: 'parent_stated' };
  }
  return { claim, status: 'refused', reason: 'no_scheduled_row' };
}

export function reconcile(claims: readonly StateClaim[], view: ReconcileView): ReconcileVerdict {
  const resolutions = claims.map((claim) => resolveOne(claim, view));
  return {
    resolutions,
    refused: resolutions.filter(
      (resolution): resolution is Extract<ClaimResolution, { status: 'refused' }> =>
        resolution.status === 'refused',
    ),
    mints: resolutions.flatMap((resolution) =>
      resolution.status === 'minted' ? [resolution.mint] : [],
    ),
  };
}

/**
 * What to tell a model that has to write the message again — the #529 composer's shape,
 * reused rather than re-invented: a list of violations, deduplicated, in the order they
 * appeared. Empty when nothing was refused, which is the caller's signal to send.
 */
export function reconcileViolations(verdict: ReconcileVerdict): string[] {
  return violationsFor(verdict.refused.map((resolution) => resolution.reason));
}

/** The same re-ask text for refusal reasons from any reading (VIL-581: the reader's). */
export function violationsFor(reasons: readonly RefusalReason[]): string[] {
  return [...new Set(reasons.map((reason) => VIOLATION[reason]))];
}

/**
 * Where each refused sentence sits in the body — what a lane that has already re-asked,
 * and cannot refuse to reply at all, cuts out (`subtractSpans`).
 *
 * It is a SUBTRACTION and never a rewrite: the spans come from the extractor, so what
 * survives is verbatim what the model wrote minus the sentences nothing backs. The
 * verdict must be this body's: a sentence that is not in it is a caller bug and throws.
 */
export function refusedClaimSpans(body: string, verdict: ReconcileVerdict): Span[] {
  const spans: Span[] = [];
  let from = 0;
  let previous: string | null = null;
  for (const resolution of verdict.refused) {
    const sentence = resolution.claim.sentence;
    const start = body.indexOf(sentence, from);
    // A joined sentence can carry several refused claims (VIL-575), and every copy of it
    // carries the same ones, so the extras find no later copy: that sentence is cut already.
    if (start < 0 && sentence === previous) continue;
    if (start < 0) throw new RangeError('reconcile: a refused sentence is not in the body');
    spans.push({ start, end: start + sentence.length });
    from = start + sentence.length;
    previous = sentence;
  }
  return spans;
}
