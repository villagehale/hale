import type { AgentClient } from '@hale/agent';
import { type CalendarStanding, type Database, householdFamilyEvent, schema } from '@hale/db';
import { and, eq, gt, inArray, isNotNull, isNull, lte, or } from 'drizzle-orm';
import { type FamilySendKey, familySendKey, providerPollKey } from '~/lib/channel/family-send-key';
import { type ReplyLanguage, localeFor } from '~/lib/channel/language';
import { acceptedStatus, dedupeActive, familySendSpent } from '~/lib/channel/ledger';
import { resolveMessagingDoor } from '~/lib/channel/messaging-door';
import { withOptOut } from '~/lib/channel/opt-out';
import { assertProactiveSendAllowed, buildOutboundGatePorts } from '~/lib/channel/outbound-gate';
import {
  deliverParentText,
  parentSendReceiptEnabled,
  parentSendSpent,
} from '~/lib/channel/parent-send';
import {
  handOffProactive,
  isFamilySendQueued,
  isQueuedForDecider,
} from '~/lib/channel/proactive/queue';
import { type ContentClass, teenChildIds } from '~/lib/channel/role-scope';
import { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import type { CalendarChange } from '~/lib/integrations/calendar-alert';
import { judgeKidRelevance, loadNotMineHints } from '~/lib/integrations/kid-relevance/judge';
import { failurePageOpsPager } from '~/lib/monitoring/failure-page';
import {
  crossParentClashEnabled,
  linqGroupConflictAlertsEnabled,
  linqGroupCoparentEnabled,
  linqPollsEnabled,
} from './config';
import { crossParentClashLineInput } from './cross-parent-clash';
import { sharedCrossParentClashWriter } from './cross-parent-clash-voice';
import { groupAudienceAllows } from './group-audience';
import {
  type ClashBusy,
  type ClashPerson,
  type ClashPlan,
  type GroupClash,
  clashCalendar,
  clashCrossParent,
  clashPollOffer,
  clashPollOptions,
  crossParentClashDedupeKey,
  findGroupClashes,
  groupConflictLineInput,
  watchedPlan,
} from './group-conflict';
import { sharedGroupConflictWriter } from './group-conflict-voice';
import {
  type GroupPickupClaimReader,
  pickupCandidates,
  pickupClaimAction,
  pickupDecisionKey,
} from './group-pickup-claim';
import { sharedGroupPickupClaimReader } from './group-pickup-claim-reader';
import { groupTurnReadContext } from './group-turn-reader';
import {
  classifyKidCalendarItem,
  splitKidEvent,
  spokenBlockTitle,
  titleForStorage,
  withoutTeenTitles,
} from './kid-event';

export { classifyKidCalendarItem, splitKidEvent, titleForStorage };
import {
  createOutboundTransport,
  failedSendPatch,
  readSendRefusal,
  sendLinqChatMessage,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import {
  groupBothFreeText,
  groupConflictText,
  groupHandoffText,
  groupKidEventText,
  groupPostEventText,
} from './group-coparent-copy';
import {
  type LogisticsSlot,
  type RememberedLogistics,
  bothFreeDay,
  bothFreeFactKey,
  bothFreePollOptions,
  bothFreePrompt,
  isFigureItOutLine,
  loadRememberedLogistics,
  readSlotReply,
  readWhoTakesReply,
  rememberedWhoTakes,
  whoTakesChangedSince,
  whoTakesFactKey,
  whoTakesPollOptions,
  whoTakesPrompt,
  withholdWhoTakes,
  writeLogisticsDecision,
} from './logistics-poll';
import { type PollOptionWrite, sendChoicePoll } from './poll';
import type { ListChatHandles } from './roster';
import { LinqSendError, listLinqParticipantHandles } from './transport';

/**
 * Both parents' calendars, read together, spoken into the claimed Linq group.
 *
 * Kid-related rows may carry a title. Everything else is free/busy only: the
 * title is dropped before the write, and the table CHECK rejects it if a caller
 * forgets. A claimed group hears kid dates from whichever calendars are
 * connected. Conflict and handoff still need two parents' blocks. The Linq
 * flag defaults on; `LINQ_GROUP_COPARENT=off` is the kill switch. Mail is
 * never spoken here.
 *
 * Proactive group speech is one bubble per pass, chosen by priority. Quiet
 * hours still hold on the send. A daily or weekly count is not a hold. A
 * cancellation, a weekly recap, and an unprompted
 * both-free suggestion are not bubbles.
 *
 * VIL-377, Design locked 2026-09-26: when LINQ_POLLS is on, a conflict is the
 * who-takes prompt alone, then the poll. The locked conflict sentence is not
 * sent on that turn. The prompt carries day and time. The poll ledger row
 * does not spend a second discretionary bubble. An evening event with no
 * taker and no conflict uses that same prompt. Flag off keeps the locked
 * conflict text and does not poll. "We'll figure it out" stores no taker
 * and does not ask again that day.
 *
 * VIL-444: with LINQ_GROUP_CONFLICT_ALERTS_ENABLED the model-written clash alert takes
 * the conflict's turn. With LINQ_POLLS on it may carry the who-takes poll after it: the
 * names as stored, the last option the model's. A vote is stored as the who-takes
 * decision, and the clash planner reads it the way it reads a claim.
 *
 * VIL-609: with CROSS_PARENT_CLASH_ENABLED, one child's two overlapping plans, each
 * held by a different parent, is a clash. Hale tells both parents privately in their
 * own 1:1 Linq threads (never the household group, never a multi-family group). A
 * driver on a different overlapping plan does not cover it.
 *
 * Kid-event, conflict, handoff, and post-event notices leave only through the
 * family's `linq_group_chat_id`. A Linq refusal is `not_sent`. Nothing on this
 * path sends SMS, and a failed group send is not retried as a 1:1.
 */

const LOOKAHEAD_MS = 14 * 24 * 60 * 60 * 1000;
const FOLLOWUP_MS = 36 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SLOT_MS = 60 * 60 * 1000;
const KID_LINES_MAX = 3;
/** Evening before quiet hours (21:00). Local hour is in [17, 21). */
const HANDOFF_HOUR_START = 17;
const HANDOFF_HOUR_END = 21;

/** A parent said who takes it. Not a guess from two calendars. */
const HANDOFF_CLAIM =
  /\b(?:i(?:['’]ll| will) take|i(?:['’]ve| have) got|je m(?:['’]en|en) occupe|c(?:['’]est|est) moi)\b/i;

export interface BusyBlock {
  integrationId: string;
  userId: string;
  eventId: string;
  start: Date | null;
  end: Date | null;
  allDay: boolean;
  kidRelated: boolean;
  /** The title the group may hear: the parent's own or organized event only (VIL-651). */
  title: string | null;
  /** The child a kid row is about, by name, from Hale's records: how a row with no title
   * is still named. */
  kid: string | null;
  /** Where the parent stands on it. Null on a row stored before it was kept. */
  standing: CalendarStanding | null;
  /** About a teenager: it keeps its time and nothing else (rule #1). */
  teen: boolean;
  status: string;
  announced: boolean;
  followupSent: boolean;
  recurringEventId: string | null;
}

export interface WhoTakesAsk {
  startIso: string;
  titleNorm: string;
  kid: string;
  /** Null when the event's title is not one the group may hear (VIL-651). */
  event: string | null;
  day: string;
  time: string;
}

export interface HouseholdNotice extends FamilySendKey {
  kind: 'kid_event' | 'conflict' | 'clash' | 'handoff' | 'followup' | 'who_takes';
  /**
   * `activity_followup` has no frequency counter. Quiet hours and consent
   * still apply. There is no daily or weekly count on this path.
   */
  gateKind: 'activity_followup';
  category: 'calendar_alert' | 'followup';
  text: string;
  recipientUserId: string;
  /** Rows to stamp after the send lands. */
  mark: Array<{ integrationId: string; eventId: string; field: 'announced' | 'followup' }>;
  /** Set when this bubble may be followed by a who-takes poll. */
  whoTakes?: WhoTakesAsk;
  /** A clash alert's own who-takes poll, sent after it lands. */
  clashPoll?: { ask: WhoTakesPollSubject; options: readonly PollOptionWrite[] };
}

/** The plan a who-takes poll asks about, as its open ask is stored. */
interface WhoTakesPollSubject {
  startIso: string;
  titleNorm: string;
  kid: string | null;
  event: string | null;
}

/** Who-takes-it lines are pickup duty; a kid event or how-it-went is that event's logistics. */
const NOTICE_CLASS: Record<HouseholdNotice['kind'], ContentClass> = {
  kid_event: 'event_logistics',
  followup: 'event_logistics',
  conflict: 'pickup_duty',
  clash: 'pickup_duty',
  handoff: 'pickup_duty',
  who_takes: 'pickup_duty',
};

const GROUP_NOTICE_TEMPLATE = {
  kid_event: 'linq:group_kid_event',
  followup: 'linq:group_followup',
  conflict: 'linq:group_conflict',
  clash: 'linq:group_clash',
  handoff: 'linq:group_handoff',
  who_takes: 'linq:group_who_takes',
} as const satisfies Record<HouseholdNotice['kind'], `linq:group_${string}`>;
export const GROUP_NOTICE_TEMPLATE_KEYS = Object.values(GROUP_NOTICE_TEMPLATE);

export interface HandoffStatement {
  userId: string;
  text: string;
  /** When the parent said it. Absent means the plan's own `now`. */
  at?: Date;
}

export interface NoticePlanInput {
  familyId: string;
  blocks: readonly BusyBlock[];
  parentUserIds: readonly [string, string];
  parentNames: Readonly<Record<string, string>>;
  childNames: readonly string[];
  /** Children in the household, named or not. The one-name fallback uses this, not the name list. */
  rosterSize?: number;
  now: Date;
  timeZone: string;
  language: ReplyLanguage;
  /** Something a parent said in the group. Never inferred from turn-taking. */
  statements?: readonly HandoffStatement[];
  /** A poll vote or a clear text reply already stored. Not a guess. */
  remembered?: readonly RememberedLogistics[];
  /** VIL-444: the clash alert owns overlaps, so no conflict line is planned here. */
  clashAlerts?: boolean;
}

/**
 * At most one bubble. Conflict, then an evening-before handoff, then up to
 * three new kid-event lines, then one how-it-went. Anything else is omitted.
 */
export async function planHouseholdNotices(input: NoticePlanInput): Promise<HouseholdNotice[]> {
  // A named handoff the evening before beats "who's taking it?": someone
  // already said, or the event is on exactly one calendar.
  const handoff = await soonestHandoff(input);
  if (handoff) return [handoff];
  const conflict = input.clashAlerts ? null : await soonestConflict(input);
  if (conflict) return [conflict];
  const kids = await batchedKidEvents(input);
  if (kids) return [kids];
  const followup = await soonestFollowup(input);
  return followup ? [followup] : [];
}

/**
 * Evening before, a tomorrow kid event, and nobody has said who takes it.
 * A conflict still owns that turn — this is only the case with no overlap.
 * Flag off does not call this. The bubble is the locked who-takes prompt.
 */
export async function planAmbiguousWhoTakes(
  input: NoticePlanInput,
): Promise<HouseholdNotice | null> {
  if (passedFigureItOutToday(input)) return null;
  const hour = zonedClock(input.now, input.timeZone).hour;
  if (hour < HANDOFF_HOUR_START || hour >= HANDOFF_HOUR_END) return null;
  const [first, second] = input.parentUserIds;
  const tomorrow = addDays(zonedParts(input.now, input.timeZone), 1);
  let best: BusyBlock | null = null;
  for (const block of input.blocks) {
    if (!upcomingKid(block, input.now) || !block.start) continue;
    const local = zonedParts(block.start, input.timeZone);
    if (
      local.year !== tomorrow.year ||
      local.month !== tomorrow.month ||
      local.day !== tomorrow.day
    ) {
      continue;
    }
    const memory = rememberedWhoTakes(
      input.remembered ?? [],
      block.start.toISOString(),
      subjectNorm(block),
    );
    if (memory) continue;
    if (statedOwner(block, input.statements ?? [], input.blocks)) continue;
    if (soleCalendarOwner(block, input.blocks)) continue;
    const busy = input.blocks.some(
      (other) =>
        other.userId !== block.userId && other.status !== 'cancelled' && overlaps(block, other),
    );
    if (busy) continue;
    if (!best || block.start.getTime() < (best.start?.getTime() ?? 0)) best = block;
  }
  if (!best?.start) return null;
  const parts = blockParts(best, input.childNames, input.rosterSize);
  const recipient = otherParent(best.userId, first, second) ?? best.userId;
  if (!parts || !best.start) return null;
  const startIso = best.start.toISOString();
  const ask = whoTakesAsk(best, parts, input);
  const text = await whoTakesPrompt(input.language, ask);
  if (!text) return null;
  return {
    kind: 'who_takes',
    ...familySendKey(`linq-group:who-takes:${best.eventId}:${startIso}`, input.familyId),
    gateKind: 'activity_followup',
    category: 'calendar_alert',
    text,
    recipientUserId: recipient,
    mark: [{ integrationId: best.integrationId, eventId: best.eventId, field: 'announced' }],
    whoTakes: ask,
  };
}

function otherParent(userId: string, first: string, second: string): string | null {
  if (userId === first) return second;
  if (userId === second) return first;
  return null;
}

function upcomingKid(block: BusyBlock, now: Date): boolean {
  if (!speakable(block) || block.status === 'cancelled' || !block.start) return false;
  if (block.start.getTime() < now.getTime() - FOLLOWUP_MS) return false;
  return block.start.getTime() <= now.getTime() + LOOKAHEAD_MS;
}

async function soonestConflict(input: NoticePlanInput): Promise<HouseholdNotice | null> {
  if (passedFigureItOutToday(input)) return null;
  const [first, second] = input.parentUserIds;
  let best: { block: BusyBlock; at: number } | null = null;
  for (const block of input.blocks) {
    if (!upcomingKid(block, input.now) || !block.start || !block.end) continue;
    if (block.start.getTime() < input.now.getTime()) continue;
    if (rememberedWhoTakes(input.remembered ?? [], block.start.toISOString(), subjectNorm(block))) {
      continue;
    }
    const busy = input.blocks.some(
      (other) =>
        other.userId !== block.userId && other.status !== 'cancelled' && overlaps(block, other),
    );
    if (!busy) continue;
    const at = block.start.getTime();
    if (!best || at < best.at) best = { block, at };
  }
  if (!best?.block.start) return null;
  const parts = blockParts(best.block, input.childNames, input.rosterSize);
  const recipient = otherParent(best.block.userId, first, second);
  if (!parts || !recipient) return null;
  const startIso = best.block.start.toISOString();
  const ask = whoTakesAsk(best.block, parts, input);
  const text = await groupConflictText(input.language, {
    kid: parts.kid,
    event: parts.event,
    day: ask.day,
    time: ask.time,
  });
  if (!text) return null;
  return {
    kind: 'conflict',
    ...familySendKey(`linq-group:conflict:${best.block.eventId}:${startIso}`, input.familyId),
    gateKind: 'activity_followup',
    category: 'calendar_alert',
    text,
    recipientUserId: recipient,
    mark: [
      {
        integrationId: best.block.integrationId,
        eventId: best.block.eventId,
        field: 'announced',
      },
    ],
    whoTakes: ask,
  };
}

/** The locked who-takes prompt fields. Parent names are never filled in here. */
function whoTakesAsk(block: BusyBlock, parts: KidParts, input: NoticePlanInput): WhoTakesAsk {
  const start = block.start ?? input.now;
  return {
    startIso: start.toISOString(),
    titleNorm: subjectNorm(block),
    kid: parts.kid,
    event: parts.event,
    day: formatDay(start, input.timeZone, input.language),
    time: formatTime(start, input.timeZone, input.language),
  };
}

/**
 * They already passed for today. No taker is stored. Do not ask again until
 * the next local day. A statement with no timestamp is this plan's own now.
 */
function passedFigureItOutToday(input: NoticePlanInput): boolean {
  const today = bothFreeDay(input.now, input.timeZone);
  return (input.statements ?? []).some((statement) => {
    if (!isFigureItOutLine(statement.text)) return false;
    const at = statement.at ?? input.now;
    return bothFreeDay(at, input.timeZone) === today;
  });
}

async function soonestHandoff(input: NoticePlanInput): Promise<HouseholdNotice | null> {
  const hour = zonedClock(input.now, input.timeZone).hour;
  if (hour < HANDOFF_HOUR_START || hour >= HANDOFF_HOUR_END) return null;
  const [first, second] = input.parentUserIds;
  const tomorrow = addDays(zonedParts(input.now, input.timeZone), 1);
  let best: BusyBlock | null = null;
  let ownerId: string | null = null;
  for (const block of input.blocks) {
    if (!upcomingKid(block, input.now) || !block.start) continue;
    const local = zonedParts(block.start, input.timeZone);
    if (
      local.year !== tomorrow.year ||
      local.month !== tomorrow.month ||
      local.day !== tomorrow.day
    ) {
      continue;
    }
    const stated = statedOwner(block, input.statements ?? [], input.blocks);
    const memory = rememberedWhoTakes(
      input.remembered ?? [],
      block.start.toISOString(),
      subjectNorm(block),
    );
    // An open ask or a stored pass is not a taker. "We'll figure it out" stores none.
    // A stored vote names one. Otherwise the event on exactly one calendar does.
    if (memory?.status === 'declined' || memory?.status === 'open') continue;
    const sole = soleCalendarOwner(block, input.blocks);
    const owner = stated ?? (memory?.status === 'decided' ? memory.takerUserId : null) ?? sole;
    if (!owner) continue;
    if (!best || block.start.getTime() < (best.start?.getTime() ?? 0)) {
      best = block;
      ownerId = owner;
    }
  }
  if (!best?.start || !ownerId) return null;
  const name = input.parentNames[ownerId]?.trim();
  const parts = blockParts(best, input.childNames, input.rosterSize);
  const recipient = otherParent(ownerId, first, second) ?? ownerId;
  if (!name || !parts) return null;
  const text = await groupHandoffText(input.language, {
    name,
    kid: parts.kid,
    event: parts.event,
    time: formatTime(best.start, input.timeZone, input.language),
  });
  if (!text) return null;
  return {
    kind: 'handoff',
    ...familySendKey(
      `linq-group:handoff:${best.eventId}:${best.start.toISOString()}`,
      input.familyId,
    ),
    gateKind: 'activity_followup',
    category: 'calendar_alert',
    text,
    recipientUserId: recipient,
    mark: [{ integrationId: best.integrationId, eventId: best.eventId, field: 'announced' }],
  };
}

async function batchedKidEvents(input: NoticePlanInput): Promise<HouseholdNotice | null> {
  const [first, second] = input.parentUserIds;
  const fresh = input.blocks
    .filter((block) => upcomingKid(block, input.now) && !block.announced && block.start)
    .sort((a, b) => (a.start?.getTime() ?? 0) - (b.start?.getTime() ?? 0));
  const lines: string[] = [];
  const mark: HouseholdNotice['mark'] = [];
  const ids: string[] = [];
  let recipient: string | null = null;
  for (const block of fresh) {
    if (lines.length >= KID_LINES_MAX) break;
    if (!block.start) continue;
    const parts = blockParts(block, input.childNames, input.rosterSize);
    const name = input.parentNames[block.userId]?.trim();
    const other = otherParent(block.userId, first, second);
    if (!parts || !name || !other) continue;
    const line = await groupKidEventText(input.language, {
      name,
      kid: parts.kid,
      event: parts.event,
      day: formatDay(block.start, input.timeZone, input.language),
      time: formatTime(block.start, input.timeZone, input.language),
    });
    if (!line) continue;
    lines.push(line);
    mark.push({ integrationId: block.integrationId, eventId: block.eventId, field: 'announced' });
    ids.push(block.eventId);
    recipient ??= other;
  }
  if (lines.length === 0 || !recipient) return null;
  return {
    kind: 'kid_event',
    ...familySendKey(`linq-group:kids:${ids.join(':')}`, input.familyId),
    gateKind: 'activity_followup',
    category: 'calendar_alert',
    text: lines.join('\n'),
    recipientUserId: recipient,
    mark,
  };
}

async function soonestFollowup(input: NoticePlanInput): Promise<HouseholdNotice | null> {
  let best: { block: BusyBlock; ownerId: string } | null = null;
  for (const block of input.blocks) {
    if (!block.kidRelated || !block.announced || block.followupSent || !block.title) continue;
    if (block.status === 'cancelled' || !block.end) continue;
    const end = block.end.getTime();
    if (end > input.now.getTime() || end < input.now.getTime() - FOLLOWUP_MS) continue;
    const stated = statedOwner(block, input.statements ?? [], input.blocks);
    const sole = soleCalendarOwner(block, input.blocks);
    const owner = stated ?? sole;
    if (!owner) continue;
    if (!best || end > (best.block.end?.getTime() ?? 0)) best = { block, ownerId: owner };
  }
  if (!best?.block.title) return null;
  const name = input.parentNames[best.ownerId]?.trim();
  const parts = splitKidEvent(best.block.title, input.childNames);
  if (!name || !parts) return null;
  const text = await groupPostEventText(input.language, name, parts.event);
  if (!text) return null;
  return {
    kind: 'followup',
    ...familySendKey(`linq-group:followup:${best.block.eventId}`, input.familyId),
    gateKind: 'activity_followup',
    category: 'followup',
    text,
    recipientUserId: best.ownerId,
    mark: [
      { integrationId: best.block.integrationId, eventId: best.block.eventId, field: 'followup' },
    ],
  };
}

/** The parent who said they take this event, when the words name it or it is the only one. */
function statedOwner(
  block: BusyBlock,
  statements: readonly HandoffStatement[],
  blocks: readonly BusyBlock[],
): string | null {
  const claimants = statements.filter((statement) => HANDOFF_CLAIM.test(statement.text));
  if (claimants.length === 0) return null;
  const title = block.title === null ? null : normalizeTitle(block.title);
  const named = title
    ? claimants.find((statement) => normalizeTitle(statement.text).includes(title))
    : undefined;
  if (named) return named.userId;
  const open = blocks.filter((row) => speakable(row) && row.status !== 'cancelled' && row.start);
  if (open.length === 1 && open[0]?.eventId === block.eventId) return claimants[0]?.userId ?? null;
  return null;
}

/** The event lives on exactly one parent's calendar. Two copies are not a handoff. */
function soleCalendarOwner(block: BusyBlock, blocks: readonly BusyBlock[]): string | null {
  const holders = new Set(
    blocks
      .filter(
        (row) =>
          speakable(row) &&
          row.status !== 'cancelled' &&
          sameEvent(block, row) &&
          overlaps(block, row),
      )
      .map((row) => row.userId),
  );
  if (holders.size !== 1) return null;
  return holders.values().next().value ?? null;
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** The kid and the event a block is about, as the group may hear them. */
type KidParts = { kid: string; event: string | null };

/**
 * A kid block the group may hear about (VIL-651): not an unanswered invite, and named either
 * by a title the parent controls or by its kid from Hale's records.
 */
function speakable(block: BusyBlock): boolean {
  return (
    block.kidRelated && block.standing !== 'invited' && (block.title !== null || block.kid !== null)
  );
}

/** The title's kid and event when the group may hear the title; else its kid alone. */
/** Whose event a kid-related title is, from the full roster. One child is that child.
 * Several children attach only when the title says a name that is on file. */
function childIdForKidTitle(
  title: string | null | undefined,
  children: readonly { id: string; name: string | null }[],
  kidRelated: boolean,
): string | null {
  if (!kidRelated) return null;
  if (children.length === 1) return children[0]?.id ?? null;
  if (!title) return null;
  const names = children.flatMap((child) => {
    const name = child.name?.trim() ?? '';
    return name.length >= 2 ? [name] : [];
  });
  const kid = splitKidEvent(title, names, children.length)?.kid ?? null;
  if (!kid) return null;
  return children.find((child) => (child.name?.trim() ?? '') === kid)?.id ?? null;
}

function soleChildIsTeen(children: readonly { id: string }[], teens: ReadonlySet<string>): boolean {
  const only = children.length === 1 ? children[0] : undefined;
  return only !== undefined && teens.has(only.id);
}

function blockParts(
  block: BusyBlock,
  childNames: readonly string[],
  rosterSize = childNames.length,
): KidParts | null {
  if (block.title !== null) return splitKidEvent(block.title, childNames, rosterSize);
  return block.kid === null ? null : { kid: block.kid, event: null };
}

/** What a who-takes decision about this block is keyed by: its title, or its kid with none.
 * Never empty, since a stored decision's key must carry one to be read back. */
function subjectNorm(block: BusyBlock): string {
  return normalizeTitle(block.title ?? block.kid ?? '');
}

/** The same event: one Google id on two calendars, or two copies with one title. */
function sameEvent(a: BusyBlock, b: BusyBlock): boolean {
  if (a.eventId === b.eventId) return true;
  return (
    a.title !== null && b.title !== null && normalizeTitle(a.title) === normalizeTitle(b.title)
  );
}

function overlaps(a: BusyBlock, b: BusyBlock): boolean {
  const aStart = a.start?.getTime();
  const bStart = b.start?.getTime();
  if (aStart === undefined || bStart === undefined) return false;
  const aEnd = (a.end ?? new Date(aStart + (a.allDay ? 24 : 1) * 60 * 60 * 1000)).getTime();
  const bEnd = (b.end ?? new Date(bStart + (b.allDay ? 24 : 1) * 60 * 60 * 1000)).getTime();
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Free/busy only (VIL-459, VIL-439): the time span of each live block, never its title,
 * place or event id. This is all a cross-family find may read from a parent's calendar.
 */
export function freeBusyOnly(blocks: readonly BusyBlock[]): { start: Date; end: Date }[] {
  return blocks
    .filter((block) => block.status !== 'cancelled' && block.start !== null)
    .map((block) => {
      const start = block.start as Date;
      const end = block.end ?? new Date(start.getTime() + (block.allDay ? 24 : 1) * 60 * 60 * 1000);
      return { start: new Date(start.getTime()), end: new Date(end.getTime()) };
    });
}

/** Earliest 60-minute waking slot in the next 7 days when neither parent is busy. */
export function earliestSharedFree(
  blocks: readonly BusyBlock[],
  now: Date,
  timeZone: string,
): Date | null {
  return sharedFreeSlots(blocks, now, timeZone, 1)[0] ?? null;
}

/** Up to `count` shared free hours. Used only when a parent asked, or a find needs a time. */
export function sharedFreeSlots(
  blocks: readonly BusyBlock[],
  now: Date,
  timeZone: string,
  count: number,
): Date[] {
  const found: Date[] = [];
  const startDay = zonedParts(now, timeZone);
  for (let day = 0; day < 7 && found.length < count; day += 1) {
    const date = addDays(startDay, day);
    const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const fromHour = weekend ? 9 : 15;
    const toHour = weekend ? 12 : 19;
    for (let hour = fromHour; hour < toHour && found.length < count; hour += 1) {
      const slot = dateInZone(timeZone, date.year, date.month, date.day, hour, 0);
      if (slot.getTime() < now.getTime()) continue;
      const slotEnd = slot.getTime() + SLOT_MS;
      const busy = blocks.some((block) => {
        if (block.status === 'cancelled' || !block.start) return false;
        const end = (block.end ?? new Date(block.start.getTime() + 60 * 60 * 1000)).getTime();
        return block.start.getTime() < slotEnd && slot.getTime() < end;
      });
      if (!busy) found.push(slot);
    }
  }
  return found;
}

/**
 * Both-free copy. `requested` must be true: a calendar sweep never sets it.
 * Returns null when fewer than two shared hours exist. Hale does not book.
 */
export async function proposeSharedFree(input: {
  requested: boolean;
  blocks: readonly BusyBlock[];
  now: Date;
  timeZone: string;
  language: ReplyLanguage;
}): Promise<string | null> {
  return (await sharedFreeOffer(input))?.text ?? null;
}

/** The locked both-free sentence plus the two slot phrases a poll can reuse. */
export async function sharedFreeOffer(input: {
  requested: boolean;
  blocks: readonly BusyBlock[];
  now: Date;
  timeZone: string;
  language: ReplyLanguage;
}): Promise<{ text: string; slot1: string; slot2: string } | null> {
  if (!input.requested) return null;
  const slots = sharedFreeSlots(input.blocks, input.now, input.timeZone, 2);
  const first = slots[0];
  const second = slots[1];
  if (!first || !second) return null;
  const phrase = (slot: Date) =>
    `${formatDay(slot, input.timeZone, input.language)} ${formatTime(slot, input.timeZone, input.language)}`;
  const slot1 = phrase(first);
  const slot2 = phrase(second);
  const text = await groupBothFreeText(input.language, slot1, slot2);
  if (!text) return null;
  return { text, slot1, slot2 };
}

export function formatDay(date: Date, timeZone: string, language: ReplyLanguage | null): string {
  return new Intl.DateTimeFormat(localeFor(language), {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(date);
}

export function formatTime(date: Date, timeZone: string, language: ReplyLanguage | null): string {
  return new Intl.DateTimeFormat(localeFor(language), {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

export function formatWhen(date: Date, timeZone: string, language: ReplyLanguage): string {
  return `${formatDay(date, timeZone, language)} ${formatTime(date, timeZone, language)}`;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
}

function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: read('year'), month: read('month'), day: read('day') };
}

function addDays(parts: ZonedParts, days: number): ZonedParts {
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function dateInZone(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date {
  let guess = new Date(Date.UTC(year, month - 1, day, hour, minute));
  for (let i = 0; i < 2; i += 1) {
    const got = zonedClock(guess, timeZone);
    const wanted = Date.UTC(year, month - 1, day, hour, minute);
    const have = Date.UTC(got.year, got.month - 1, got.day, got.hour, got.minute);
    guess = new Date(guess.getTime() + (wanted - have));
  }
  return guess;
}

function zonedClock(date: Date, timeZone: string): ZonedParts & { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
  };
}

/**
 * Mailbox text is not group copy. A subject, sender, or body never comes
 * back from here. A kid date reaches the group only as the locked kid-event
 * notice, built from a calendar block, not from a message.
 */
export function kidMailboxSubject(_input: {
  subject: string;
  from?: string;
  body?: string;
  childNames: readonly string[];
}): null {
  return null;
}

interface ChangeStamp {
  start: Date | null;
  end: Date | null;
  allDay: boolean;
}

function changeStamp(change: CalendarChange): ChangeStamp {
  const allDay = Boolean(change.start.date && !change.start.dateTime);
  return {
    allDay,
    start: parseGoogleWhen(change.start.dateTime ?? change.start.date ?? null, allDay),
    end: parseGoogleWhen(change.end?.dateTime ?? change.end?.date ?? null, allDay),
  };
}

function parseGoogleWhen(value: string | null, allDay: boolean): Date | null {
  if (!value) return null;
  if (allDay && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T00:00:00.000Z`);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

type BlockRuling = { verdict: 'kid' | 'adult' | 'unsure'; childId: string | null };

/**
 * A stored verdict wins over the keyword list. A parent's "that's mine" on the series
 * covers every instance. A model verdict is this event's own. With a judge wired, an
 * event that has neither is asked before it is stored; a held answer is silence.
 */
async function blockRulings(
  database: Database,
  input: {
    integrationId: string;
    familyId: string;
    changes: readonly CalendarChange[];
    children: ReadonlyArray<{ id: string; name: string | null; dateOfBirth: string }>;
    now: Date;
    kidJudge?: { client: AgentClient; deadline: Date };
  },
): Promise<Map<string, BlockRuling>> {
  const keys = [
    ...new Set(
      input.changes.flatMap((change) =>
        change.recurringEventId ? [change.eventId, change.recurringEventId] : [change.eventId],
      ),
    ),
  ];
  const stored =
    keys.length === 0
      ? []
      : await database
          .select({
            itemKey: schema.kidRelevanceVerdicts.itemKey,
            verdict: schema.kidRelevanceVerdicts.verdict,
            childId: schema.kidRelevanceVerdicts.childId,
            decidedBy: schema.kidRelevanceVerdicts.decidedBy,
          })
          .from(schema.kidRelevanceVerdicts)
          .where(
            and(
              eq(schema.kidRelevanceVerdicts.familyId, input.familyId),
              eq(schema.kidRelevanceVerdicts.source, 'google_calendar'),
              eq(schema.kidRelevanceVerdicts.integrationId, input.integrationId),
              inArray(schema.kidRelevanceVerdicts.itemKey, keys),
            ),
          );
  const byKey = new Map(stored.map((row) => [row.itemKey, row]));
  const rulingOf = new Map<string, BlockRuling>();
  const needsJudge: CalendarChange[] = [];
  for (const change of input.changes) {
    const own = byKey.get(change.eventId);
    const series = change.recurringEventId ? byKey.get(change.recurringEventId) : undefined;
    const parent =
      own?.decidedBy === 'parent' ? own : series?.decidedBy === 'parent' ? series : undefined;
    const row = parent ?? (own?.decidedBy === 'model' ? own : undefined);
    if (row) rulingOf.set(change.eventId, { verdict: row.verdict, childId: row.childId });
    else if (input.kidJudge) needsJudge.push(change);
  }
  if (!input.kidJudge || needsJudge.length === 0) return rulingOf;
  const notMineHints = await loadNotMineHints(database, input.familyId);
  const judged = await judgeKidRelevance(
    database,
    {
      familyId: input.familyId,
      now: input.now,
      deadline: input.kidJudge.deadline,
      items: needsJudge.map((change) => {
        const stamp = changeStamp(change);
        return {
          ref: change.eventId,
          source: 'google_calendar' as const,
          integrationId: input.integrationId,
          itemKey: change.eventId,
          seriesKey: change.recurringEventId ?? change.eventId,
          title: change.title ?? '',
          startsAt: stamp.start?.toISOString() ?? null,
          place: change.location ?? null,
          sender: null,
        };
      }),
    },
    {
      client: input.kidJudge.client,
      children: input.children.flatMap((child) => {
        const name = child.name?.trim() ?? '';
        return name.length > 0 ? [{ ...child, name }] : [];
      }),
      notMineHints,
    },
  );
  for (const judgement of judged) {
    rulingOf.set(
      judgement.ref,
      judgement.verdict === 'held'
        ? { verdict: 'unsure', childId: null }
        : { verdict: judgement.verdict, childId: judgement.childId },
    );
  }
  return rulingOf;
}

/**
 * Remember one connection's calendar changes. Titles of non-kid events are not
 * written. Returns nothing the caller has to send; {@link narrateHouseholdCalendar}
 * does that for the whole family. A stored kid verdict, or one just judged, decides
 * `kidRelated`. The keyword list is only the fallback when no judge is wired.
 */
export async function rememberCalendarChanges(
  database: Database,
  input: {
    integrationId: string;
    familyId: string;
    userId: string;
    changes: readonly CalendarChange[];
    children: ReadonlyArray<{ id: string; name: string | null; dateOfBirth: string }>;
    seeding: boolean;
    bothCalendars: boolean;
    now: Date;
    /** When set, a block with no stored verdict is judged before it is stored. Absent,
     * the keyword check remains, which is what the group tests drive. */
    kidJudge?: { client: AgentClient; deadline: Date };
  },
): Promise<void> {
  const childNames = input.children.flatMap((child) => (child.name ? [child.name] : []));
  const teens = teenChildIds(input.children, input.now);
  const rulingOf = await blockRulings(database, input);
  const teenNames = input.children
    .filter((child) => teens.has(child.id))
    .flatMap((child) => (child.name ? [child.name] : []));
  for (const change of input.changes) {
    const stamp = changeStamp(change);
    // The teen check reads the arriving title, because someone else's title is dropped below
    // and a reader could no longer see that it named a teenager (rule #1).
    const ruling = rulingOf.get(change.eventId);
    const [screened] = withoutTeenTitles(
      [
        {
          title: change.title ?? null,
          kidRelated: ruling
            ? ruling.verdict === 'kid'
            : classifyKidCalendarItem({ title: change.title, childNames }),
        },
      ],
      childNames,
      teenNames,
      soleChildIsTeen(input.children, teens),
    );
    const kidRelated = screened?.kidRelated === true;
    // The arriving title is read here to find the kid and is stored only when it is the
    // parent's own (VIL-651). An unanswered invite is kept, unannounced, so a later yes can be.
    const title = titleForStorage(kidRelated, spokenBlockTitle(change.standing, change.title));
    const childId = ruling
      ? kidRelated
        ? ruling.childId
        : null
      : childIdForKidTitle(change.title, input.children, kidRelated);
    const [prev] = await database
      .select({
        startAt: schema.parentCalendarBlocks.startAt,
        status: schema.parentCalendarBlocks.status,
        announcedAt: schema.parentCalendarBlocks.announcedAt,
        followupAt: schema.parentCalendarBlocks.followupAt,
      })
      .from(schema.parentCalendarBlocks)
      .where(
        and(
          eq(schema.parentCalendarBlocks.integrationId, input.integrationId),
          eq(schema.parentCalendarBlocks.eventId, change.eventId),
        ),
      )
      .limit(1);
    const startChanged =
      prev !== undefined && (prev.startAt?.getTime() ?? null) !== (stamp.start?.getTime() ?? null);
    const becameCancelled = change.status === 'cancelled' && prev?.status !== 'cancelled';
    let announcedAt: Date | null;
    if (
      !prev &&
      (input.seeding || !input.bothCalendars || !kidRelated || change.status === 'cancelled')
    ) {
      announcedAt = input.now;
    } else if (input.seeding || !input.bothCalendars || !kidRelated || becameCancelled) {
      // A cancellation is not a group nudge. Stamp it so it is not retried.
      announcedAt = prev?.announcedAt ?? input.now;
    } else if (startChanged) {
      announcedAt = null;
    } else {
      announcedAt = prev?.announcedAt ?? null;
    }
    const followupAt = startChanged ? null : (prev?.followupAt ?? null);
    await database
      .insert(schema.parentCalendarBlocks)
      .values({
        integrationId: input.integrationId,
        eventId: change.eventId,
        familyId: input.familyId,
        userId: input.userId,
        startAt: stamp.start,
        endAt: stamp.end,
        allDay: stamp.allDay,
        kidRelated,
        title,
        calendarStanding: change.standing,
        childId,
        recurringEventId: change.recurringEventId ?? null,
        status: change.status,
        updatedStamp: change.updated,
        announcedAt,
        followupAt,
        updatedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [schema.parentCalendarBlocks.integrationId, schema.parentCalendarBlocks.eventId],
        set: {
          startAt: stamp.start,
          endAt: stamp.end,
          allDay: stamp.allDay,
          kidRelated,
          title,
          calendarStanding: change.standing,
          childId,
          recurringEventId: change.recurringEventId ?? null,
          status: change.status,
          updatedStamp: change.updated,
          announcedAt,
          followupAt,
          updatedAt: input.now,
        },
      });
  }
}

async function loadFamilyCalendarContext(
  database: Database,
  familyId: string,
): Promise<{
  parentUserIds: readonly [string, string] | null;
  bothCalendars: boolean;
  /** Users whose Google Calendar syncs now. One in error may be stale, so it is not here. */
  calendarUserIds: string[];
  bothMailboxes: boolean;
  timeZone: string;
  language: ReplyLanguage;
  chatId: string | null;
  childNames: string[];
  rosterSize: number;
  children: Array<{ id: string; name: string | null; dateOfBirth: string }>;
}> {
  const members = await database
    .select({ userId: schema.familyMembers.userId, role: schema.familyMembers.role })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.familyId, familyId));
  const parents = members.filter(
    (row) => row.role === 'primary_parent' || row.role === 'co_parent',
  );
  const [family] = await database
    .select({
      linqGroupChatId: schema.families.linqGroupChatId,
      primaryLanguage: schema.families.primaryLanguage,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  const primary = parents.find((row) => row.role === 'primary_parent');
  const [zone] = primary
    ? await database
        .select({ timezone: schema.users.timezone })
        .from(schema.users)
        .where(eq(schema.users.id, primary.userId))
        .limit(1)
    : [];
  const connections = await database
    .select({
      userId: schema.integrations.userId,
      provider: schema.integrations.provider,
      status: schema.integrations.status,
    })
    .from(schema.integrations)
    .where(eq(schema.integrations.familyId, familyId));
  const active = connections.filter(
    (row) => row.userId && (row.status === 'active' || row.status === 'error'),
  );
  const gcal = new Set(active.filter((row) => row.provider === 'gcal').map((row) => row.userId));
  const gmail = new Set(active.filter((row) => row.provider === 'gmail').map((row) => row.userId));
  const children = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  const ids = parents.map((row) => row.userId).filter((id): id is string => Boolean(id));
  const parentUserIds =
    ids.length >= 2 && ids[0] && ids[1]
      ? ([ids[0], ids[1]] as const)
      : ids.length === 1 && ids[0]
        ? ([ids[0], ids[0]] as const)
        : null;
  return {
    parentUserIds,
    bothCalendars: gcal.size >= 2,
    calendarUserIds: connections
      .filter((row) => row.provider === 'gcal' && row.status === 'active')
      .map((row) => row.userId)
      .filter((id): id is string => typeof id === 'string'),
    bothMailboxes: gmail.size >= 2,
    timeZone: zone?.timezone ?? 'America/Toronto',
    language: family?.primaryLanguage?.toLowerCase().startsWith('fr') ? 'fr' : 'en',
    chatId: family?.linqGroupChatId ?? null,
    childNames: children.flatMap((row) => (row.name ? [row.name] : [])),
    rosterSize: children.length,
    children,
  };
}

export async function narrateHouseholdCalendar(
  database: Database,
  input: {
    familyId: string;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<void> {
  if (!linqGroupCoparentEnabled()) return;
  const context = await loadFamilyCalendarContext(database, input.familyId);
  if (!context.parentUserIds) return;
  const listChatHandles: ListChatHandles = (i) =>
    listLinqParticipantHandles({ ...i, fetch: input.fetch });
  const { blocks, teens } = await loadSweepBlocks(database, input.familyId, context, input.now);
  const parentNames = await loadParentNames(database, context.parentUserIds);
  const remembered = await loadRememberedLogistics(database, input.familyId);
  if (crossParentClashEnabled()) {
    const cross = await notifyCrossParentClashes(database, {
      familyId: input.familyId,
      chatId: context.chatId,
      now: input.now,
      timeZone: context.timeZone,
      language: context.language,
      parentUserIds: context.parentUserIds,
      parentNames,
      calendarUserIds: context.calendarUserIds,
      blocks,
      remembered,
      children: context.children,
      teens,
      fetch: input.fetch,
    });
    if (cross === 'unsent' || cross === 'held' || cross === 'sent_1to1') return;
  }
  if (!context.chatId) return;
  const statements = await loadHandoffStatements(
    database,
    input.familyId,
    context.chatId,
    input.now,
  );
  const planInput: NoticePlanInput = {
    familyId: input.familyId,
    blocks,
    parentUserIds: context.parentUserIds,
    parentNames,
    childNames: context.childNames,
    rosterSize: context.rosterSize,
    now: input.now,
    timeZone: context.timeZone,
    language: context.language,
    statements,
    remembered,
  };
  const clashAlerts = linqGroupConflictAlertsEnabled();
  let notice: HouseholdNotice | null = null;
  if (clashAlerts) {
    const clash = await clashNotice(
      database,
      {
        familyId: input.familyId,
        chatId: context.chatId,
        now: input.now,
        timeZone: context.timeZone,
        language: context.language,
        parentUserIds: context.parentUserIds,
        parentNames,
        calendarUserIds: context.calendarUserIds,
        blocks,
        remembered,
        children: context.children,
        teens,
      },
      listChatHandles,
    );
    if (clash === 'unsent' || clash === 'held') return;
    notice = clash;
  }
  if (!notice) {
    const notices = await planHouseholdNotices({ ...planInput, clashAlerts });
    notice = notices[0] ?? null;
    if (linqPollsEnabled()) {
      const ambiguous = await planAmbiguousWhoTakes(planInput);
      if (ambiguous && (!notice || notice.kind === 'kid_event' || notice.kind === 'followup')) {
        notice = ambiguous;
      }
    }
  }
  if (!notice) return;
  if (linqPollsEnabled() && notice.kind === 'conflict' && notice.whoTakes) {
    const prompt = await whoTakesPrompt(context.language, notice.whoTakes);
    if (prompt) notice = { ...notice, text: prompt };
  }
  const audience = await groupAudienceAllows(
    database,
    context.chatId,
    NOTICE_CLASS[notice.kind],
    listChatHandles,
  );
  if (!audience.allowed) {
    console.warn(
      { familyId: input.familyId, kind: notice.kind, reason: audience.reason },
      'household calendar: not for this group',
    );
    return;
  }
  const sent = await sendGroupNotice(database, {
    familyId: input.familyId,
    chatId: context.chatId,
    notice,
    now: input.now,
    fetch: input.fetch,
  });
  if (sent === 'sent' && notice.whoTakes && linqPollsEnabled()) {
    await attachWhoTakesPoll(database, {
      familyId: input.familyId,
      chatId: context.chatId,
      parentUserId: notice.recipientUserId,
      parents: context.parentUserIds.map((userId) => ({
        userId,
        name: parentNames[userId] ?? '',
      })),
      ask: notice.whoTakes,
      language: context.language,
      now: input.now,
      fetch: input.fetch,
    });
  }
  if (sent === 'sent' && notice.clashPoll) {
    await sendWhoTakesPoll(database, {
      familyId: input.familyId,
      chatId: context.chatId,
      parentUserId: notice.recipientUserId,
      ask: notice.clashPoll.ask,
      options: notice.clashPoll.options,
      idempotencyKey: providerPollKey(notice),
      now: input.now,
      fetch: input.fetch,
    });
  }
  // An unclear answer ends the notice, so its events must not come back in another one.
  if (sent !== 'sent' && sent !== 'unclear') return;
  for (const mark of notice.mark) {
    await database
      .update(schema.parentCalendarBlocks)
      .set(
        mark.field === 'announced'
          ? { announcedAt: input.now, updatedAt: input.now }
          : { followupAt: input.now, updatedAt: input.now },
      )
      .where(
        and(
          eq(schema.parentCalendarBlocks.integrationId, mark.integrationId),
          eq(schema.parentCalendarBlocks.eventId, mark.eventId),
        ),
      );
  }
}

/**
 * VIL-444 (T24) — the soonest clash this group has not been sent, written by the model.
 *
 * Null: no clash, every clash was already sent, or this group may not hear pickup duty.
 * `held`: the gate holds it now (quiet hours, consent), checked before the model is paid
 * to write. `unsent`: the model could not write it, so nothing goes out on this pass and
 * the next one asks again. People in the chat with no calendar Hale can read (a
 * caregiver, a parent who has not connected one) may be asked; the alert never calls
 * them free. With LINQ_POLLS on, the writer is offered the who-takes poll, and the
 * alert carries it only when the model wrote its last option.
 */
async function clashNotice(
  database: Database,
  input: ClashPlanningInput,
  listChatHandles: ListChatHandles,
): Promise<HouseholdNotice | 'held' | 'unsent' | null> {
  if (!input.chatId) return null;
  const audience = await groupAudienceAllows(
    database,
    input.chatId,
    NOTICE_CLASS.clash,
    listChatHandles,
  );
  if (!audience.allowed) {
    console.warn(
      { familyId: input.familyId, kind: 'clash', reason: audience.reason },
      'household calendar: not for this group',
    );
    return null;
  }
  const { parents, people, plans, busy, kids } = await planClashes(database, input);
  const uncoverSameKid = crossParentClashEnabled();
  const clashes = findGroupClashes({
    plans,
    busy,
    people,
    now: input.now,
    kids,
    uncoverSameKid,
  });
  for (const clash of clashes) {
    // VIL-609: both parents hear this in 1:1, never in the group.
    if (uncoverSameKid && clashCrossParent(clash, kids, parents)) continue;
    const sendKey = familySendKey(clash.dedupeKey, input.familyId);
    if (await noticeSpent(database, input.familyId, sendKey, input.now)) continue;
    const pair = 'plan' in clash.second ? [clash.first, clash.second.plan] : [clash.first];
    const recipient =
      [clash.suggested?.personId, ...pair.map((plan) => clash.restsOn[plan.key])].find(
        (id): id is string => typeof id === 'string' && parents.includes(id),
      ) ?? parents[0];
    if (!recipient) return null;
    const verdict = await assertProactiveSendAllowed(
      {
        familyId: input.familyId,
        parentUserId: recipient,
        kind: 'activity_followup',
        now: input.now,
      },
      buildOutboundGatePorts(database),
    );
    if (!verdict.allowed) {
      console.warn(
        { familyId: input.familyId, kind: 'clash', reason: verdict.reason },
        'household calendar: group notice held',
      );
      return 'held';
    }
    const poll = linqPollsEnabled() ? clashPollOffer(clash, people, kids) : null;
    const alert = await sharedGroupConflictWriter().write(
      groupConflictLineInput(clash, {
        people,
        kids,
        timeZone: input.timeZone,
        language: input.language,
        poll,
      }),
    );
    const key = poll ? pickupDecisionKey(poll.plan) : null;
    const options =
      poll && key && alert?.figureItOut
        ? clashPollOptions(poll, alert.figureItOut, whoTakesFactKey(key.startIso, key.titleNorm))
        : null;
    // A message written for a poll that cannot go would ask about a poll that is not there.
    if (!alert || (alert.figureItOut && !options)) {
      console.warn(
        { familyId: input.familyId, outcome: 'group_clash_unsent' },
        'household calendar: clash alert not written, nothing sent',
      );
      return 'unsent';
    }
    const parts = poll
      ? splitKidEvent(
          poll.plan.title,
          input.children.flatMap((child) => (child.name ? [child.name] : [])),
        )
      : null;
    return {
      kind: 'clash',
      ...sendKey,
      gateKind: 'activity_followup',
      category: 'calendar_alert',
      text: alert.text,
      recipientUserId: recipient,
      mark: pair.flatMap((plan) =>
        plan.rows.map((row) => ({ ...row, field: 'announced' as const })),
      ),
      ...(key && options
        ? {
            clashPoll: {
              ask: { ...key, kid: parts?.kid ?? null, event: parts?.event ?? null },
              options,
            },
          }
        : {}),
    };
  }
  return null;
}

interface ClashPlanningInput {
  familyId: string;
  chatId: string | null;
  now: Date;
  timeZone: string;
  language: ReplyLanguage;
  parentUserIds: readonly string[];
  parentNames: Readonly<Record<string, string>>;
  calendarUserIds: readonly string[];
  blocks: readonly BusyBlock[];
  remembered: readonly RememberedLogistics[];
  children: readonly { id: string; name: string | null }[];
  teens: ReadonlySet<string>;
}

/**
 * What the clash planner reads for one household group: the parents and the caregivers
 * seated in this chat, every calendar row, the plans Hale holds (a private one only as its
 * taker's busy time), and the stored who-takes decisions. A claim and a vote on a
 * who-takes poll both settle a plan in the group.
 */
async function planClashes(
  database: Database,
  input: ClashPlanningInput,
): Promise<{
  parents: string[];
  people: ClashPerson[];
  plans: ClashPlan[];
  busy: ClashBusy[];
  kids: string[];
}> {
  const parents = [...new Set(input.parentUserIds)];
  const firstName = (name: string | null | undefined) => name?.trim().split(/\s+/)[0] ?? '';
  const people: ClashPerson[] = parents.map((id) => ({
    id,
    name: firstName(input.parentNames[id]),
    calendar: input.calendarUserIds.includes(id),
  }));
  const seats = input.chatId
    ? await database
        .select({
          userId: schema.linqGroupMembers.userId,
          role: schema.linqGroupMembers.role,
          name: schema.users.name,
        })
        .from(schema.linqGroupMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.linqGroupMembers.userId))
        .where(
          and(
            eq(schema.linqGroupMembers.chatId, input.chatId),
            eq(schema.linqGroupMembers.familyId, input.familyId),
            isNull(schema.linqGroupMembers.removedAt),
          ),
        )
    : [];
  for (const seat of seats) {
    if (seat.role !== 'caregiver' || parents.includes(seat.userId)) continue;
    people.push({ id: seat.userId, name: firstName(seat.name), calendar: false });
  }
  const horizon = new Date(input.now.getTime() + LOOKAHEAD_MS);
  const ahead = and(
    gt(schema.familyEvents.endsAt, input.now),
    lte(schema.familyEvents.startsAt, horizon),
  );
  const copies = [...new Set(input.blocks.map((block) => block.eventId))];
  const rows = await database
    .select({
      id: schema.familyEvents.id,
      title: schema.familyEvents.title,
      startsAt: schema.familyEvents.startsAt,
      endsAt: schema.familyEvents.endsAt,
      childId: schema.familyEvents.childId,
      sensitive: schema.familyEvents.sensitive,
      dutyOwnerUserId: schema.familyEvents.dutyOwnerUserId,
      dutyOwnerLabel: schema.familyEvents.dutyOwnerLabel,
      dutyOwnerKind: schema.familyEvents.dutyOwnerKind,
      dutySetAt: schema.familyEvents.dutySetAt,
      placedGoogleEventId: schema.familyEvents.placedGoogleEventId,
      placedGoogleIntegrationId: schema.familyEvents.placedGoogleIntegrationId,
    })
    .from(schema.familyEvents)
    .where(
      and(
        eq(schema.familyEvents.familyId, input.familyId),
        householdFamilyEvent(),
        copies.length > 0
          ? or(ahead, inArray(schema.familyEvents.placedGoogleEventId, copies))
          : ahead,
      ),
    );
  const childNames = input.children.flatMap((child) => (child.name ? [child.name] : []));
  const teenNames = input.children
    .filter((child) => input.teens.has(child.id))
    .flatMap((child) => (child.name ? [child.name] : []));
  const aboutTeen = (title: string) =>
    withoutTeenTitles(
      [{ title, kidRelated: true }],
      childNames,
      teenNames,
      soleChildIsTeen(input.children, input.teens),
    )[0]?.title === null;
  // A private plan's calendar copy is busy time wherever either of them sits, so a copy
  // the parent dragged to another day still never carries the plan's title.
  const events = rows
    .map((row) => ({
      row,
      private:
        row.sensitive ||
        (row.childId !== null && input.teens.has(row.childId)) ||
        aboutTeen(row.title),
    }))
    .filter(
      ({ row, private: hidden }) =>
        hidden ||
        (row.endsAt !== null &&
          row.endsAt.getTime() > input.now.getTime() &&
          row.startsAt.getTime() <= horizon.getTime()),
    );
  const calendar = clashCalendar({
    blocks: input.blocks,
    events: events.map(({ row, private: hidden }) => ({
      id: row.id,
      title: row.title,
      start: row.startsAt,
      end: row.endsAt,
      private: hidden,
      owner:
        row.dutyOwnerKind === 'parent' && row.dutyOwnerUserId
          ? { kind: 'parent' as const, userId: row.dutyOwnerUserId }
          : row.dutyOwnerKind === 'named' && row.dutyOwnerLabel
            ? { kind: 'named' as const, label: row.dutyOwnerLabel }
            : null,
      ownerSince: row.dutySetAt,
      placedGoogleEventId: row.placedGoogleEventId,
      placedGoogleIntegrationId: row.placedGoogleIntegrationId,
    })),
    decided: (startIso, titleNorm) => {
      const memory = rememberedWhoTakes(input.remembered, startIso, titleNorm);
      return memory?.status === 'decided' && memory.takerUserId
        ? {
            takerId: memory.takerUserId,
            at: memory.since,
            claim: memory.source === 'claim' || memory.source === 'poll',
          }
        : null;
    },
  });
  for (const person of calendar.named) {
    if (!people.some((known) => known.id === person.id)) people.push(person);
  }
  const kids = childNames.filter((name) => !teenNames.includes(name));
  return { parents, people, plans: calendar.plans, busy: calendar.busy, kids };
}

/**
 * Every stored block of one family, as the group may hear it (VIL-651). A title is kept only
 * on the parent's own or organized event: anyone else's, and a row stored before its standing
 * was kept, is named by its kid alone. The kid is the child the row was stored against, or,
 * on an older row, the child its title names. A block about a teenager keeps its time and
 * nothing else (rule #1).
 */
async function loadSweepBlocks(
  database: Database,
  familyId: string,
  context: { children: ReadonlyArray<{ id: string; name: string | null; dateOfBirth: string }> },
  now: Date,
): Promise<{ blocks: BusyBlock[]; teens: Set<string> }> {
  const rows = await database
    .select()
    .from(schema.parentCalendarBlocks)
    .where(eq(schema.parentCalendarBlocks.familyId, familyId));
  const teens = teenChildIds(context.children, now);
  const childNames = context.children.flatMap((child) => (child.name ? [child.name] : []));
  const teenNames = context.children
    .filter((child) => teens.has(child.id))
    .flatMap((child) => (child.name ? [child.name] : []));
  const blocks = rows.map((row): BusyBlock => {
    const teen =
      (row.childId !== null && teens.has(row.childId)) ||
      (row.title !== null &&
        withoutTeenTitles(
          [{ title: row.title, kidRelated: true }],
          childNames,
          teenNames,
          soleChildIsTeen(context.children, teens),
        )[0]?.title === null);
    const kidRelated = row.kidRelated && !teen;
    const recorded = context.children.find((child) => child.id === row.childId)?.name;
    const named = row.title ? splitKidEvent(row.title, childNames)?.kid : undefined;
    return {
      integrationId: row.integrationId,
      userId: row.userId,
      eventId: row.eventId,
      start: row.startAt,
      end: row.endAt,
      allDay: row.allDay,
      kidRelated,
      title: kidRelated ? spokenBlockTitle(row.calendarStanding, row.title) : null,
      kid: kidRelated ? (recorded ?? named ?? null) : null,
      standing: row.calendarStanding,
      teen,
      status: row.status,
      announced: row.announcedAt !== null,
      followupSent: row.followupAt !== null,
      recurringEventId: row.recurringEventId,
    };
  });
  return { blocks, teens };
}

async function loadParentNames(
  database: Database,
  parentUserIds: readonly string[],
): Promise<Record<string, string>> {
  const names = await database
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.users)
    .where(inArray(schema.users.id, [...parentUserIds]));
  const parentNames: Record<string, string> = {};
  for (const row of names) {
    if (row.name) parentNames[row.id] = row.name;
  }
  return parentNames;
}

export type GroupPickupClaimOutcome =
  | 'flag_off'
  | 'no_text'
  | 'not_household_group'
  | 'not_for_this_group'
  | 'not_a_member'
  | 'no_pickups'
  | 'unread'
  | 'not_a_claim'
  | 'claimed'
  | 'already_claimed'
  | 'dropped'
  | 'nothing_to_drop'
  | 'superseded';

/**
 * VIL-444 (T24) — a pickup a group member took, or gave back, read by the model by meaning.
 *
 * A claim stores the sender as that plan's taker (source `claim`): the clash planner never
 * alerts about it and holds the sender busy then, and the evening poll does not ask who
 * takes it. A drop closes the sender's own stored decision. Only a parent, or a caregiver
 * seated in this chat, can do either, and only on plans the planner watches, so a private
 * plan never reaches the model. Either is stored as of when it was said, and never over
 * anything stored about that plan after it: Linq can retry a message, or deliver it late,
 * after someone else took or gave back the pickup (`superseded`). Nothing is sent from here.
 */
export async function takeGroupPickupClaim(
  database: Database,
  input: {
    familyId: string;
    chatId: string;
    senderUserId: string;
    text: string;
    /** When the sender sent it: the payload's own time, the same on every retry. */
    sentAt: Date;
    now: Date;
  },
  ports: { reader?: GroupPickupClaimReader; listChatHandles?: ListChatHandles } = {},
): Promise<GroupPickupClaimOutcome> {
  if (!linqGroupCoparentEnabled() || !linqGroupConflictAlertsEnabled()) return 'flag_off';
  const text = input.text.trim();
  if (!text) return 'no_text';
  const context = await loadFamilyCalendarContext(database, input.familyId);
  if (!context.parentUserIds || context.chatId !== input.chatId) return 'not_household_group';
  const audience = await groupAudienceAllows(
    database,
    input.chatId,
    NOTICE_CLASS.clash,
    ports.listChatHandles ?? listLinqParticipantHandles,
  );
  if (!audience.allowed) return 'not_for_this_group';
  const { blocks, teens } = await loadSweepBlocks(database, input.familyId, context, input.now);
  const remembered = await loadRememberedLogistics(database, input.familyId);
  const { people, plans, busy } = await planClashes(database, {
    familyId: input.familyId,
    chatId: input.chatId,
    now: input.now,
    timeZone: context.timeZone,
    language: context.language,
    parentUserIds: context.parentUserIds,
    parentNames: await loadParentNames(database, context.parentUserIds),
    calendarUserIds: context.calendarUserIds,
    blocks,
    remembered,
    children: context.children,
    teens,
  });
  if (!people.some((person) => person.id === input.senderUserId)) return 'not_a_member';
  const sent: GroupClash[] = [];
  for (const clash of findGroupClashes({ plans, busy, people, now: input.now })) {
    if (
      await noticeSpent(
        database,
        input.familyId,
        familySendKey(clash.dedupeKey, input.familyId),
        input.now,
      )
    ) {
      sent.push(clash);
    }
  }
  const candidates = pickupCandidates({
    plans,
    sent,
    people,
    now: input.now,
    timeZone: context.timeZone,
    language: context.language,
  });
  if (candidates.length === 0) return 'no_pickups';
  const reading = await (ports.reader ?? sharedGroupPickupClaimReader()).read({
    text,
    pickups: candidates.map((candidate) => candidate.offer),
    ...(await groupTurnReadContext(database, {
      familyId: input.familyId,
      chatId: input.chatId,
      senderUserId: input.senderUserId,
    })),
  });
  if (!reading) return 'unread';
  const action = pickupClaimAction(
    reading,
    candidates,
    plans.filter((plan) => watchedPlan(plan, input.now)),
  );
  if (!action) return 'not_a_claim';
  const saidAt = input.sentAt.getTime() < input.now.getTime() ? input.sentAt : input.now;
  const changedSince = (factKey: string) =>
    whoTakesChangedSince(database, {
      familyId: input.familyId,
      factKey,
      sentAt: saidAt,
      remembered,
    });
  let superseded = false;
  if (action.kind === 'drop') {
    let dropped = false;
    for (const plan of action.plans) {
      const key = pickupDecisionKey(plan);
      const factKey = whoTakesFactKey(key.startIso, key.titleNorm);
      const memory = rememberedWhoTakes(remembered, key.startIso, key.titleNorm);
      if (memory?.status !== 'decided' || memory.takerUserId !== input.senderUserId) continue;
      if (await changedSince(factKey)) {
        superseded = true;
        continue;
      }
      await withholdWhoTakes(database, {
        familyId: input.familyId,
        parentUserId: input.senderUserId,
        factKey,
        now: saidAt,
        source: 'claim',
      });
      dropped = true;
    }
    return dropped ? 'dropped' : superseded ? 'superseded' : 'nothing_to_drop';
  }
  let claimed = false;
  for (const plan of action.plans) {
    if (plan.claimed && plan.takerId === input.senderUserId) continue;
    const key = pickupDecisionKey(plan);
    const factKey = whoTakesFactKey(key.startIso, key.titleNorm);
    if (await changedSince(factKey)) {
      superseded = true;
      continue;
    }
    const parts = splitKidEvent(plan.title, context.childNames);
    await writeLogisticsDecision(database, {
      familyId: input.familyId,
      parentUserId: input.senderUserId,
      factKey,
      childId: null,
      now: saidAt,
      value: {
        kind: 'who_takes',
        status: 'decided',
        startIso: key.startIso,
        titleNorm: key.titleNorm,
        takerUserId: input.senderUserId,
        slotLabel: null,
        slotStart: null,
        kid: parts?.kid ?? null,
        event: parts?.event ?? null,
        day: null,
        slots: [],
        source: 'claim',
      },
    });
    claimed = true;
  }
  return claimed ? 'claimed' : superseded ? 'superseded' : 'already_claimed';
}

async function loadHandoffStatements(
  database: Database,
  familyId: string,
  chatId: string,
  now: Date,
): Promise<HandoffStatement[]> {
  const since = new Date(now.getTime() - 2 * DAY_MS);
  const rows = await database
    .select({
      parentUserId: schema.channelMessages.parentUserId,
      body: schema.channelMessages.body,
      familyId: schema.channelMessages.familyId,
      providerChatId: schema.channelMessages.providerChatId,
      direction: schema.channelMessages.direction,
      createdAt: schema.channelMessages.createdAt,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.providerChatId, chatId),
        eq(schema.channelMessages.direction, 'in'),
      ),
    );
  return rows
    .filter(
      (row) =>
        row.familyId === familyId &&
        row.providerChatId === chatId &&
        row.direction === 'in' &&
        row.parentUserId &&
        row.body &&
        row.createdAt.getTime() >= since.getTime(),
    )
    .map((row) => ({
      userId: row.parentUserId as string,
      text: row.body as string,
      at: row.createdAt,
    }));
}

/**
 * Mail stays out of the group. Subjects, senders, and bodies are not spoken
 * here, and this function does not render them. A kid date is a calendar
 * notice ({@link groupKidEventText}), never a line built from an envelope.
 * The owner's existing SMS email alert is a different path. The return is
 * named so a caller can see the suppression.
 */
export async function narrateHouseholdMailbox(
  _database: Database,
  input: {
    familyId: string;
    userId: string;
    envelopes: readonly { messageId: string; subject: string; from?: string; body?: string }[];
    /** A first sync is the mailbox's existing mail. It is not news. */
    seeding?: boolean;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<{ suppressed: 'mail_not_in_group' }> {
  console.info(
    {
      familyId: input.familyId,
      envelopes: input.envelopes.length,
      seeding: input.seeding === true,
    },
    'household mailbox: group speech suppressed',
  );
  return { suppressed: 'mail_not_in_group' };
}

/** The receipt's door: sent only on Linq's word, and one answer from Linq ends the notice.
 * So does a garbled draft. */
async function deliverGroupNotice(
  database: Database,
  input: {
    familyId: string;
    chatId: string;
    notice: HouseholdNotice;
    body: string;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<'sent' | 'already_sent' | 'not_sent' | 'unclear'> {
  const { notice } = input;
  const result = await deliverParentText(database, {
    familyId: input.familyId,
    parentUserId: notice.recipientUserId,
    logicalKey: notice.dedupeKey,
    channel: 'imessage',
    category: notice.category,
    templateKey: GROUP_NOTICE_TEMPLATE[notice.kind],
    providerChatId: input.chatId,
    now: input.now,
    recordBody: null,
    surface: 'group_line',
    final: true,
    endsOnAnswer: true,
    audit: {
      actor: 'system',
      actionTaken: notice.category === 'followup' ? 'sms_reply_sent' : 'calendar_alert_sent',
      after: { kind: notice.kind },
    },
    pager: failurePageOpsPager(() => database),
    send: async (sendKey) => {
      const sent = await sendLinqChatMessage({
        chatId: input.chatId,
        text: input.body,
        sendKey,
        fetch: input.fetch,
      });
      return { providerMessageId: sent.providerMessageId, chatId: input.chatId };
    },
  });
  if (result.outcome === 'sent' || result.outcome === 'already_sent') return result.outcome;
  return result.outcome === 'unknown' ? 'unclear' : 'not_sent';
}

/**
 * The who-takes prompt already went out as the one bubble. The poll is the
 * choices, not a second question, and not the locked conflict sentence.
 * A missing or duplicated name is no poll — the text stands.
 */
async function attachWhoTakesPoll(
  database: Database,
  input: {
    familyId: string;
    chatId: string;
    parentUserId: string;
    parents: readonly { userId: string; name: string }[];
    ask: WhoTakesAsk;
    language: ReplyLanguage;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<void> {
  const factKey = whoTakesFactKey(input.ask.startIso, input.ask.titleNorm);
  const options = await whoTakesPollOptions(input.language, input.parents, factKey);
  if (!options) return;
  await sendWhoTakesPoll(database, {
    familyId: input.familyId,
    chatId: input.chatId,
    parentUserId: input.parentUserId,
    ask: input.ask,
    options,
    idempotencyKey: `poll:${factKey}:${input.familyId}`.slice(0, 180),
    now: input.now,
    fetch: input.fetch,
  });
}

/**
 * The poll alone, its bubble already landed, then the plan held open until someone
 * answers: no evening ask or handoff names a taker meanwhile. A decision stored by the
 * time the poll lands (a claim read while the alert was written, a reply by text) stays;
 * the open ask never writes over it.
 */
async function sendWhoTakesPoll(
  database: Database,
  input: {
    familyId: string;
    chatId: string;
    parentUserId: string;
    ask: WhoTakesPollSubject;
    options: readonly PollOptionWrite[];
    idempotencyKey: string;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<void> {
  const factKey = whoTakesFactKey(input.ask.startIso, input.ask.titleNorm);
  const poll = await sendChoicePoll(database, {
    chatId: input.chatId,
    prompt: null,
    options: input.options,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    now: input.now,
    fetch: input.fetch,
    idempotencyKey: input.idempotencyKey,
  });
  if (poll.status !== 'sent' && poll.status !== 'prompted') return;
  const live = rememberedWhoTakes(
    await loadRememberedLogistics(database, input.familyId),
    input.ask.startIso,
    input.ask.titleNorm,
  );
  if (live && live.status !== 'open') return;
  await writeLogisticsDecision(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    factKey,
    childId: null,
    now: input.now,
    value: {
      kind: 'who_takes',
      status: 'open',
      startIso: input.ask.startIso,
      titleNorm: input.ask.titleNorm,
      takerUserId: null,
      slotLabel: null,
      slotStart: null,
      kid: input.ask.kid,
      event: input.ask.event,
      day: null,
      slots: [],
      source: 'poll',
    },
  });
}

const CROSS_PARENT_CLASH_TEMPLATE = 'linq:cross_parent_clash';

/**
 * VIL-609 — both parents, each in their own 1:1, when one child is on two overlapping
 * plans they each hold. Never the group. The model writes every word; a miss sends nothing
 * to that parent. Each parent is told once per clash.
 */
async function notifyCrossParentClashes(
  database: Database,
  input: ClashPlanningInput & { fetch?: typeof fetch },
): Promise<'sent_1to1' | 'already_sent' | 'held' | 'unsent' | null> {
  const { parents, people, plans, busy, kids } = await planClashes(database, input);
  const clashes = findGroupClashes({
    plans,
    busy,
    people,
    now: input.now,
    kids,
    uncoverSameKid: true,
  }).filter((clash) => clashCrossParent(clash, kids, parents));
  if (clashes.length === 0) return null;

  let sent = false;
  let held = false;
  let unsent = false;
  let already = true;
  const mark: Array<{ integrationId: string; eventId: string; field: 'announced' }> = [];

  for (const clash of clashes) {
    if (!('plan' in clash.second)) continue;
    const holders = [clash.restsOn[clash.first.key], clash.restsOn[clash.second.plan.key]].filter(
      (id): id is string => typeof id === 'string' && parents.includes(id),
    );
    for (const parentId of holders) {
      const dedupeKey = crossParentClashDedupeKey(clash, parentId);
      if (await dedupeActive(dedupeKey, database)) continue;
      already = false;
      const line = crossParentClashLineInput(clash, parentId, {
        people,
        kids,
        timeZone: input.timeZone,
        language: input.language,
      });
      if (!line) {
        unsent = true;
        continue;
      }
      const verdict = await assertProactiveSendAllowed(
        {
          familyId: input.familyId,
          parentUserId: parentId,
          kind: 'activity_followup',
          now: input.now,
        },
        buildOutboundGatePorts(database),
      );
      if (!verdict.allowed) {
        console.warn(
          { familyId: input.familyId, kind: 'cross_parent_clash', reason: verdict.reason },
          'household calendar: cross-parent clash held',
        );
        held = true;
        continue;
      }
      const text = await sharedCrossParentClashWriter().write(line);
      if (!text) {
        console.warn(
          { familyId: input.familyId, outcome: 'cross_parent_clash_unsent' },
          'household calendar: cross-parent clash not written, nothing sent',
        );
        unsent = true;
        continue;
      }
      const outcome = await sendCrossParentOneToOne(database, {
        familyId: input.familyId,
        parentUserId: parentId,
        groupChatId: input.chatId,
        text,
        optOut: verdict.optOut,
        dedupeKey,
        now: input.now,
        fetch: input.fetch,
      });
      if (outcome === 'held') {
        held = true;
        continue;
      }
      if (outcome === 'already_sent') continue;
      if (outcome !== 'sent') {
        unsent = true;
        continue;
      }
      sent = true;
    }
    if (sent) {
      const pair = [clash.first, clash.second.plan];
      for (const plan of pair) {
        for (const row of plan.rows) {
          mark.push({ ...row, field: 'announced' });
        }
      }
    }
  }

  if (sent) {
    for (const row of mark) {
      await database
        .update(schema.parentCalendarBlocks)
        .set({ announcedAt: input.now, updatedAt: input.now })
        .where(
          and(
            eq(schema.parentCalendarBlocks.integrationId, row.integrationId),
            eq(schema.parentCalendarBlocks.eventId, row.eventId),
          ),
        );
    }
    return 'sent_1to1';
  }
  if (held) return 'held';
  if (unsent) return 'unsent';
  if (!already) return 'unsent';
  return 'already_sent';
}

async function sendCrossParentOneToOne(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    groupChatId: string | null;
    text: string;
    optOut: Parameters<typeof withOptOut>[1];
    dedupeKey: string;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<'sent' | 'already_sent' | 'held' | 'not_sent'> {
  if (await dedupeActive(input.dedupeKey, database)) return 'already_sent';
  if (await isQueuedForDecider(database, input.familyId, input.dedupeKey)) {
    return 'held';
  }
  const handedOff = await handOffProactive(
    database,
    [
      {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        kind: 'activity_followup',
        category: 'calendar_alert',
        templateKey: CROSS_PARENT_CLASH_TEMPLATE,
        what: input.text,
        why: 'activity_followup',
        sourceUrl: null,
        worthlessAfter: null,
        parentRequested: false,
        dedupeKey: input.dedupeKey,
        payload: { auditVerb: 'calendar_alert_sent' },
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
      after: { kind: 'cross_parent_clash' },
    });
    return 'held';
  }
  const door = await resolveMessagingDoor(database, input.parentUserId, {
    excludeChatId: input.groupChatId,
  });
  // Linq 1:1 only. An SMS last turn is a different app; never the group.
  if (door.channel !== 'imessage') return 'not_sent';
  const chatId = door.chatId;
  const phone = chatId ? null : await resolveSendablePhone(database, input.parentUserId);
  if (!chatId && !phone) return 'not_sent';
  const body = withOptOut(input.text, input.optOut);
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'imessage',
      direction: 'out',
      category: 'calendar_alert',
      templateKey: CROSS_PARENT_CLASH_TEMPLATE,
      dedupeKey: input.dedupeKey,
      providerChatId: chatId,
      status: acceptedStatus('imessage'),
      sentAt: input.now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  if (!claimed) return 'already_sent';
  try {
    let providerMessageId: string;
    let sentChatId = chatId;
    if (chatId) {
      ({ providerMessageId } = await sendLinqChatMessage({
        chatId,
        text: body,
        fetch: input.fetch,
      }));
    } else {
      const sent = await sendResolvingNewChat(createOutboundTransport({ fetch: input.fetch }), {
        to: phone as string,
        body,
      });
      providerMessageId = sent.providerMessageId;
      sentChatId = sent.chatId ?? null;
    }
    await database
      .update(schema.channelMessages)
      .set({ providerMessageId, providerChatId: sentChatId })
      .where(eq(schema.channelMessages.id, claimed.id));
    await database.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'calendar_alert_sent',
      targetTable: 'channel_messages',
      targetId: claimed.id,
      after: { kind: 'cross_parent_clash' },
    });
    await threadProactiveMessage(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      body,
    });
    return 'sent';
  } catch (err) {
    const code = readSendRefusal(err)?.code ?? 'unknown';
    await database
      .update(schema.channelMessages)
      .set(failedSendPatch(code))
      .where(eq(schema.channelMessages.id, claimed.id));
    console.warn(
      { familyId: input.familyId, code },
      'household calendar: cross-parent clash did not land',
    );
    return 'not_sent';
  }
}

/** Whether this group has had, or may have had, this notice. A crashed claim has not. */
function noticeSpent(
  database: Database,
  familyId: string,
  key: FamilySendKey,
  now: Date,
): Promise<boolean> {
  return parentSendReceiptEnabled()
    ? parentSendSpent(database, { familyId, key, now })
    : familySendSpent(database, familyId, key);
}

async function sendGroupNotice(
  database: Database,
  input: {
    familyId: string;
    chatId: string;
    notice: HouseholdNotice;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<'sent' | 'already_sent' | 'held' | 'not_sent' | 'queued' | 'unclear'> {
  if (await noticeSpent(database, input.familyId, input.notice, input.now)) return 'already_sent';
  const verdict = await assertProactiveSendAllowed(
    {
      familyId: input.familyId,
      parentUserId: input.notice.recipientUserId,
      kind: input.notice.gateKind,
      now: input.now,
    },
    buildOutboundGatePorts(database),
  );
  if (!verdict.allowed) {
    console.warn(
      { familyId: input.familyId, kind: input.notice.kind, reason: verdict.reason },
      'household calendar: group notice held',
    );
    return 'held';
  }
  if (await isFamilySendQueued(database, input.familyId, input.notice)) {
    return 'queued';
  }
  const handedOff = await handOffProactive(
    database,
    [
      {
        familyId: input.familyId,
        parentUserId: input.notice.recipientUserId,
        kind: input.notice.gateKind,
        category: input.notice.category,
        templateKey: `linq:group_${input.notice.kind}`,
        what: input.notice.text,
        why: input.notice.gateKind,
        sourceUrl: null,
        worthlessAfter: null,
        parentRequested: false,
        dedupeKey: input.notice.dedupeKey,
        payload: {
          auditVerb:
            input.notice.kind === 'followup' ? 'followup_activity_asked' : 'calendar_alert_sent',
        },
        // How it went is asked of the parent whose calendar it came from, never in the group.
        contentClass: input.notice.kind === 'followup' ? null : NOTICE_CLASS[input.notice.kind],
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
      after: { kind: input.notice.gateKind },
    });
    return 'queued';
  }
  const body = withOptOut(input.notice.text, verdict.optOut);
  if (parentSendReceiptEnabled()) return deliverGroupNotice(database, { ...input, body });
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.notice.recipientUserId,
      channel: 'imessage',
      direction: 'out',
      category: input.notice.category,
      templateKey: `linq:group_${input.notice.kind}`,
      dedupeKey: input.notice.dedupeKey,
      providerChatId: input.chatId,
      status: acceptedStatus('imessage'),
      sentAt: input.now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  if (!claimed) return 'already_sent';
  try {
    // The claimed group chat is the only door. `chatId` is `families.linq_group_chat_id`.
    // A refusal stays `not_sent` — this does not call Twilio.
    const sent = await sendLinqChatMessage({
      chatId: input.chatId,
      text: body,
      fetch: input.fetch,
    });
    await database
      .update(schema.channelMessages)
      .set({ providerMessageId: sent.providerMessageId })
      .where(eq(schema.channelMessages.id, claimed.id));
    const audit = {
      familyId: input.familyId,
      actor: 'system' as const,
      targetTable: 'channel_messages' as const,
      targetId: claimed.id,
      after: { kind: input.notice.kind },
    };
    if (input.notice.category === 'followup') {
      await database.insert(schema.auditLog).values({ ...audit, actionTaken: 'sms_reply_sent' });
    } else {
      await database
        .insert(schema.auditLog)
        .values({ ...audit, actionTaken: 'calendar_alert_sent' });
    }
    return 'sent';
  } catch (err) {
    const code = err instanceof LinqSendError ? err.code : 'unknown';
    await database
      .update(schema.channelMessages)
      .set({ status: 'failed', errorCode: code })
      .where(eq(schema.channelMessages.id, claimed.id));
    console.warn(
      { familyId: input.familyId, code },
      'household calendar: group notice did not land',
    );
    return 'not_sent';
  }
}

/** A parent asked, or a live find needs a time. Never called from the sweep. */
export async function answerBothFreeInGroup(
  database: Database,
  input: { familyId: string; now: Date; language: ReplyLanguage },
): Promise<string | null> {
  return (await answerBothFreeOffer(database, input))?.text ?? null;
}

/**
 * The locked both-free sentence when the flag is off. Two slots only.
 * A poll, when LINQ_POLLS is on and there are two or more slots, is
 * {@link deliverBothFreeAsk}. One slot stays quiet: there is no locked
 * one-slot sentence, and this ticket does not invent one.
 */
export async function answerBothFreeOffer(
  database: Database,
  input: { familyId: string; now: Date; language: ReplyLanguage },
): Promise<{ text: string; slot1: string; slot2: string } | null> {
  const context = await loadFamilyCalendarContext(database, input.familyId);
  const { blocks } = await loadSweepBlocks(database, input.familyId, context, input.now);
  return await sharedFreeOffer({
    requested: true,
    blocks,
    now: input.now,
    timeZone: context.timeZone,
    language: input.language,
  });
}

/** Up to three shared hours, labeled the same way the locked sentence labels two. */
export function listSharedFreeSlots(input: {
  requested: boolean;
  blocks: readonly BusyBlock[];
  now: Date;
  timeZone: string;
  language: ReplyLanguage | null;
}): LogisticsSlot[] {
  if (!input.requested) return [];
  return sharedFreeSlots(input.blocks, input.now, input.timeZone, 3).map((slot) => ({
    label: `${formatDay(slot, input.timeZone, input.language)} ${formatTime(slot, input.timeZone, input.language)}`,
    startIso: slot.toISOString(),
  }));
}

export type BothFreeDelivery =
  | { mode: 'none' }
  | { mode: 'text'; text: string }
  | {
      mode: 'poll';
      prompt: string;
      options: readonly {
        text: string;
        pollKind?: string | null;
        subjectKey?: string | null;
        choiceKind?: string | null;
        choiceValue?: string | null;
      }[];
      factKey: string;
      day: string;
      slots: readonly LogisticsSlot[];
    };

/**
 * Parent asked. Flag off and two or more slots: the locked sentence.
 * Flag on and two or more slots: the locked prompt plus a slot poll.
 * The locked both-free sentence is not sent on that turn.
 * One slot: nothing. A fresh decision for today: nothing.
 * A slot pick is stored for the existing find page handoff. This does not
 * send a second sentence. "None of these" ends the ask.
 */
export async function planBothFreeAsk(
  database: Database,
  input: { familyId: string; now: Date; language: ReplyLanguage | null },
): Promise<BothFreeDelivery> {
  const context = await loadFamilyCalendarContext(database, input.familyId);
  const { blocks } = await loadSweepBlocks(database, input.familyId, context, input.now);
  const day = bothFreeDay(input.now, context.timeZone);
  const remembered = await loadRememberedLogistics(database, input.familyId);
  if (remembered.some((row) => row.factKey === bothFreeFactKey(day))) return { mode: 'none' };
  const slots = listSharedFreeSlots({
    requested: true,
    blocks,
    now: input.now,
    timeZone: context.timeZone,
    language: input.language,
  });
  if (slots.length < 2) return { mode: 'none' };
  if (!linqPollsEnabled()) {
    const text = await groupBothFreeText(
      input.language,
      slots[0]?.label ?? '',
      slots[1]?.label ?? '',
    );
    if (!text) return { mode: 'none' };
    return { mode: 'text', text };
  }
  const factKey = bothFreeFactKey(day);
  const options = await bothFreePollOptions(input.language, slots, factKey);
  const prompt = await bothFreePrompt(input.language);
  if (!options || !prompt) return { mode: 'none' };
  return { mode: 'poll', prompt, options, factKey, day, slots };
}

export async function rememberBothFreeAsked(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    factKey: string;
    day: string;
    slots: readonly LogisticsSlot[];
    now: Date;
  },
): Promise<void> {
  await writeLogisticsDecision(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    factKey: input.factKey,
    childId: null,
    now: input.now,
    value: {
      kind: 'both_free',
      status: 'open',
      startIso: null,
      titleNorm: null,
      takerUserId: null,
      slotLabel: null,
      slotStart: null,
      kid: null,
      event: null,
      day: input.day,
      slots: [...input.slots],
      source: 'poll',
    },
  });
}

/**
 * A clear who-takes or slot reply, in the group or in a 1:1 the parent
 * started. Stored on the family so the evening handoff can read it. Does not
 * send. An unclear sentence is left alone. With `sentAt`, a who-takes reply is
 * stored as of when it was sent, and never over a decision stored after that.
 */
export async function captureLogisticsText(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    /** A group message: Linq can retry it, or deliver it late, before anything dedupes it. */
    sentAt?: Date;
    now: Date;
  },
): Promise<'stored' | 'skipped' | 'withheld'> {
  if (typeof database.select !== 'function') return 'skipped';
  const context = await loadFamilyCalendarContext(database, input.familyId);
  if (!context.parentUserIds) return 'skipped';
  const names = await database
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.users)
    .where(inArray(schema.users.id, [...context.parentUserIds]));
  const parents = context.parentUserIds.map((userId) => ({
    userId,
    name: names.find((row) => row.id === userId)?.name ?? '',
  }));
  const remembered = await loadRememberedLogistics(database, input.familyId);
  const { blocks } = await loadSweepBlocks(database, input.familyId, context, input.now);
  const who = readWhoTakesReply(input.body, parents, input.parentUserId);
  const saidAt =
    input.sentAt && input.sentAt.getTime() < input.now.getTime() ? input.sentAt : input.now;
  const changedSince = async (factKey: string): Promise<boolean> =>
    input.sentAt
      ? whoTakesChangedSince(database, {
          familyId: input.familyId,
          factKey,
          sentAt: saidAt,
          remembered,
        })
      : false;
  if (who && 'declined' in who) {
    const target = matchWhoTakesTarget(
      input.body,
      blocks,
      input.now,
      context.childNames,
      context.children.length,
    );
    if (target) {
      const factKey = whoTakesFactKey(target.startIso, target.titleNorm);
      if (await changedSince(factKey)) return 'skipped';
      await withholdWhoTakes(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        factKey,
        now: saidAt,
        source: 'text',
      });
    }
    return 'withheld';
  }
  if (who) {
    const target = matchWhoTakesTarget(
      input.body,
      blocks,
      input.now,
      context.childNames,
      context.children.length,
    );
    if (!target) return 'skipped';
    const factKey = whoTakesFactKey(target.startIso, target.titleNorm);
    if (await changedSince(factKey)) return 'skipped';
    await writeLogisticsDecision(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      factKey,
      childId: null,
      now: saidAt,
      value: {
        kind: 'who_takes',
        status: 'declined' in who ? 'declined' : 'decided',
        startIso: target.startIso,
        titleNorm: target.titleNorm,
        takerUserId: 'takerUserId' in who ? who.takerUserId : null,
        slotLabel: null,
        slotStart: null,
        kid: target.kid,
        event: target.event,
        day: null,
        slots: [],
        source: 'text',
      },
    });
    return 'stored';
  }
  const openSlot = remembered.find((row) => row.kind === 'both_free' && row.status === 'open');
  if (!openSlot) return 'skipped';
  const slot = readSlotReply(input.body, openSlot.slots);
  if (!slot) return 'skipped';
  await writeLogisticsDecision(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    factKey: openSlot.factKey,
    childId: null,
    now: input.now,
    value: {
      kind: 'both_free',
      status: 'declined' in slot ? 'declined' : 'decided',
      startIso: null,
      titleNorm: null,
      takerUserId: null,
      slotLabel: 'slot' in slot ? slot.slot.label : null,
      slotStart: 'slot' in slot ? slot.slot.startIso : null,
      kid: null,
      event: null,
      day: openSlot.day,
      slots: [...openSlot.slots],
      source: 'text',
    },
  });
  return 'stored';
}

function matchWhoTakesTarget(
  body: string,
  blocks: readonly BusyBlock[],
  now: Date,
  childNames: readonly string[],
  rosterSize = childNames.length,
): { startIso: string; titleNorm: string; kid: string; event: string | null } | null {
  const open = blocks.filter((block) => upcomingKid(block, now) && block.start);
  const normalized = body.trim().toLowerCase();
  const named = open.filter(
    (block) => block.title !== null && normalized.includes(normalizeTitle(block.title)),
  );
  const pool = named.length > 0 ? named : open;
  const unique = new Map<string, BusyBlock>();
  for (const block of pool) {
    unique.set(`${(block.start as Date).toISOString()}/${subjectNorm(block)}`, block);
  }
  if (unique.size !== 1) return null;
  const block = [...unique.values()][0];
  if (!block?.start) return null;
  const parts = blockParts(block, childNames, rosterSize);
  if (!parts) return null;
  return {
    startIso: block.start.toISOString(),
    titleNorm: subjectNorm(block),
    kid: parts.kid,
    event: parts.event,
  };
}

/**
 * VIL-459: a family's free/busy from the calendars of `userIds` only (each parent who
 * said Hale may use their own calendar here), or null when none of them has a Google
 * Calendar syncing now (Hale cannot see their time and asks them instead). Spans only.
 * A private plan's calendar copy (sensitive, or a teen's) and a block about a teen are
 * left out, the same rows the household slice keeps private.
 */
export async function familyFreeBusy(
  database: Database,
  familyId: string,
  userIds: readonly string[],
  now: Date,
): Promise<{ start: Date; end: Date }[] | null> {
  if (userIds.length === 0) return null;
  const live = await database
    .select({ id: schema.integrations.id })
    .from(schema.integrations)
    .where(
      and(
        eq(schema.integrations.familyId, familyId),
        eq(schema.integrations.provider, 'gcal'),
        eq(schema.integrations.status, 'active'),
        inArray(schema.integrations.userId, [...userIds]),
      ),
    );
  if (live.length === 0) return null;
  const syncing = new Set(live.map((row) => row.id));
  const children = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  const [{ blocks, teens }, placed] = await Promise.all([
    loadSweepBlocks(database, familyId, { children }, now),
    database
      .select({
        placedGoogleEventId: schema.familyEvents.placedGoogleEventId,
        title: schema.familyEvents.title,
        childId: schema.familyEvents.childId,
        sensitive: schema.familyEvents.sensitive,
      })
      .from(schema.familyEvents)
      .where(
        and(
          eq(schema.familyEvents.familyId, familyId),
          householdFamilyEvent(),
          isNotNull(schema.familyEvents.placedGoogleEventId),
        ),
      ),
  ]);
  const childNames = children.flatMap((child) => (child.name ? [child.name] : []));
  const teenNames = children
    .filter((child) => teens.has(child.id))
    .flatMap((child) => (child.name ? [child.name] : []));
  const aboutTeen = (title: string) =>
    withoutTeenTitles(
      [{ title, kidRelated: true }],
      childNames,
      teenNames,
      soleChildIsTeen(children, teens),
    )[0]?.title === null;
  const privateCopies = new Set(
    placed
      .filter(
        (row) =>
          row.sensitive || (row.childId !== null && teens.has(row.childId)) || aboutTeen(row.title),
      )
      .map((row) => row.placedGoogleEventId),
  );
  return freeBusyOnly(
    blocks.filter(
      (block) =>
        syncing.has(block.integrationId) &&
        userIds.includes(block.userId) &&
        !privateCopies.has(block.eventId) &&
        !block.teen,
    ),
  );
}

export async function familyHasTwoCalendars(
  database: Database,
  familyId: string,
): Promise<boolean> {
  const context = await loadFamilyCalendarContext(database, familyId);
  return context.bothCalendars;
}

interface HouseholdCalendarSweepInput {
  integrationId: string;
  familyId: string;
  userId: string | null;
  changes: readonly CalendarChange[];
  seeding: boolean;
  now: Date;
  fetch?: typeof fetch;
  kidJudge?: { client: AgentClient; deadline: Date };
}

/** The remember half alone, for a sweep that may not speak. Blocks left unannounced
 * are picked up by the next narrate. */
export async function rememberHouseholdCalendar(
  database: Database,
  input: HouseholdCalendarSweepInput,
): Promise<void> {
  if (!linqGroupCoparentEnabled() || !input.userId) return;
  const context = await loadFamilyCalendarContext(database, input.familyId);
  await rememberCalendarChanges(database, {
    integrationId: input.integrationId,
    familyId: input.familyId,
    userId: input.userId,
    changes: input.changes,
    children: context.children,
    seeding: input.seeding,
    bothCalendars: context.chatId !== null || context.bothCalendars,
    now: input.now,
    ...(input.kidJudge ? { kidJudge: input.kidJudge } : {}),
  });
}

/** Used by the connector sweep. Failures stay inside the caller. */
export async function rememberAndNarrateCalendar(
  database: Database,
  input: HouseholdCalendarSweepInput,
): Promise<void> {
  if (!linqGroupCoparentEnabled() || !input.userId) return;
  await rememberHouseholdCalendar(database, input);
  await narrateHouseholdCalendar(database, {
    familyId: input.familyId,
    now: input.now,
    fetch: input.fetch,
  });
}
