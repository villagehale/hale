import type { AgentClient } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { SEND_RETRIES_EXHAUSTED } from '~/lib/channel/config';
import { familySendKey, unscopedSendKey } from '~/lib/channel/family-send-key';
import { coldStartLadderEnabled } from '~/lib/channel/intake/cold-start/flags';
import { gateOptionalAsk, recordOptionalAsk } from '~/lib/channel/intake/cold-start/ledger';
import { asciiSpaces } from '~/lib/channel/intake/radar-decide';
import { type ReplyLanguage, acceptReplyLanguage, copyLanguage } from '~/lib/channel/language';
import {
  type FamilyOutboundTarget,
  familyOutboundTarget,
} from '~/lib/channel/linq/family-outbound';
import { dutyAssigneeIds } from '~/lib/channel/linq/group-members';
import { splitKidEvent, spokenBlockTitle, withoutTeenTitles } from '~/lib/channel/linq/kid-event';
import { LinqSendError } from '~/lib/channel/linq/transport';
import { withOptOut } from '~/lib/channel/opt-out';
import {
  type OutboundGatePorts,
  PROACTIVE_QUIET_HOURS,
  type ProactiveHoldReason,
  type ProactiveSendRequest,
  type ProactiveSendVerdict,
  assertProactiveSendAllowed,
  buildOutboundGatePorts,
} from '~/lib/channel/outbound-gate';
import {
  createOutboundTransport,
  sendLinqChatMessage,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { handOffProactive, isFamilySendQueued } from '~/lib/channel/proactive/queue';
import { replyProse } from '~/lib/channel/reply-copy/apply';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { type ContentClass, teenChildIds } from '~/lib/channel/role-scope';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { isWithinQuietHours, localParts } from '~/lib/loop/prefs';
import { HALE_RECORD, closeFacts, writeFact } from '~/lib/memory/facts';
import type { OpsPager } from '~/lib/monitoring/failure-page';
import { teenNameIn } from '~/lib/privacy/teen-name';
import {
  type CadenceLine,
  type CadencePlan,
  type DutyOccasion,
  type OpenDutyQuestion,
  addCalendarDays,
  dutyExtractorMayRun,
  localYmd,
  matchParentDutyAsk,
  planDutyCadence,
} from './cadence';
import { householdEventCalendarIds } from './calendar';
import {
  type DutyCopyParams,
  type DutyLinePlan,
  type DutyWeekEntry,
  dutyClockLabel,
  dutyCopyMayLeave,
  dutyLinePlan,
  dutyWeekFacts,
  dutyWeekdayName,
  formatDutyKids,
  spokenFirstName,
} from './copy';
import {
  coparentDutyMemoryEnabled,
  coparentDutySendsActive,
  coparentDutySendsArmed,
  coparentSplitDutyActive,
  coparentSplitDutyArmed,
} from './flag';
import type { DutyExtractor } from './interpret';
import { type DutyRole, type DutyState, dutyStateFromFact, needsWhichKid } from './model';
import { type DutyNightFacts, composeDutyNight } from './night-compose';
import {
  DUTY_ASK_KEY_PREFIX,
  type DutySendAttempt,
  type OpenDutyFact,
  defaultDutyPager,
  dutyDoorAccepted,
  dutyDoorAttempt,
  dutyDoorClosesOther,
  dutyFailureCode,
  dutySendClaim,
  dutySendScope,
  isLastDutySendTry,
  markDutySendAccepted,
  readDutyAskRows,
  readDutySendAttempt,
  settleDutySendFailure,
  settleStrandedDutySends,
} from './send-receipt';
import { resolveSplitDutyPair } from './split-resolve';
import { defaultTravelTimeClient } from './travel';

/**
 * VIL-382 · duty asks in the Linq co-parent group.
 *
 * Flag off is a no-op before any read. A send goes to `families.linq_group_chat_id`
 * when the household has a group. A VIL-661 split-duty ask may also go 1:1 on
 * Linq when there is no group, so both parents still see the one question.
 * Never Twilio, email, or push. Copy leaves only when the model wrote it.
 * Every fact write is an audit row with `logistics_decision_recorded`.
 * Nothing is deleted.
 *
 * Email stays out. This module does not read a mailbox. An occasion marked
 * `email` is dropped by the planner, including a party invite.
 */

export const DUTY_OPEN_FACT_KEY = 'duty-ask/open';
export const DUTY_REASK_PREFIX = 'duty-ask/reask/';
export const DUTY_STOP_ASKING_KEY = 'duty-ask/stop-asking';
export const DUTY_STOP_ASKING_MS = 30 * 24 * 60 * 60 * 1000;

/** A parent said "stop asking". Not a bare STOP, which is the CASL keyword. */
export function matchDutyStopAsking(text: string): boolean {
  return /\bstop asking\b/i.test(text.trim().replace(/[’]/g, "'"));
}

export function dutyStopAskingActive(value: unknown, now: Date): boolean {
  if (!value || typeof value !== 'object') return false;
  const row = value as { kind?: string; until?: string };
  if (row.kind !== 'duty_stop_asking' || typeof row.until !== 'string') return false;
  const until = new Date(row.until).getTime();
  return Number.isFinite(until) && until > now.getTime();
}

export interface DutySendPorts {
  target: (database: Database, familyId: string) => Promise<FamilyOutboundTarget>;
  gate: (request: ProactiveSendRequest, ports: OutboundGatePorts) => Promise<ProactiveSendVerdict>;
  gatePorts: (database: Database) => OutboundGatePorts;
  send: (input: {
    chatId: string;
    text: string;
    sendKey: string;
    fetch?: typeof fetch;
  }) => Promise<{ providerMessageId: string }>;
  /** VIL-661 · Linq 1:1 when the household has no group. */
  sendDirect?: (input: {
    to: string;
    text: string;
    sendKey: string;
    fetch?: typeof fetch;
  }) => Promise<{ providerMessageId: string }>;
  pager?: OpsPager;
}

/** Who takes whom: what the group is asked about, and what a queued ask carries. */
const DUTY_CLASS: ContentClass = 'pickup_duty';

export function defaultDutySendPorts(): DutySendPorts {
  return {
    target: (database, familyId) =>
      familyOutboundTarget(database, familyId, { contentClass: DUTY_CLASS }),
    gate: assertProactiveSendAllowed,
    gatePorts: buildOutboundGatePorts,
    send: (input) =>
      sendLinqChatMessage({
        chatId: input.chatId,
        text: input.text,
        sendKey: input.sendKey,
        fetch: input.fetch,
      }),
    sendDirect: async (input) => {
      const sent = await sendResolvingNewChat(createOutboundTransport({ fetch: input.fetch }), {
        to: input.to,
        body: input.text,
        sendKey: input.sendKey,
      });
      return { providerMessageId: sent.providerMessageId };
    },
  };
}

export type DutyDelivery =
  /** `held`: a parent the gate stopped at send time, while another was reached. */
  | { status: 'sent'; chatId: string; held?: ProactiveHoldReason }
  | {
      status: 'skipped';
      reason:
        | 'flag_off'
        | 'placeholder'
        | 'no_group'
        | 'deduped'
        | 'single_parent'
        | typeof SEND_RETRIES_EXHAUSTED;
    }
  | {
      status: 'held';
      reason:
        | 'quiet_hours'
        | 'not_enrolled'
        | 'opt_out_unread'
        | 'no_watch_consent'
        | 'sends_paused'
        | 'ask_budget'
        | 'model_unsent'
        | 'send_retry_backoff';
    }
  | { status: 'not_sent'; reason: string }
  | { status: 'queued' };

export interface DutySweepResult {
  enabled: boolean;
  considered: number;
  sent: number;
  invalidated: number;
  held: number;
  skipped: number;
}

export function emptyDutySweep(enabled: boolean): DutySweepResult {
  return {
    enabled,
    considered: 0,
    sent: 0,
    invalidated: 0,
    held: 0,
    skipped: 0,
  };
}

/** Mail is not spoken in the group. Party invites included. */
export function emailDutyInGroup(): { suppressed: 'mail_not_in_group' } {
  return { suppressed: 'mail_not_in_group' };
}

export function roleFromTitle(title: string | null | undefined): DutyRole {
  const text = title ?? '';
  if (/\bdrop[\s-]?offs?\b/i.test(text)) return 'dropoff';
  if (/\bpick[\s-]?ups?\b/i.test(text)) return 'pickup';
  return 'attend';
}

interface AskFact {
  id: string;
  factKey: string;
  factValue: unknown;
}

async function loadLogisticFacts(database: Database, familyId: string): Promise<AskFact[]> {
  const rows = await database
    .select({
      id: schema.familyMemoryFacts.id,
      factKey: schema.familyMemoryFacts.factKey,
      factValue: schema.familyMemoryFacts.factValue,
      familyId: schema.familyMemoryFacts.familyId,
      factType: schema.familyMemoryFacts.factType,
      validUntil: schema.familyMemoryFacts.validUntil,
    })
    .from(schema.familyMemoryFacts)
    .where(
      and(
        eq(schema.familyMemoryFacts.familyId, familyId),
        eq(schema.familyMemoryFacts.factType, 'logistic'),
        isNull(schema.familyMemoryFacts.validUntil),
      ),
    );
  return rows
    .filter(
      (row) => row.familyId === familyId && row.factType === 'logistic' && row.validUntil === null,
    )
    .map((row) => ({ id: row.id, factKey: row.factKey, factValue: row.factValue }));
}

export function dutyOpenValue(input: {
  eventKey: string;
  role: DutyRole;
  unanswered: number;
  silentNamed: boolean;
  status: 'open' | 'stepped_down';
  peerEventKey?: string | null;
  split?: boolean;
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'duty_open_question',
    eventKey: input.eventKey,
    role: input.role,
    unanswered: input.unanswered,
    silentNamed: input.silentNamed,
    status: input.status,
    peerEventKey: input.peerEventKey ?? null,
    split: input.split === true,
  };
}

function readOpen(value: unknown): OpenDutyQuestion | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as {
    kind?: string;
    eventKey?: string;
    role?: string;
    unanswered?: number;
    silentNamed?: boolean;
    status?: string;
    peerEventKey?: string | null;
    split?: boolean;
  };
  if (row.kind !== 'duty_open_question') return null;
  if (row.role !== 'dropoff' && row.role !== 'pickup' && row.role !== 'attend') return null;
  if (typeof row.eventKey !== 'string' || row.eventKey.length === 0) return null;
  const status = row.status === 'stepped_down' ? 'stepped_down' : 'open';
  return {
    eventKey: row.eventKey,
    role: row.role,
    unanswered: typeof row.unanswered === 'number' ? row.unanswered : 0,
    silentNamed: row.silentNamed === true,
    status,
    peerEventKey: typeof row.peerEventKey === 'string' ? row.peerEventKey : null,
    split: row.split === true,
  };
}

/** The household's open duty question and when that fact was written. */
export async function readOpenDutyFact(
  database: Database,
  familyId: string,
): Promise<OpenDutyFact | null> {
  const [fact] = await database
    .select({
      factValue: schema.familyMemoryFacts.factValue,
      validFrom: schema.familyMemoryFacts.validFrom,
    })
    .from(schema.familyMemoryFacts)
    .where(
      and(
        eq(schema.familyMemoryFacts.familyId, familyId),
        eq(schema.familyMemoryFacts.factType, 'logistic'),
        eq(schema.familyMemoryFacts.factKey, DUTY_OPEN_FACT_KEY),
        isNull(schema.familyMemoryFacts.validUntil),
      ),
    )
    .limit(1);
  const open = fact ? readOpen(fact.factValue) : null;
  return fact && open ? { open, validFrom: fact.validFrom } : null;
}

function reaskKey(eventKey: string, role: DutyRole): string {
  return `${DUTY_REASK_PREFIX}${encodeURIComponent(eventKey)}/${role}`;
}

function quietStartMinutes(): number {
  const [hour, minute] = PROACTIVE_QUIET_HOURS.start.split(':').map(Number);
  return (hour ?? 21) * 60 + (minute ?? 0);
}

interface Household {
  parentIds: string[];
  parentNames: Record<string, string>;
  primaryUserId: string | null;
  childNames: string[];
  /** The first names a group line may say: never a 13+ child's (rule #1). */
  childFirstNames: string[];
  teenNames: string[];
  timeZone: string;
  language: ReplyLanguage;
  chatId: string | null;
}

async function loadHousehold(database: Database, familyId: string, now: Date): Promise<Household> {
  const members = await database
    .select({
      userId: schema.familyMembers.userId,
      role: schema.familyMembers.role,
      familyId: schema.familyMembers.familyId,
    })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.familyId, familyId));
  // Flag off: the two parents. Flag on: any live group member as well.
  const parentIds = await dutyAssigneeIds(database, familyId);
  const primary =
    members.find((row) => row.familyId === familyId && row.role === 'primary_parent')?.userId ??
    parentIds[0] ??
    null;
  const [family] = await database
    .select({
      linqGroupChatId: schema.families.linqGroupChatId,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  let timeZone = 'America/Toronto';
  if (primary) {
    const [user] = await database
      .select({ timezone: schema.users.timezone })
      .from(schema.users)
      .where(eq(schema.users.id, primary))
      .limit(1);
    if (user?.timezone) timeZone = user.timezone;
  }
  const children = (
    await database
      .select({
        id: schema.children.id,
        name: schema.children.name,
        dateOfBirth: schema.children.dateOfBirth,
        familyId: schema.children.familyId,
      })
      .from(schema.children)
      .where(eq(schema.children.familyId, familyId))
  ).filter((row) => row.familyId === familyId && row.name);
  const teens = teenChildIds(children, now);
  const childNames = children.flatMap((row) => (row.name ? [row.name] : []));
  const teenNames = children
    .filter((row) => teens.has(row.id))
    .flatMap((row) => (row.name ? [row.name] : []));
  const named =
    parentIds.length === 0
      ? []
      : await database
          .select({ id: schema.users.id, name: schema.users.name })
          .from(schema.users)
          .where(inArray(schema.users.id, parentIds));
  const parentNames: Record<string, string> = {};
  for (const row of named) {
    const first = spokenFirstName(row.name);
    if (first) parentNames[row.id] = first;
  }
  return {
    parentIds,
    parentNames,
    primaryUserId: primary,
    childNames,
    childFirstNames: children
      .filter((row) => !teens.has(row.id))
      .map((row) => spokenFirstName(row.name))
      .filter((name): name is string => name !== null),
    teenNames,
    timeZone,
    language: primary
      ? await readParentLanguage(database, { familyId, parentUserId: primary })
      : 'en',
    chatId: family?.linqGroupChatId ?? null,
  };
}

function yesNames(
  state: DutyState | null,
  parentNames: Readonly<Record<string, string>>,
): string[] {
  if (!state) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const claim of state.claims) {
    if (claim.claim !== 'yes' || seen.has(claim.userId)) continue;
    seen.add(claim.userId);
    const name = parentNames[claim.userId];
    if (name) names.push(name);
  }
  return names;
}

function spokenOwnerName(
  state: DutyState | null,
  parentNames: Readonly<Record<string, string>>,
  language: ReplyLanguage,
): string | null {
  if (!state || state.status !== 'confirmed' || !state.owner) return null;
  if (state.owner.kind === 'named') {
    const said = state.owner.name.trim();
    if (!said || (said.match(/\d/g) ?? []).length >= 7) return null;
    return said;
  }
  if (state.owner.kind === 'parent') return parentNames[state.owner.userId] ?? null;
  if (state.owner.kind === 'both_parents') {
    const names = yesNames(state, parentNames);
    if (names.length < 2 || !names[0] || !names[1]) return null;
    const copy = copyLanguage(language);
    if (copy === 'fr') return `${names[0]} et ${names[1]}`;
    if (copy === 'en' || !acceptReplyLanguage(language)) return `${names[0]} and ${names[1]}`;
    return new Intl.ListFormat(language, { type: 'conjunction', style: 'long' }).format([
      names[0],
      names[1],
    ]);
  }
  return null;
}

function occasionFor(input: {
  eventKey: string;
  role: DutyRole;
  startsAt: Date;
  endsAt: Date | null;
  title: string | null;
  cancelled: boolean;
  state: DutyState | null;
  childNames: readonly string[];
  childFirstNames: readonly string[];
  parentNames: Readonly<Record<string, string>>;
  soloCalendarName: string | null;
  language: ReplyLanguage;
  reasked: boolean;
  venue: DutyOccasion['venue'];
  childId?: string | null;
}): DutyOccasion {
  const state = input.state;
  const split = input.title ? splitKidEvent(input.title, input.childNames) : null;
  const onlyKid = input.childNames.length === 1 ? (input.childFirstNames[0] ?? null) : null;
  return {
    eventKey: input.eventKey,
    role: input.role,
    childId: input.childId ?? null,
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    // From the activity's own booking row, never from parent_calendar_blocks,
    // which holds no location by design (rule #1). Null leaves venue out.
    venue: input.venue,
    hasOwner: state?.status === 'confirmed' && state.owner !== null,
    conflict: state?.status === 'conflict',
    needsWhichKid: !input.childId && needsWhichKid(input.title, input.childNames),
    cancelled: input.cancelled,
    hasDutyRecord: state !== null,
    reasked: input.reasked,
    source: 'calendar',
    spokenName: spokenOwnerName(state, input.parentNames, input.language),
    soloCalendarName: input.soloCalendarName,
    kid: split?.kid ?? onlyKid ?? null,
    eventLabel: split?.event ?? input.title?.trim() ?? null,
    claimantNames: yesNames(state, input.parentNames),
    spokenUserIds: state ? [...new Set(state.claims.map((row) => row.userId))] : [],
    childFirstNames: input.childFirstNames,
  };
}

/** One booking's venue, keyed to the calendar event it is ON. */
export interface BookingVenue {
  /** The calendar event id (`parent_calendar_blocks.event_id`) the booking is linked to. */
  eventKey: string;
  startsAt: number;
  /** The provider's own location string, verbatim. */
  place: string | null;
  /** The street address the booking's own confirmation email gave for the place
   * (`activity_bookings.address`), or null, and the text gives the place name only. */
  address: string | null;
  /** The session identity, for the multi-family shared-activity check. */
  sessionKey: string | null;
}

/**
 * VENUES FROM BOOKINGS. `activity_bookings.location` came from the provider's
 * confirmation or the registration, so it is the activity's own record. A booking
 * attaches only through its OWN event link (`event_id` → `family_events` → the
 * calendar event id) AND the same first session instant, so an unrelated booking at
 * the same start time cannot lend its venue.
 */
async function bookingVenues(database: Database, familyId: string): Promise<BookingVenue[]> {
  const rows = await database
    .select({
      familyId: schema.activityBookings.familyId,
      firstSessionAt: schema.activityBookings.firstSessionAt,
      location: schema.activityBookings.location,
      address: schema.activityBookings.address,
      sessionKey: schema.activityBookings.sessionKey,
      cancelledAt: schema.activityBookings.cancelledAt,
      eventId: schema.activityBookings.eventId,
    })
    .from(schema.activityBookings)
    .where(eq(schema.activityBookings.familyId, familyId));
  const linked = rows.filter((row) => row.eventId);
  if (linked.length === 0) return [];
  const calendarIds = await householdEventCalendarIds(database, familyId);
  const venues: BookingVenue[] = [];
  for (const row of linked) {
    if (row.familyId !== familyId || row.cancelledAt || !row.firstSessionAt) continue;
    for (const eventKey of calendarIds.get(row.eventId as string) ?? []) {
      venues.push({
        eventKey,
        startsAt: row.firstSessionAt.getTime(),
        place: row.location?.trim() || null,
        address: row.address?.trim() || null,
        sessionKey: row.sessionKey,
      });
    }
  }
  return venues;
}

/**
 * The other families in this group's chat, and the sessions each holds. Empty for a
 * family's own group. Read at send time, every sweep.
 */
async function sharedGroupSessions(
  database: Database,
  familyId: string,
  chatId: string | null,
): Promise<Array<Set<string>>> {
  if (!chatId) return [];
  const joins = await database
    .select({
      familyId: schema.linqMultiFamilyJoins.familyId,
      chatId: schema.linqMultiFamilyJoins.chatId,
      joinedAt: schema.linqMultiFamilyJoins.joinedAt,
      leftAt: schema.linqMultiFamilyJoins.leftAt,
    })
    .from(schema.linqMultiFamilyJoins)
    .where(eq(schema.linqMultiFamilyJoins.chatId, chatId));
  const others = [
    ...new Set(
      joins
        .filter((row) => row.chatId === chatId && row.joinedAt != null && row.leftAt == null)
        .map((row) => row.familyId)
        .filter((id) => id !== familyId),
    ),
  ];
  const sessions: Array<Set<string>> = [];
  for (const other of others) {
    const rows = await database
      .select({
        familyId: schema.activityBookings.familyId,
        sessionKey: schema.activityBookings.sessionKey,
        cancelledAt: schema.activityBookings.cancelledAt,
      })
      .from(schema.activityBookings)
      .where(eq(schema.activityBookings.familyId, other));
    sessions.push(
      new Set(
        rows
          .filter((row) => row.familyId === other && !row.cancelledAt && row.sessionKey)
          .map((row) => row.sessionKey as string),
      ),
    );
  }
  return sessions;
}

/**
 * The venue for one calendar event, or null. The booking must be linked to THIS
 * event and start at its instant; two such bookings that disagree are no venue. In a
 * multi-family group (`otherFamilies` non-empty) the venue goes only when every other
 * family there holds the same session: the activity the group shares.
 */
export function venueFor(
  venues: readonly BookingVenue[],
  eventKey: string,
  startsAt: Date,
  otherFamilies: ReadonlyArray<ReadonlySet<string>> = [],
): DutyOccasion['venue'] {
  const hits = venues.filter((v) => v.eventKey === eventKey && v.startsAt === startsAt.getTime());
  const first = hits[0];
  if (!first?.place) return null;
  if (hits.some((v) => v.place !== first.place || v.address !== first.address)) return null;
  if (otherFamilies.length > 0) {
    const key = first.sessionKey;
    if (!key || hits.some((v) => v.sessionKey !== key)) return null;
    if (!otherFamilies.every((held) => held.has(key))) return null;
  }
  return { name: first.place, address: first.address };
}

async function buildOccasions(
  database: Database,
  familyId: string,
  home: Pick<
    Household,
    'childNames' | 'childFirstNames' | 'teenNames' | 'parentNames' | 'language' | 'chatId'
  >,
  now: Date,
): Promise<{
  occasions: DutyOccasion[];
  open: OpenDutyQuestion | null;
  facts: AskFact[];
  stopAsking: boolean;
}> {
  const facts = await loadLogisticFacts(database, familyId);
  const openFact = facts.find((row) => row.factKey === DUTY_OPEN_FACT_KEY);
  const stopFact = facts.find((row) => row.factKey === DUTY_STOP_ASKING_KEY);
  const stopAsking = dutyStopAskingActive(stopFact?.factValue, now);
  const reasked = new Set(
    facts.filter((row) => row.factKey.startsWith(DUTY_REASK_PREFIX)).map((row) => row.factKey),
  );
  const duties = facts
    .map((row) => ({ row, state: dutyStateFromFact(row.factKey, row.factValue) }))
    .filter((row): row is { row: AskFact; state: DutyState } => row.state !== null);

  const blocks = await database
    .select({
      eventId: schema.parentCalendarBlocks.eventId,
      userId: schema.parentCalendarBlocks.userId,
      startAt: schema.parentCalendarBlocks.startAt,
      endAt: schema.parentCalendarBlocks.endAt,
      title: schema.parentCalendarBlocks.title,
      status: schema.parentCalendarBlocks.status,
      kidRelated: schema.parentCalendarBlocks.kidRelated,
      familyId: schema.parentCalendarBlocks.familyId,
      standing: schema.parentCalendarBlocks.calendarStanding,
      childName: schema.children.name,
      childId: schema.parentCalendarBlocks.childId,
    })
    .from(schema.parentCalendarBlocks)
    .leftJoin(schema.children, eq(schema.children.id, schema.parentCalendarBlocks.childId))
    .where(eq(schema.parentCalendarBlocks.familyId, familyId));
  // VIL-651: an unanswered invite is not asked about, a row stored against a teen is left
  // out, and only the parent's own or organized event lends its title to the group.
  const kidBlocks = withoutTeenTitles(
    blocks.filter(
      (row) =>
        row.familyId === familyId &&
        row.standing !== 'invited' &&
        !(row.childName !== null && teenNameIn(row.childName, home.teenNames)),
    ),
    home.childNames,
    home.teenNames,
  )
    .filter((row) => row.kidRelated)
    .map((row) => ({ ...row, title: spokenBlockTitle(row.standing, row.title) }));
  const byEvent = new Map<string, typeof kidBlocks>();
  for (const block of kidBlocks) {
    const list = byEvent.get(block.eventId) ?? [];
    list.push(block);
    byEvent.set(block.eventId, list);
  }

  const venueRows = await bookingVenues(database, familyId);
  const otherFamilies = await sharedGroupSessions(database, familyId, home.chatId);
  const occasions: DutyOccasion[] = [];
  for (const [eventKey, rows] of byEvent) {
    const active = rows.filter((row) => row.status !== 'cancelled');
    const cancelled = active.length === 0 && rows.some((row) => row.status === 'cancelled');
    const sample = active[0] ?? rows[0];
    if (!sample?.startAt) continue;
    const title = sample.title;
    const calendarUsers = [
      ...new Set(active.map((row) => row.userId).filter((id): id is string => Boolean(id))),
    ];
    const soloCalendarName =
      calendarUsers.length === 1 ? (home.parentNames[calendarUsers[0] as string] ?? null) : null;
    const matching = duties.filter((row) => row.state.eventKey === eventKey);
    const childIds = [
      ...new Set(active.map((row) => row.childId).filter((id): id is string => Boolean(id))),
    ];
    const shared = {
      eventKey,
      startsAt: sample.startAt,
      endsAt: sample.endAt ?? null,
      title,
      cancelled,
      childNames: home.childNames,
      childFirstNames: home.childFirstNames,
      parentNames: home.parentNames,
      soloCalendarName,
      language: home.language,
      venue: venueFor(venueRows, eventKey, sample.startAt, otherFamilies),
      childId: childIds.length === 1 ? (childIds[0] ?? null) : null,
    };
    if (matching.length === 0) {
      const role = roleFromTitle(title);
      occasions.push(
        occasionFor({
          ...shared,
          role,
          state: null,
          reasked: reasked.has(reaskKey(eventKey, role)),
        }),
      );
      continue;
    }
    for (const duty of matching) {
      occasions.push(
        occasionFor({
          ...shared,
          role: duty.state.role,
          state: duty.state,
          reasked: reasked.has(reaskKey(eventKey, duty.state.role)),
        }),
      );
    }
  }
  return {
    occasions,
    open: openFact ? readOpen(openFact.factValue) : null,
    facts,
    stopAsking,
  };
}

export type FamilyDutyView =
  | { skipped: 'flag_off' | 'single_parent' }
  | {
      plan: CadencePlan;
      chatId: string | null;
      parentUserId: string;
      language: ReplyLanguage;
      timeZone: string;
      open: OpenDutyQuestion | null;
      render: DutyRenderInput;
    };

export async function planFamilyDutyAsks(
  database: Database,
  input: {
    familyId: string;
    now: Date;
    bubbleLeaving: boolean;
    parentAsk?: { role: DutyRole | null; weekday: number | null } | null;
    speakerUserId?: string | null;
  },
): Promise<FamilyDutyView> {
  const dutySends = coparentDutySendsActive(input.familyId);
  const splitDuty = coparentSplitDutyActive(input.familyId);
  if (!dutySends && !splitDuty) return { skipped: 'flag_off' };
  const home = await loadHousehold(database, input.familyId, input.now);
  if (home.parentIds.length < 2 || !home.primaryUserId) return { skipped: 'single_parent' };
  const built = await buildOccasions(database, input.familyId, home, input.now);
  const local = localParts(input.now, home.timeZone);
  const splitPair = splitDuty
    ? await resolveSplitDutyPair(built.occasions, defaultTravelTimeClient())
    : null;
  const plan = planDutyCadence({
    now: input.now,
    bubbleLeaving: input.bubbleLeaving,
    open: built.open,
    occasions: built.occasions,
    parentAsk: input.parentAsk ?? null,
    localMinutes: local.minutes,
    weekday: local.weekday,
    quiet: isWithinQuietHours(
      input.now,
      home.timeZone,
      PROACTIVE_QUIET_HOURS.start,
      PROACTIVE_QUIET_HOURS.end,
    ),
    quietStartMin: quietStartMinutes(),
    timeZone: home.timeZone,
    stopAsking: built.stopAsking,
    splitPair,
  });
  if (!dutySends && splitDuty) {
    plan.sendLines = plan.sendLines.filter((row) => row.mode === 'split_duty');
    plan.foldLines = plan.foldLines.filter((row) => row.mode === 'split_duty');
  }
  return {
    plan,
    chatId: home.chatId,
    parentUserId: home.primaryUserId,
    language: home.language,
    timeZone: home.timeZone,
    open: built.open,
    render: {
      now: input.now,
      timeZone: home.timeZone,
      language: home.language,
      occasions: built.occasions,
      parentIds: home.parentIds,
      parentNames: home.parentNames,
      childFirstNames: home.childFirstNames,
      speakerName: input.speakerUserId ? (home.parentNames[input.speakerUserId] ?? null) : null,
      open: built.open,
    },
  };
}

export interface DutyRenderInput {
  now: Date;
  timeZone: string;
  language: ReplyLanguage;
  occasions: readonly DutyOccasion[];
  parentIds: readonly string[];
  parentNames: Readonly<Record<string, string>>;
  childFirstNames: readonly string[];
  speakerName: string | null;
  open: OpenDutyQuestion | null;
}

function thisWeek(now: Date, startsAt: Date, timeZone: string): boolean {
  const start = localYmd(now, timeZone);
  const event = localYmd(startsAt, timeZone);
  return event >= start && event < addCalendarDays(start, 7);
}

function occasionForLine(line: CadenceLine, ctx: DutyRenderInput): DutyOccasion | undefined {
  if (!line.eventKey) return undefined;
  return ctx.occasions.find((row) => row.eventKey === line.eventKey && row.role === line.role);
}

function silentParentName(ctx: DutyRenderInput, occasion: DutyOccasion | undefined): string | null {
  if (!occasion) return null;
  const spoken = new Set(occasion.spokenUserIds ?? []);
  const quiet = ctx.parentIds.filter((id) => !spoken.has(id));
  if (quiet.length !== 1) return null;
  const only = quiet[0];
  return only ? (ctx.parentNames[only] ?? null) : null;
}

function paramsFor(line: CadenceLine, ctx: DutyRenderInput): DutyCopyParams | null {
  if (line.mode === 'week_overview') {
    const entries: DutyWeekEntry[] = ctx.occasions
      .filter((row) => row.source !== 'email' && !row.cancelled)
      .filter((row) => thisWeek(ctx.now, row.startsAt, ctx.timeZone))
      .slice()
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
      .flatMap((row) => {
        const day = dutyWeekdayName(row.startsAt, ctx.timeZone, ctx.language);
        const event = row.eventLabel?.trim();
        if (!event) return [];
        return [{ day, event, name: row.spokenName ?? null }];
      });
    if (entries.length === 0) return null;
    return { list: dutyWeekFacts(entries) };
  }
  const occasion = occasionForLine(line, ctx);
  if (!occasion) return null;
  const day = dutyWeekdayName(occasion.startsAt, ctx.timeZone, ctx.language);
  const time = dutyClockLabel(occasion.startsAt, ctx.timeZone, ctx.language);
  const kid = occasion.kid ?? null;
  const event = occasion.eventLabel ?? null;
  if (line.mode === 'which_kid') {
    const name = ctx.speakerName ?? occasion.soloCalendarName ?? null;
    const kids = formatDutyKids(occasion.childFirstNames ?? ctx.childFirstNames, ctx.language);
    if (!name || !kids) return null;
    return { name, kids };
  }
  if (line.mode === 'both_claimed') {
    const parentA = occasion.claimantNames?.[0];
    const parentB = occasion.claimantNames?.[1];
    if (!event || !parentA || !parentB) return null;
    return { event, day, parentA, parentB };
  }
  if (line.mode === 'silent_parent') {
    const name = silentParentName(ctx, occasion);
    if (!name || !event) return null;
    return { name, event, day };
  }
  if (line.mode === 'night_before') {
    if (!occasion.spokenName || !kid || !event) return null;
    return { name: occasion.spokenName, kid, event, time };
  }
  if (line.mode === 'reask_48h') {
    if (!kid || !event) return null;
    return { kid, event, day, time };
  }
  if (line.mode === 'parent_initiated') {
    if (!kid || !event) return null;
    return occasion.spokenName
      ? { name: occasion.spokenName, kid, event, day, time }
      : { kid, event, day, time };
  }
  if (line.mode === 'split_duty') {
    const peer = line.peerEventKey
      ? ctx.occasions.find((row) => row.eventKey === line.peerEventKey)
      : undefined;
    if (!peer) return null;
    const items = [occasion, peer].map((row) => {
      const itemDay = dutyWeekdayName(row.startsAt, ctx.timeZone, ctx.language);
      const itemTime = dutyClockLabel(row.startsAt, ctx.timeZone, ctx.language);
      const itemKid = row.kid?.trim();
      const itemEvent = row.eventLabel?.trim();
      if (!itemKid || !itemEvent) return null;
      const venue = row.venue?.address?.trim() || row.venue?.name?.trim() || null;
      return venue
        ? `${itemDay} ${itemKid} ${itemEvent} ${itemTime} ${venue}`
        : `${itemDay} ${itemKid} ${itemEvent} ${itemTime}`;
    });
    if (items.some((item) => !item)) return null;
    return { list: items.join('; ') };
  }
  return null;
}

function planOne(line: CadenceLine, ctx: DutyRenderInput): DutyLinePlan | null {
  const params = paramsFor(line, ctx);
  if (!params) return null;
  try {
    return dutyLinePlan(line.mode, params);
  } catch {
    return null;
  }
}

function dutyFacts(
  lines: readonly CadenceLine[],
  ctx: DutyRenderInput,
  open: OpenDutyQuestion | null,
): string[] {
  const facts: string[] = [];
  for (const line of lines) {
    const params = paramsFor(line, ctx);
    if (!params) continue;
    for (const value of Object.values(params)) {
      if (typeof value === 'string' && value.trim()) facts.push(value.trim());
    }
  }
  // The model reads how many asks went unanswered. The count does not hold the send.
  if (open && open.unanswered > 0) facts.push(`${open.unanswered} unanswered`);
  return facts;
}

/**
 * Rewrite one already-budgeted duty bubble. The model may not add a question
 * the locked line did not already ask. A miss holds the send.
 */
async function voiceDuty(
  database: Database,
  input: {
    familyId: string;
    language: ReplyLanguage;
    plan: DutyLinePlan;
    facts: readonly string[];
    replyClient?: AgentClient | null;
    audience?: 'group' | 'direct';
  },
): Promise<string | null> {
  const voiced = await replyProse(
    {
      client: await resolveReplyClient(input.replyClient),
      database,
      familyId: input.familyId,
      language: input.language,
      audience: input.audience ?? 'group',
      surface: 'duty',
    },
    {
      purpose: input.plan.purpose,
      questionAllowed: input.plan.questionAllowed,
      facts: input.facts,
    },
  );
  if (!voiced || !dutyCopyMayLeave(voiced)) return null;
  return voiced;
}

function englishStamp(instant: Date, timeZone: string): { date: string; time: string } {
  return {
    date: asciiSpaces(
      new Intl.DateTimeFormat('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
        timeZone,
      }).format(instant),
    ),
    time: dutyClockLabel(instant, timeZone, 'en'),
  };
}

/**
 * Facts for the night-before text. English date and clock labels are facts
 * the model restates. A missing handoff name or event is null: nothing is sent.
 */
export function dutyNightFacts(
  lines: readonly CadenceLine[],
  ctx: DutyRenderInput,
): DutyNightFacts | null {
  const night = lines.find((row) => row.mode === 'night_before');
  if (!night) return null;
  const occasion = occasionForLine(night, ctx);
  const name = occasion?.spokenName?.trim();
  const event = occasion?.eventLabel?.trim();
  if (!occasion || !name || !event) return null;
  const reask = lines.find((row) => row.mode === 'reask_48h');
  const reaskOccasion = reask ? occasionForLine(reask, ctx) : undefined;
  const reaskEvent = reaskOccasion?.eventLabel?.trim();
  const silent = lines.find((row) => row.mode === 'silent_parent');
  const silentOccasion = silent ? occasionForLine(silent, ctx) : undefined;
  const quietName = silent ? silentParentName(ctx, silentOccasion) : null;
  return {
    language: ctx.language,
    now: englishStamp(ctx.now, ctx.timeZone),
    handoff: {
      name,
      kid: occasion.kid ?? null,
      event,
      time: dutyClockLabel(occasion.startsAt, ctx.timeZone, 'en'),
      endTime: occasion.endsAt ? dutyClockLabel(occasion.endsAt, ctx.timeZone, 'en') : null,
      date: englishStamp(occasion.startsAt, ctx.timeZone).date,
      venue: occasion.venue ?? null,
    },
    unowned:
      reaskOccasion && reaskEvent
        ? {
            kid: reaskOccasion.kid ?? null,
            event: reaskEvent,
            day: dutyWeekdayName(reaskOccasion.startsAt, ctx.timeZone, 'en'),
            time: dutyClockLabel(reaskOccasion.startsAt, ctx.timeZone, 'en'),
          }
        : null,
    quiet: quietName ? { name: quietName } : null,
  };
}

/**
 * One plan for a bubble: the purposes joined, the facts the model may use, and one
 * question at most. Null when no line has its facts. There is no sentence here.
 */
export function renderDutyLines(
  lines: readonly CadenceLine[],
  ctx: DutyRenderInput,
): DutyLinePlan | null {
  if (lines.length === 0) return null;
  const plans = lines
    .map((line) => planOne(line, ctx))
    .filter((plan): plan is DutyLinePlan => plan !== null);
  if (plans.length === 0) return null;
  return {
    purpose: plans.map((plan) => plan.purpose).join('+'),
    questionAllowed: plans.some((plan) => plan.questionAllowed),
    facts: plans.flatMap((plan) => plan.facts),
  };
}

async function auditDuty(
  database: Database,
  input: { familyId: string; after: Record<string, unknown> },
): Promise<void> {
  const row = {
    familyId: input.familyId,
    actor: 'system',
    actionTaken: 'logistics_decision_recorded',
    targetTable: 'family_memory_facts',
    targetId: input.familyId,
    after: input.after,
  };
  if (typeof database.transaction === 'function') {
    await database.transaction(async (tx) => {
      await tx.insert(schema.auditLog).values(row);
    });
  } else {
    await database.insert(schema.auditLog).values(row);
  }
}

async function invalidateCancelled(
  database: Database,
  familyId: string,
  eventKeys: readonly string[],
  now: Date,
): Promise<number> {
  if (eventKeys.length === 0) return 0;
  const facts = await loadLogisticFacts(database, familyId);
  const wanted = new Set(eventKeys);
  const ids = facts
    .filter((row) => {
      const state = dutyStateFromFact(row.factKey, row.factValue);
      return state !== null && wanted.has(state.eventKey);
    })
    .map((row) => row.id);
  if (ids.length === 0) return 0;
  const audit = {
    familyId,
    actor: 'system',
    actionTaken: 'logistics_decision_recorded',
    targetTable: 'family_memory_facts',
    targetId: familyId,
    after: { kind: 'duty', invalidated: true, reason: 'event_cancelled' },
  };
  const close = { factIds: ids, closedAt: now, supersededBy: null };
  if (typeof database.transaction === 'function') {
    await database.transaction(async (tx) => {
      const closed = await closeFacts(tx, close);
      if (closed.closedFactIds.length === 0) return;
      await tx.insert(schema.auditLog).values(audit);
    });
  } else {
    const closed = await closeFacts(database, close);
    if (closed.closedFactIds.length === 0) return 0;
    await database.insert(schema.auditLog).values(audit);
  }
  return ids.length;
}

async function noteLinesSent(
  database: Database,
  input: {
    familyId: string;
    lines: readonly CadenceLine[];
    open: OpenDutyQuestion | null;
    now: Date;
  },
): Promise<void> {
  const question = input.lines.find((row) => row.opensQuestion && row.eventKey && row.role);
  const silent = input.lines.some((row) => row.namesSilentParent);
  const reasks = input.lines.filter(
    (row): row is CadenceLine & { eventKey: string; role: DutyRole } =>
      row.mode === 'reask_48h' && row.eventKey !== null && row.role !== null,
  );
  if (!question && !silent && reasks.length === 0) return;
  const eventKey = question?.eventKey ?? input.open?.eventKey;
  const role = question?.role ?? input.open?.role;
  if (eventKey && role && (question || silent)) {
    await writeFact(database, {
      familyId: input.familyId,
      childId: null,
      factType: 'logistic',
      factKey: DUTY_OPEN_FACT_KEY,
      factValue: dutyOpenValue({
        eventKey,
        role,
        unanswered: (input.open?.unanswered ?? 0) + (question ? 1 : 0),
        silentNamed: silent || input.open?.silentNamed === true,
        status: 'open',
        peerEventKey: question?.peerEventKey ?? input.open?.peerEventKey ?? null,
        split: question?.mode === 'split_duty' || input.open?.split === true,
      }),
      confidence: 1,
      inferredBy: 'coparent_duty_ask',
      heard: HALE_RECORD,
      validFrom: input.now,
    });
    await auditDuty(database, {
      familyId: input.familyId,
      after: { kind: 'duty_ask', role, opened: question !== undefined },
    });
  }
  for (const reask of reasks) {
    await writeFact(database, {
      familyId: input.familyId,
      childId: null,
      factType: 'logistic',
      factKey: reaskKey(reask.eventKey, reask.role),
      factValue: {
        schemaVersion: 1,
        kind: 'duty_reask',
        eventKey: reask.eventKey,
        role: reask.role,
      },
      confidence: 1,
      inferredBy: 'coparent_duty_ask',
      heard: HALE_RECORD,
      validFrom: input.now,
    });
    await auditDuty(database, {
      familyId: input.familyId,
      after: { kind: 'duty_reask', role: reask.role },
    });
  }
}

/** The open fact is this split ask, answered or not. The answer may name the pair either way. */
function openHoldsSplitAsk(open: OpenDutyQuestion | null, lines: readonly CadenceLine[]): boolean {
  const ask = lines.find((row) => row.mode === 'split_duty');
  if (!ask || !open?.split) return false;
  const pair = [ask.eventKey, ask.peerEventKey];
  return pair.includes(open.eventKey) && (!open.peerEventKey || pair.includes(open.peerEventKey));
}

function dutySendStopped(attempts: readonly DutySendAttempt[]): DutyDelivery {
  if (attempts.some((row) => row.kind === 'wait')) {
    return { status: 'held', reason: 'send_retry_backoff' };
  }
  if (attempts.some((row) => row.kind === 'exhausted')) {
    return { status: 'skipped', reason: SEND_RETRIES_EXHAUSTED };
  }
  return { status: 'skipped', reason: 'deduped' };
}

/** Read before any compose: a key that cannot be tried now costs no model call. */
async function dutySendBlocked(
  database: Database,
  input: { familyId: string; dedupeKeys: readonly string[]; now: Date },
): Promise<DutyDelivery | null> {
  const attempts = await Promise.all(
    input.dedupeKeys.map((dedupeKey) =>
      readDutySendAttempt(database, { familyId: input.familyId, dedupeKey, now: input.now }),
    ),
  );
  if (attempts.length === 0 || attempts.some((row) => row.kind === 'try')) return null;
  return dutySendStopped(attempts);
}

/** The row key of an answer to a parent's own "who's got pickup?", first try or retry. */
const DUTY_ANSWER_TEMPLATE_KEY = 'linq:group_duty_parent';

export async function deliverDutyGroupLine(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    text: string;
    now: Date;
    dedupeKey: string;
    templateKey: string;
    sendsActive: boolean;
    /** A model-written text. The template gate does not read it. */
    composed?: boolean;
    fetch?: typeof fetch;
  },
  ports: DutySendPorts = defaultDutySendPorts(),
): Promise<DutyDelivery> {
  if (!input.sendsActive) return { status: 'skipped', reason: 'flag_off' };
  if (input.composed) {
    if (input.text.trim() === '') return { status: 'skipped', reason: 'placeholder' };
  } else if (!dutyCopyMayLeave(input.text)) {
    return { status: 'skipped', reason: 'placeholder' };
  }
  const target = await ports.target(database, input.familyId);
  if (target.channel !== 'group') return { status: 'skipped', reason: 'no_group' };
  const verdict = await ports.gate(
    {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      kind: 'duty_ask',
      now: input.now,
    },
    ports.gatePorts(database),
  );
  if (!verdict.allowed) return { status: 'held', reason: verdict.reason };
  const attempt = await readDutySendAttempt(database, {
    familyId: input.familyId,
    dedupeKey: input.dedupeKey,
    now: input.now,
  });
  if (attempt.kind !== 'try') return dutySendStopped([attempt]);
  if (
    await isFamilySendQueued(
      database,
      input.familyId,
      familySendKey(input.dedupeKey, input.familyId),
    )
  ) {
    return { status: 'queued' };
  }
  const handedOff = await handOffProactive(
    database,
    [
      {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        kind: 'duty_ask',
        category: 'duty_ask',
        templateKey: input.templateKey,
        what: input.text,
        why: 'duty_ask',
        sourceUrl: null,
        worthlessAfter: null,
        parentRequested: false,
        dedupeKey: input.dedupeKey,
        contentClass: DUTY_CLASS,
      },
    ],
    'candidate',
  );
  if (handedOff === 'queued') {
    await database.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'proactive_cadence_queued',
      targetTable: 'families',
      targetId: input.familyId,
      after: { kind: 'duty_ask' },
    });
    return { status: 'queued' };
  }
  const body = withOptOut(input.text, verdict.optOut);
  if (!input.composed && body.includes('TODO-Design')) {
    return { status: 'skipped', reason: 'placeholder' };
  }
  // An answer is no optional ask: it is never held as one and never counted as one.
  const optionalAsk = coldStartLadderEnabled() && input.templateKey !== DUTY_ANSWER_TEMPLATE_KEY;
  if (optionalAsk) {
    const budget = await gateOptionalAsk(database, {
      familyId: input.familyId,
      now: input.now,
      sendClass: 'duty_ask',
      askKey: unscopedSendKey(input.dedupeKey, input.familyId),
    });
    if (!budget.allow) return { status: 'held', reason: 'ask_budget' };
  }
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'imessage',
      direction: 'out',
      category: 'duty_ask',
      templateKey: input.templateKey,
      dedupeKey: attempt.dedupeKey,
      providerChatId: target.chatId,
      ...dutySendClaim(input.now),
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  if (!claimed) return { status: 'skipped', reason: 'deduped' };
  let sent: { providerMessageId: string };
  try {
    sent = await ports.send({
      chatId: target.chatId,
      text: body,
      sendKey: attempt.sendKey,
      fetch: input.fetch,
    });
  } catch (err) {
    const code = err instanceof LinqSendError ? err.code : 'unknown';
    const final = isLastDutySendTry(attempt.attempt);
    await settleDutySendFailure(database, {
      familyId: input.familyId,
      claimId: claimed.id,
      code: dutyFailureCode(err),
      attempt: attempt.attempt,
      surface: 'ask',
      audience: null,
      final,
      pager: ports.pager ?? defaultDutyPager(database),
    });
    return { status: 'not_sent', reason: final ? SEND_RETRIES_EXHAUSTED : code };
  }
  await markDutySendAccepted(database, {
    familyId: input.familyId,
    claimId: claimed.id,
    now: input.now,
    providerMessageId: sent.providerMessageId,
    attempt: attempt.attempt,
    surface: 'ask',
    audience: null,
  });
  if (optionalAsk) {
    await recordOptionalAsk(database, {
      familyId: input.familyId,
      now: input.now,
      sendClass: 'duty_ask',
      askKey: unscopedSendKey(input.dedupeKey, input.familyId),
    });
  }
  return { status: 'sent', chatId: target.chatId };
}

export interface DutyDirectTarget {
  parentUserId: string;
  phone: string;
  /** Linq's key for this try (see `DutySendAttempt`). */
  sendKey: string;
  dedupeKey: string;
  attempt: number;
}

/**
 * VIL-661 · who a split ask could reach on a 1:1, read so a parent on hold costs no model
 * call. Not the permission to send: deliverDutyDirectLines reads each gate again at the
 * send. `askedAlready`: Linq has accepted this ask for at least one parent, so what is
 * left is a retry to the others.
 */
async function dutyDirectReach(
  database: Database,
  input: {
    familyId: string;
    parentUserIds: readonly string[];
    dedupeKey: string;
    now: Date;
  },
  ports: DutySendPorts,
): Promise<{ targets: DutyDirectTarget[]; askedAlready: boolean; stopped: DutyDelivery }> {
  if (!ports.sendDirect) {
    return { targets: [], askedAlready: false, stopped: { status: 'skipped', reason: 'no_group' } };
  }
  const rows = await readDutyAskRows(database, input);
  if (dutyDoorAccepted(rows, input.dedupeKey)) {
    return { targets: [], askedAlready: true, stopped: { status: 'skipped', reason: 'deduped' } };
  }
  if (dutyDoorClosesOther(rows, input.dedupeKey)) {
    return {
      targets: [],
      askedAlready: false,
      stopped: { status: 'held', reason: 'send_retry_backoff' },
    };
  }
  const askedAlready = input.parentUserIds.some((id) =>
    dutyDoorAccepted(rows, `${input.dedupeKey}:${id}`),
  );
  const gatePorts = ports.gatePorts(database);
  const targets: DutyDirectTarget[] = [];
  const closed: DutySendAttempt[] = [];
  let held: ProactiveHoldReason | null = null;
  for (const parentUserId of input.parentUserIds) {
    const phone = await resolveSendablePhone(database, parentUserId);
    if (!phone) continue;
    const attempt = dutyDoorAttempt(rows, `${input.dedupeKey}:${parentUserId}`, input.now);
    if (attempt.kind !== 'try') {
      closed.push(attempt);
      continue;
    }
    const verdict = await ports.gate(
      { familyId: input.familyId, parentUserId, kind: 'duty_ask', now: input.now },
      gatePorts,
    );
    if (!verdict.allowed) {
      held ??= verdict.reason;
      continue;
    }
    targets.push({
      parentUserId,
      phone,
      sendKey: attempt.sendKey,
      dedupeKey: attempt.dedupeKey,
      attempt: attempt.attempt,
    });
  }
  const stopped: DutyDelivery = held
    ? { status: 'held', reason: held }
    : closed.length > 0
      ? dutySendStopped(closed)
      : { status: 'skipped', reason: 'no_group' };
  return { targets, askedAlready, stopped };
}

/** The same model-written split ask, to each parent on Linq 1:1 when there is no group. */
export async function deliverDutyDirectLines(
  database: Database,
  input: {
    familyId: string;
    targets: readonly DutyDirectTarget[];
    text: string;
    now: Date;
    templateKey: string;
    fetch?: typeof fetch;
  },
  ports: DutySendPorts,
): Promise<DutyDelivery> {
  if (!ports.sendDirect) return { status: 'skipped', reason: 'no_group' };
  if (input.text.trim() === '') return { status: 'skipped', reason: 'placeholder' };
  const pager = ports.pager ?? defaultDutyPager(database);
  const gatePorts = ports.gatePorts(database);
  let reached: string | null = null;
  let held: ProactiveHoldReason | null = null;
  let retrying = false;
  let dropped = false;
  for (const target of input.targets) {
    // An opt-out can land during the compose or the send before this one.
    const verdict = await ports.gate(
      {
        familyId: input.familyId,
        parentUserId: target.parentUserId,
        kind: 'duty_ask',
        now: input.now,
      },
      gatePorts,
    );
    if (!verdict.allowed) {
      held ??= verdict.reason;
      console.info(
        { familyId: input.familyId, reason: verdict.reason },
        'duty: a parent was held at send, not texted',
      );
      continue;
    }
    const [claimed] = await database
      .insert(schema.channelMessages)
      .values({
        familyId: input.familyId,
        parentUserId: target.parentUserId,
        channel: 'imessage',
        direction: 'out',
        category: 'duty_ask',
        templateKey: input.templateKey,
        dedupeKey: target.dedupeKey,
        ...dutySendClaim(input.now),
      })
      .onConflictDoNothing()
      .returning({ id: schema.channelMessages.id });
    if (!claimed) {
      retrying = true;
      continue;
    }
    let sent: { providerMessageId: string };
    try {
      sent = await ports.sendDirect({
        to: target.phone,
        text: withOptOut(input.text, verdict.optOut),
        sendKey: target.sendKey,
        fetch: input.fetch,
      });
    } catch (err) {
      const final = isLastDutySendTry(target.attempt);
      await settleDutySendFailure(database, {
        familyId: input.familyId,
        claimId: claimed.id,
        code: dutyFailureCode(err),
        attempt: target.attempt,
        surface: 'ask',
        audience: target.parentUserId,
        final,
        pager,
      });
      if (final) dropped = true;
      else retrying = true;
      continue;
    }
    await markDutySendAccepted(database, {
      familyId: input.familyId,
      claimId: claimed.id,
      now: input.now,
      providerMessageId: sent.providerMessageId,
      attempt: target.attempt,
      surface: 'ask',
      audience: target.parentUserId,
    });
    reached = target.phone;
  }
  if (reached) {
    return { status: 'sent', chatId: reached, ...(held ? { held } : {}) };
  }
  if (retrying) return { status: 'not_sent', reason: 'send_retrying' };
  if (dropped) return { status: 'not_sent', reason: SEND_RETRIES_EXHAUSTED };
  if (held) return { status: 'held', reason: held };
  return { status: 'skipped', reason: 'no_group' };
}

function dutyAskKey(familyId: string, line: CadenceLine | undefined, ymd: string): string {
  return familySendKey(
    `${DUTY_ASK_KEY_PREFIX}${line?.mode ?? 'none'}:${line?.eventKey ?? 'none'}:${line?.role ?? 'none'}:${ymd}`,
    familyId,
  ).dedupeKey;
}

async function applyNightBefore(
  database: Database,
  input: {
    familyId: string;
    now: Date;
    view: Exclude<FamilyDutyView, { skipped: 'flag_off' | 'single_parent' }>;
    lines: readonly CadenceLine[];
    templateKey: string;
    ports?: DutySendPorts;
    replyClient?: AgentClient | null;
    composeNight?: typeof composeDutyNight;
  },
): Promise<DutyDelivery> {
  const facts = dutyNightFacts(input.lines, input.view.render);
  if (!facts) {
    console.error(
      { familyId: input.familyId, outcome: 'duty_night_unwritten', reason: 'facts_missing' },
      'duty night: nothing sent',
    );
    return { status: 'held', reason: 'model_unsent' };
  }
  const dedupeKey = dutyAskKey(
    input.familyId,
    input.lines[0],
    localYmd(input.now, input.view.timeZone),
  );
  const blocked = await dutySendBlocked(database, {
    familyId: input.familyId,
    dedupeKeys: [dedupeKey],
    now: input.now,
  });
  if (blocked) return blocked;
  const client = await resolveReplyClient(input.replyClient);
  if (!client) {
    console.error(
      { familyId: input.familyId, outcome: 'duty_night_unwritten', reason: 'client_unavailable' },
      'duty night: nothing sent',
    );
    return { status: 'held', reason: 'model_unsent' };
  }
  const compose = input.composeNight ?? composeDutyNight;
  const text = await compose(client, facts, input.familyId);
  if (!text) return { status: 'held', reason: 'model_unsent' };
  const delivered = await deliverDutyGroupLine(
    database,
    {
      familyId: input.familyId,
      parentUserId: input.view.parentUserId,
      text,
      now: input.now,
      dedupeKey,
      templateKey: input.templateKey,
      sendsActive: true,
      composed: true,
    },
    input.ports,
  );
  if (delivered.status === 'sent') {
    const noted = input.lines.filter((row) => {
      if (row.mode === 'reask_48h') return facts.unowned !== null;
      if (row.mode === 'silent_parent') return facts.quiet !== null;
      return true;
    });
    await noteLinesSent(database, {
      familyId: input.familyId,
      lines: noted,
      open: input.view.open,
      now: input.now,
    });
  }
  return delivered;
}

async function applyPlan(
  database: Database,
  input: {
    familyId: string;
    now: Date;
    view: Exclude<FamilyDutyView, { skipped: 'flag_off' | 'single_parent' }>;
    lines: readonly CadenceLine[];
    templateKey: string;
    ports?: DutySendPorts;
    replyClient?: AgentClient | null;
    composeNight?: typeof composeDutyNight;
  },
): Promise<DutyDelivery> {
  if (input.lines.some((row) => row.mode === 'night_before')) {
    return applyNightBefore(database, input);
  }
  const ports = input.ports ?? defaultDutySendPorts();
  const split = input.lines.some((row) => row.mode === 'split_duty');
  const target = split ? await ports.target(database, input.familyId) : null;
  const audience = target?.channel === 'legacy' ? 'direct' : 'group';
  const dedupeKey = dutyAskKey(
    input.familyId,
    input.lines[0],
    localYmd(input.now, input.view.timeZone),
  );
  const reach =
    split && audience === 'direct'
      ? await dutyDirectReach(
          database,
          {
            familyId: input.familyId,
            parentUserIds: input.view.render.parentIds,
            dedupeKey,
            now: input.now,
          },
          ports,
        )
      : null;
  const askedAlready = reach?.askedAlready === true;
  // A crash after a parent's copy was accepted can skip this write. That parent can answer
  // now, so the question opens here whatever happens to the other parent's send.
  if (askedAlready && !openHoldsSplitAsk(input.view.open, input.lines)) {
    await noteLinesSent(database, {
      familyId: input.familyId,
      lines: input.lines,
      open: input.view.open,
      now: input.now,
    });
  }
  if (reach) {
    if (reach.targets.length === 0) return reach.stopped;
  } else {
    const blocked = await dutySendBlocked(database, {
      familyId: input.familyId,
      dedupeKeys: [dedupeKey],
      now: input.now,
    });
    if (blocked) return blocked;
  }
  // A parent being retried has not seen this question. It reaches them as a first ask: no
  // count of unanswered asks, and no line naming who has not replied.
  const lines = askedAlready ? input.lines.filter((row) => !row.namesSilentParent) : input.lines;
  const plan = renderDutyLines(lines, input.view.render);
  if (!plan) return { status: 'skipped', reason: 'placeholder' };
  const text = await voiceDuty(database, {
    familyId: input.familyId,
    language: input.view.render.language,
    plan,
    facts: dutyFacts(lines, input.view.render, askedAlready ? null : input.view.open),
    replyClient: input.replyClient,
    audience,
  });
  if (!text) return { status: 'held', reason: 'model_unsent' };
  const delivered = reach
    ? await deliverDutyDirectLines(
        database,
        {
          familyId: input.familyId,
          targets: reach.targets,
          text,
          now: input.now,
          templateKey: input.templateKey,
        },
        ports,
      )
    : await deliverDutyGroupLine(
        database,
        {
          familyId: input.familyId,
          parentUserId: input.view.parentUserId,
          text,
          now: input.now,
          dedupeKey,
          templateKey: input.templateKey,
          sendsActive: true,
        },
        ports,
      );
  if (delivered.status === 'sent' && !askedAlready) {
    await noteLinesSent(database, {
      familyId: input.familyId,
      lines: input.lines,
      open: input.view.open,
      now: input.now,
    });
  }
  return delivered;
}

export async function sweepDutyAsks(
  database: Database,
  input: {
    now?: Date;
    ports?: DutySendPorts;
    replyClient?: AgentClient | null;
    composeNight?: typeof composeDutyNight;
  } = {},
): Promise<DutySweepResult> {
  const now = input.now ?? new Date();
  const pager = input.ports?.pager ?? defaultDutyPager(database);
  if (!coparentDutySendsArmed() && !coparentSplitDutyArmed()) {
    if (coparentDutyMemoryEnabled()) {
      await settleStrandedDutySends(database, {
        now,
        pager,
        offered: new Set(),
        readOpenQuestion: (familyId) => readOpenDutyFact(database, familyId),
      });
    }
    return emptyDutySweep(false);
  }
  const result = emptyDutySweep(true);
  const offered = new Set<string>();
  const families = await database
    .select({ id: schema.families.id, linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families);
  for (const family of families) {
    const sends = coparentDutySendsActive(family.id);
    const split = coparentSplitDutyActive(family.id);
    if (!sends && !split) continue;
    if (!family.linqGroupChatId && !split) continue;
    result.considered += 1;
    const view = await planFamilyDutyAsks(database, {
      familyId: family.id,
      now,
      bubbleLeaving: false,
    });
    if ('skipped' in view) {
      result.skipped += 1;
      continue;
    }
    result.invalidated += await invalidateCancelled(
      database,
      family.id,
      view.plan.invalidateEventKeys,
      now,
    );
    if (view.plan.sendLines.length === 0) {
      if (view.plan.held) result.held += 1;
      continue;
    }
    if (!view.chatId && !view.plan.sendLines.some((row) => row.mode === 'split_duty')) {
      result.skipped += 1;
      continue;
    }
    offered.add(
      dutySendScope(
        family.id,
        dutyAskKey(family.id, view.plan.sendLines[0], localYmd(now, view.timeZone)),
      ),
    );
    const delivered = await applyPlan(database, {
      familyId: family.id,
      now,
      view,
      lines: view.plan.sendLines,
      templateKey: view.plan.sendLines.some((row) => row.mode === 'parent_initiated')
        ? DUTY_ANSWER_TEMPLATE_KEY
        : 'linq:group_duty_night_before',
      ports: input.ports,
      replyClient: input.replyClient,
      composeNight: input.composeNight,
    });
    if (delivered.status === 'sent') result.sent += 1;
    else if (delivered.status === 'held') result.held += 1;
    else result.skipped += 1;
  }
  await settleStrandedDutySends(database, {
    now,
    pager,
    offered,
    readOpenQuestion: (familyId) => readOpenDutyFact(database, familyId),
  });
  return result;
}

export async function dutyOverviewForWeeklyBubble(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    now: Date;
    replyClient?: AgentClient | null;
  },
): Promise<{ text: string; commit: () => Promise<void> } | null> {
  // The weekly bubble is already addressed to this parent. The fold does not
  // open a second recipient.
  void input.parentUserId;
  if (!coparentDutySendsActive(input.familyId) && !coparentSplitDutyActive(input.familyId))
    return null;
  const view = await planFamilyDutyAsks(database, {
    familyId: input.familyId,
    now: input.now,
    bubbleLeaving: true,
  });
  if ('skipped' in view) return null;
  const plan = renderDutyLines(view.plan.foldLines, view.render);
  if (!plan) return null;
  const text = await voiceDuty(database, {
    familyId: input.familyId,
    language: view.render.language,
    plan,
    facts: dutyFacts(view.plan.foldLines, view.render, view.open),
    replyClient: input.replyClient,
  });
  if (!text) return null;
  return {
    text,
    commit: async () => {
      await noteLinesSent(database, {
        familyId: input.familyId,
        lines: view.plan.foldLines,
        open: view.open,
        now: input.now,
      });
    },
  };
}

export async function answerParentDutyAsk(
  database: Database,
  input: {
    familyId: string;
    actorUserId: string;
    text: string;
    now: Date;
    extract?: DutyExtractor;
    ports?: DutySendPorts;
    replyClient?: AgentClient | null;
  },
): Promise<
  | {
      skipped:
        | 'flag_off'
        | 'no_match'
        | 'single_parent'
        | 'no_event'
        | 'open_question'
        | 'stop_asking';
    }
  | { delivery: DutyDelivery }
> {
  if (!coparentDutySendsActive(input.familyId)) return { skipped: 'flag_off' };
  if (matchDutyStopAsking(input.text)) {
    await writeFact(database, {
      familyId: input.familyId,
      childId: null,
      factType: 'logistic',
      factKey: DUTY_STOP_ASKING_KEY,
      factValue: {
        schemaVersion: 1,
        kind: 'duty_stop_asking',
        until: new Date(input.now.getTime() + DUTY_STOP_ASKING_MS).toISOString(),
        byUserId: input.actorUserId,
      },
      confidence: 1,
      inferredBy: 'coparent_duty_ask',
      heard: { in: 'family', userId: input.actorUserId },
      validFrom: input.now,
    });
    await auditDuty(database, {
      familyId: input.familyId,
      after: { kind: 'duty_stop_asking', days: 30 },
    });
    return { skipped: 'stop_asking' };
  }
  let ask = matchParentDutyAsk(input.text);
  if (!ask && input.extract) {
    if (!dutyExtractorMayRun({ sendsActive: true })) return { skipped: 'flag_off' };
    await auditDuty(database, { familyId: input.familyId, after: { kind: 'duty_llm' } });
    try {
      const extracted = await input.extract({
        text: input.text,
        speakerUserId: input.actorUserId,
        parents: [],
      });
      const slot = extracted?.slots[0];
      if (!extracted?.question || !slot) return { skipped: 'no_match' };
      ask = { role: slot.role, weekday: null };
    } catch {
      return { skipped: 'no_match' };
    }
  }
  if (!ask) return { skipped: 'no_match' };
  const view = await planFamilyDutyAsks(database, {
    familyId: input.familyId,
    now: input.now,
    bubbleLeaving: false,
    parentAsk: ask,
    speakerUserId: input.actorUserId,
  });
  if ('skipped' in view) return { skipped: view.skipped };
  if (view.plan.sendLines.length === 0) {
    if (view.plan.held === 'open_question') return { skipped: 'open_question' };
    if (view.plan.held === 'quiet_hours')
      return { delivery: { status: 'held', reason: 'quiet_hours' } };
    return { skipped: 'no_event' };
  }
  const delivery = await applyPlan(database, {
    familyId: input.familyId,
    now: input.now,
    view,
    lines: view.plan.sendLines,
    templateKey: DUTY_ANSWER_TEMPLATE_KEY,
    ports: input.ports,
    replyClient: input.replyClient,
  });
  return { delivery };
}
