import { type RegisteredTool, defineTool } from '@hale/agent';
import { type Database, householdFamilyEvent, schema } from '@hale/db';
import type { CalendarPlacementPayload, FamilyCountry, PlanTier } from '@hale/types';
import { and, asc, count, eq, gt, gte, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ActivityPromise } from '~/lib/channel/activity/commitment';
import type { ActivityFinder } from '~/lib/channel/activity/lane';
import type { BoundActivityReader } from '~/lib/channel/activity/reader';
import { findActivitiesTool, promiseActivityFollowUpTool } from '~/lib/channel/activity/tools';
import { zonesForStatedCity } from '~/lib/channel/family-tz';
import {
  type PhotoDateOffer,
  type PhotoKeep,
  pageOccasion,
} from '~/lib/channel/inbound-photo-dates';
import { type GroupListToolPorts, groupListTools } from '~/lib/channel/lists/tools';
import {
  type SaidSignupToolPorts,
  noteActivitySignupTool,
} from '~/lib/channel/mid-activity/said-tool';
import { type PlanOffer, offerFullPlanTool } from '~/lib/channel/plan/offer';
import { type ReferralShare, shareReferralLinkTool } from '~/lib/channel/referral/share';
import { type SpotReleasePorts, stopWatchingTool } from '~/lib/channel/spots/stop-tool';
import type { SpotWatchIntent } from '~/lib/channel/spots/store';
import { type SpotWatchPorts, watchForOpeningTool } from '~/lib/channel/spots/tool';
import { frameworkGuidanceTool } from '~/lib/coach/framework-tool';
import { EXAMPLE_CHILD_ID, type OfferedCandidate } from '~/lib/coach/tools';
import { readFamilyTimezone } from '~/lib/dashboard/trail-query';
import { googleWriteScopesEnabledFor } from '~/lib/integrations/google-write-flag';
import { readWeekPlan } from '~/lib/loop/queries';
import { isPrivateEvent, isTeenChild } from '~/lib/loop/templates/reminder/core';
import { addDaysToKey, dayKeyIn, weekWindow, zonedLocalInstant } from '~/lib/plan/spine';
import { teenNameIn } from '~/lib/privacy/teen-name';
import { type WatchToolPorts, providerWatchTools } from '~/lib/signup/browser-use/watch/tools';
import { type SignupOfferToolPorts, offerSignupTool } from '~/lib/signup/offer-tool';
import { type AutonomySwitchOffPorts, turnOffAutonomyTool } from './autonomy-switch-off-tool';
import type { ChannelDraftInput, ChannelDraftPort, GroupApprovalPlace } from './draft';
import { clockForInstant, withZoneIfAway } from './event-clock';
import {
  type GmailDraftNoticeBox,
  type GmailDraftToolPorts,
  prepareGmailDraftTool,
} from './gmail-draft-tool';
import { lookupConditionsTool } from './live-conditions';
import {
  WEEKDAYS,
  type Weekday,
  parentWeekdayViolation,
  weekdayOf,
  weekdayViolation,
} from './weekday';

/**
 * VIL-221 · C2 — the schedule verbs, over text.
 *
 * Three properties are held HERE, in code, rather than asked for in the skill. The
 * skill asks too (a prompt that contradicts its guardrails is a confusing prompt), but
 * a prompt is a request and these are guarantees:
 *
 *   1. AN EVENT MUST EXIST TO BE CHANGED. Every mutating verb takes an `eventId` and
 *      re-resolves it against live, non-deleted, THIS-FAMILY rows before drafting. A
 *      model can write a plausible uuid; it cannot make `resolveEvent` return one. This
 *      is what makes "cancel the swim" un-fabricatable rather than merely discouraged,
 *      and it is the reason the eval's fabrication gate can be a hard fail.
 *
 *   2. A MOVE RE-TIMES, IT DOES NOT RE-DESCRIBE. The title, location and child come
 *      from the resolved ROW; the model supplies only the new time. There is no
 *      argument through which a move could rename a family's event, which matters most
 *      for the teen case: the model is shown a genericized title and could not restate
 *      the real one even if asked to.
 *
 *   3. TWO CHANGES PER TURN, MAXIMUM. Not a spend limit — a cognitive one. A text that
 *      mints four drafts hands the parent a numbered list they must reconcile against a
 *      message they have already scrolled past, and the approval grammar ("YES 2")
 *      resolves against an order they cannot see. The third call is refused with a
 *      sentence the model is expected to relay, not swallowed.
 *
 * TIME is family-local by construction: every verb takes `date` + `time` as the wall
 * clock the parent said out loud, and this module converts. Asking a model for a UTC
 * instant is asking it to do zone arithmetic in its head an hour either side of a DST
 * boundary, and the failure mode is a child delivered to a class at the wrong time.
 */

/** The cognitive cap the ticket sets — see property 3 above. */
export const MAX_DRAFTS_PER_TURN = 2;

/** What the strictest outbound channel may say about a private item. Matches the
 * assistant-events convention: the item's EXISTENCE is the parent's to know, its
 * content is not (rule #1). */
export const PRIVATE_EVENT_WHAT = 'A private calendar item';

/** An unmistakable placeholder, never a row — examples ride the cached tool
 * definition outside message protections (rule #1; see EXAMPLE_CHILD_ID). */
const EXAMPLE_EVENT_ID = 'evt_0000000000example';

/**
 * One changeable thing on the family's calendar, as the tools need it — ALREADY
 * PROJECTED for an outbound channel (VIL-270). `title` and `location` are what this
 * tree may hold at all: a private row (a 13+ child's, or one flagged sensitive) arrives
 * here as {@link PRIVATE_EVENT_WHAT} with no place, so no verb downstream has to
 * remember to redact and none of them can leak by forgetting.
 *
 * The read and the draft want the SAME projection, because a draft is not an execution:
 * the executor holds the row by `reversalHandle` and re-times it in place, so nothing
 * outside the database ever needs the real title. `teen` and `sensitive` still ride the
 * row — the draft's `teenContent`/`privacySensitive` flags are what every parent-facing
 * surface redacts on.
 */
/** family_events.source, read off the table so this enum cannot drift from the column. */
export type FamilyEventSource = (typeof schema.familyEvents)['$inferSelect']['source'];

export interface ScheduleEvent {
  eventId: string;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  location: string | null;
  childId: string | null;
  /** WHO PUT IT THERE (family_events.source) — an enum value, never content, so it rides
   * through the redaction unchanged and needs no second gate.
   *
   * It is here because provenance is the only thing that tells a Hale PLACEMENT apart
   * from an occasion the family added themselves, and two outbound lanes divide on
   * exactly that: the composed follow-up asks how a placement went (channel/followup),
   * and the evening check-in's anchor asks about what the FAMILY put on the calendar. A
   * placement named by both is one event, two registers, thirteen hours apart. */
  source: FamilyEventSource;
  /** Age-derived at read time from the joined child's DOB — never a stored flag. */
  teen: boolean;
  sensitive: boolean;
}

/**
 * Whether a connected account can be read right now.
 *
 * `connected` is an active integration. `paused` is one in `error` and none
 * active — the mailbox or calendar was linked, and sync is not running.
 * `not_connected` is every other case, including no row at all.
 */
export type ConnectorSyncState = 'connected' | 'paused' | 'not_connected';

/**
 * One Google Calendar block as the coach may see it. `title` is set only for a
 * kid-related block that does not name a teenager. A non-kid block, and a
 * kid-related block whose title was withheld, both carry `title: null`.
 */
export interface CalendarBlockView {
  startsAt: Date;
  endsAt: Date | null;
  allDay: boolean;
  title: string | null;
}

/** A confirmation the mail ingest already turned into an activity row. */
export interface ExtractedActivity {
  title: string;
  startsAt: Date;
  location: string | null;
  /** The family_events row this confirmation was placed on, when one exists. */
  eventId: string | null;
}

/** A trip the mail ingest already stored. Dates are local calendar days. */
export interface ExtractedTrip {
  city: string;
  startsOn: string;
  endsOn: string;
  /** IANA zone at the destination, when it could be resolved. */
  timeZone?: string | null;
}

/** The connected-account read for one week. No email body, no attendees. */
export interface ConnectedWeekRead {
  calendarSync: ConnectorSyncState;
  blocks: CalendarBlockView[];
  mailSync: ConnectorSyncState;
  processedCount: number;
  since: string | null;
  activities: ExtractedActivity[];
  trips: ExtractedTrip[];
}

/** The reads behind the verbs, injected so the tool RULES are testable without a db. */
export interface ChannelScheduleReader {
  timeZone(familyId: string): Promise<string>;
  weekPlanSummary(familyId: string, weekStart: string): Promise<string | null>;
  eventsInWeek(familyId: string, start: Date, end: Date): Promise<ScheduleEvent[]>;
  resolveEvent(familyId: string, eventId: string): Promise<ScheduleEvent | null>;
  /**
   * Google Calendar occupancy and the Gmail-derived rows the ingest already
   * wrote, for the same window `eventsInWeek` was asked for. `dayKeys` are the
   * family's local dates in that window, which is how a trip stored as calendar
   * days is included.
   */
  connectedWeek(
    familyId: string,
    start: Date,
    end: Date,
    dayKeys: readonly string[],
  ): Promise<ConnectedWeekRead>;
}

export interface ChannelCoachToolArgs {
  /** VIL-393 · the parent-said-signup verb. Wired only while
   * MID_ACTIVITY_SIGNUP_TOOL_ENABLED is on; absent leaves the tool set unchanged. */
  activitySignup?: SaidSignupToolPorts | null;
  /** The Browser Use watch verbs (signup/browser-use/watch/tools.ts). Wired only while
   * BROWSER_USE_WATCH_ENABLED is on; absent leaves the tool set unchanged. */
  providerWatch?: WatchToolPorts | null;
  /** VIL-447 shared-list verbs (channel/lists/tools.ts). Wired only on a group turn while
   * GROUP_SHARED_LISTS_ENABLED is on; absent leaves the tool set unchanged. */
  groupLists?: GroupListToolPorts | null;
  /** VIL-792 · a lit turn that carried a photo or a PDF: an add may only be the page's own
   * occasion, and it asks rather than drafts. Absent leaves propose_calendar_add as it is. */
  photoDate?: {
    keep: PhotoKeep;
    alreadyHeld(occasion: { title: string; startsAt: Date }): Promise<boolean>;
    onOffer(offer: PhotoDateOffer): void;
  };
  /** VIL-470 · record a signup offer Hale's AI wrote from facts. Wired only while
   * AUTHORIZED_SIGNUP_ENABLED is on; absent leaves the tool set unchanged. */
  signupOffer?: SignupOfferToolPorts | null;
  familyId: string;
  /** This message, so a draft's day can be checked against the day the parent named. */
  parentWords?: string;
  /**
   * Arm the registration morning the parent just asked to be reminded about.
   * Absent on a turn that is not 1:1. The skill lists the verb only while kat-reply
   * is lit, so a dark turn's tool grammar is unchanged.
   */
  registrationMorning?: {
    arm: () => Promise<{ watching: true } | { watching: false }>;
    onArmed: () => void;
  } | null;
  /** The family row's plan. Absent treats the household as Plus (today's budgets). */
  planTier?: PlanTier;
  /** The family row's country (familyCountryOf). Only a Canadian family's guidance carries
   * a routine health schedule (D6); null is a family Hale cannot place. */
  familyCountry: FamilyCountry | null;
  reader: ChannelScheduleReader;
  draftPort: ChannelDraftPort;
  /** The shared Village read (coach/tools.ts `searchVillageTool`), or null in a test
   * that is not exercising it. */
  villageTool: RegisteredTool | null;
  /**
   * What `search_village` OFFERED this turn, read back when the parent asks for one of
   * them to be added — see {@link matchOfferedTitle}.
   *
   * A READER RATHER THAN A TOOL ARGUMENT, and that is the whole design. The obvious
   * shape is an opaque `ref` on the offer and a `sourceRef` on `propose_calendar_add`'s
   * input, and three recorded things say no: an optional attribute on a non-strict tool
   * is skipped by the model routinely, ids in `inputExamples` are an explicit hazard on
   * this surface (see the comment on those examples below), and widening a verb's schema
   * here is the same class of change as the eleventh verb that cost measured tool reach.
   * A provenance the model may silently drop is a provenance that fails open.
   *
   * Absent where nothing offered anything; the add then carries no `sourceRef`, which is
   * the truth about a dentist the parent named themselves.
   */
  offeredThisTurn?: () => readonly OfferedCandidate[];
  /** Live-web pages this turn found, appended when the reply names the pick. */
  recordActivityLinks?: (links: readonly { title: string; url: string }[]) => void;
  /** A live reading's source page: linked, but not a find (the find gate does not read it). */
  recordReadingLinks?: (links: readonly { title: string; url: string }[]) => void;
  /**
   * The live web-search lane and the family facts phase 0 needs, or null in a test that
   * is not exercising them. The two travel together on purpose: a finder with no reader
   * could not de-identify a query, and a reader with no finder has nothing to answer —
   * so "the web verb is wired" is one condition rather than two that can disagree.
   */
  activity: { reader: BoundActivityReader; finder: ActivityFinder } | null;
  /** Told about every action this turn actually minted. A draft is committed the moment
   * the tool returns, so a turn that fails LATER has still changed the family's queue —
   * and the router can only be honest about that if something counted (VIL-260). */
  onDraft?: (actionId: string) => void;
  /**
   * Told when the turn OFFERS a full coaching plan. The mirror image of `onDraft`: a
   * draft is a row the tool already wrote, while an offer is a row that cannot be
   * written yet — `agent_commitments.created_from` needs the outbound message id, and
   * the message is still being composed. So the offer travels out of the turn and the
   * router mints it once the transport has taken the reply (see plan/offer.ts).
   *
   * Absent in a test that is not exercising it; the tool is then not registered at all,
   * so there is no path that can report an offer nobody is listening for.
   */
  onOffer?: (offer: PlanOffer) => void;
  /**
   * Told when the turn hands the parent their own referral link. Same shape and same
   * reason as `onOffer`: the tool composes nothing that can be sent on its own, and the
   * runtime is what appends the finished block to a reply that has been fitted around
   * it. Absent in a test that is not exercising it; the verb is then not registered, so
   * there is no path that promises a parent a link nobody collected (rule #11).
   */
  onShare?: (share: ReferralShare) => void;
  /**
   * Told when the turn PROMISES to come back about an activity search. Same shape and
   * same reason as `onOffer`: the ledger row is minted against the outbound message,
   * which is still being composed, so the promise travels out of the turn and the router
   * writes it once the transport has taken the reply.
   *
   * Absent in a test that is not exercising it; the verb is then not registered at all,
   * so there is no path on which Hale can say "I'll come back to you" with nobody
   * collecting the promise (rule #11) — which is precisely the 2026-08-20 defect.
   */
  onPromise?: (promise: ActivityPromise) => void;
  /**
   * The three ports the watch verb needs, or null in a test that is not exercising it.
   * They travel together for the reason `activity`'s two do: a reader with no consent
   * port could arm a watch for a household the outbound gate would then refuse to text,
   * and a fetch with no reader could not gate the label it is about to store (rule #1).
   */
  spots: SpotWatchPorts | null;
  /**
   * Told when the turn starts watching a course page. Same shape and same reason as
   * `onOffer`: `watched_spots.created_from` is NOT NULL against the outbound row that
   * carried the arming sentence, and at tool-call time nothing has been sent.
   *
   * Absent in a test that is not exercising it; the verb is then not registered at all,
   * so there is no path on which Hale says it is watching with nobody collecting the
   * watch (rule #11).
   */
  onWatch?: (watch: SpotWatchIntent) => void;
  /**
   * Gmail drafts (VIL-93). Both halves travel together: a verb whose notice nobody
   * collects would tell the parent a draft exists and then text them the model's
   * own sentence instead. Absent in a test that is not exercising it.
   */
  gmailDrafts?: GmailDraftToolPorts;
  onGmailNotice?: (box: GmailDraftNoticeBox) => void;
  /** The switch-off verb's ports. Absent in a test that is not exercising it. */
  autonomySwitchOff?: AutonomySwitchOffPorts;
  /** The stop-watching verb's ports. Absent in a test that is not exercising it. */
  spotRelease?: SpotReleasePorts;
  /** The texting parent. The allowlist arms this user while the global flag is unset. */
  parentUserId?: string | null;
  now: Date;
}

const dayKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD in the family’s own calendar');
const wallClock = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:MM on a 24-hour family-local clock');

/**
 * The weekday the model believes its `date` is — checked against the date before a row
 * is minted (weekday.ts). REQUIRED on both dating verbs, and that is the whole mechanism:
 * a date on its own is an unverifiable inference, and a date plus the weekday it is
 * claimed to be is two facts that must agree.
 */
const weekday = z.enum(WEEKDAYS);

/**
 * How far ahead a text may reach. Zero is the week the parent is standing in, one is
 * the next — the two weeks "move swim to Tuesday" can possibly mean — and the reach runs
 * to eight, about two months, so "who has the kids over the break" asked in November
 * reads the break (VIL-688). A bounded offset rather than the ticket's `week_start`
 * string on purpose: a model-authored date that lands on an empty week is exactly the
 * moment a model starts inventing, and there is no date it can write here that resolves
 * to nothing. The `days` it returns are how the model checks it read the right week.
 */
const LOOKUP_WEEK_MAX_OFFSET = 8;
const weekOffset = z.number().int().min(0).max(LOOKUP_WEEK_MAX_OFFSET).optional();

/**
 * The parent-facing label for an instant, in their own week: "Thu 5:15pm".
 *
 * en-US rather than the repo's usual en-CA because en-CA renders the meridiem as
 * "p.m." — three characters of a segment budget spent on punctuation, in the one place
 * this label is read (a text message).
 */
function localWhen(at: Date, timeZone: string): string {
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone }).format(at);
  const time = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone,
  })
    .format(at)
    .replace(/\s/g, '')
    .toLowerCase();
  return `${weekday} ${time}`;
}

/**
 * The same instant with the CALENDAR DATE in it: "Thu, Aug 20, 4:30pm".
 *
 * `localWhen` is the parent-facing label and stays as it is — a text about this week
 * does not need the date, and every character is a septet. This one is what a DRAFT
 * hands back to the model, because the sentence after a draft is where the date gets
 * said out loud, and the tool result was the only place the true one could come from.
 * On 2026-08-20 it carried no date at all and the model supplied its own: "Thursday,
 * August twenty-second", which was a Saturday.
 */
function longWhen(at: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone,
  }).format(at);
  return `${day}, ${localWhen(at, timeZone).split(' ')[1]}`;
}

/**
 * The cross-check, before anything is minted and before the draft budget is claimed
 * (weekday.ts). Thrown rather than returned: a handler throw becomes the tool_result the
 * model reads mid-turn, which is the re-ask seam every other refusal here uses — and a
 * refused draft that had already spent one of the two per-turn changes would cost the
 * parent a change they never got.
 */
function refuseMismatchedWeekday(
  input: { date: string; weekday: (typeof WEEKDAYS)[number] },
  timeZone: string,
  tool: string,
): void {
  const violation = weekdayViolation({
    date: input.date,
    weekday: input.weekday,
    timeZone,
    tool,
  });
  if (violation) throw new Error(violation);
}

/** The day in this message, when there is exactly one, is the day a draft may use. */
function refuseParentWeekday(
  parentWords: string | undefined,
  weekday: Weekday,
  tool: string,
): void {
  if (!parentWords) return;
  const violation = parentWeekdayViolation(parentWords, weekday, tool);
  if (violation) throw new Error(violation);
}

/**
 * WHICH OFFERED CANDIDATE THIS ADD IS, or why it is none of them.
 *
 * EXACT, on the normalised title, and the strictness is the feature. A fuzzy match here
 * decides which VENUE a future verdict lands on, and a wrong hit sends one family's
 * opinion of one place to another family about a different one — the harm the whole
 * review pool exists to avoid. `.trim()` and a case fold are the only liberties taken,
 * because they are the only two differences the same string can pick up on the way
 * through a model.
 *
 * A miss is the ordinary case at first and it is NAMED rather than bucketed (rule #11):
 * `not_offered_this_turn` is a parent asking for something Hale never found (a dentist,
 * a birthday party), and `title_not_matched` is Hale finding it and the model rewording
 * it — two different problems with two different fixes.
 */
/**
 * THE TURN'S OFFER LEDGER — one array, two readers.
 *
 * `record` is what `search_village` reports into; `read` is what `propose_calendar_add`
 * matches a title against, and what the runtime asks for the nearby count. One object
 * rather than two arrays, because two would be two answers to "what did Hale offer this
 * turn" and the first divergence is a count attached to the wrong activity.
 */
export interface NamedLink {
  title: string;
  url: string;
}

export interface TurnOfferLedger {
  record(offers: readonly OfferedCandidate[]): void;
  read(): readonly OfferedCandidate[];
  recordLinks(links: readonly NamedLink[]): void;
  /** A page a live reading cited (weather, hours). It is linked like any page, but it is not a find. */
  recordReadingLinks(links: readonly NamedLink[]): void;
  links(): readonly NamedLink[];
  /** The pages a find handed over: every link except a reading's source. */
  findLinks(): readonly NamedLink[];
}

export function createTurnOfferLedger(): TurnOfferLedger {
  const offered: OfferedCandidate[] = [];
  const linked: NamedLink[] = [];
  const readings = new Set<NamedLink>();
  return {
    record(offers) {
      offered.push(...offers);
    },
    read() {
      return offered;
    },
    recordLinks(links) {
      linked.push(...links);
    },
    recordReadingLinks(links) {
      for (const link of links) readings.add(link);
      linked.push(...links);
    },
    links() {
      return linked;
    },
    findLinks() {
      return linked.filter((link) => !readings.has(link));
    },
  };
}

export type OfferMatch =
  | { outcome: 'offered_this_turn'; candidateId: string }
  | { outcome: 'not_offered_this_turn' }
  | { outcome: 'title_not_matched' };

export function matchOfferedTitle(offers: readonly OfferedCandidate[], title: string): OfferMatch {
  if (offers.length === 0) return { outcome: 'not_offered_this_turn' };
  const wanted = title.trim().toLowerCase();
  const hit = offers.find((offer) => offer.title.trim().toLowerCase() === wanted);
  return hit
    ? { outcome: 'offered_this_turn', candidateId: hit.candidateId }
    : { outcome: 'title_not_matched' };
}

export function buildChannelCoachTools(args: ChannelCoachToolArgs): RegisteredTool[] {
  const { familyId, reader, draftPort, onDraft, now } = args;
  let draftsThisTurn = 0;
  let pageDateAsked: PhotoDateOffer | null = null;

  /**
   * VIL-792 · the add on a turn that carried a photo or a PDF. Only the day and time the
   * model passed are read, and only to find the page's own occasion; its title and place
   * are dropped. Nothing is drafted or written: the router writes the ask down once the
   * sentence that carries it has gone out.
   */
  async function askAboutPageDate(
    photoDate: NonNullable<ChannelCoachToolArgs['photoDate']>,
    proposed: { date: string; time: string },
  ) {
    const occasion = pageOccasion(photoDate.keep, proposed);
    if ('reason' in occasion) return { drafted: false as const, reason: occasion.reason };
    if (pageDateAsked && pageDateAsked.startsAt.getTime() !== occasion.startsAt.getTime()) {
      return { drafted: false as const, reason: 'one_date_per_message' as const };
    }
    if (await photoDate.alreadyHeld(occasion)) {
      return { drafted: false as const, reason: 'already_on_the_week' as const };
    }
    pageDateAsked = occasion;
    photoDate.onOffer(occasion);
    return {
      drafted: true as const,
      title: occasion.title,
      when: longWhen(occasion.startsAt, occasion.timeZone),
    };
  }

  /** Where a group turn's yes is given (VIL-595); nothing on a 1:1 turn's result. */
  async function approvalPlace(
    actionType: ChannelDraftInput['actionType'],
  ): Promise<{ approvalWaitsIn?: GroupApprovalPlace }> {
    const place = await draftPort.approvalWaitsIn?.({ familyId, actionType });
    return place ? { approvalWaitsIn: place } : {};
  }

  /** The one place a draft is minted, so the turn's ledger cannot miss one. */
  async function mint(input: ChannelDraftInput): Promise<string> {
    const { actionId } = await draftPort.draft(input);
    onDraft?.(actionId);
    return actionId;
  }

  /** Spend one unit of the turn's budget, or refuse. Counted only where a draft is
   * actually about to be minted, so a refused or unresolvable change costs nothing.
   *
   * The refusal is a sentence the model reads mid-turn, so it is a prompt: it has to
   * name the RIGHT next move, not just the limit. The overflow stays Hale's — the
   * parent confirms these two and Hale lines up the rest next message. An earlier
   * version sent them to the app for the leftovers, which is the burden handed back. */
  function claimDraftBudget(): void {
    if (draftsThisTurn >= MAX_DRAFTS_PER_TURN) {
      throw new Error(
        'I can draft at most two changes in one message. Ask the parent to confirm these two and tell them you will line up the rest — you keep the outstanding ones and continue them in your next message. Do not send them anywhere else to finish the job.',
      );
    }
    draftsThisTurn += 1;
  }

  async function requireEvent(eventId: string): Promise<ScheduleEvent> {
    const event = await reader.resolveEvent(familyId, eventId);
    if (!event) {
      throw new Error(
        `Event ${eventId} is not on this family's calendar. Call lookup_week and use an eventId it returned — never one you composed.`,
      );
    }
    return event;
  }

  const lookupWeek = defineTool({
    name: 'lookup_week',
    description:
      "THIS family's week: the composed plan summary, `days` (the seven dates of that week with the weekday each one is — read your date and weekday off this, never work them out), and the week's items merged from Hale's calendar and the connected Google Calendar, de-duplicated and sorted. A family event has an `eventId` — the ONLY handle the propose_* tools accept. A kid-related Google block has a title and no `eventId` (you cannot move or cancel it). Any other Google block is `kind: \"busy\"` with no title: never invent a name, and never mention attendees or notes. `calendarSync` and `mail.sync` are `connected`, `paused`, or `not_connected`. When one is `connected`, you HAVE that access — an empty list is an empty week, not a missing connection, and you must not say you cannot see the calendar or email. When `mail.sync` is `paused`, say that mail sync is currently paused (`mail.note`). `mail.items` are activities and trips already extracted from mail; `mail.processedCount` and `mail.since` are how many Gmail messages have been processed. Name only what this result contains. weekOffset 0 is the current week, 1 is next week, and so on up to 8: for a date further out than next week, read the week that holds it, and check `days` to see you have.",
    inputSchema: z.object({ weekOffset }),
    inputExamples: [{}, { weekOffset: 1 }],
    // E7: a pure read; beside other reads in one step it runs at once.
    readOnly: true,
    monetary: false,
    touchesChildContent: false,
    handler: async (input) => {
      const timeZone = await reader.timeZone(familyId);
      const window = weekWindow(now, timeZone, 1, input.weekOffset ?? 0);
      const start = zonedLocalInstant(window.startKey, '00:00', timeZone);
      const end = zonedLocalInstant(window.dayKeys[6] as string, '23:59', timeZone);

      const [summary, events, connected] = await Promise.all([
        reader.weekPlanSummary(familyId, window.startKey),
        reader.eventsInWeek(familyId, start, end),
        reader.connectedWeek(familyId, start, end, window.dayKeys),
      ]);

      return {
        weekStart: window.startKey,
        timeZone,
        // THE CALENDAR, SO NOBODY HAS TO DO CALENDAR ARITHMETIC (VIL-295). "This Thursday"
        // has to become a date before a draft can carry it, and the model was the only
        // thing in the loop resolving it — which is how "Thursday, August twenty-second"
        // reached a parent out loud about a Saturday. The window already computes all
        // seven day keys; withholding them made the model guess at something already
        // known. `weekday` here is the same token the propose_* verbs take, so the two
        // arguments of a draft can be READ OFF this rather than worked out.
        days: window.dayKeys.map((date) => ({ weekday: weekdayOf(date, timeZone), date })),
        summary,
        calendarSync: connected.calendarSync,
        // No redaction here: the reader already projected a private row (VIL-270) and
        // stripped non-kid calendar titles, so this renders whatever the channel may hold.
        events: mergeWeekSchedule(events, connected.blocks).map((entry) =>
          renderScheduleEntry(entry, timeZone, connected.trips),
        ),
        mail: {
          sync: connected.mailSync,
          note: connected.mailSync === 'paused' ? 'Mail sync is currently paused.' : null,
          processedCount: connected.processedCount,
          since: connected.since,
          items: [
            ...visibleActivities(connected.activities, events).map((activity) => ({
              kind: 'activity' as const,
              what: activity.title,
              when: labeledWhen(activity.startsAt, timeZone, connected.trips),
              where: activity.location,
            })),
            ...connected.trips.map((trip) => ({
              kind: 'trip' as const,
              what: trip.city,
              when:
                trip.startsOn === trip.endsOn
                  ? trip.startsOn
                  : `${trip.startsOn} to ${trip.endsOn}`,
              where: null,
            })),
          ],
        },
      };
    },
  });

  const proposeMove = defineTool({
    name: 'propose_calendar_move',
    description:
      "DRAFT a re-time of one existing event for the parent to approve — it does NOT move anything. `eventId` must come from lookup_week; `date`/`time` are the family's own wall clock. `weekday` is which day of the week you believe `date` falls on: it is CHECKED against the date, and a mismatch refuses the draft. The event keeps its title, place and child.",
    inputSchema: z.object({
      eventId: z.string().min(1),
      date: dayKey,
      time: wallClock,
      weekday,
    }),
    inputExamples: [
      { eventId: EXAMPLE_EVENT_ID, date: '2026-09-15', time: '17:15', weekday: 'tue' },
    ],
    monetary: false,
    touchesChildContent: false,
    handler: async (input, ctx) => {
      const event = await requireEvent(input.eventId);
      const timeZone = await reader.timeZone(familyId);
      refuseMismatchedWeekday(input, timeZone, 'propose_calendar_move');
      refuseParentWeekday(args.parentWords, input.weekday, 'propose_calendar_move');
      const startsAt = zonedLocalInstant(input.date, input.time, timeZone);
      claimDraftBudget();

      const payload: CalendarPlacementPayload = {
        title: event.title,
        startsAt: startsAt.toISOString(),
        endsAt: null,
        location: event.location,
        childId: event.childId,
        privacySensitive: event.sensitive,
        reversalHandle: event.eventId,
      };
      const actionId = await mint({
        familyId,
        actor: ctx.actor,
        actionType: 'calendar_move',
        payload,
        rationale: `Texted request: move to ${localWhen(startsAt, timeZone)}`,
        teenContent: event.teen,
      });
      return {
        drafted: true as const,
        actionId,
        newWhen: localWhen(startsAt, timeZone),
        when: longWhen(startsAt, timeZone),
        ...(await approvalPlace('calendar_move')),
      };
    },
  });

  const proposeCancel = defineTool({
    name: 'propose_calendar_cancel',
    description:
      'DRAFT the removal of one existing event for the parent to approve — it does NOT cancel anything. `eventId` must come from lookup_week. Never call this on a reference that matched more than one event; ask which first.',
    inputSchema: z.object({ eventId: z.string().min(1) }),
    inputExamples: [{ eventId: EXAMPLE_EVENT_ID }],
    monetary: false,
    touchesChildContent: false,
    handler: async (input, ctx) => {
      const event = await requireEvent(input.eventId);
      const timeZone = await reader.timeZone(familyId);
      claimDraftBudget();

      const payload: CalendarPlacementPayload = {
        title: event.title,
        startsAt: event.startsAt.toISOString(),
        endsAt: event.endsAt?.toISOString() ?? null,
        location: event.location,
        childId: event.childId,
        privacySensitive: event.sensitive,
        reversalHandle: event.eventId,
      };
      const actionId = await mint({
        familyId,
        actor: ctx.actor,
        actionType: 'calendar_cancel',
        payload,
        rationale: `Texted request: cancel the ${localWhen(event.startsAt, timeZone)} item`,
        teenContent: event.teen,
      });
      return { drafted: true as const, actionId, ...(await approvalPlace('calendar_cancel')) };
    },
  });

  const proposeAdd = defineTool({
    name: 'propose_calendar_add',
    description:
      "DRAFT a new item on the family's calendar for the parent to approve — nothing is placed until they do. When the thread already names exactly one class, with its day and time, call this in the same turn; do not ask whether to add it first. `date`/`time` are the family's own wall clock. `weekday` is which day of the week you believe `date` falls on: it is CHECKED against the date, and a mismatch refuses the draft. Pass `childId` only when the parent named a specific child and lookup_week gave you their id. If the result is alreadyPending, this change is already waiting on them: do not draft it again and do not ask them again.",
    inputSchema: z.object({
      title: z.string().min(1).max(120),
      date: dayKey,
      time: wallClock,
      weekday,
      location: z.string().max(120).optional(),
      childId: z.string().min(1).optional(),
    }),
    // Five arguments, three of them optional — the shape most worth showing.
    // The second example is the child-scoped form; `childId` comes from the
    // run's context, never composed (rule #1: the id here is an invented
    // placeholder, since examples are cached outside message protections).
    inputExamples: [
      { title: 'Swim lesson', date: '2026-09-15', time: '17:15', weekday: 'tue' },
      {
        title: 'Dentist',
        date: '2026-09-18',
        time: '09:30',
        weekday: 'fri',
        location: 'Main Street Dental',
        childId: EXAMPLE_CHILD_ID,
      },
    ],
    // A child-scoped placement names a child, so the guarded invoker's teen check runs
    // BEFORE this handler — a 13+ child's item cannot be drafted from a text at all
    // (rule #1/#5), which is the same refusal get_child_profile gets in the app.
    monetary: false,
    touchesChildContent: true,
    handler: async (input, ctx) => {
      const timeZone = await reader.timeZone(familyId);
      refuseMismatchedWeekday(input, timeZone, 'propose_calendar_add');
      // A page in hand owns the day. The parent weekday check is for a draft
      // with no page, so a photo of Friday is refused as not on the page
      // rather than as a different day the parent named.
      if (args.photoDate) return askAboutPageDate(args.photoDate, input);
      refuseParentWeekday(args.parentWords, input.weekday, 'propose_calendar_add');
      const startsAt = zonedLocalInstant(input.date, input.time, timeZone);
      // A start that has already passed is not an offer (VIL-410). The model reads the
      // refusal and can say so; nothing is drafted.
      if (startsAt.getTime() <= now.getTime()) {
        throw new Error('That occasion has already started, so it cannot be drafted.');
      }
      const already = await draftPort.pendingIdentical?.({
        familyId,
        title: input.title,
        startsAt: startsAt.toISOString(),
        childId: input.childId ?? null,
      });
      if (already?.outcome === 'group_chat_unknown') {
        return { drafted: false as const, outcome: already.outcome };
      }
      if (already?.outcome === 'already_pending' || already?.outcome === 'already_asked') {
        return {
          drafted: true as const,
          actionId: already.id,
          when: longWhen(startsAt, timeZone),
          alreadyPending: true as const,
          ...(await approvalPlace('calendar_add')),
        };
      }
      claimDraftBudget();

      const matched = matchOfferedTitle(args.offeredThisTurn?.() ?? [], input.title);
      // Counted, never returned: the model's copy of this result must not gain a field,
      // and `title_not_matched` is the number that decides whether a cross-turn lookup
      // is ever worth paying for. No title and no id in the line (rule #1).
      console.info(
        { familyId, provenance: matched.outcome },
        'texted calendar add: candidate provenance',
      );
      const payload: CalendarPlacementPayload = {
        title: input.title,
        startsAt: startsAt.toISOString(),
        endsAt: null,
        location: input.location ?? null,
        childId: input.childId ?? null,
        privacySensitive: false,
        ...(matched.outcome === 'offered_this_turn'
          ? { sourceRef: { table: 'family_activity_history', id: matched.candidateId } }
          : {}),
      };
      const actionId = await mint({
        familyId,
        actor: ctx.actor,
        actionType: 'calendar_add',
        payload,
        rationale: `Texted request: add "${input.title}" on ${localWhen(startsAt, timeZone)}`,
        teenContent: false,
      });
      return {
        drafted: true as const,
        actionId,
        when: longWhen(startsAt, timeZone),
        ...(await approvalPlace('calendar_add')),
      };
    },
  });

  /**
   * WHY THERE IS NO WRITE VERB HERE, measured rather than assumed (VIL-294, 2026-08-24).
   *
   * The obvious way to let a texted turn keep what a parent tells it is to register a
   * `save_memory` verb on this surface too. That verb was built, wired, skill-documented,
   * and then declined on evidence: an eleventh verb in this allowlist costs TOOL REACH on
   * the two fixtures that most depend on it. Three fresh samples per cell, same nonces,
   * apps/worker/evals/run-coach-channel-eval.mjs:
   *
   *                                       registration-window-plus-a-find   village-…-not
   *   as shipped                                        3/3                     3/3
   *   + save_memory, 16-line skill section               2/3                     1/3
   *   + save_memory, no skill prose                      3/3                     2/3
   *   + save_memory, 6-line section at the end           2/3                     1/3
   *
   * That is the budget this lane already runs at (CHANNEL_COACH_MAX_TOKENS 2000,
   * thinking, tools and text sharing it — see runtime.ts), and a turn that stops
   * reaching for the live web is a parent handed nothing about the fall.
   *
   * The gap it would have closed is smaller than it looks: a durable fact stated over
   * text is already written by the NIGHTLY distiller, which reads every conversation this
   * family has (lib/cron/inference-tools.ts `save_child_fact`) — a day later rather than
   * inline. What the distiller can never write is a SUPPRESSION, because the readers that
   * act on state pin their writer, and that is exactly the half VIL-294 shipped
   * deterministically instead (lib/channel/stated-state.ts). Inline recall over text wants
   * a cheaper seam than an eleventh verb — a post-send pass, off the turn's budget.
   */
  const tools: RegisteredTool[] = [
    lookupWeek,
    proposeMove,
    proposeCancel,
    proposeAdd,
    // The coaching tool the skill instructs (audit find, 2026-08-12): the skill's
    // "Parenting questions are yours" section calls get_framework_guidance, and
    // until now only the WEB coach carried it — the SMS runtime would have made
    // a tool call into a void. Shared definition: ~/lib/coach/framework-tool.
    frameworkGuidanceTool(args.familyCountry),
  ];
  if (args.villageTool) tools.push(args.villageTool);
  // The live web verb. Registered only where the lane and the reader are both wired,
  // for the same reason the offer verb waits on its collector: a search tool with no
  // way to de-identify its query is one that must not exist at all (rule #1).
  // BOTH activity verbs need the collector now, for one reason: an inline answer that
  // ships with a gap registers its own follow-up (activity/tools.ts), so a search verb
  // wired without somewhere to put that promise would hand a parent half an answer and
  // drop the debt on the floor — the exact 2026-08-20 defect, arriving through a
  // different door. The absent collector removes the VERBS rather than discarding what
  // they produce (rule #11). Nothing loses a verb by this: the only caller that wires
  // `activity` is the SMS runtime, which wires the collector too; the voice relay passes
  // `activity: null` and never had them.
  if (args.activity && args.onPromise) {
    const onPromise = args.onPromise;
    tools.push(
      findActivitiesTool({
        reader: args.activity.reader,
        finder: args.activity.finder,
        onPromise,
        onLinks: args.recordActivityLinks,
        planTier: args.planTier,
      }),
    );
  }
  // The promise verb, registered only where something is COLLECTING the promise. An
  // "I'll come back to you" whose registration goes nowhere is the exact sentence that
  // produced this feature: a debt no sweep can see and no digest can count. The absent
  // collector removes the VERB rather than discarding what it produces (rule #11) — and
  // the skill may only say the sentence when it can call the verb.
  if (args.onPromise && args.activity) {
    const onPromise = args.onPromise;
    tools.push(promiseActivityFollowUpTool({ reader: args.activity.reader, onPromise }));
  }
  // Registered only where something is listening. An offer whose report goes nowhere is
  // an offer the parent is told about and the ledger never hears about — a YES with
  // nothing to resolve against — so the absent collector removes the VERB rather than
  // silently discarding what it produces (rule #11).
  if (args.onOffer) tools.push(offerFullPlanTool(args.onOffer));
  // The one fact the coach holds about Hale itself. Same registration rule as the offer,
  // and the same reason: a share the runtime is not collecting is a parent told to
  // forward a message with no link in it.
  if (args.onShare) tools.push(shareReferralLinkTool(familyId, args.onShare));
  // The watch verb, on the same registration rule and for the sharpest version of the
  // reason: an "I'm watching that page" whose intent nobody collects is a parent who has
  // been told Hale is polling a portal for them when nothing is (rule #11). The dark
  // flag does NOT decide this — the frontmatter names the verb, and `toAnthropicTools`
  // throws on a name nobody registered — so the feature's darkness is a REFUSAL the
  // handler throws and the sweep's own gate, never a verb that quietly went missing.
  if (args.spots && args.onWatch) {
    tools.push(
      watchForOpeningTool({ ...args.spots, planTier: args.planTier, onWatch: args.onWatch }),
    );
  }
  // Off for everyone who is not armed, so the skill file the evals cache stays
  // byte-identical. An armed parent (global flag, or their user id) gets the verb.
  if (args.gmailDrafts && args.onGmailNotice && googleWriteScopesEnabledFor(args.parentUserId)) {
    tools.push(prepareGmailDraftTool(args.gmailDrafts, args.onGmailNotice));
  }
  // Offered to the model only where the skill lists it (augmentCoachSkillForAutonomySwitchOff).
  if (args.autonomySwitchOff) tools.push(turnOffAutonomyTool(args.autonomySwitchOff));
  // Offered only where the skill lists it (augmentCoachSkillForStopWatching).
  if (args.spotRelease) tools.push(stopWatchingTool(args.spotRelease));
  if (args.providerWatch) {
    tools.push(...providerWatchTools({ ...args.providerWatch, planTier: args.planTier }));
  }
  if (args.groupLists) tools.push(...groupListTools(args.groupLists));
  if (args.activitySignup) tools.push(noteActivitySignupTool(args.activitySignup));
  if (args.signupOffer) tools.push(offerSignupTool(args.signupOffer));
  if (args.registrationMorning) {
    const morning = args.registrationMorning;
    tools.push(
      defineTool({
        name: 'arm_registration_morning',
        description:
          "Arm a text before this family's registration morning opens. Call it in the same turn you tell them you will text them, and only when they asked to be reminded or to watch that morning. Returns watching true when the morning is armed. Do not call it for one class page.",
        inputSchema: z.object({}).strict(),
        monetary: false,
        touchesChildContent: false,
        handler: async () => {
          const armed = await morning.arm();
          if (!armed.watching) {
            throw new Error(
              'The registration morning is not armed. Give the date you were handed. Do not say you are not watching it, and do not promise a text.',
            );
          }
          morning.onArmed();
          return { watching: true as const };
        },
      }),
    );
  }
  // Always offered. A turn with no activity reader gets `not_configured` from the
  // handler rather than a tool the skill names and the runtime never registered.
  tools.push(
    lookupConditionsTool({
      familyId: args.familyId,
      now: args.now,
      whereOn: args.activity?.reader.whereOn,
      householdNames: (familyId) =>
        args.activity ? args.activity.reader.householdNames(familyId) : Promise.resolve([]),
      today: () =>
        args.activity?.reader.today
          ? args.activity.reader.today(args.familyId)
          : Promise.resolve(null),
      onLinks: args.recordReadingLinks ?? args.recordActivityLinks,
    }),
  );
  return tools;
}

/**
 * The production reader — and the ONE door family_events comes through into
 * `lib/channel` (VIL-270; the tripwire is teen-access-outbound.test.ts). Every row it
 * hands out is already projected, so raw private content never enters an outbound tree
 * and no verb downstream can leak it by forgetting to redact.
 *
 * `now` is the turn's clock, not the reader's: the age gate has to be deterministic, and
 * a reader that read `new Date()` would decide a birthday differently from the draft
 * that quotes it. The call site already holds it (runtime.ts).
 */
export function channelScheduleReader(database: Database, now: Date): ChannelScheduleReader {
  return {
    timeZone: (familyId) => readFamilyTimezone(database, familyId),

    weekPlanSummary: async (familyId, weekStart) => {
      const plan = await readWeekPlan(database, familyId, weekStart);
      return plan?.summary ?? null;
    },

    eventsInWeek: async (familyId, start, end) => {
      const rows = await database
        .select(eventColumns)
        .from(schema.familyEvents)
        .leftJoin(schema.children, eq(schema.familyEvents.childId, schema.children.id))
        .where(
          and(
            eq(schema.familyEvents.familyId, familyId),
            householdFamilyEvent(),
            lte(schema.familyEvents.startsAt, end),
            or(gte(schema.familyEvents.startsAt, start), gt(schema.familyEvents.endsAt, start)),
          ),
        )
        .orderBy(asc(schema.familyEvents.startsAt));
      return rows.map((row) => toScheduleEvent(row, now));
    },

    resolveEvent: async (familyId, eventId) => {
      // Family-scoped AND live: an id from another household, or one already
      // soft-deleted, resolves to null and the verb refuses (rule #1).
      const rows = await database
        .select(eventColumns)
        .from(schema.familyEvents)
        .leftJoin(schema.children, eq(schema.familyEvents.childId, schema.children.id))
        .where(
          and(
            eq(schema.familyEvents.id, eventId),
            eq(schema.familyEvents.familyId, familyId),
            householdFamilyEvent(),
          ),
        )
        .limit(1);
      const row = rows[0];
      return row ? toScheduleEvent(row, now) : null;
    },

    connectedWeek: (familyId, start, end, dayKeys) =>
      readConnectedWeek(database, familyId, start, end, dayKeys, now),
  };
}

const eventColumns = {
  id: schema.familyEvents.id,
  title: schema.familyEvents.title,
  startsAt: schema.familyEvents.startsAt,
  endsAt: schema.familyEvents.endsAt,
  location: schema.familyEvents.location,
  sensitive: schema.familyEvents.sensitive,
  childId: schema.familyEvents.childId,
  source: schema.familyEvents.source,
  childDob: schema.children.dateOfBirth,
};

/** The LEFT-JOINed family_events row, exactly as `eventColumns` selects it. */
export type ScheduleEventRow = {
  id: string;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  location: string | null;
  sensitive: boolean;
  childId: string | null;
  source: FamilyEventSource;
  childDob: string | null;
};

/**
 * The projection itself, exported so a test builds its rows through the same function
 * production does — a fake reader that composes ScheduleEvents by hand can disagree with
 * the real one about what a private row looks like, and then it is testing its own
 * opinion (VIL-270).
 *
 * Private is decided by the repo's single declared predicate (`isPrivateEvent`), so the
 * texted week, the reminder copy, the calendar invite and the follow-up ask cannot drift
 * apart about which rows are a teen's.
 */
export function toScheduleEvent(row: ScheduleEventRow, now: Date): ScheduleEvent {
  const child = row.childId && row.childDob ? [{ id: row.childId, dateOfBirth: row.childDob }] : [];
  const redacted = isPrivateEvent({ childId: row.childId, sensitive: row.sensitive }, child, now);
  return {
    eventId: row.id,
    title: redacted ? PRIVATE_EVENT_WHAT : row.title,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    location: redacted ? null : row.location,
    childId: row.childId,
    source: row.source,
    teen: row.childDob !== null && isTeenChild({ dateOfBirth: row.childDob }, now),
    sensitive: row.sensitive,
  };
}

/** A row of `parent_calendar_blocks` as the coach read selects it. */
export interface CalendarBlockRow {
  startAt: Date | null;
  endAt: Date | null;
  allDay: boolean;
  kidRelated: boolean;
  title: string | null;
}

/**
 * The block the model may see.
 *
 * A non-kid row is omitted. Conflict checks read the blocks table themselves and
 * keep an adult hour as untitled busy time; this list is what a reply can recite,
 * so an adult block is not here even as "busy". A title that names a teenager is
 * replaced with the same private label family events use, so the name never
 * reaches the tool result.
 */
export function calendarBlockForCoach(
  row: CalendarBlockRow,
  teenNames: readonly string[],
): CalendarBlockView | null {
  if (row.startAt === null || !row.kidRelated) return null;
  const title =
    row.title !== null && row.title.trim().length > 0
      ? teenNameIn(row.title, teenNames)
        ? PRIVATE_EVENT_WHAT
        : row.title
      : null;
  return { startsAt: row.startAt, endsAt: row.endAt, allDay: row.allDay, title };
}

export type WeekScheduleEntry =
  | { kind: 'event'; at: Date; event: ScheduleEvent }
  | { kind: 'calendar'; at: Date; block: CalendarBlockView }
  | { kind: 'busy'; at: Date; block: CalendarBlockView };

/**
 * Family events and calendar blocks, one list. A block whose title and start
 * match a family event is dropped — the family event is the one with an
 * `eventId`. A titled block at the same instant as a private family event is
 * dropped too, so the redacted row is not restated under its real name. Busy
 * blocks stay: an unnamed hour is not that event. Identical blocks (two parents,
 * one swim) collapse to one.
 */
export function mergeWeekSchedule(
  events: readonly ScheduleEvent[],
  blocks: readonly CalendarBlockView[],
): WeekScheduleEntry[] {
  const kept = dedupeBlocks(blocks).filter((block) => !familyEventCovers(block, events));
  const entries: WeekScheduleEntry[] = [
    ...events.map((event) => ({ kind: 'event' as const, at: event.startsAt, event })),
    ...kept.map((block) =>
      block.title === null
        ? { kind: 'busy' as const, at: block.startsAt, block }
        : { kind: 'calendar' as const, at: block.startsAt, block },
    ),
  ];
  entries.sort((a, b) => a.at.getTime() - b.at.getTime() || entryRank(a.kind) - entryRank(b.kind));
  return entries;
}

/** Activities already represented by a family event, or sitting on a private one. */
export function visibleActivities(
  activities: readonly ExtractedActivity[],
  events: readonly ScheduleEvent[],
): ExtractedActivity[] {
  return activities.filter((activity) => {
    if (activity.eventId !== null && events.some((event) => event.eventId === activity.eventId)) {
      return false;
    }
    return !events.some((event) => {
      if (event.startsAt.getTime() !== activity.startsAt.getTime()) return false;
      if (event.teen || event.sensitive) return true;
      return foldTitle(event.title) === foldTitle(activity.title);
    });
  });
}

function entryRank(kind: WeekScheduleEntry['kind']): number {
  return kind === 'event' ? 0 : 1;
}

function foldTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function dedupeBlocks(blocks: readonly CalendarBlockView[]): CalendarBlockView[] {
  const seen = new Set<string>();
  const kept: CalendarBlockView[] = [];
  for (const block of blocks) {
    const key =
      block.title === null
        ? `busy:${block.startsAt.getTime()}:${block.endsAt?.getTime() ?? ''}:${block.allDay}`
        : `named:${block.startsAt.getTime()}:${foldTitle(block.title)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(block);
  }
  return kept;
}

function familyEventCovers(block: CalendarBlockView, events: readonly ScheduleEvent[]): boolean {
  return events.some((event) => {
    if (event.startsAt.getTime() !== block.startsAt.getTime()) return false;
    if ((event.teen || event.sensitive) && block.title !== null) return true;
    if (block.title === null) return false;
    return foldTitle(block.title) === foldTitle(event.title);
  });
}

function connectorSync(rows: readonly { status: string }[]): ConnectorSyncState {
  if (rows.some((row) => row.status === 'active')) return 'connected';
  if (rows.some((row) => row.status === 'error')) return 'paused';
  return 'not_connected';
}

function isoOf(value: unknown): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function dayLabel(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone,
  }).format(at);
}

/**
 * An item that runs past the day it starts can begin before the week read, or end after
 * it (VIL-688: "who has the kids Dec 21 to Jan 1" when the stay began the weekend before),
 * so its labels carry the date. A same-day item keeps the short label and no `until`
 * key, so the bytes of an ordinary week are what they were.
 */
function spansDays(startsAt: Date, endsAt: Date | null, timeZone: string): endsAt is Date {
  return endsAt !== null && dayKeyIn(endsAt, timeZone) !== dayKeyIn(startsAt, timeZone);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Google stores an all-day item at UTC midnight with an exclusive end date. */
function allDayLabels(block: CalendarBlockView): { when: string; until: string | null } {
  const lastDay = block.endsAt ? new Date(block.endsAt.getTime() - DAY_MS) : null;
  return {
    when: dayLabel(block.startsAt, 'UTC'),
    until:
      lastDay && lastDay.getTime() > block.startsAt.getTime() ? dayLabel(lastDay, 'UTC') : null,
  };
}

function labeledWhen(at: Date, homeTimeZone: string, trips: readonly ExtractedTrip[]) {
  const timeZone = clockForInstant(at, homeTimeZone, trips);
  return withZoneIfAway(localWhen(at, timeZone), at, timeZone, homeTimeZone);
}

function labeledLongWhen(at: Date, homeTimeZone: string, trips: readonly ExtractedTrip[]) {
  const timeZone = clockForInstant(at, homeTimeZone, trips);
  return withZoneIfAway(longWhen(at, timeZone), at, timeZone, homeTimeZone);
}

function renderScheduleEntry(
  entry: WeekScheduleEntry,
  homeTimeZone: string,
  trips: readonly ExtractedTrip[],
) {
  if (entry.kind === 'event') {
    const { startsAt, endsAt } = entry.event;
    const zone = clockForInstant(startsAt, homeTimeZone, trips);
    const spans = spansDays(startsAt, endsAt, zone);
    return {
      kind: 'event' as const,
      eventId: entry.event.eventId,
      what: entry.event.title,
      when: spans
        ? labeledLongWhen(startsAt, homeTimeZone, trips)
        : labeledWhen(startsAt, homeTimeZone, trips),
      ...(spans && endsAt ? { until: labeledLongWhen(endsAt, homeTimeZone, trips) } : {}),
      where: entry.event.location,
      source: entry.event.source,
    };
  }
  const zone = clockForInstant(entry.block.startsAt, homeTimeZone, trips);
  const label = spansDays(entry.block.startsAt, entry.block.endsAt, zone)
    ? labeledLongWhen
    : labeledWhen;
  const { when, until } = entry.block.allDay
    ? allDayLabels(entry.block)
    : {
        when: label(entry.block.startsAt, homeTimeZone, trips),
        until: entry.block.endsAt ? label(entry.block.endsAt, homeTimeZone, trips) : null,
      };
  if (entry.block.title === null) {
    return { kind: 'busy' as const, when, until, allDay: entry.block.allDay };
  }
  return {
    kind: 'calendar' as const,
    what: entry.block.title,
    when,
    until,
    allDay: entry.block.allDay,
  };
}

async function readConnectedWeek(
  database: Database,
  familyId: string,
  start: Date,
  end: Date,
  dayKeys: readonly string[],
  now: Date,
): Promise<ConnectedWeekRead> {
  const firstDay = dayKeys[0];
  const lastDay = dayKeys[dayKeys.length - 1];
  if (firstDay === undefined || lastDay === undefined) {
    throw new Error('connectedWeek needs the dates of the week it reads');
  }
  const allDayFrom = new Date(`${firstDay}T00:00:00.000Z`);
  const allDayUntil = new Date(`${addDaysToKey(lastDay, 1)}T00:00:00.000Z`);

  const [connections, children, blockRows, countRows, activityRows, tripRows] = await Promise.all([
    database
      .select({
        provider: schema.integrations.provider,
        status: schema.integrations.status,
      })
      .from(schema.integrations)
      .where(eq(schema.integrations.familyId, familyId)),
    database
      .select({ name: schema.children.name, dateOfBirth: schema.children.dateOfBirth })
      .from(schema.children)
      .where(eq(schema.children.familyId, familyId)),
    database
      .select({
        startAt: schema.parentCalendarBlocks.startAt,
        endAt: schema.parentCalendarBlocks.endAt,
        allDay: schema.parentCalendarBlocks.allDay,
        kidRelated: schema.parentCalendarBlocks.kidRelated,
        title: schema.parentCalendarBlocks.title,
      })
      .from(schema.parentCalendarBlocks)
      .where(
        and(
          eq(schema.parentCalendarBlocks.familyId, familyId),
          eq(schema.parentCalendarBlocks.status, 'confirmed'),
          or(
            and(
              eq(schema.parentCalendarBlocks.allDay, false),
              lte(schema.parentCalendarBlocks.startAt, end),
              or(
                gte(schema.parentCalendarBlocks.startAt, start),
                gt(schema.parentCalendarBlocks.endAt, start),
              ),
            ),
            // An all-day block is a run of dates stored at UTC midnight, not an instant
            // in the family's zone, so it is read against the week's own dates.
            and(
              eq(schema.parentCalendarBlocks.allDay, true),
              lt(schema.parentCalendarBlocks.startAt, allDayUntil),
              or(
                gte(schema.parentCalendarBlocks.startAt, allDayFrom),
                gt(schema.parentCalendarBlocks.endAt, allDayFrom),
              ),
            ),
          ),
        ),
      )
      .orderBy(asc(schema.parentCalendarBlocks.startAt)),
    database
      .select({
        n: count(),
        since: sql<Date | string | null>`min(${schema.events.receivedAt})`,
      })
      .from(schema.events)
      .where(and(eq(schema.events.familyId, familyId), eq(schema.events.source, 'gmail'))),
    database
      .select({
        messageId: schema.activityBookings.messageId,
        title: schema.activityBookings.title,
        startsAt: schema.activityBookings.firstSessionAt,
        location: schema.activityBookings.location,
        eventId: schema.activityBookings.eventId,
      })
      .from(schema.activityBookings)
      .where(
        and(
          eq(schema.activityBookings.familyId, familyId),
          isNull(schema.activityBookings.cancelledAt),
          gte(schema.activityBookings.firstSessionAt, start),
          lte(schema.activityBookings.firstSessionAt, end),
        ),
      )
      .orderBy(asc(schema.activityBookings.firstSessionAt)),
    firstDay !== undefined && lastDay !== undefined
      ? database
          .select({
            city: schema.familyTrips.destinationCity,
            region: schema.familyTrips.destinationRegion,
            startsOn: schema.familyTrips.startsOn,
            endsOn: schema.familyTrips.endsOn,
          })
          .from(schema.familyTrips)
          .where(
            and(
              eq(schema.familyTrips.familyId, familyId),
              lte(schema.familyTrips.startsOn, lastDay),
              gte(schema.familyTrips.endsOn, firstDay),
            ),
          )
          .orderBy(asc(schema.familyTrips.startsOn))
      : Promise.resolve([]),
  ]);

  const teenNames = children
    .filter((child) => isTeenChild({ dateOfBirth: child.dateOfBirth }, now))
    .flatMap((child) => (child.name ? [child.name] : []));
  const kidMail = await database
    .select({ itemKey: schema.kidRelevanceVerdicts.itemKey })
    .from(schema.kidRelevanceVerdicts)
    .where(
      and(
        eq(schema.kidRelevanceVerdicts.familyId, familyId),
        eq(schema.kidRelevanceVerdicts.source, 'gmail'),
        eq(schema.kidRelevanceVerdicts.verdict, 'kid'),
      ),
    );
  const kidMailKeys = new Set(kidMail.map((row) => row.itemKey));

  const blocks: CalendarBlockView[] = [];
  for (const row of blockRows) {
    const view = calendarBlockForCoach(row, teenNames);
    if (view) blocks.push(view);
  }

  const countRow = countRows[0];
  return {
    calendarSync: connectorSync(connections.filter((row) => row.provider === 'gcal')),
    blocks,
    mailSync: connectorSync(connections.filter((row) => row.provider === 'gmail')),
    processedCount: Number(countRow?.n ?? 0),
    since: isoOf(countRow?.since),
    // A mail activity reaches the 1:1 only with a stored kid verdict. A trip row is
    // written only after that same judge called it a family trip.
    activities: activityRows
      .filter((row) => kidMailKeys.has(row.messageId) && !teenNameIn(row.title, teenNames))
      .map(({ title, startsAt, location, eventId }) => ({ title, startsAt, location, eventId })),
    trips: await Promise.all(
      tripRows.map(async (row) => ({
        city: row.city,
        startsOn: String(row.startsOn).slice(0, 10),
        endsOn: String(row.endsOn).slice(0, 10),
        timeZone: await timeZoneForTripCity(row.city, row.region ?? null),
      })),
    ),
  };
}

/** The one IANA zone for a trip city, when the place tables name exactly one. */
async function timeZoneForTripCity(city: string, region: string | null): Promise<string | null> {
  for (const country of ['US', 'CA'] as const) {
    const zones = await zonesForStatedCity(country, city, region);
    if (zones.length === 1) return zones[0] ?? null;
  }
  return null;
}
