import { createHash } from 'node:crypto';
import { type Database, householdFamilyEvent, schema } from '@hale/db';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { f14EnabledFor } from '~/lib/channel/f14';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { laneEnabled } from '~/lib/channel/lanes';
import {
  CONSUMED_SEND_STATUSES,
  COVERED_BY_COMBINED_NOTICE,
  SENT_STATUSES,
  acceptedStatus,
  dedupeActive,
} from '~/lib/channel/ledger';
import { familyOutboundTarget } from '~/lib/channel/linq/family-outbound';
import { postMailNoticeToHouseholdGroup } from '~/lib/channel/linq/group-experience';
import { resolveMessagingDoor } from '~/lib/channel/messaging-door';
import { withOptOut } from '~/lib/channel/opt-out';
import {
  type ProactiveSendRequest,
  type ProactiveSendVerdict,
  holdStatus,
  nextLocalMorning,
} from '~/lib/channel/outbound-gate';
import {
  failedSendPatch,
  readSendRefusal,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import {
  emailAlertOccasionReserved,
  releaseEmailAlertReservation,
  reserveEmailAlertOccasion,
} from '~/lib/channel/proactive/after-send';
import {
  ALERT_BURST_MIN,
  type AlertChangeKind,
  emailAlertChangeKind,
  eventToldInAlertGroup,
  recentAlertGroup,
  shapeKatAlert,
} from '~/lib/channel/proactive/alert-group';
import { proactiveCadence } from '~/lib/channel/proactive/flag';
import {
  type CadenceLane,
  handOffProactive,
  isQueuedForDecider,
} from '~/lib/channel/proactive/queue';
import { isPrintableGsm7Basic } from '~/lib/channel/sms-segments';
import type { threadProactiveMessage } from '~/lib/channel/thread';
import { emailAlertAnchorIndex } from '~/lib/crypto/blind-index';
import { deliverableNow, loadLoopPrefsView } from '~/lib/loop/prefs';
import type { SourceChange } from '~/lib/loop/reminders/change';
import { applyProviderChange } from '~/lib/loop/reminders/provider-change';
import { pageOps } from '~/lib/monitoring/failure-page';
import { attachPassportToEmailAlert } from '~/lib/passport/ingest';
import type {
  CorrelatedEventRef,
  ExtractedEvent,
  ExtractionKind,
  FamilyChildRef,
  InboxEnvelope,
  SentinelClassification,
} from '~/lib/sentinel';
import { falseBookingSignal } from '~/lib/sentinel/booking-guard';
import { namesTeenChild } from '~/lib/sentinel/teen-named';
import { signupVerifiedConfirmationEnabled } from '~/lib/signup/flag';
import { attachSignupConfirmationEmail } from '~/lib/signup/verified-confirmation';
import { bookedDetectionEnabledFor } from './booked';
import {
  BOOKING_CONFIDENCE_FLOOR,
  type BookingDraftResult,
  type ClosedBooking,
  bookingDraft,
  canonicalBookingTitle,
  closeCancelledBookings,
  familyHoldsLiveBooking,
  googleEventIdForFamilyEvent,
  recordActivityBooking,
  senderHost,
} from './booking';
import {
  type AppointmentFacts,
  type AppointmentRead,
  judgeKnownAppointment,
} from './email-alert-appointment';
import { emailAlertBodyEnabled } from './email-alert-body-flag';
import {
  EMAIL_ALERT_NOTICE_BODY_MAX_CHARS,
  type EmailAlertNotice,
  type EmailAlertNoticeFacts,
  emailAlertNoticeFacts,
  quietBeforeWriting,
} from './email-alert-notice';
import {
  type EmailAlertOfferDraft,
  recordEmailAlertOffer,
  withdrawEmailAlertOffer,
} from './email-alert-offer';
import { emailAlertOnceEnabled } from './email-alert-once-flag';
import { readOccasionClock, venueZone } from './email-alert-zone';
import { parentsOwnMail } from './gmail-labels';
import {
  type GoingCount,
  type GoingOutcome,
  goingCount,
  goingCountEnabled,
  goingOutcome,
  readSessionGoing,
} from './going';
import { readRecentNotices } from './recent-notices';
import {
  applyTeamScheduleChange,
  teamScheduleChangesActive,
  teamSchedulePortsFor,
} from './team-schedule';

/**
 * A parenting email in a connected Gmail becomes ONE text to the parent.
 *
 * The two halves this joins have both existed for a while and never met: the connector
 * sweep reads envelopes and enqueues them as drafts on a web page nobody opens, and the
 * E2 sentinel can tell a cancelled swim class from a newsletter but had no production
 * caller at all. This module is the join, and it is deliberately the only thing between
 * them — the classifier's verdict decides whether the email holds a dated change, the
 * notice writer (email-alert-notice.ts) decides from facts — and, when
 * EMAIL_ALERT_BODY_ENABLED, from a second Gmail fetch of that one message's body, fenced
 * as untrusted, used for that compose, then dropped — whether it is about THIS family's
 * children and clear, and writes every word if so, and the outbound chokepoint decides
 * whether Hale may speak right now. No sentence is assembled here.
 *
 * WHAT IT MAY NOT DO, and the reasons are not stylistic:
 *   - Barton's rule (2026-10-12): in the parent's 1:1 chat Hale may say what the email
 *     says; in a group chat only what is relevant to the group, and never a quote of a
 *     private email. This alert goes to the 1:1. The thread row keeps the email's ids and
 *     no sender words (VIL-619), and the coach's `read_email` reads the body of a message
 *     this thread named (coach/read-email-tool). A group turn gets neither. The snippet
 *     and the body never reach an audit row or a log (rule #1), and a 13+ child's email
 *     is marked private.
 *   - A 13+ child's mail is category-only. The pipeline has already genericized the title
 *     by the time this sees it, and the facts additionally drop the sender, subject, time
 *     and place, because a therapist's domain and a Thursday 4pm are the disclosure.
 *   - Nothing is sent that the writer did not write: an email that is not about the kids,
 *     is unclear, or could not be written ends as a named outcome with no text. A passport
 *     note is not composed and not joined onto the notice.
 *   - An email about an occasion already on the family's calendar is told only when it
 *     CHANGES it (a cancellation or a move). Anything else would be a second text about
 *     something the parent already has.
 *   - Every ending is a named outcome ({@link EmailAlertOutcome}) the cron summary counts
 *     (rule #11). A throw is the one ending this module cannot name for itself, so the
 *     sweep holds a boundary around the call and names it `alert_failed` — because the
 *     alternative, which this code shipped with, was Hale's own bug arriving as a broken
 *     Gmail CONNECTION: a lie about Google that stops the ingest too.
 */

/** The Gmail metadata one sweep observed for one message. `receivedAt` is Gmail's own
 * `internalDate`, and it is optional because the API's contract permits its absence —
 * the extraction anchors relative dates on it, so a message without one is not alerted
 * rather than anchored on a guess. */
export interface GmailAlertEnvelope {
  messageId: string;
  /** Gmail's thread id. Absent only if the metadata response omitted it → `no_thread_id`. */
  threadId?: string;
  /** Gmail's labels at the metadata read (`[]` when the read returned none). Absent means
   * no label read happened → `labels_unread` (fail closed). */
  labelIds?: readonly string[];
  subject: string;
  from: string;
  snippet: string;
  receivedAt?: string;
}

/**
 * Every way one envelope can end. A flat union rather than a discriminated object so the
 * cron summary can count it by name without a mapping step — an outcome that is awkward
 * to count is an outcome that stops being counted.
 *
 * `gate_refused:not_enrolled` is what the brief's "no SMS channel" really is: the live
 * `parent_channels` read lives inside the chokepoint, and a second enrolment check here
 * would be a copy of a rule that already has one home.
 *
 * `alert_failed` is what the sweep records for an envelope whose alert pass threw.
 * The per-envelope catch in this module names it `alert_pass`; a throw around the
 * whole pass is recorded the same way before the connector rethrows. It exists so
 * that a bug in Hale's own alert path has a name of its own instead of arriving as
 * a broken Google connection.
 */
export const EMAIL_ALERT_OUTCOMES = [
  'sent',
  'not_parenting',
  /** The extraction or the notice writer could not tell what the email was about.
   * `unclearStep` on the result names which of those two it was. */
  'unclear',
  /** The notice writer judged the email is not about this family's children. */
  'not_about_the_kids',
  /** The family already holds this occasion and the email does not change it. */
  'already_on_calendar',
  /** The notice writer failed or every draft was refused. There is no fallback. */
  'notice_unwritten',
  'already_sent',
  /** VIL-612 · live cadence queued the composed notice for the hourly decider. */
  'queued',
  'dark',
  'no_parent_user',
  'seeding_run',
  /** Historical mail recorded by the booked-detection backfill. No text was sent. */
  'backfill_suppressed',
  'no_received_at',
  'gate_refused:not_enrolled',
  'gate_refused:opt_out_unread',
  'gate_refused:no_watch_consent',
  'gate_refused:quiet_hours',
  'gate_refused:sends_paused',
  'classifier_failed',
  'no_send_target',
  'send_failed',
  'alert_failed',
  /** A claimed Linq group. Mailbox subjects, senders, and bodies stay off the
   * group and off SMS. Kid dates, when they exist, use the kid-event notice. */
  'group_privacy',
  /** EMAIL_ALERT_ENABLED is not `true`: the kid verdict is still written. No classifier
   * call, no text, no offer. */
  'lane_off',
  /** SENT label: the parent's own outgoing mail. No classifier call, no text. */
  'own_mail',
  /** DRAFT label: an unsent draft (each autosave is a new id). No classifier call. */
  'draft',
  /** No label read happened for this envelope. No classifier call, no alert. */
  'labels_unread',
  /** Live pass only: no thread to key the alert on. No classifier call, no alert. */
  'no_thread_id',
  /** Read in a later sweep than a NEWER email in this thread about the same instant, which
   * was already told: not texted, so the parent's last word stays the newest email's. Its
   * booking effects still happen, as for any email. */
  'stale_news',
  /** An earlier text for this occasion in this thread failed. Its claim stays held (the
   * ledger is at-most-once per key), so nothing is sent. */
  'occasion_send_failed',
  /** VIL-762 · this email is an appointment already told. Nothing sent. */
  'same_appointment',
  /** VIL-873 · the city's confirmation of a registration Hale already told. No second text. */
  'signup_already_told',
  /** VIL-762 · the appointment read could not be made. Nothing sent. */
  'appointment_unjudged',
  /** VIL-762 · a clash was found and the notice could not be written. Nothing sent. */
  'clash_unwritten',
  /** VIL-662 · a matched team schedule change was held for the parent's yes. */
  'schedule_change_asked',
  /** VIL-662 · autonomy applied the matched move or cancel. */
  'schedule_change_applied',
  /** VIL-662 · the model could not write the parent text. Nothing was sent. */
  'schedule_change_unwritten',
  /** VIL-662 · a matched change, but no claimed 1:1 chat to tell the driver. */
  'no_chat',
  /** A quiet-hours hold Hale still owes, and the gate still says quiet hours. No Gmail
   * read and no model call; the debt waits for the next sweep. */
  'hold_waiting',
  /** A quiet-hours hold older than {@link EMAIL_ALERT_HOLD_MAX_HOURS}. Closed unsent. */
  'hold_expired',
  /** A quiet-hours hold whose email is gone from the mailbox. Closed unsent. */
  'hold_gone',
  /** Gmail would not hand a held email back this sweep. The debt stays open. */
  'hold_reread_failed',
] as const;

export type EmailAlertOutcome = (typeof EMAIL_ALERT_OUTCOMES)[number];

/** How long Hale keeps owing an email alert quiet hours held. The writer is handed the
 * email's received time and judges a late alert itself; past this the hold is closed as
 * `hold_expired` rather than re-offered, so a debt cannot outlive the news it was about. */
export const EMAIL_ALERT_HOLD_MAX_HOURS = 24;

export type EmailAlertCounts = Record<EmailAlertOutcome, number>;

export function emptyEmailAlertCounts(): EmailAlertCounts {
  return Object.fromEntries(EMAIL_ALERT_OUTCOMES.map((o) => [o, 0])) as EmailAlertCounts;
}

/**
 * Every way one envelope can end as a BOOKING (rule #11) — a second, independent axis
 * beside the outcome above, because "the alert never got that far" and "the booking was
 * refused" are two facts about one envelope.
 *
 * `booked_dark` and not `dark`: `EmailAlertOutcome.dark` already means F14, and two
 * counters called `dark` in one cron summary is a number nobody can read.
 *
 * `record_failed` is a CAUGHT write failure — the text went out, the row did not. It is
 * NOT the same as an uncaught throw in the post-send stretch, which the sweep records as
 * `alert_failed` and which would skip the thread and the alert's own audit row, leaving a
 * parent's thread the coach reads a reply to with nothing above it.
 */
export const BOOKING_OUTCOMES = [
  'recorded',
  'already_recorded',
  // A later receipt for a class this family already holds refreshed that row. Not a
  // second booking: no second follow-up, and no second audit claim.
  'refreshed',
  'booked_dark',
  'not_a_booking',
  // The deterministic guard, named before a model call on the backfill pass. The live
  // path still folds these into `not_a_booking` after the classifier rewrites the kind.
  'waitlist',
  'registration_opens',
  'reminder_only',
  // The model's own flag, and the child's date of birth. Two counters, because which of
  // the two teen gates is actually holding the line is the thing worth being able to read.
  'teen_content',
  'teen_attributed',
  'no_first_session',
  'below_confidence',
  // The vendor named no class Hale can repeat. The text still went, in Hale's own words.
  'no_title',
  'record_failed',
] as const;

export type BookingOutcome = (typeof BOOKING_OUTCOMES)[number];

export type BookingCounts = Record<BookingOutcome, number>;

export function emptyBookingCounts(): BookingCounts {
  return Object.fromEntries(BOOKING_OUTCOMES.map((o) => [o, 0])) as BookingCounts;
}

/**
 * One envelope's two answers.
 *
 * `booking: null` for every envelope that never reached the booking decision — `dark`,
 * `already_sent`, `not_parenting`, the four holds, `no_send_target`, `send_failed`. NOT a
 * booking outcome meaning "n/a": a bucket that means two things is the counter rule #11
 * exists to prevent.
 */
export interface EmailAlertResult {
  alert: EmailAlertOutcome;
  booking: BookingOutcome | null;
  /**
   * What the WHO-ELSE-IS-GOING count did (lib/integrations/going.ts) — a third
   * independent axis, because "a text went", "a place was written down" and "a number
   * about other households was spoken" are three facts about one envelope.
   *
   * `null` for every envelope that never reached the going decision: booked dark, and
   * every booking refusal but the teen one, which keeps its own name here as well as on
   * the booking axis because how often a disclosure is withheld for a 13+ child is a rate
   * rule #1 wants readable in both flag states.
   */
  going: GoingOutcome | null;
  /**
   * Which step produced `unclear`. Null on every other outcome. An extraction
   * `kind: unclear` now reaches the writer; a remaining `unclear` alert is the
   * writer's `clear: false`, recorded as `notice_writer`.
   */
  unclearStep?: 'extraction' | 'notice_writer' | null;
  /**
   * Which pipeline step stopped this envelope when no alert went out. Null when
   * the alert was sent. Named so a kid email that produced no text can be traced
   * after the logs expire (rule #11).
   */
  stoppedStep?: EmailAlertStoppedStep | null;
}

/** The step that ended an envelope with no parent text. */
export const EMAIL_ALERT_STOPPED_STEPS = [
  'family_screen',
  'extraction',
  'notice_writer',
  'calendar',
  'appointment',
  'schedule',
  'outbound_gate',
  'send',
  'dedupe',
  'mailbox',
  'lane',
  'hold',
  'alert_pass',
] as const;

export type EmailAlertStoppedStep = (typeof EMAIL_ALERT_STOPPED_STEPS)[number];

export const EMAIL_ALERT_TEMPLATE_KEY = 'connector:email_alert';

/** Keyed on the CONNECTION and the provider's message id, so re-connecting a mailbox
 * that re-seeds the same messages mints new keys while a re-run of the same sweep does
 * not. The alert row carries it, and it is how a parent's "not mine" finds the message
 * the text was about (kid-relevance/untrack.ts). */
export function emailAlertDedupeKey(integrationId: string, messageId: string): string {
  return `email_alert:${integrationId}:${messageId}`;
}

/**
 * The claim on the NEWS rather than on the message: the CONNECTION, the THREAD and the
 * OCCASION ({@link emailAlertOccasion}), held in `email_alert_occasions`. A message id
 * changes with every reply and every reminder, so the per-message key alone told one
 * Saturday once per message.
 *
 * The occasion is hashed: it can carry a place the model read, and a key is a column that
 * is never redacted (rule #1).
 */
export function emailAlertOccasionKey(
  integrationId: string,
  threadId: string,
  occasion: string,
): string {
  return `email_alert_occasion:${integrationId}:${threadId}:${shortDigest(occasion)}`;
}

/** One instant (or, with none, the event or message) a claim was about, in this thread:
 * a keyed index, because an instant is guessable. */
function emailAlertAnchorKey(integrationId: string, threadId: string, anchor: string): string {
  return emailAlertAnchorIndex(`${integrationId}\u0000${threadId}\u0000${anchor}`);
}

function shortDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/**
 * WHAT THE EMAIL IS NEWS ABOUT, from the extraction's own output and ids: whether the
 * occasion is on, off or moved, and the instant(s) it sits at. A reminder, a
 * re-announcement or a receipt of the same instant is the same occasion; a cancellation
 * or a move of it is new news. No title: the model's name for one class drifts across
 * emails, and instants are what the extraction normalises.
 *
 * With no usable instant, the matched event joins two messages, and failing that the
 * message id keeps each email its own occasion (no cross-message dedupe for it).
 */
export function emailAlertOccasion(
  extraction: {
    kind: ExtractionKind;
    event: ExtractedEvent;
    matchedEventRef: CorrelatedEventRef | null;
  },
  messageId: string,
): string {
  return occasionOf(extraction, messageId).occasion;
}

/** The occasion, and what it is ABOUT: the instant(s) it sits at, or failing those the
 * matched event, or failing that the message. On, off and moved about one instant share
 * that instant, which is how a later email finds what this thread last said about it. */
function occasionOf(
  extraction: Parameters<typeof emailAlertOccasion>[0],
  messageId: string,
): { occasion: string; anchors: readonly string[] } {
  const { state, anchor, instants } = OCCASION[extraction.kind](extraction.event);
  if (anchor !== null) {
    const occasion = stated(state, anchor);
    return { occasion, anchors: instants.length > 0 ? instants : [occasion] };
  }
  if (extraction.matchedEventRef !== null) {
    const ref = `ref:${extraction.matchedEventRef.table}:${extraction.matchedEventRef.id}`;
    return { occasion: stated(state, ref), anchors: [ref] };
  }
  const own = `msg:${messageId}`;
  return { occasion: own, anchors: [own] };
}

function stated(state: 'on' | 'off' | 'moved', anchor: string): string {
  return `${state}|${anchor}`;
}

/** Per kind, whether the occasion is on, off or moved, the field(s) it sits at, and the
 * instants among them. `OFFERED_TIME` cannot be reused: it has no instant for a
 * cancellation. */
const OCCASION: Record<
  ExtractionKind,
  (event: ExtractedEvent) => {
    state: 'on' | 'off' | 'moved';
    anchor: string | null;
    instants: readonly string[];
  }
> = {
  new_event: (event) => ({ state: 'on', ...at(event.newTime) }),
  booking_confirmation: (event) => ({ state: 'on', ...at(event.newTime) }),
  reminder_only: (event) => ({ state: 'on', ...at(event.originalTime) }),
  cancellation: (event) => ({ state: 'off', ...at(event.originalTime) }),
  // A move back to an earlier time, or to another place at the same time, is a different
  // occasion from the announcement it moves.
  reschedule: (event) => {
    const from = instantIso(event.originalTime);
    const to = instantIso(event.newTime);
    const place = event.location?.trim().toLowerCase() ?? '';
    const instants = [from, to].filter((instant): instant is string => instant !== null);
    if (from === null && to === null && place === '') {
      return { state: 'moved', anchor: null, instants };
    }
    return { state: 'moved', anchor: `${from ?? ''}>${to ?? ''}@${place}`, instants };
  },
  // Never reaches the key: `unclear` returns before it.
  unclear: () => ({ state: 'on', anchor: null, instants: [] }),
};

function at(iso: string | null): { anchor: string | null; instants: readonly string[] } {
  const instant = instantIso(iso);
  return { anchor: instant, instants: instant === null ? [] : [instant] };
}

function instantIso(iso: string | null): string | null {
  return offsetInstant(iso)?.toISOString() ?? null;
}

type Told = 'already_sent' | 'occasion_send_failed' | 'stale_news';

/**
 * AN OCCASION IS A STATE CHANGE, so whether this email is news is decided by what this
 * thread LAST told about the same instant(s): the same occasion is a repeat, anything else
 * (a cancellation after an announcement, the class back on after its cancellation) is
 * news. The claim key carries the claim it follows, so on, off, on, off are four keys and
 * two sweeps reading the same history still compute one. With nothing told about these
 * instants the key is the bare occasion key, which is also every claim written before the
 * anchors existed.
 *
 * "Last" is the order the EMAILS were received in. A sweep is read oldest first, so inside
 * one sweep that is also the order claims are written in; across sweeps it is not, and an
 * email older than what the thread last told is `stale_news`.
 */
async function occasionClaim(
  database: Database,
  integrationId: string,
  threadId: string,
  extraction: Parameters<typeof emailAlertOccasion>[0],
  messageId: string,
  receivedAt: Date,
  from: string,
): Promise<{ occasionKey: string; anchorKeys: string[]; told: Told | null }> {
  const { occasion, anchors } = occasionOf(extraction, messageId);
  const base = emailAlertOccasionKey(integrationId, threadId, occasion);
  const instantKeys = anchors.map((anchor) => emailAlertAnchorKey(integrationId, threadId, anchor));
  // Written with the claim, read only by `toldCancellationAfter`: every claim holding one of
  // these also holds the instant key it was built from, so the told check below is unchanged.
  const anchorKeys = [
    ...instantKeys,
    ...classAnchorKeys(
      integrationId,
      threadId,
      anchors,
      classIdentity(senderHost(from), sanitizedTitle(extraction.event.title)),
    ),
  ];
  if (proactiveCadence() === 'live' && (await emailAlertOccasionReserved(database, base))) {
    return { occasionKey: base, anchorKeys, told: 'already_sent' };
  }
  const last = await lastToldClaim(database, instantKeys);
  if (last !== undefined && isClaimOf(last.occasionKey, base)) {
    return { occasionKey: last.occasionKey, anchorKeys, told: 'already_sent' };
  }
  if (last?.receivedAt != null && receivedAt < last.receivedAt) {
    return { occasionKey: base, anchorKeys, told: 'stale_news' };
  }
  const occasionKey = last === undefined ? base : `${base}:${last.channelMessageId}`;
  return { occasionKey, anchorKeys, told: await occasionAlreadyTold(database, occasionKey) };
}

/** The class an email is about, by the folds the cancellation closer matches a booking on:
 * the sender's domain (empty when the email had no sender, which the closer matches too) and
 * the canonical title. `null` names no class, and a cancellation that names no class closes
 * nothing. */
function classIdentity(providerHost: string, title: string): string | null {
  const canonical = canonicalBookingTitle(title);
  if (canonical === '') return null;
  return `${providerHost}|${canonical}`;
}

/** One keyed anchor per instant, for this class only: two classes at one instant in one
 * thread share the instant's anchor and never these. */
function classAnchorKeys(
  integrationId: string,
  threadId: string,
  anchors: readonly string[],
  identity: string | null,
): string[] {
  if (identity === null) return [];
  return anchors.map((anchor) =>
    emailAlertAnchorKey(integrationId, threadId, `class:${identity}|${anchor}`),
  );
}

/** A claim key is the occasion's bare key, or that key followed by the claim it came after. */
function isClaimOf(occasionKey: string, base: string): boolean {
  return occasionKey === base || occasionKey.startsWith(`${base}:`);
}

/** The newest claim, by the emails' own received time, that TOLD the parent something
 * about any of these anchors. */
async function lastToldClaim(database: Database, anchorKeys: readonly string[]) {
  const [last] = await database
    .select({
      occasionKey: schema.emailAlertOccasions.occasionKey,
      channelMessageId: schema.emailAlertOccasions.channelMessageId,
      receivedAt: schema.emailAlertOccasions.receivedAt,
    })
    .from(schema.emailAlertOccasions)
    .innerJoin(
      schema.channelMessages,
      eq(schema.channelMessages.id, schema.emailAlertOccasions.channelMessageId),
    )
    .where(
      and(
        // One text param per key: a bare JS array is expanded into a row, not a text[].
        sql`${schema.emailAlertOccasions.anchorKeys} && ARRAY[${sql.join(
          anchorKeys.map((key) => sql`${key}`),
          sql`, `,
        )}]::text[]`,
        // What the parent HEARD: a failed send told nobody, so it is not the thread's last
        // word. Read again, it is still found by its own key below and named.
        inArray(schema.channelMessages.status, [...SENT_STATUSES]),
      ),
    )
    // Every claim with anchors carries received_at: both arrived in migration 0200.
    .orderBy(
      desc(schema.emailAlertOccasions.receivedAt),
      desc(schema.emailAlertOccasions.createdAt),
    )
    .limit(1);
  return last;
}

/**
 * A BOOKING IS OPEN ONLY IF THE THREAD'S LAST WORD ABOUT ITS CLASS AT ITS INSTANT IS NOT A
 * NEWER CANCELLATION. The receipt is history when, in its own thread, the newest thing the
 * parent was told about the same class at the same instant is "it's off" and that email is
 * newer than the receipt: the booking it records or refreshes is closed at the
 * cancellation's received time. A newer "back on" told after the cancellation is the last
 * word instead, and leaves it open. Another class at the same instant is not this one.
 *
 * Returns that cancellation's received time, or `null` when the last word is not one.
 * Anchors are per thread, so a cancellation in another thread is the closer's to apply.
 */
async function toldCancellationAfter(
  database: Database,
  input: {
    integrationId: string;
    threadId: string;
    extraction: Parameters<typeof emailAlertOccasion>[0];
    messageId: string;
    receivedAt: Date;
    /** The booking draft's own sender domain and title: the folds the claim was keyed on. */
    providerHost: string;
    title: string;
  },
): Promise<Date | null> {
  const { integrationId, threadId } = input;
  const { anchors } = occasionOf(input.extraction, input.messageId);
  const keys = classAnchorKeys(
    integrationId,
    threadId,
    anchors,
    classIdentity(input.providerHost, input.title),
  );
  if (keys.length === 0) return null;
  const last = await lastToldClaim(database, keys);
  if (last?.receivedAt == null || last.receivedAt <= input.receivedAt) return null;
  const cancelled = anchors.some((anchor) =>
    isClaimOf(
      last.occasionKey,
      emailAlertOccasionKey(integrationId, threadId, stated('off', anchor)),
    ),
  );
  return cancelled ? last.receivedAt : null;
}

/**
 * Who has already been told this occasion in this thread, by the alert row its claim
 * points at: a send that went (or is going) is `already_sent`; a send that failed is its
 * own name, because "never told" is not "told" (rule #11). The claim is not freed either way.
 */
async function occasionAlreadyTold(database: Database, occasionKey: string): Promise<Told | null> {
  const [row] = await database
    .select({ status: schema.channelMessages.status })
    .from(schema.emailAlertOccasions)
    .innerJoin(
      schema.channelMessages,
      eq(schema.channelMessages.id, schema.emailAlertOccasions.channelMessageId),
    )
    .where(
      and(
        eq(schema.emailAlertOccasions.occasionKey, occasionKey),
        inArray(schema.channelMessages.status, [...CONSUMED_SEND_STATUSES]),
      ),
    )
    .limit(1);
  if (row === undefined) return null;
  return toldBy(row.status);
}

function toldBy(status: string): Told {
  return (SENT_STATUSES as readonly string[]).includes(status)
    ? 'already_sent'
    : 'occasion_send_failed';
}

type EmailAlertDelivery =
  | { kind: 'single' }
  | { kind: 'lead'; body: string }
  | { kind: 'covered' }
  | { kind: 'already_told' }
  | { kind: 'hold' };

interface StagedEmailAlert {
  text: string;
  googleEventId: string | null;
  change: AlertChangeKind | null;
  deliver: (mode: EmailAlertDelivery) => Promise<EmailAlertResult>;
  resolve: (result: EmailAlertResult) => void;
}

export interface EmailAlertPorts {
  /** The E2 sentinel, injected rather than called: the model call and its on-demand body
   * fetch belong to the wiring, and a Fake here lets the send mechanics be tested without
   * a stand-in for Claude standing in for the classifier's judgment (rule #8 — quality is
   * the eval suite's job, and the pipeline has its own tests over a scripted client). */
  classify(
    envelope: InboxEnvelope,
    familyTimezone: string,
    options?: { screenedFamily?: boolean },
  ): Promise<SentinelClassification>;
  /**
   * The one kid-item classifier, before the sentinel. `kid` continues. Anything else
   * is silence (`not_about_the_kids`). `held` retries next sweep (`classifier_failed`).
   * Unset keeps the sentinel as the only gate, which is the path with no model key.
   */
  screenFamily?(envelope: {
    subject: string;
    from: string;
    snippet: string;
    messageId: string;
  }): Promise<'kid' | 'adult' | 'unsure' | 'held'>;
  /** This family's children, the notice writer's context for "is this about them". */
  familyChildren(): Promise<readonly FamilyChildRef[]>;
  /** The parent's one proactive language (`readParentLanguage`): the notice is written in it. */
  parentLanguage(parentUserId: string, now: Date): Promise<string>;
  /** A second Gmail fetch of this message's body, held only for the notice compose
   * then dropped (VIL-619). Unset, or EMAIL_ALERT_BODY_ENABLED off, keeps the facts-only
   * writer. The classifier's own fetch is a different call and already gone. */
  readAlertBody?(messageId: string): Promise<string>;
  /** The notice writer: one model call that decides and writes, or sends nothing. Its
   * quality is the eval's job (rule #8); a port here, like `classify`. `body` is this
   * message's text for this compose only, or null when the flag is off. */
  writeNotice(
    facts: EmailAlertNoticeFacts,
    familyId: string,
    body?: string | null,
  ): Promise<EmailAlertNotice>;
  /**
   * VIL-762 · whether this email is an appointment already told, and whether it
   * clashes. Called only when EMAIL_ALERT_ONCE_ENABLED is exactly `true` and
   * there is a commitment to judge. Unset is a named miss.
   */
  judgeAppointment?(facts: AppointmentFacts, familyId: string): Promise<AppointmentRead>;
  gate(request: ProactiveSendRequest): Promise<ProactiveSendVerdict>;
  resolvePhone(database: Database, parentUserId: string): Promise<string | null>;
  transport: ChannelTransport;
  threadMessage: typeof threadProactiveMessage;
  /** The parent's wall clock — the zone every time in the message is rendered in. */
  timeZone(parentUserId: string): Promise<string>;
  /** A held message read from Gmail again, for its re-offer. `null` when it is gone. */
  rereadEnvelope(messageId: string): Promise<GmailAlertEnvelope | null>;
  /**
   * This sweep's occasion keys. The first email owns the key; a repeat is not
   * written. Unset, the database claim is the only one, which is a sweep that
   * finishes each email before the next starts.
   */
  sweepClaim?(occasionKey: string): boolean;
  /**
   * Set by the sweep while it collects texts that would otherwise each send.
   * The promise resolves once those texts are one message. Unset, this email
   * sends on its own.
   */
  foldSend?(staged: {
    text: string;
    googleEventId: string | null;
    change: AlertChangeKind | null;
    deliver: (mode: EmailAlertDelivery) => Promise<EmailAlertResult>;
  }): Promise<EmailAlertResult>;
}

export interface EmailAlertInput {
  familyId: string;
  parentUserId: string;
  integrationId: string;
  messageId: string;
  /** Gmail's thread id: with the occasion, what the claim is keyed on. `undefined` →
   * `no_thread_id`. */
  threadId: string | undefined;
  /** Gmail's labels at the metadata read. `undefined` (no label read) → `labels_unread`. */
  labelIds: readonly string[] | undefined;
  envelope: { subject: string; from: string; snippet: string; receivedAt: string };
  timeZone: string;
  now: Date;
}

export async function alertParentForEmail(
  database: Database,
  input: EmailAlertInput,
  ports: EmailAlertPorts,
): Promise<EmailAlertResult> {
  const { familyId, parentUserId, integrationId, messageId, now } = input;
  if (!f14EnabledFor(familyId)) return { alert: 'dark', booking: null, going: null };

  const dedupeKey = emailAlertDedupeKey(integrationId, messageId);
  // Read BEFORE the classifier, not only via the claim below: a re-fired sweep over a
  // mailbox it has already read must cost nothing, and the claim happens after two model
  // calls have already been paid for.
  if (await dedupeActive(dedupeKey, database))
    return { alert: 'already_sent', booking: null, going: null };
  if (await isQueuedForDecider(database, familyId, dedupeKey))
    return { alert: 'queued', booking: null, going: null };

  // Beside the classifier call, so no caller can hand it the parent's own mail.
  const side = mailboxSide(input.labelIds);
  if (side !== null) return { alert: side, booking: null, going: null };
  const threadId = input.threadId;
  if (threadId === undefined) return { alert: 'no_thread_id', booking: null, going: null };

  // The kid verdict is written even while the lane is off. The lane holds the parent
  // text (and everything after this that would compose one), not the judge.
  const scope = await readFamilyScope(familyId, { ...input.envelope, messageId }, ports);
  if (!laneEnabled('email_alert')) return { alert: 'lane_off', booking: null, going: null };
  if (scope === 'held')
    return { alert: 'classifier_failed', booking: null, going: null, stoppedStep: 'family_screen' };
  if (!familyScopeContinues(scope))
    return {
      alert: 'not_about_the_kids',
      booking: null,
      going: null,
      stoppedStep: 'family_screen',
    };

  let classification: SentinelClassification;
  try {
    classification = await ports.classify(
      {
        familyId,
        messageId,
        subject: input.envelope.subject,
        from: input.envelope.from,
        snippet: input.envelope.snippet,
        receivedAt: input.envelope.receivedAt,
      },
      input.timeZone,
      { screenedFamily: true },
    );
  } catch (err) {
    // The class only — a rejection from the body fetch or the model can carry subject
    // lines and addresses in its message (rule #1).
    console.error(
      { familyId, err: err instanceof Error ? err.constructor.name : 'unknown' },
      'email alert: the sentinel could not read this message - no text, and the key is unspent',
    );
    return { alert: 'classifier_failed', booking: null, going: null, stoppedStep: 'extraction' };
  }

  const extraction = classification.extraction;
  if (classification.status !== 'classified' || extraction === null) {
    return { alert: 'not_parenting', booking: null, going: null, stoppedStep: 'extraction' };
  }
  // The extraction could not name a schedule change. The kid screen already kept
  // this email, so the writer decides from the facts and the body. A product
  // order, a pass, or a reservation the reading step called unclear is not
  // silence by itself.
  const kind = extraction.kind;
  const quiet = quietBeforeWriting(extraction);
  if (kind === 'unclear') {
    console.info({ familyId, unclearStep: 'extraction' }, 'email alert: extraction unclear, writer decides');
  }

  // ONE read of the flag per envelope, threaded into every call below rather than read
  // again: the closer, the facts and the row they promise must be built from the same
  // answer.
  const booked = bookedDetectionEnabledFor(familyId);

  // VIL-474 · THE PROVIDER SAYS IT MOVED: record the change (field + old value) for the
  // reminder to bold and the parent to be told. NOTHING MOVES from email (#955 review):
  // moving is a follow-up gated on a model confirming the exact event, ambiguity meaning
  // no move, confidence, provider-owned events only, and an audit_log undo row. Above the
  // gate for the cancellation closer's reason: writing down a provider fact is not
  // speaking to anybody.
  const providerChange = await recordEmailProviderChange(database, {
    familyId,
    from: input.envelope.from,
    extraction,
    timeZone: input.timeZone,
    now,
  });
  if (
    providerChange &&
    extraction.matchedEventRef?.table === 'family_events' &&
    extraction.matchedEventRef.id
  ) {
    try {
      await postMailNoticeToHouseholdGroup(database, {
        familyId,
        eventId: extraction.matchedEventRef.id,
        change: providerChange,
        now,
      });
    } catch (err) {
      console.warn(
        { familyId, err: err instanceof Error ? err.name : 'unknown' },
        'email alert: household group mail notice was not posted',
      );
    }
  }

  // VIL-662 · a matched team schedule change updates the calendar (ask, or
  // autonomy) instead of only texting about the email. Unmatched mail falls
  // through to the notice below.
  if (teamScheduleChangesActive(familyId)) {
    const schedule = await applyTeamScheduleChange(
      database,
      {
        familyId,
        parentUserId,
        integrationId,
        messageId,
        timeZone: input.timeZone,
        now,
        classification,
        children: await ports.familyChildren(),
      },
      teamSchedulePortsFor(database, ports.transport, familyId, now),
    );
    if (schedule.handled) {
      return { alert: schedule.outcome, booking: null, going: null };
    }
  }

  // ALREADY ON THE CALENDAR AND UNCHANGED: a reminder, a re-announcement or a second
  // receipt for an occasion the family already holds is a duplicate of what they have.
  // Only a cancellation or a move is news about it. The booking row is still written, as
  // the backfill writes it, because the receipt is evidence whether or not a text goes.
  if (quiet === 'already_on_calendar') {
    return {
      alert: 'already_on_calendar',
      booking: await recordQuietBooking(database, {
        familyId,
        parentUserId,
        integrationId,
        threadId,
        messageId,
        envelope: input.envelope,
        extraction,
        booked,
        now,
      }),
      going: null,
    };
  }

  const receivedAt = new Date(input.envelope.receivedAt);
  // THE PROVIDER CANCELLED IT: close what it cancelled, unless a newer email recorded it.
  // Called only once a writer has said this occasion is about these children and clear:
  // below on this message, or earlier on the message that first told it.
  const closeIfCancelled = async () => {
    if (!booked || extraction.kind !== 'cancellation') return;
    await closeBookingsFor(database, {
      familyId,
      from: input.envelope.from,
      title: extraction.event.title,
      receivedAt,
      now,
    });
  };

  // ONE OCCASION IN ONE THREAD IS TOLD ONCE. Read here, after the provider-change and
  // quiet-booking writes (every message is evidence) and before the writer (a second text
  // is not). The key needs the extraction, so this costs the classifier call; a receipt
  // still refreshes its booking and a cancellation still closes, as on the first message.
  const { occasionKey, anchorKeys, told } = await occasionClaim(
    database,
    integrationId,
    threadId,
    extraction,
    messageId,
    receivedAt,
    input.envelope.from,
  );
  // OLDER THAN THE THREAD'S LAST WORD, read late: not texted, and its booking effects below
  // happen as for any email.
  const sweepDuplicate =
    told === null && ports.sweepClaim !== undefined && !ports.sweepClaim(occasionKey);
  if (told === 'stale_news') {
    console.info({ familyId }, 'email alert: older than what this thread last told');
  }
  if (sweepDuplicate) {
    console.info({ familyId }, 'email alert: this sweep already claimed the occasion');
  }
  if (told !== null || sweepDuplicate) {
    await closeIfCancelled();
    return {
      alert: told ?? 'already_sent',
      booking:
        extraction.kind === 'booking_confirmation'
          ? await recordQuietBooking(database, {
              familyId,
              parentUserId,
              integrationId,
              threadId,
              messageId,
              envelope: input.envelope,
              extraction,
              booked,
              now,
            })
          : null,
      going: null,
    };
  }

  // THE BOOKING DECISION and the count come first, because both are facts the writer is
  // handed, and the post-send write reuses the same draft: the row and the number the
  // parent is told cannot be read off two different keys.
  const draft = bookingDraftFor(extraction, input.envelope.from, booked, now);
  // VIL-873. The registration already wrote this booking and told the parent. The email
  // links to that row. A second text would say the same thing again.
  if (
    draft?.ok === true &&
    extraction.kind === 'booking_confirmation' &&
    signupVerifiedConfirmationEnabled()
  ) {
    const attached = await attachSignupConfirmationEmail(database, {
      familyId,
      integrationId,
      messageId,
      childId: extraction.event.childRef,
      draft: draft.draft,
      receivedAt,
    });
    if (attached === 'attached') {
      return { alert: 'signup_already_told', booking: 'refreshed', going: null };
    }
  }
  // Gated on `draft.ok`, which is gated on `booked`: a dark-booked family's sweep never
  // reads other families' bookings.
  const counted = await readGoingFor(database, familyId, draft);
  // VIL-619 · CODE DECIDES THE TEEN MARKER TOO. The model's attribution can miss a child; the
  // age gate over the subject and snippet cannot. Read once here, for the offer and the
  // thread row's private flag.
  const children = await ports.familyChildren();
  const teenAttributed =
    extraction.teenAttributed ||
    namesTeenChild([input.envelope.subject, input.envelope.snippet], children);
  // The one pure decision the offer row is written from. The writer is told whether it may
  // ask, and the refusals hold its question to this answer.
  const offer = emailAlertOfferDraft({
    kind,
    event: extraction.event,
    teenContent: extraction.teenContent,
    teenAttributed,
    matchedEventRef: extraction.matchedEventRef,
    booked,
    from: input.envelope.from,
    now,
    familyZone: input.timeZone,
    venueZone: venueZone({
      named: extraction.event.timeZone,
      address: extraction.event.address,
    }),
  });

  // VIL-762 · one visit is told once, across threads, and a real overlap is named.
  // The model decides both. Teen mail stays on the per-thread key: handing its
  // time and place to another read would be the disclosure the facts already drop.
  let clashes: EmailAlertNoticeFacts['clashes'] = undefined;
  // A cancellation frees the slot. Judging it against what it used to overlap
  // would warn that the child cannot attend both, after one of them is off.
  if (
    emailAlertOnceEnabled() &&
    !extraction.teenContent &&
    !teenAttributed &&
    extraction.kind !== 'cancellation'
  ) {
    const judged = await judgeKnownAppointment(
      database,
      {
        familyId,
        parentUserId,
        messageId,
        timeZone: input.timeZone,
        now,
        extraction,
        children,
      },
      ports.judgeAppointment,
    );
    if (judged.outcome === 'unjudged') {
      await pageOps(database, {
        site: 'email_alert_once_unsent',
        facts: { stage: 'judgment', reason: judged.reason },
      });
      return { alert: 'appointment_unjudged', booking: null, going: null };
    }
    if (judged.outcome === 'same') {
      await database.insert(schema.auditLog).values({
        familyId,
        actor: 'system',
        actionTaken: 'email_alert_same_appointment',
        audience: parentUserId,
        targetTable: 'families',
        targetId: familyId,
        after: { kind },
      });
      await closeIfCancelled();
      return {
        alert: 'same_appointment',
        booking:
          extraction.kind === 'booking_confirmation'
            ? await recordQuietBooking(database, {
                familyId,
                parentUserId,
                integrationId,
                threadId,
                messageId,
                envelope: input.envelope,
                extraction,
                booked,
                now,
              })
            : null,
        going: null,
      };
    }
    if (judged.outcome === 'clash') clashes = judged.clashes;
  }

  const facts = emailAlertNoticeFacts({
    from: input.envelope.from,
    subject: input.envelope.subject,
    // Dark-booked, a receipt is a new date like any other: the writer is not told about a
    // place Hale is not recording (`effectiveKind`).
    kind: kind === 'booking_confirmation' && !booked ? 'new_event' : kind,
    extraction,
    children,
    fromParentsOwnCalendar: fromParentsCalendar(input.envelope.from),
    offer:
      offer === null
        ? null
        : offer.kind === 'booking_confirmation'
          ? 'add_to_calendar'
          : 'add_to_week',
    otherHaleFamiliesGoing: counted?.shown ? counted.others : null,
    language: await ports.parentLanguage(parentUserId, now),
    recentNotices: await readRecentNotices(database, { familyId, parentUserId }),
    ...(clashes === undefined ? {} : { clashes }),
    durationMinutes: await matchedDurationMinutes(database, familyId, extraction.matchedEventRef),
    receivedAt,
    timeZone: input.timeZone,
    // The zone the clock was actually read in. A named zone that did not move the
    // instant is not a label on an unshifted time.
    ...(offer?.eventTimeZone ? { eventTimeZone: offer.eventTimeZone } : {}),
    now,
  });
  // ABOVE THE GATE: an email the writer will not text about leaves no hold receipt for a
  // text that was never going to exist.
  // VIL-433 · a second Gmail fetch, not the classifier's: that body is already gone.
  // Teen and private mail stay facts-only. Fetch failure is facts-only, not silence.
  // The string lives until writeNotice returns, then this frame drops it.
  let body: string | null = null;
  // An unclear reading has no schedule facts for the writer to stand on, so the
  // body is handed over even when EMAIL_ALERT_BODY_ENABLED is off. Teen mail
  // stays facts-only either way.
  if (
    (emailAlertBodyEnabled() || extraction.kind === 'unclear') &&
    ports.readAlertBody &&
    !extraction.teenContent &&
    !teenAttributed
  ) {
    try {
      const fetched = await ports.readAlertBody(messageId);
      if (fetched.trim() !== '') {
        body = fetched.slice(0, EMAIL_ALERT_NOTICE_BODY_MAX_CHARS);
      }
    } catch (err) {
      console.warn(
        { familyId, err: err instanceof Error ? err.constructor.name : 'unknown' },
        'email alert: body unread, writing from facts',
      );
    }
  }
  const notice = await ports.writeNotice(facts, familyId, body);
  if (!notice.send) {
    if (clashes !== undefined && clashes.length > 0 && notice.why === 'unwritten') {
      await pageOps(database, {
        site: 'email_alert_once_unsent',
        facts: { stage: 'clash_notice', reason: 'model_failed' },
      });
      console.info({ familyId }, 'email alert: clash unwritten, nothing sent');
      return { alert: 'clash_unwritten', booking: null, going: null };
    }
    if (notice.why === 'unwritten') {
      await pageOps(database, { site: 'email_alert_notice_unwritten', facts: {} });
    }
    console.info({ familyId, outcome: notice.why }, 'email alert: nothing sent');
    if (notice.why === 'unclear') return unclearAlert(familyId, 'notice_writer');
    return {
      alert: NOT_SENT[notice.why],
      booking: null,
      going: null,
      stoppedStep: 'notice_writer',
    };
  }

  // THE PROVIDER CANCELLED IT, so Hale stops holding it — but only once the writer has
  // said this email is about these children and clear. A cancellation the model calls
  // not about the kids (or cannot read) must not close a child's booking on a sender and
  // title key alone. It still runs ABOVE THE GATE: a hold returns before every post-send
  // line, and the Gmail cursor advanced past this message the moment the sweep read it,
  // so a closer placed after the send would leave a 23:40 cancellation permanently
  // unread. Closing a booking is not speaking to anybody, so the chokepoint has no say.
  await closeIfCancelled();

  const verdict = await ports.gate({ familyId, parentUserId, kind: 'email_alert', now });
  if (!verdict.allowed) {
    // A RECEIPT, not a claim: the lasting record that Hale read a parenting email at
    // 23:40 and chose to stay quiet. A quiet-hours hold is also a DEBT: the Gmail cursor
    // advanced past this message the moment the sweep read it, so without the
    // `email_alert_holds` row below nothing would offer it again. A consent hold is an
    // answer, not a wait, and writes no debt.
    //
    // The key stays NULL: the unique index is total over non-null dedupe keys, so a
    // suppression carrying it would block the send it is a record of NOT making.
    // The channel is the parent's door: no transport ran, so the row names the pipe the
    // text would have left on, never a hard-coded SMS.
    const door = await resolveMessagingDoor(database, parentUserId);
    const [receipt] = await database
      .insert(schema.channelMessages)
      .values({
        familyId,
        parentUserId,
        channel: door.channel,
        direction: 'out',
        category: 'email_alert',
        templateKey: EMAIL_ALERT_TEMPLATE_KEY,
        dedupeKey: null,
        status: holdStatus(verdict.reason),
      })
      .returning({ id: schema.channelMessages.id });
    if ((verdict.reason === 'quiet_hours' || verdict.reason === 'sends_paused') && receipt) {
      // A re-offer that quiet hours caught again keeps the open debt it came from.
      await database.transaction(async (tx) => {
        const [hold] = await tx
          .insert(schema.emailAlertHolds)
          .values({ channelMessageId: receipt.id, integrationId, messageId, heldAt: now })
          .onConflictDoNothing()
          .returning({ id: schema.emailAlertHolds.id });
        if (hold) {
          await tx.insert(schema.auditLog).values({
            familyId,
            actor: 'system',
            actionTaken: 'email_alert_held',
            audience: parentUserId,
            targetTable: 'email_alert_holds',
            targetId: hold.id,
            after: { reason: verdict.reason },
          });
        }
      });
    }
    console.warn({ familyId, reason: verdict.reason }, 'email alert: held by the outbound gate');
    return { alert: `gate_refused:${verdict.reason}`, booking: null, going: null };
  }

  // The notice is the whole text. sending:false stamps the receipt and composes no
  // second sentence to join on (absolute zero: one model write, or nothing).
  const passport = await attachPassportToEmailAlert(database, {
    body: notice.text,
    sending: false,
    familyId,
    parentUserId,
    integrationId,
    messageId,
    subject: input.envelope.subject,
    title: extraction.event.title,
    kind: extraction.kind,
    teenAttributed: extraction.teenAttributed,
    childRef: extraction.event.childRef,
    now,
  });

  // The soonest instant the email is about. A move carries both ends, so a change
  // away from tonight is still tonight's news. No instant → the decider has no
  // clock to drop it by. A new alert sends on arrival, whatever that instant is.
  const eventAt = soonestInstant(emailEventInstants(kind, extraction.event));
  const lane: CadenceLane = 'immediate';

  // LIVE claims the occasion before the hand-off, so a second message in this
  // thread reads already_sent and is not written. The immediate lane does not
  // queue, and the release below drops this reservation so the claim that follows
  // can land. The reservation is not a text: it has no dedupe key.
  let reserved = false;
  if (proactiveCadence() === 'live') {
    reserved = await reserveEmailAlertOccasion(database, {
      familyId,
      parentUserId,
      occasionKey,
      anchorKeys,
      receivedAt,
    });
    if (!reserved) return { alert: 'already_sent', booking: null, going: null };
  }

  let handedOff: Awaited<ReturnType<typeof handOffProactive>>;
  try {
    handedOff = await handOffProactive(
      database,
      [
        {
          familyId,
          parentUserId,
          kind: 'email_alert',
          category: 'email_alert',
          templateKey: EMAIL_ALERT_TEMPLATE_KEY,
          what: notice.text,
          why: 'email_alert',
          sourceUrl: null,
          worthlessAfter: eventAt ?? emailNewsWorthlessAfter(receivedAt, input.timeZone),
          parentRequested: false,
          dedupeKey,
          payload: {
            auditVerb: 'email_alert_sent',
            emailAlert: {
              occasionKey,
              anchorKeys,
              receivedAt: receivedAt.toISOString(),
              integrationId,
              messageId,
              offer:
                offer === null
                  ? null
                  : {
                      kind: offer.kind,
                      title: offer.title,
                      startsAt: offer.startsAt.toISOString(),
                      location: offer.location,
                      ...(offer.providerHost ? { providerHost: offer.providerHost } : {}),
                    },
              booking:
                draft === null || !draft.ok
                  ? null
                  : {
                      providerHost: draft.draft.providerHost,
                      title: draft.draft.title,
                      firstSessionAt: draft.draft.firstSessionAt.toISOString(),
                      location: draft.draft.location,
                      address: draft.draft.address,
                      eventId: draft.draft.eventId,
                      sessionKey: draft.draft.sessionKey,
                    },
            },
          },
        },
      ],
      lane,
    );
  } catch (err) {
    if (reserved) await releaseEmailAlertReservation(database, occasionKey);
    throw err;
  }
  if (handedOff === 'queued') {
    await database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'proactive_cadence_queued',
      targetTable: 'families',
      targetId: familyId,
      after: { kind: 'email_alert' },
    });
    return { alert: 'queued', booking: null, going: counted ? goingOutcome(counted) : null };
  }
  if (reserved) await releaseEmailAlertReservation(database, occasionKey);

  const googleEventId = await googleEventIdForFamilyEvent(
    database,
    familyId,
    extraction.matchedEventRef,
  );
  const change = emailAlertChangeKind(kind);
  const going = counted === null ? null : goingOutcome(counted);
  // A burst records the booking before the next email starts, so a cancellation
  // in the same sweep closes the receipt even when the text waits for the window.
  // A sweep that finishes each email records after the send, as before.
  let bookedEarly: BookingOutcome | undefined;

  // CLAIM FIRST, by the inserts rather than by a read a concurrent sweep can race. The two
  // reads above are the cost guards; these are the correctness ones: the message's key on
  // the alert row, then the occasion's, in one transaction. A sweep that loses the
  // occasion to another message takes its alert row back out.
  const deliver = async (asked: EmailAlertDelivery): Promise<EmailAlertResult> => {
    if (asked.kind === 'hold') return holdEmailForAlertGroup(database, input);
    const mode: EmailAlertDelivery =
      asked.kind === 'single' &&
      change !== null &&
      googleEventId !== null &&
      (await eventToldInAlertGroup(database, familyId, googleEventId, now, change))
        ? { kind: 'already_told' }
        : asked;

    const covered = mode.kind === 'covered' || mode.kind === 'already_told';
    const claimed = await database.transaction(async (tx) => {
      const [row] = await tx
        .insert(schema.channelMessages)
        .values({
          familyId,
          parentUserId,
          channel: 'sms',
          direction: 'out',
          category: 'email_alert',
          templateKey: EMAIL_ALERT_TEMPLATE_KEY,
          dedupeKey,
          status: acceptedStatus('sms'),
          sentAt: now,
          ...(covered ? { errorCode: COVERED_BY_COMBINED_NOTICE } : {}),
        })
        .onConflictDoNothing()
        .returning({ id: schema.channelMessages.id });
      if (!row) return null;
      const [occasion] = await tx
        .insert(schema.emailAlertOccasions)
        .values({ occasionKey, channelMessageId: row.id, anchorKeys, receivedAt })
        .onConflictDoNothing()
        .returning({ occasionKey: schema.emailAlertOccasions.occasionKey });
      if (!occasion) {
        await tx.delete(schema.channelMessages).where(eq(schema.channelMessages.id, row.id));
        return null;
      }
      return row;
    });
    if (!claimed) return { alert: 'already_sent', booking: null, going: null };

    const wire = mode.kind === 'lead' ? mode.body : notice.text;
    let providerMessageId: string | null = null;
    if (!covered) {
      const to = await ports.resolvePhone(database, parentUserId);
      if (!to) {
        // The gate just said this parent has a live channel, so this is a contradiction
        // between two readers of the same table. Recorded on the claimed row rather than
        // thrown: the row is already claimed, and leaving it queued forever would read as a
        // text in flight.
        await database
          .update(schema.channelMessages)
          .set({ status: 'failed', errorCode: 'no_send_target' })
          .where(eq(schema.channelMessages.id, claimed.id));
        console.error(
          { familyId, parentUserId },
          'email alert: the gate allowed a parent with no sendable number',
        );
        return { alert: 'no_send_target', booking: null, going: null };
      }

      let carried: 'sms' | 'imessage' = 'sms';
      let chatId: string | null = null;
      try {
        const sent = await sendResolvingNewChat(ports.transport, {
          to,
          body: withOptOut(wire, verdict.optOut),
        });
        providerMessageId = sent.providerMessageId;
        if (sent.transport === 'imessage') {
          carried = 'imessage';
          chatId = sent.chatId ?? null;
        }
      } catch (err) {
        const code = readSendRefusal(err)?.code ?? 'unknown';
        await database
          .update(schema.channelMessages)
          .set(failedSendPatch(code))
          .where(eq(schema.channelMessages.id, claimed.id));
        console.error({ familyId, code }, 'email alert: the provider refused the text');
        return { alert: 'send_failed', booking: null, going: null };
      }

      await database
        .update(schema.channelMessages)
        .set(
          carried === 'imessage'
            ? {
                providerMessageId,
                channel: 'imessage',
                providerChatId: chatId,
                status: acceptedStatus('imessage'),
              }
            : { providerMessageId },
        )
        .where(eq(schema.channelMessages.id, claimed.id));
    }

    // AFTER THE SEND, and that order is the rule rather than convenience: an offer nobody
    // was told about is not an offer, and a row minted for a text the transport refused
    // would make every bare affirmative in this household ambiguous for a day against a
    // question that was never asked. A group tells several emails in one message, so only
    // a single text keeps its own question.
    if (mode.kind === 'single' && offer !== null && notice.asksToAdd !== false) {
      await recordEmailAlertOffer(database, {
        familyId,
        parentUserId,
        integrationId,
        messageId,
        channelMessageId: claimed.id,
        draft: offer,
        now,
      });
    }

    // THE BOOKING, in the same post-send stretch and for the same reason: the evidence is
    // the provider's receipt, not the parent's reply, so it is written at DETECTION rather
    // than on the YES — a parent who keeps their own calendar says NO and is still booked.
    //
    // IN ITS OWN CATCH, and that is the difference between `record_failed` being a real
    // outcome and an unreachable one. An uncaught throw here becomes `alert_failed` at the
    // sweep's boundary and SKIPS the thread and the audit below — leaving a parent's thread
    // that the coach reads a reply to with nothing above it. The text went out; the row not
    // landing must not take the two receipts for it down as well.
    const booking =
      bookedEarly ??
      (await recordBooking(database, {
        familyId,
        parentUserId,
        integrationId,
        messageId,
        channelMessageId: claimed.id,
        draft,
        offered: mode.kind === 'single' && offer !== null,
        receivedAt,
        toldIn: { threadId, extraction },
        timeZone: input.timeZone,
        now,
        childId: extraction.event.childRef,
      }));
    await passport.afterSend();

    // The written text. The opt-out line is not appended, so this is also the wire body.
    // The coach re-reads this row next turn (channel/thread.ts). One group writes one
    // thread row, on the lead. Beside it are the email's ids and nothing the sender wrote
    // (VIL-619), replayed as a tool turn so `read_email` can open it, never for a 13+ child.
    if (!covered) {
      await ports.threadMessage(database, {
        familyId,
        parentUserId,
        body: wire,
        source: {
          kind: 'gmail',
          eventId: extraction.matchedEventRef?.id ?? null,
          gmailMessageId: messageId,
          private: extraction.teenContent || teenAttributed,
        },
      });
    }

    await database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'email_alert_sent',
      audience: parentUserId,
      targetTable: 'channel_messages',
      targetId: claimed.id,
      // Enums and flags only. Not the title, not the sender, not the subject: an audit row
      // a support agent can read is a copy of the email in a table that is never redacted.
      //
      // `othersCount` is EXACTLY what the writer was handed, and a bare integer about no
      // identifiable person is a flag: it is what makes this row able to answer "what could
      // Hale have told me about other families". `null` whenever nothing was shown - the REASON lives in the
      // cron counter, because `below_floor` will be the answer ten thousand times and a
      // column full of it is noise rather than a receipt.
      //
      // IT IS THE ONLY ROW THIS DISCLOSURE WRITES. The counted families get none: a row in
      // their trail saying their booking was counted into a text to another family would tell
      // them another Hale family is in their child's class - the same disclosure, in reverse,
      // to a household that was never asked.
      // `googleEventId` is the calendar's own id, so a calendar change of that event is not
      // a second text. Absent when this email matched no Google event.
      after: {
        kind,
        teenContent: extraction.teenContent,
        othersCount: counted?.shown ? counted.others : null,
        ...(googleEventId === null ? {} : { googleEventId }),
        ...(change === null ? {} : { change }),
      },
    });

    return {
      alert: mode.kind === 'already_told' ? 'already_sent' : 'sent',
      booking,
      going,
    };
  };

  if (ports.foldSend) {
    bookedEarly = await recordBooking(database, {
      familyId,
      parentUserId,
      integrationId,
      messageId,
      channelMessageId: null,
      draft,
      offered: false,
      receivedAt,
      toldIn: { threadId, extraction },
      timeZone: input.timeZone,
      now,
      childId: extraction.event.childRef,
    });
    return ports.foldSend({ text: notice.text, googleEventId, change, deliver });
  }
  return deliver({ kind: 'single' });
}

/**
 * This email would be a second alert group inside the window. The cursor has
 * already moved, so the row is the debt the next sweep re-offers. The dedupe
 * key stays unset: a key here would block the text this hold exists to send.
 */
async function holdEmailForAlertGroup(
  database: Database,
  input: EmailAlertInput,
): Promise<EmailAlertResult> {
  const { familyId, parentUserId, integrationId, messageId, now } = input;
  const door = await resolveMessagingDoor(database, parentUserId);
  const [receipt] = await database
    .insert(schema.channelMessages)
    .values({
      familyId,
      parentUserId,
      channel: door.channel,
      direction: 'out',
      category: 'email_alert',
      templateKey: EMAIL_ALERT_TEMPLATE_KEY,
      dedupeKey: null,
      status: 'suppressed_cap',
    })
    .returning({ id: schema.channelMessages.id });
  if (!receipt) {
    console.error({ familyId }, 'email alert: group hold receipt was not written');
    return { alert: 'alert_failed', booking: null, going: null };
  }
  await database.transaction(async (tx) => {
    const [hold] = await tx
      .insert(schema.emailAlertHolds)
      .values({ channelMessageId: receipt.id, integrationId, messageId, heldAt: now })
      .onConflictDoNothing()
      .returning({ id: schema.emailAlertHolds.id });
    if (hold) {
      await tx.insert(schema.auditLog).values({
        familyId,
        actor: 'system',
        actionTaken: 'email_alert_held',
        audience: parentUserId,
        targetTable: 'email_alert_holds',
        targetId: hold.id,
        after: { reason: 'alert_group' },
      });
    }
  });
  console.info({ familyId }, 'email alert: held for the open alert group');
  return { alert: 'hold_waiting', booking: null, going: null };
}

/** One transport send for every email this sweep was about to text on its own. */
async function flushStagedEmailAlerts(
  database: Database,
  familyId: string,
  now: Date,
  staged: readonly StagedEmailAlert[],
): Promise<void> {
  const fresh: StagedEmailAlert[] = [];
  for (const item of staged) {
    if (
      item.change !== null &&
      item.googleEventId !== null &&
      (await eventToldInAlertGroup(database, familyId, item.googleEventId, now, item.change))
    ) {
      item.resolve(await item.deliver({ kind: 'already_told' }));
    } else {
      fresh.push(item);
    }
  }
  const only = fresh[0];
  if (fresh.length === 0 || only === undefined) return;
  // A pair stays two texts. The window holds a second burst, not a later one.
  if (fresh.length < ALERT_BURST_MIN) {
    for (const item of fresh) item.resolve(await item.deliver({ kind: 'single' }));
    return;
  }
  if (await recentAlertGroup(database, familyId, now)) {
    for (const item of fresh) item.resolve(await item.deliver({ kind: 'hold' }));
    return;
  }
  console.info({ familyId, count: fresh.length }, 'email alert: one group for the sweep');
  const body = shapeKatAlert(fresh.map((item) => item.text).join('\n\n'));
  const leadResult = await only.deliver({ kind: 'lead', body });
  only.resolve(leadResult);
  if (leadResult.alert !== 'sent') {
    for (const item of fresh.slice(1)) item.resolve(await item.deliver({ kind: 'hold' }));
    return;
  }
  for (const item of fresh.slice(1)) item.resolve(await item.deliver({ kind: 'covered' }));
}

const NOT_SENT: Record<Extract<EmailAlertNotice, { send: false }>['why'], EmailAlertOutcome> = {
  not_about_the_kids: 'not_about_the_kids',
  unclear: 'unclear',
  unwritten: 'notice_unwritten',
};

/** Names the step that could not tell, without the email's words (rule #1). */
function unclearAlert(
  familyId: string,
  step: 'extraction' | 'notice_writer',
): EmailAlertResult {
  console.info({ familyId, unclearStep: step }, 'email alert: unclear');
  return {
    alert: 'unclear',
    booking: null,
    going: null,
    unclearStep: step,
    stoppedStep: step,
  };
}

/**
 * The step that stopped this envelope. `sent` has none. A result that already
 * named its step keeps that name, so a family-screen drop is not read as the
 * notice writer.
 */
export function stoppedStepFor(result: EmailAlertResult): EmailAlertStoppedStep | null {
  if (result.alert === 'sent') return null;
  if (result.stoppedStep) return result.stoppedStep;
  if (result.alert === 'unclear') return result.unclearStep ?? 'notice_writer';
  if (result.alert === 'not_about_the_kids' || result.alert === 'notice_unwritten')
    return 'notice_writer';
  if (result.alert === 'classifier_failed' || result.alert === 'not_parenting') return 'extraction';
  if (result.alert === 'already_on_calendar') return 'calendar';
  if (result.alert === 'appointment_unjudged' || result.alert === 'same_appointment')
    return 'appointment';
  if (result.alert === 'clash_unwritten') return 'notice_writer';
  if (
    result.alert === 'schedule_change_asked' ||
    result.alert === 'schedule_change_applied' ||
    result.alert === 'schedule_change_unwritten' ||
    result.alert === 'no_chat'
  )
    return 'schedule';
  if (result.alert.startsWith('gate_refused:')) return 'outbound_gate';
  if (
    result.alert === 'no_send_target' ||
    result.alert === 'send_failed' ||
    result.alert === 'occasion_send_failed'
  )
    return 'send';
  if (
    result.alert === 'already_sent' ||
    result.alert === 'queued' ||
    result.alert === 'stale_news' ||
    result.alert === 'signup_already_told'
  )
    return 'dedupe';
  if (
    result.alert === 'own_mail' ||
    result.alert === 'draft' ||
    result.alert === 'labels_unread' ||
    result.alert === 'no_thread_id' ||
    result.alert === 'no_received_at' ||
    result.alert === 'no_parent_user' ||
    result.alert === 'group_privacy'
  )
    return 'mailbox';
  if (
    result.alert === 'dark' ||
    result.alert === 'lane_off' ||
    result.alert === 'seeding_run' ||
    result.alert === 'backfill_suppressed'
  )
    return 'lane';
  if (
    result.alert === 'hold_waiting' ||
    result.alert === 'hold_expired' ||
    result.alert === 'hold_gone' ||
    result.alert === 'hold_reread_failed'
  )
    return 'hold';
  return 'alert_pass';
}

/**
 * An email about an occasion the family already holds, which does not change it: no
 * text, no offer, no channel row. A receipt still becomes its booking row, through the
 * same decision the live path uses, exactly as the quiet backfill writes one.
 */
async function recordQuietBooking(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    integrationId: string;
    threadId: string;
    messageId: string;
    envelope: EmailAlertInput['envelope'];
    extraction: NonNullable<SentinelClassification['extraction']>;
    booked: boolean;
    now: Date;
  },
): Promise<BookingOutcome> {
  const { extraction } = input;
  const booking = await recordBooking(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    integrationId: input.integrationId,
    messageId: input.messageId,
    channelMessageId: null,
    draft: bookingDraftFor(extraction, input.envelope.from, input.booked, input.now),
    offered: false,
    receivedAt: new Date(input.envelope.receivedAt),
    toldIn: { threadId: input.threadId, extraction },
    now: input.now,
    childId: extraction.event.childRef,
  });
  const passport = await attachPassportToEmailAlert(database, {
    body: '',
    sending: false,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    integrationId: input.integrationId,
    messageId: input.messageId,
    subject: input.envelope.subject,
    title: extraction.event.title,
    kind: extraction.kind,
    teenAttributed: extraction.teenAttributed,
    childRef: extraction.event.childRef,
    now: input.now,
  });
  await passport.afterSend();
  return booking;
}

/**
 * The booking decision, made ONCE and before the notice is written (R3).
 *
 * `null` and not a refusal when booked detection is dark: "this family's receipts are not
 * being recorded" is a different fact from "this receipt was refused", and `recordBooking`
 * turns the two into `booked_dark` and the reason respectively.
 */
function bookingDraftFor(
  extraction: NonNullable<SentinelClassification['extraction']>,
  from: string,
  booked: boolean,
  now: Date,
): BookingDraftResult | null {
  if (!booked) return null;
  const title = sanitizedTitle(extraction.event.title);
  return bookingDraft({
    kind: extraction.kind,
    event: extraction.event,
    from,
    teenContent: extraction.teenContent,
    teenAttributed: extraction.teenAttributed,
    sourceConfidence: extraction.sourceConfidence,
    matchedEventRef: extraction.matchedEventRef,
    // The VENDOR's own name for the class, through the one fold the cancellation key and
    // the offer row use. A title that folds to nothing is refused as `no_title`.
    title,
    titleIsFallback: title === '',
    // The same fold the offer row's place goes through, and the same function.
    location: foldedPlace(extraction.event.location),
    address: foldedAddress(extraction.event.address ?? null),
    now,
  });
}

/**
 * HOW MANY OTHER HALE FAMILIES HOLD THIS SESSION - or the named reason there is no number.
 *
 * `null` is "never reached the going decision", exactly as `booking: null` is on the other
 * axis. The ONE booking refusal that keeps its own name here is the teen one: how often a
 * disclosure is withheld for a 13+ child is a rate rule #1 wants readable, and burying it
 * under `going_dark` would make it unreadable for the whole dark period - which is the
 * period that matters.
 *
 * DARK MEANS THE QUERY IS NOT RUN AT ALL, not run and discarded. No flag-off read of
 * another household's bookings.
 */
async function readGoingFor(
  database: Database,
  familyId: string,
  draft: BookingDraftResult | null,
): Promise<GoingCount | null> {
  if (draft === null) return null;
  if (!draft.ok) {
    return draft.reason === 'teen_attributed' ? { shown: false, reason: 'teen_attributed' } : null;
  }
  if (!goingCountEnabled()) return { shown: false, reason: 'going_dark' };
  try {
    // The session key is the full instant, so an invoice at 1:00 and a receipt at 1:05
    // are two keys and `alreadyHeld` never fires. The class key is the date. Holding it
    // already is `repeat_receipt` — the count is not spoken, and this household is not
    // added to it a second time.
    const held = await familyHoldsLiveBooking(database, {
      familyId,
      providerHost: draft.draft.providerHost,
      title: draft.draft.title,
      firstSessionAt: draft.draft.firstSessionAt,
    });
    if (held) return { shown: false, reason: 'repeat_receipt' };
    const sessionKey = draft.draft.sessionKey;
    if (sessionKey === null) return { shown: false, reason: 'no_session' };
    return goingCount(await readSessionGoing(database, { familyId, sessionKey }));
  } catch (err) {
    // THE TEXT STILL GOES. The count is the least important thing in this message, and a
    // silent zero would be indistinguishable from an empty room. The error CLASS only - a
    // query rejection can carry parameter values, and the key is a title (rule #1).
    console.error(
      { familyId, err: err instanceof Error ? err.constructor.name : 'unknown' },
      'email alert: the going count could not be read - the text goes without the clause',
    );
    return { shown: false, reason: 'count_unavailable' };
  }
}

/**
 * A provider's cancellation, applied to what this family still holds from that provider.
 *
 * ONE AUDIT ROW PER BOOKING CLOSED, carrying ONE FLAG. The verb, the table and the target
 * id say everything else true here; the title is the email, and an audit row a support
 * agent reads is a table that is never redacted (rule #1), so `targetId` points at the row
 * that holds the name and nothing is copied. `offerWithdrawn` is there because a second
 * thing happened — a standing question was taken down — and an effect nobody can read in
 * the trail is an effect nobody can audit (rule #11).
 *
 * The sender goes over WHOLE and is folded to a host inside `closeCancelledBookings`, by
 * the same private function that wrote the row's host — so a cancellation is matched on
 * exactly the domain the booking was written with. The title goes through `sanitizedTitle`
 * for the same reason: it is the fold the stored title already took, and comparing a raw
 * vendor string against a folded one is a match that silently never fires.
 *
 * AND IT TAKES THE CALENDAR OFFER DOWN WITH IT. The receipt wrote two rows — a booking and
 * a standing "Want it on your calendar?" — and closing only the first leaves a YES that
 * still places the cancelled class, reminders and all. One email, one identity
 * (connection, message), both rows.
 */
async function closeBookingsFor(
  database: Database,
  input: { familyId: string; from: string; title: string; receivedAt: Date; now: Date },
): Promise<void> {
  const closed = await closeCancelledBookings(database, {
    familyId: input.familyId,
    from: input.from,
    title: sanitizedTitle(input.title),
    receivedAt: input.receivedAt,
    now: input.now,
  });
  await recordClosedBookings(database, input.familyId, closed, input.now);
}

/** Each closed booking's calendar offer comes down, and its trail row is written. */
async function recordClosedBookings(
  database: Database,
  familyId: string,
  closed: readonly ClosedBooking[],
  now: Date,
): Promise<void> {
  for (const booking of closed) {
    const offer = await withdrawEmailAlertOffer(database, {
      integrationId: booking.integrationId,
      messageId: booking.messageId,
      now,
    });
    await database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'activity_booking_cancelled',
      targetTable: 'activity_bookings',
      targetId: booking.id,
      after: { offerWithdrawn: offer === 'withdrawn' },
    });
  }
}

/**
 * The booking WRITE and its own audit row — everything after the send that belongs to this
 * feature, behind one boundary.
 *
 * THE DECISION IS NOT MADE HERE ANY MORE: it is `bookingDraftFor`, called before the
 * notice so the writer is handed a count read off the key this row will carry (R3). One
 * decision, two readers — a second call here would be a row keyed differently from the
 * number the parent was just told.
 *
 * THE AUDIT ROW CARRIES ONE BOOLEAN. `provider_host` is the sender's domain, and this
 * module's own rule for `after` is "enums and flags only — not the title, NOT THE SENDER,
 * not the subject", because an audit row a support agent can read is a copy of the email
 * in a table that is never redacted. `markham.ca` beside a family id is the sender in that
 * table, and it is the provider identity D13 calls the family's business. `offered` is the
 * one fact the trail actually needs: did the parent get a CTA with this. `targetId`
 * already points at the row that holds the host.
 */
async function recordBooking(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    integrationId: string;
    messageId: string;
    channelMessageId: string | null;
    /** `null` when booked detection is dark — the one state that is not a refusal. */
    draft: BookingDraftResult | null;
    /** Whether the text that went out asked to put it on the calendar. */
    offered: boolean;
    /** The email's own received time: a cancellation older than it does not close the row. */
    receivedAt: Date;
    /** The thread this email is read in and what it said: a cancellation that thread told,
     * newer than this email, records the booking closed (`toldCancellationAfter`). */
    toldIn: { threadId: string; extraction: Parameters<typeof emailAlertOccasion>[0] } | null;
    /** Live mail only: a registration refresh may apply the provider's move (VIL-474).
     * The backfill leaves it unset, because historical mail is not today's schedule. */
    timeZone?: string;
    now: Date;
    /** The child the email named, when it named one. A signup row for someone else is left. */
    childId?: string | null;
  },
): Promise<BookingOutcome> {
  const { draft } = input;
  if (draft === null) return 'booked_dark';
  if (!draft.ok) return draft.reason;

  let recorded: Awaited<ReturnType<typeof recordActivityBooking>>;
  try {
    const cancelledAt =
      input.toldIn === null
        ? null
        : await toldCancellationAfter(database, {
            integrationId: input.integrationId,
            threadId: input.toldIn.threadId,
            extraction: input.toldIn.extraction,
            messageId: input.messageId,
            receivedAt: input.receivedAt,
            providerHost: draft.draft.providerHost,
            title: draft.draft.title,
          });
    recorded = await recordActivityBooking(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      integrationId: input.integrationId,
      messageId: input.messageId,
      channelMessageId: input.channelMessageId,
      draft: draft.draft,
      receivedAt: input.receivedAt,
      ...(cancelledAt === null ? {} : { cancelledAt }),
      timeZone: input.timeZone,
      childId: input.childId,
    });
  } catch (err) {
    // The CLASS only — a rejection here can carry a title or an address in its message
    // (rule #1).
    console.error(
      { familyId: input.familyId, err: err instanceof Error ? err.constructor.name : 'unknown' },
      'email alert: the text went out and the booking row did not - the ask will not happen',
    );
    return 'record_failed';
  }

  // Rule #6, and only for the pass that actually INSERTED it. A redrive
  // (`already_recorded`) and a re-sent receipt (`refreshed`) changed no class into
  // being — a second `activity_booking_recorded` row would read as a second class.
  // audit_log is append-only, so the original row stays the receipt.
  //
  // OUTSIDE the catch above, deliberately. `record_failed` means "the text went, the row
  // did not"; a failure here is the opposite — the row is there and the ask WILL happen —
  // so reporting it as a missing booking would be a counter saying the opposite of the
  // table. It propagates instead, exactly as this module's own `email_alert_sent` audit
  // already does.
  if (recorded.outcome === 'recorded' && recorded.bookingId !== null) {
    await database.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'activity_booking_recorded',
      targetTable: 'activity_bookings',
      targetId: recorded.bookingId,
      after: { offered: input.offered },
    });
  }
  if (recorded.closed !== null) {
    await recordClosedBookings(database, input.familyId, [recorded.closed], input.now);
  }
  return recorded.outcome;
}

export interface GmailSweepAlertInput {
  familyId: string;
  /** `integrations.user_id`, which the column permits to be null. A mailbox with no
   * connecting user has nobody to text, and that is an outcome, not a skip. */
  parentUserId: string | null;
  integrationId: string;
  /** This run seeded the connection's cursor, so its envelopes are the 25 most recent
   * messages ALREADY in the mailbox — history the parent never asked to be told about.
   * Nothing is alerted; every later run sees only messages added since. */
  seeding: boolean;
  /**
   * Historical booking-shaped mail from before the cursor. Writes `activity_bookings`
   * and sends nothing: no iMessage, no offer row, no `email_alert_sent` audit.
   */
  backfill?: boolean;
  envelopes: readonly GmailAlertEnvelope[];
  now: Date;
}

/** The batch the connector sweep hands this module. Structural so email-alert does not
 * import sync.ts (sync already imports this file). */
export function gmailAlertSweepInput(
  batch: {
    connection: { id: string; familyId: string; userId: string | null };
    seeding: boolean;
    pass?: 'incremental' | 'backfill';
    envelopes: readonly GmailAlertEnvelope[];
  },
  now: Date,
): GmailSweepAlertInput {
  const backfill = batch.pass === 'backfill';
  return {
    familyId: batch.connection.familyId,
    parentUserId: batch.connection.userId,
    integrationId: batch.connection.id,
    // A backfill batch is not the seeding page. Forcing seeding false keeps a caller
    // that copied the live batch from suppressing the write.
    seeding: backfill ? false : batch.seeding,
    backfill,
    envelopes: batch.envelopes,
    now,
  };
}

/**
 * One sweep's worth of Gmail envelopes for one connection → one outcome per envelope.
 *
 * Oldest first, by each email's own received time, so the claims and booking effects of
 * one sweep happen in the order the provider sent them. Every dated envelope in the sweep
 * is read. A count is not a reason to leave one unsaid.
 */
const BOOKING_WROTE = new Set<BookingOutcome>(['recorded', 'already_recorded', 'refreshed']);

/** Why this envelope did not become a text or a booking, when that is a fact worth
 * reading. Null when the pass did the thing it came to do. */
function sweepSkip(result: EmailAlertResult): string | null {
  if (result.alert === 'sent') {
    if (
      result.booking !== null &&
      result.booking !== 'booked_dark' &&
      !BOOKING_WROTE.has(result.booking)
    ) {
      return result.booking;
    }
    return null;
  }
  if (result.alert === 'backfill_suppressed') {
    if (result.booking !== null && BOOKING_WROTE.has(result.booking)) return null;
    return result.booking ?? 'backfill_suppressed';
  }
  return result.alert;
}

/** One line for a lane-off sweep: how many envelopes were judged, and that nothing was
 * sent. No subject, snippet, or message id (rule #1). */
function logLaneOffSweep(
  input: GmailSweepAlertInput,
  counts: { envelopes: number; judged: number; held: number; sent: number },
): void {
  console.info(
    {
      familyId: input.familyId,
      integrationId: input.integrationId,
      envelopes: counts.envelopes,
      judged: counts.judged,
      held: counts.held,
      sent: counts.sent,
    },
    'gmail sweep: lane_off',
  );
}

/**
 * The kid-relevance judge, shared by the live alert and a lane-off sweep. `held` means
 * nothing was written: no port, or the judge threw. The caller stays quiet either way.
 */
async function readFamilyScope(
  familyId: string,
  envelope: { subject: string; from: string; snippet: string; messageId: string },
  ports: EmailAlertPorts,
): Promise<'kid' | 'adult' | 'unsure' | 'held'> {
  if (!ports.screenFamily) {
    console.info({ familyId }, 'email alert: no kid judge, not surfaced');
    return 'held';
  }
  try {
    return await ports.screenFamily({
      subject: envelope.subject,
      from: envelope.from,
      snippet: envelope.snippet,
      messageId: envelope.messageId,
    });
  } catch (err) {
    console.error(
      { familyId, err: err instanceof Error ? err.constructor.name : 'unknown' },
      'email alert: the family scope could not be read - no text, and the key is unspent',
    );
    return 'held';
  }
}

/**
 * Only `kid` continues into a parent text. `adult` and `unsure` are silence.
 * `held` is checked first and is not a verdict the parent hears.
 */
export function familyScopeContinues(scope: 'kid' | 'adult' | 'unsure' | 'held'): boolean {
  return scope === 'kid';
}

/** Lane off: write a verdict for every envelope this sweep was handed, and send nothing. */
async function judgeLaneOffSweep(
  input: GmailSweepAlertInput,
  ports: EmailAlertPorts,
): Promise<{ outcomes: EmailAlertResult[]; judged: number; held: number }> {
  let judged = 0;
  let held = 0;
  const outcomes: EmailAlertResult[] = [];
  for (const envelope of input.envelopes) {
    const scope = await readFamilyScope(input.familyId, envelope, ports);
    if (scope === 'held') held += 1;
    else judged += 1;
    outcomes.push({ alert: 'lane_off', booking: null, going: null });
  }
  return { outcomes, judged, held };
}

/** One structured line per envelope. No subject, snippet, or message id — those are
 * the mail (rule #1). A sweep that skipped everything is still readable here,
 * including a seeding run that sends nothing. */
function logSweepOutcomes(
  input: GmailSweepAlertInput,
  outcomes: readonly EmailAlertResult[],
): void {
  for (const result of outcomes) {
    console.info(
      {
        familyId: input.familyId,
        integrationId: input.integrationId,
        pass: input.backfill === true ? 'backfill' : 'incremental',
        alert: result.alert,
        booking: result.booking,
        going: result.going,
        unclearStep: result.unclearStep ?? null,
        stoppedStep: stoppedStepFor(result),
        skip: sweepSkip(result),
      },
      'gmail sweep: envelope outcome',
    );
  }
}

function envelopeItemKeys(envelopes: readonly GmailAlertEnvelope[]): string[] {
  return envelopes.map((envelope) => envelope.messageId);
}

/** Skipped undated envelopes keep input order; holds then dated envelopes follow. */
function datedSweepItemKeys(
  envelopes: readonly GmailAlertEnvelope[],
  holdMessageIds: readonly string[],
  considered: readonly { messageId: string }[],
): string[] {
  const skipped = envelopes
    .filter((envelope) => envelope.receivedAt === undefined)
    .map((envelope) => envelope.messageId);
  return [...skipped, ...holdMessageIds, ...considered.map((envelope) => envelope.messageId)];
}

/**
 * Persist the same named outcomes the sweep logs. A write failure is named and
 * does not throw: the parent text, when one went, already happened (rule #11).
 * No subject or body is stored.
 */
async function recordSweepOutcomes(
  database: Database,
  input: GmailSweepAlertInput,
  itemKeys: readonly string[],
  outcomes: readonly EmailAlertResult[],
): Promise<void> {
  logSweepOutcomes(input, outcomes);
  if (itemKeys.length !== outcomes.length) {
    console.error(
      {
        familyId: input.familyId,
        outcome: 'sweep_outcomes_unwritten',
        keys: itemKeys.length,
        outcomes: outcomes.length,
      },
      'gmail sweep: outcomes unwritten',
    );
    return;
  }
  if (outcomes.length === 0) return;
  const pass: 'incremental' | 'backfill' = input.backfill === true ? 'backfill' : 'incremental';
  try {
    await database.insert(schema.emailAlertSweepOutcomes).values(
      outcomes.map((result, index) => ({
        familyId: input.familyId,
        integrationId: input.integrationId,
        itemKey: itemKeys[index] as string,
        pass,
        alert: result.alert,
        booking: result.booking,
        going: result.going,
        unclearStep: result.unclearStep ?? null,
        stoppedStep: stoppedStepFor(result),
        recordedAt: input.now,
      })),
    );
  } catch {
    console.error(
      { familyId: input.familyId, outcome: 'sweep_outcomes_unwritten' },
      'gmail sweep: outcomes unwritten',
    );
  }
}

/**
 * THE PARENT'S OWN MAIL IS NOT NEWS TO THE PARENT. A pure function of Gmail's labels, never
 * of the From header: SENT is Gmail's record that this account sent it, send-as aliases
 * included. A note-to-self carries SENT and INBOX and is still the parent's own. Fails
 * closed: an envelope no label read produced is not read.
 */
function mailboxSide(
  labelIds: readonly string[] | undefined,
): 'labels_unread' | 'draft' | 'own_mail' | null {
  if (labelIds === undefined) return 'labels_unread';
  return parentsOwnMail(labelIds);
}

function datedEnvelopes(envelopes: readonly GmailAlertEnvelope[]): {
  skipped: EmailAlertResult[];
  considered: Array<GmailAlertEnvelope & { receivedAt: string }>;
} {
  const skipped: EmailAlertResult[] = [];
  const dated: Array<GmailAlertEnvelope & { receivedAt: string }> = [];
  for (const envelope of envelopes) {
    if (envelope.receivedAt === undefined)
      skipped.push({ alert: 'no_received_at', booking: null, going: null });
    else dated.push({ ...envelope, receivedAt: envelope.receivedAt });
  }
  dated.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  return { skipped, considered: dated };
}

/**
 * Historical mail. The booking decision is the live one (`bookingDraftFor` and
 * `recordActivityBooking`, including the dedupe key). The parent is not told: no
 * transport, no offer, no `email_alert_sent`, no channel row.
 */
async function recordBackfillEnvelope(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    integrationId: string;
    envelope: GmailAlertEnvelope & { receivedAt: string };
    timeZone: string;
    now: Date;
  },
  ports: EmailAlertPorts,
): Promise<EmailAlertResult> {
  const quiet = (booking: BookingOutcome | null): EmailAlertResult => ({
    alert: 'backfill_suppressed',
    booking,
    going: null,
  });
  const side = mailboxSide(input.envelope.labelIds);
  if (side !== null) return { alert: side, booking: null, going: null };
  if (!bookedDetectionEnabledFor(input.familyId)) return quiet('booked_dark');

  const signal = falseBookingSignal({
    subject: input.envelope.subject,
    snippet: input.envelope.snippet,
  });
  if (signal) return quiet(signal);

  let classification: SentinelClassification;
  try {
    classification = await ports.classify(
      {
        familyId: input.familyId,
        messageId: input.envelope.messageId,
        subject: input.envelope.subject,
        from: input.envelope.from,
        snippet: input.envelope.snippet,
        receivedAt: input.envelope.receivedAt,
      },
      input.timeZone,
    );
  } catch (err) {
    console.error(
      {
        familyId: input.familyId,
        err: err instanceof Error ? err.constructor.name : 'unknown',
      },
      'email alert: the sentinel could not read this message - no text, and the key is unspent',
    );
    return { alert: 'classifier_failed', booking: null, going: null, stoppedStep: 'extraction' };
  }

  const extraction = classification.extraction;
  if (classification.status !== 'classified' || extraction === null) {
    return { alert: 'not_parenting', booking: null, going: null, stoppedStep: 'extraction' };
  }

  const receivedAt = new Date(input.envelope.receivedAt);
  if (extraction.kind === 'cancellation') {
    await closeBookingsFor(database, {
      familyId: input.familyId,
      from: input.envelope.from,
      title: extraction.event.title,
      receivedAt,
      now: input.now,
    });
    return quiet('not_a_booking');
  }

  const draft = bookingDraftFor(extraction, input.envelope.from, true, input.now);
  const booking = await recordBooking(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    integrationId: input.integrationId,
    messageId: input.envelope.messageId,
    channelMessageId: null,
    draft,
    offered: false,
    receivedAt,
    // No thread, no claim in it: claims are keyed on the thread.
    toldIn:
      input.envelope.threadId === undefined
        ? null
        : { threadId: input.envelope.threadId, extraction },
    now: input.now,
    childId: extraction.event.childRef,
  });
  const passport = await attachPassportToEmailAlert(database, {
    body: '',
    sending: false,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    integrationId: input.integrationId,
    messageId: input.envelope.messageId,
    subject: input.envelope.subject,
    title: extraction.event.title,
    kind: extraction.kind,
    teenAttributed: extraction.teenAttributed,
    childRef: extraction.event.childRef,
    now: input.now,
  });
  await passport.afterSend();
  return quiet(booking);
}

export async function alertParentForGmailSweep(
  database: Database,
  input: GmailSweepAlertInput,
  ports: EmailAlertPorts,
): Promise<readonly EmailAlertResult[]> {
  const { parentUserId, envelopes } = input;
  if (parentUserId === null) {
    const outcomes = envelopes.map(
      (): EmailAlertResult => ({ alert: 'no_parent_user', booking: null, going: null }),
    );
    await recordSweepOutcomes(database, input, envelopeItemKeys(envelopes), outcomes);
    return outcomes;
  }
  if (input.seeding && input.backfill !== true) {
    const outcomes = envelopes.map(
      (): EmailAlertResult => ({
        alert: 'seeding_run',
        booking: null,
        going: null,
        stoppedStep: 'lane',
      }),
    );
    await recordSweepOutcomes(database, input, envelopeItemKeys(envelopes), outcomes);
    return outcomes;
  }

  if (input.backfill === true) {
    // A backfill is not a text. Every dated envelope this pass was handed is recorded.
    const { skipped, considered } = datedEnvelopes(envelopes);
    const outcomes: EmailAlertResult[] = [...skipped];
    if (considered.length > 0) {
      const timeZone = await ports.timeZone(parentUserId);
      for (const envelope of considered) {
        outcomes.push(
          await recordBackfillEnvelope(
            database,
            {
              familyId: input.familyId,
              parentUserId,
              integrationId: input.integrationId,
              envelope,
              timeZone,
              now: input.now,
            },
            ports,
          ),
        );
      }
    }
    await recordSweepOutcomes(
      database,
      input,
      datedSweepItemKeys(envelopes, [], considered),
      outcomes,
    );
    return outcomes;
  }

  // Below the backfill pass on purpose: that pass never texts, and it is held under this
  // lane by backfillBookedMail (sync.ts), where its page cursor lives. The kid verdict
  // is not part of that hold: it is written here, and the parent text waits for the lane.
  if (!laneEnabled('email_alert')) {
    const counted = await judgeLaneOffSweep(input, ports);
    logLaneOffSweep(input, {
      envelopes: counted.outcomes.length,
      judged: counted.judged,
      held: counted.held,
      sent: 0,
    });
    await recordSweepOutcomes(database, input, envelopeItemKeys(input.envelopes), counted.outcomes);
    return counted.outcomes;
  }

  // Nothing from a mailbox reaches the group, and a family whose home channel
  // is the group is not texted the same mail on SMS either.
  const outbound = await familyOutboundTarget(database, input.familyId);
  if (outbound.channel === 'group') {
    console.info(
      { familyId: input.familyId },
      'email alert: mailbox stays off the group and off SMS',
    );
    const outcomes = envelopes.map(
      (): EmailAlertResult => ({ alert: 'group_privacy', booking: null, going: null }),
    );
    await recordSweepOutcomes(database, input, envelopeItemKeys(envelopes), outcomes);
    return outcomes;
  }

  const holds = await openEmailAlertHolds(database, input.integrationId);
  const { skipped, considered } = datedEnvelopes(envelopes);
  const outcomes: EmailAlertResult[] = [...skipped];
  if (considered.length === 0 && holds.length === 0) {
    await recordSweepOutcomes(database, input, datedSweepItemKeys(envelopes, [], []), outcomes);
    return outcomes;
  }

  const timeZone = await ports.timeZone(parentUserId);
  // Debts before new news: a held alert is already late. Texts that would each
  // send are collected and flushed as one message. A direct call, with no
  // foldSend, still sends its one text.
  const pending: StagedEmailAlert[] = [];
  let notifyStaged = (): void => {};
  const sweepOccasions = new Set<string>();
  // Three or more envelopes can be one message. Fewer finish one at a time, so
  // the occasion claim and the booking row exist before the next email starts.
  const burst = holds.length + considered.length >= ALERT_BURST_MIN;
  const folding: EmailAlertPorts = burst
    ? {
        ...ports,
        sweepClaim: (key) => {
          if (sweepOccasions.has(key)) return false;
          sweepOccasions.add(key);
          return true;
        },
        foldSend: (staged) =>
          new Promise((resolve) => {
            pending.push({ ...staged, resolve });
            notifyStaged();
          }),
      }
    : ports;
  const alertFolded = (envelope: GmailAlertEnvelope & { receivedAt: string }) =>
    alertParentForEmail(
      database,
      {
        familyId: input.familyId,
        parentUserId,
        integrationId: input.integrationId,
        messageId: envelope.messageId,
        threadId: envelope.threadId,
        labelIds: envelope.labelIds,
        envelope: {
          subject: envelope.subject,
          from: envelope.from,
          snippet: envelope.snippet,
          receivedAt: envelope.receivedAt,
        },
        timeZone,
        now: input.now,
      },
      folding,
    ).catch((err: unknown) => {
      // The class only — a rejection can carry a subject line (rule #1). One
      // envelope's throw must still leave a named row: a kid email that produced
      // no alert is otherwise untraceable after the logs expire.
      console.error(
        {
          familyId: input.familyId,
          err: err instanceof Error ? err.constructor.name : 'unknown',
        },
        'email alert: the alert pass threw for this envelope - no text',
      );
      return {
        alert: 'alert_failed' as const,
        booking: null,
        going: null,
        stoppedStep: 'alert_pass' as const,
      };
    });
  const stageOrFinish = async <T>(run: Promise<T>): Promise<{ done: T } | { staged: true }> => {
    let staged: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      staged = resolve;
    });
    const previous = notifyStaged;
    notifyStaged = () => {
      previous();
      staged();
    };
    try {
      return await Promise.race([
        run.then((done) => ({ done })),
        gate.then(() => ({ staged: true as const })),
      ]);
    } finally {
      notifyStaged = previous;
    }
  };
  const slots: Array<Promise<EmailAlertResult>> = [];
  for (const hold of holds) {
    const run = reofferHold(database, hold, input, parentUserId, folding, alertFolded);
    const step = await stageOrFinish(run);
    slots.push('done' in step ? Promise.resolve(step.done) : run);
  }
  for (const envelope of considered) {
    const run = alertFolded(envelope);
    const step = await stageOrFinish(run);
    slots.push('done' in step ? Promise.resolve(step.done) : run);
  }
  await flushStagedEmailAlerts(database, input.familyId, input.now, pending);
  for (const slot of slots) outcomes.push(await slot);
  await recordSweepOutcomes(
    database,
    input,
    datedSweepItemKeys(
      envelopes,
      holds.map((hold) => hold.messageId),
      considered,
    ),
    outcomes,
  );
  return outcomes;
}

/**
 * Persist `alert_failed` when the whole sweep throws before it can record.
 * The kid verdict may already be stored; without this row the drop has no name.
 */
export async function recordThrownSweepOutcomes(
  database: Database,
  input: GmailSweepAlertInput,
): Promise<void> {
  const outcomes = input.envelopes.map(
    (): EmailAlertResult => ({
      alert: 'alert_failed',
      booking: null,
      going: null,
      stoppedStep: 'alert_pass',
    }),
  );
  await recordSweepOutcomes(database, input, envelopeItemKeys(input.envelopes), outcomes);
}

type OpenHold = Pick<
  typeof schema.emailAlertHolds.$inferSelect,
  'id' | 'messageId' | 'heldAt' | 'channelMessageId'
>;

function openEmailAlertHolds(database: Database, integrationId: string): Promise<OpenHold[]> {
  return database
    .select({
      id: schema.emailAlertHolds.id,
      messageId: schema.emailAlertHolds.messageId,
      heldAt: schema.emailAlertHolds.heldAt,
      channelMessageId: schema.emailAlertHolds.channelMessageId,
    })
    .from(schema.emailAlertHolds)
    .where(
      and(
        eq(schema.emailAlertHolds.integrationId, integrationId),
        isNull(schema.emailAlertHolds.closedAt),
      ),
    )
    .orderBy(asc(schema.emailAlertHolds.heldAt));
}

/**
 * ONE QUIET-HOURS DEBT, re-offered. The gate is asked first, so a night of sweeps costs no
 * Gmail read and no model call; once it allows the alert, the message is read again and
 * the whole alert path runs, writer included, so the model still decides whether a late
 * alert is worth a text. The debt closes with whatever that pass answered, unless quiet
 * hours caught it again, in which case it stays open.
 *
 * A debt also waits out the parent's own quiet window (loop prefs) when it ends later
 * than the floor: it is already late, and the parent said when they want to hear.
 */
async function reofferHold(
  database: Database,
  hold: OpenHold,
  input: GmailSweepAlertInput,
  parentUserId: string,
  ports: EmailAlertPorts,
  alertFor: (envelope: GmailAlertEnvelope & { receivedAt: string }) => Promise<EmailAlertResult>,
): Promise<EmailAlertResult> {
  const now = input.now;
  const closeOnly = (alert: EmailAlertOutcome) =>
    database.transaction(async (tx) => {
      await tx
        .update(schema.emailAlertHolds)
        .set({ closedAt: now, outcome: alert })
        .where(eq(schema.emailAlertHolds.id, hold.id));
      await tx.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: 'system',
        actionTaken: 'email_alert_hold_closed',
        audience: parentUserId,
        targetTable: 'email_alert_holds',
        targetId: hold.id,
        after: { outcome: alert },
      });
    });
  const close = async (alert: EmailAlertOutcome): Promise<EmailAlertResult> => {
    await closeOnly(alert);
    return { alert, booking: null, going: null };
  };
  const waiting: EmailAlertResult = { alert: 'hold_waiting', booking: null, going: null };
  if (now.getTime() - hold.heldAt.getTime() > EMAIL_ALERT_HOLD_MAX_HOURS * 3_600_000) {
    return close('hold_expired');
  }
  // A quiet-hours debt already on the books stays there. Re-offering it would send a
  // text this change is not allowed to release.
  const [receipt] = await database
    .select({ status: schema.channelMessages.status })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.id, hold.channelMessageId))
    .limit(1);
  if (receipt?.status === 'suppressed_quiet_hours') return waiting;
  const verdict = await ports.gate({
    familyId: input.familyId,
    parentUserId,
    kind: 'email_alert',
    now,
  });
  if (!verdict.allowed) {
    if (verdict.reason === 'quiet_hours' || verdict.reason === 'sends_paused') return waiting;
    return close(`gate_refused:${verdict.reason}`);
  }
  const prefs = await loadLoopPrefsView(parentUserId, database);
  if (!deliverableNow(prefs, now, await ports.timeZone(parentUserId), false)) return waiting;
  let envelope: GmailAlertEnvelope | null;
  try {
    envelope = await ports.rereadEnvelope(hold.messageId);
  } catch (err) {
    // Caught, because the live envelopes of this sweep come after the debts and a Gmail
    // blip on one old message must not take them down. The class only (rule #1).
    console.error(
      { familyId: input.familyId, err: err instanceof Error ? err.constructor.name : 'unknown' },
      'email alert: a held email could not be read again - the debt stays open',
    );
    return { alert: 'hold_reread_failed', booking: null, going: null };
  }
  if (envelope === null) return close('hold_gone');
  if (envelope.receivedAt === undefined) return close('no_received_at');
  const result = await alertFor({ ...envelope, receivedAt: envelope.receivedAt });
  if (result.alert === 'gate_refused:quiet_hours' || result.alert === 'hold_waiting') return result;
  await closeOnly(result.alert);
  return result;
}

// ── The offer, and the folds the rows keep ───────────────────────────────────

/**
 * THE KIND THE OFFER IS BUILT FROM.
 *
 * Dark, `booking_confirmation` simply IS `new_event` here: the same offer row and the same
 * offered instant. The kind itself never changes — it stays in `EXTRACTION_KINDS` in both
 * states, because a flag that changed what the model may return would re-key the eval
 * cache on every flip.
 */
function effectiveKind(kind: ExtractionKind, booked: boolean): ExtractionKind {
  return kind === 'booking_confirmation' && !booked ? 'new_event' : kind;
}

/** The clamp on every vendor string a row keeps. */
const TITLE_MAX = 60;

/** `Reminder:`, `CANCELLED -`, `New:` — the label a vendor files its own subject line
 * under, off the front of the name a ROW keeps (the offer, the booking and the
 * cancellation key), so a cancellation matches the booking it cancels. It never decides
 * whether or what Hale texts. */
const VENDOR_LABEL =
  /^(?:reminder|cancell?ed|rescheduled|postponed|new|update|updated|notice|fyi)\s*[:\-]\s*/i;

/** The full stop that ends someone else's line, off the back of a row's name. */
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/**
 * THE ONE OFFER THIS TEXT MAY MAKE, and the row that has to exist before it may be made.
 *
 * The sentence used to be here with nothing behind it. An email alert registered no open
 * question of any kind, so a parent doing exactly what the text told them to do reached
 * the coach with nothing drafted — or, with one unrelated action pending, APPROVED THAT
 * ONE: consent read against a question it was never given to (rule #4). The line was
 * removed in #649 and the module's note said what it would take to bring it back: a row
 * of its own, because `agent_commitments` permits ONE open promise of a kind per family
 * while the gate allows three alerts a day, and because the row has to carry a title and
 * an instant that the ledger's parent-safe `summary` and closed-vocabulary `topic` cannot
 * hold. That row is `email_alert_offers` (lib/integrations/email-alert-offer.ts), and
 * this function is the single decision both it and the writer's question are derived from.
 *
 * SIX CONDITIONS, and each one is a way the question would otherwise be untrue:
 *   · A 13+ child's mail is genericised by the time this sees it, so there is no occasion
 *     left to add and nothing that could be added without re-disclosing what the teen
 *     gate just removed (rule #1). No row and no question.
 *   · A CANCELLATION is the removal of a date. Putting it on the week is the opposite of
 *     what the email said. `unclear` means Hale could not tell what the email was.
 *   · The occasion must have a CONCRETE time: the destination for a move or a new date,
 *     the stated one for a reminder. "Invalid Date" is the model's free text failing, and
 *     a week entry at the epoch is worse than no offer.
 *   · It must be in the FUTURE. An offer to put last Tuesday on your week is a sentence
 *     nobody would write.
 *   · The family must not already TRACK it (`matchedEventRef`). A reschedule of a class
 *     Hale already holds would be placed beside the old one — two copies of one Saturday,
 *     from a text that promised to tidy it. This is also what stops a REGISTRATION
 *     RECEIPT for a class the family already has being offered a second time, and it is
 *     reachable for a booking only because `correlate.ts` maps the kind to a time.
 *   · The mail must not already BE the parent's calendar. A Google Calendar notification
 *     is the week speaking about an event that is on it; "Want me to add it to your
 *     week?" asks them to add what they already have.
 *   · A reminder is how to attend something the parent already has, including a
 *     know-before-you-go note. The text says the constraint. It does not ask to add it.
 *
 * Everything else is told without a question, and that is still the common case.
 */
export function emailAlertOfferDraft(input: {
  kind: ExtractionKind;
  event: ExtractedEvent;
  teenContent: boolean;
  /** A 13+ child's email read as plain logistics keeps its title for the text, but an
   * offer row would hold a teen's occasion past it (VIL-619). */
  teenAttributed: boolean;
  matchedEventRef: CorrelatedEventRef | null;
  booked: boolean;
  /** The envelope's From. A Google Calendar notification is not an offer. */
  from: string;
  now: Date;
  /** The family's zone. With `venueZone`, a family-offset ISO is reread in that zone. */
  familyZone?: string;
  /** IANA zone the occasion was stated in, or the address's postal zone. Null leaves the instant. */
  venueZone?: string | null;
}): EmailAlertOfferDraft | null {
  if (
    input.teenContent ||
    input.teenAttributed ||
    input.matchedEventRef !== null ||
    fromParentsCalendar(input.from) ||
    // A reminder, including a know-before-you-go note, is how to attend. Asking to add
    // it ends the text on a question instead of the constraint the email already gave.
    input.kind === 'reminder_only'
  ) {
    return null;
  }
  const kind = effectiveKind(input.kind, input.booked);
  const raw = OFFERED_TIME[kind](input.event);
  const clock = input.familyZone
    ? readOccasionClock(raw, input.familyZone, input.venueZone ?? null)
    : null;
  const startsAt = clock?.at ?? instant(raw);
  if (startsAt === null || startsAt.getTime() <= input.now.getTime()) return null;
  const title = sanitizedTitle(input.event.title);
  if (title === '') return null;
  const place = foldedPlace(input.event.location);
  // The EFFECTIVE kind on the row too, so a dark booking is a `new_event` offer in the
  // ledger exactly as it is on the wire — and so a lit one is the thing `stampBookingEvent`
  // can recognise when the parent says yes.
  const providerHost = senderHost(input.from);
  return {
    kind,
    title,
    startsAt,
    location: place,
    // The queued payload's offer object is where a yes reads the domain back. The
    // offer row has no column for it.
    ...(providerHost !== '' ? { providerHost } : {}),
    ...(clock?.zone ? { eventTimeZone: clock.zone } : {}),
  };
}

/**
 * The place as a ROW keeps it — folded and clamped like everything else this file writes
 * down, because these strings reach a wire later, in a reminder or in an ask.
 *
 * ONE function, read by the offer row and by the booking row, so the two rows born from
 * one email can never hold the place differently.
 */
function foldedPlace(location: string | null): string | null {
  const place = clamp(gsm7(location ?? ''), TITLE_MAX);
  return place === '' ? null : place;
}

/** Longer than any street line a receipt gives with its city and postal code. */
const ADDRESS_MAX = 120;

/** The street address through the place's fold, but never clamped: an address cut short is
 * a different address, so one too long to keep is none. */
function foldedAddress(address: string | null): string | null {
  const folded = gsm7(address ?? '').trim();
  return folded === '' || folded.length > ADDRESS_MAX ? null : folded;
}

/** WHICH time field is the occasion, per kind. A move's destination, a new date's date,
 * and the stated time of something the parent already has. */
const OFFERED_TIME: Record<ExtractionKind, (event: ExtractedEvent) => string | null> = {
  new_event: (event) => event.newTime,
  reschedule: (event) => event.newTime,
  reminder_only: (event) => event.originalTime,
  // The first session. This entry is the whole of what makes the YES path work for a
  // booking: the offer, the row and the placement are the ones that already exist.
  booking_confirmation: (event) => event.newTime,
  cancellation: () => null,
  unclear: () => null,
};

/**
 * The vendor's own filing label off the front and its punctuation off the back: the name
 * the offer row, the booking row and the cancellation key all keep. ONE function, so the
 * three can never hold the class differently.
 */
function sanitizedTitle(raw: string): string {
  return clamp(gsm7(raw).replace(VENDOR_LABEL, ''), TITLE_MAX).replace(TRAILING_PUNCTUATION, '');
}

/**
 * A Google Calendar notification, named by the address Google sends it from or by the
 * display name the parent's phone already showed. Either one means the event is on
 * their calendar. A school that merely mentions a calendar does not match: the address
 * is exact, and the display name is the whole label.
 */
function fromParentsCalendar(from: string): boolean {
  const display = /^\s*"?([^"<]*?)"?\s*<[^>]*>\s*$/.exec(from)?.[1]?.trim() ?? '';
  if (/^google calendar$/i.test(display)) return true;
  const address = (/<([^>]*)>/.exec(from)?.[1] ?? from).trim();
  return /^calendar-notification@google\.com$/i.test(address);
}

/**
 * VIL-474 · the email path's provider change: RECORD ONLY, never move. Records nothing
 * unless every gate holds: a reschedule; exactly one correlation candidate (ambiguity
 * records nothing); confidence at the booking floor (as bookingDraft does for receipts);
 * not a Google Calendar notification (the parent's private calendar); a new time that
 * carries an explicit UTC offset (an offset-less time is ignored, never read as UTC);
 * and an event this provider owns (applyProviderChange checks the booking link and
 * refuses parent-created and mirror rows).
 */
export async function recordEmailProviderChange(
  database: Database,
  input: {
    familyId: string;
    from: string;
    extraction: {
      kind: ExtractionKind;
      event: { newTime: string | null; location: string | null };
      sourceConfidence: number;
      matchedEventRef: CorrelatedEventRef | null;
      matchedEventCount?: number;
    };
    timeZone: string;
    now: Date;
  },
): Promise<SourceChange | null> {
  const { extraction } = input;
  if (extraction.kind !== 'reschedule') return null;
  if (extraction.matchedEventRef?.table !== 'family_events') return null;
  if (extraction.matchedEventCount !== 1) return null;
  if (extraction.sourceConfidence < BOOKING_CONFIDENCE_FLOOR) return null;
  if (fromParentsCalendar(input.from)) return null;
  const startsAt = offsetInstant(extraction.event.newTime);
  const location = extraction.event.location?.trim() || null;
  if (startsAt === null && location === null) return null;
  return applyProviderChange(database, {
    familyId: input.familyId,
    eventId: extraction.matchedEventRef.id,
    providerHost: senderHost(input.from),
    source: { startsAt, location },
    timeZone: input.timeZone,
    now: input.now,
    move: false,
  });
}

/** An ISO datetime WITH an explicit offset (Z or ±hh:mm), else null. The extractor's
 * schema does not enforce the offset its skill asks for, and `new Date` reads an
 * offset-less datetime in the server's zone (UTC on Vercel). */
function offsetInstant(iso: string | null): Date | null {
  if (iso === null) return null;
  if (!/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(iso.trim())) return null;
  return instant(iso.trim());
}

function instant(iso: string | null): Date | null {
  if (iso === null) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** The instants this email is news about. A move carries the one it left and the one
 * it landed on; a reminder or a cancellation carries the time it names. */
function emailEventInstants(kind: ExtractionKind, event: ExtractedEvent): Date[] {
  const raw =
    kind === 'reschedule'
      ? [event.originalTime, event.newTime]
      : kind === 'reminder_only' || kind === 'cancellation'
        ? [event.originalTime]
        : [event.newTime];
  const instants: Date[] = [];
  for (const iso of raw) {
    const at = instant(iso);
    if (at !== null) instants.push(at);
  }
  return instants;
}

/**
 * An email with no event time is news about the email itself ("your calendar sent a
 * reminder this morning", "a booking came in"). Its own date is when it arrived: it is
 * worth telling the parent through the rest of that day and the next, and stale once the
 * second local morning after it arrived comes.
 */
export function emailNewsWorthlessAfter(receivedAt: Date, timeZone: string): Date {
  return nextLocalMorning(nextLocalMorning(receivedAt, timeZone), timeZone);
}

function soonestInstant(instants: readonly Date[]): Date | null {
  let soonest: Date | null = null;
  for (const at of instants) {
    if (soonest === null || at.getTime() < soonest.getTime()) soonest = at;
  }
  return soonest;
}

/** The typographic characters a mail client emits that GSM-7 has no septet for. One
 * curly apostrophe in a subject line flips the WHOLE body to UCS-2 and halves the
 * segment budget, for a difference nobody reading it can see. */
const GSM7_FOLDS: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '“': '"',
  '”': '"',
  '–': '-',
  '—': '-',
  '−': '-',
  '…': '...',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  '•': '-',
};

/**
 * Vendor text, made safe to put on a wire Hale is billed for: folded where there is an
 * obvious ASCII equivalent, dropped where there is not, whitespace collapsed to single
 * spaces so a subject line cannot open a second line under Hale's name.
 *
 * The strict printable-basic test rather than {@link isGsm7}: the basic alphabet
 * contains LF and CR, and the extension table costs two septets, so neither belongs in a
 * string whose length is being budgeted one septet per character.
 */
function gsm7(text: string): string {
  let out = '';
  for (const char of text) {
    for (const folded of GSM7_FOLDS[char] ?? char) {
      if (isPrintableGsm7Basic(folded)) out += folded;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Cut at a word boundary where there is one in the back half, hard otherwise. No
 * ellipsis: three more septets to say what a sentence ending mid-word already says. */
function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max / 2 ? cut.slice(0, space) : cut).trimEnd();
}

/**
 * How long the matched calendar occasion lasts, from its own `ends_at`. Only a
 * `family_events` row carries an end; a week-plan item or a row with none is null.
 */
export async function matchedDurationMinutes(
  database: Database,
  familyId: string,
  ref: CorrelatedEventRef | null,
): Promise<number | null> {
  if (ref === null || ref.table !== 'family_events') return null;
  const [row] = await database
    .select({ startsAt: schema.familyEvents.startsAt, endsAt: schema.familyEvents.endsAt })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.id, ref.id),
        eq(schema.familyEvents.familyId, familyId),
        householdFamilyEvent(),
      ),
    )
    .limit(1);
  if (!row?.endsAt) return null;
  const minutes = Math.round((row.endsAt.getTime() - row.startsAt.getTime()) / 60_000);
  return minutes > 0 ? minutes : null;
}
