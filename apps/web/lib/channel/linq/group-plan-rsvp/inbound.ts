import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { payerThreadProof } from '~/lib/billing/notices/thread';
import { googleSendGate } from '~/lib/channel/connect/google-send-receipt';
import { findHaleDirectChat } from '~/lib/channel/outbound-transport';
import { proactiveSendsPaused } from '~/lib/channel/proactive/flag';
import { DEFAULT_TIMEZONE } from '~/lib/format/datetime';
import { COMPOSE_HOLD_FIRST_GAP_MS } from '~/lib/loop/reminders/schedule';
import { type OpsPager, failurePageOpsPager } from '~/lib/monitoring/failure-page';
import {
  linqGroupPlanRsvpCalendarEnabled,
  linqGroupPlanRsvpEnabled,
  linqGroupPollsEnabled,
  linqPollsEnabled,
} from '../config';
import { type OneToOneSend, sendHouseholdPrivateLine } from '../connect-link-1to1';
import { familySpeechLanguage } from '../family-outbound';
import { lastOneToOneLineId } from '../last-1to1-line';
import { sendChoicePoll } from '../poll';
import { primaryParentId } from '../roster-ask';
import type { LinqTapback } from '../transport';
import {
  type CalendarConsentReader,
  type CalendarConsentReading,
  type CalendarPrivateKind,
  type CalendarPrivateLine,
  type CalendarUnsentReason,
  hostFamilyIdForPlan,
  householdInChat,
  postgresGroupPlanCalendarWriter,
  postgresGroupPlanHouseholds,
  sharedCalendarConsentReader,
} from './calendar';
import {
  type CalendarEndingFailure,
  answerPendingCalendarAsk,
  askOwed,
  pageCalendar,
  tellMoved,
} from './calendar-turn';
import { followupBlockedByQuietHours } from './followups';
import { senderMemberKey } from './member-key';
import {
  GROUP_POLL_CHOICE_KIND,
  GROUP_POLL_KIND,
  type GroupPollCardPort,
  type GroupPollTurnResult,
  takeGroupPollCardVote,
} from './poll-turn';
import type { GroupPlanRsvpReader } from './reading';
import {
  GROUP_PLAN_CALENDAR_ASK_TEMPLATE,
  GROUP_PLAN_CALENDAR_MOVED_TEMPLATE,
  GROUP_PLAN_CALENDAR_REMOVED_TEMPLATE,
  GROUP_PLAN_CALENDAR_WRITTEN_TEMPLATE,
  GROUP_PLAN_RSVP_TEMPLATE,
  GROUP_POLL_TEMPLATE,
  sendGroupPlanRsvpLine,
} from './send';
import {
  type OwedCalendar,
  calendarRecipient,
  calendarStillOwed,
  createPostgresGroupPlanRsvpStore,
  listOwedCalendars,
  settleWrittenCalendar,
} from './store';
import type { PlanTally } from './tally';
import { type GroupPlanRsvpTurnOutcome, takeGroupPlanRsvpTurn } from './turn';
import type { GroupPlanRsvpComposer } from './voice';

export interface GroupPlanRsvpInboundPorts {
  database: Database;
  now: Date;
  send?: (input: { chatId: string; text: string }) => Promise<{ providerMessageId: string }>;
  reader?: GroupPlanRsvpReader;
  composer?: GroupPlanRsvpComposer;
  pollCard?: GroupPollCardPort;
  consentReader?: CalendarConsentReader;
  /** Test seam. Production sends through the household 1:1 door. */
  oneToOne?: OneToOneSend;
  /** Test seam. Production asks Linq for this number's direct chat with Hale. */
  findDirectChat?: (phone: string) => Promise<string | null>;
  /** Test seam. Production pages #ops. */
  pager?: OpsPager;
}

/** The household's stored language. A missing tag stays null so the writer follows their words. */
async function householdLanguage(database: Database, familyId: string) {
  return familySpeechLanguage(database, familyId);
}

/**
 * Language of the household the calendar step would write, not whichever
 * membership comes back first. None, or two matches, stays null.
 */
async function calendarHouseholdLanguage(
  database: Database,
  chatId: string,
  userId: string | null,
) {
  if (!userId) return null;
  const resolved = await postgresGroupPlanHouseholds(database).resolve({ chatId, userId });
  if (resolved.status !== 'one') return null;
  return householdLanguage(database, resolved.familyId);
}

async function senderNameOf(database: Database, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [row] = await database
    .select({ name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return row?.name?.trim().split(/\s+/)[0] || null;
}

function groupTemplate(kind: 'plan' | 'poll' | undefined) {
  return kind === 'poll' ? GROUP_POLL_TEMPLATE : GROUP_PLAN_RSVP_TEMPLATE;
}

function calendarTemplate(kind: CalendarPrivateKind): string {
  if (kind === 'calendar_ask') return GROUP_PLAN_CALENDAR_ASK_TEMPLATE;
  if (kind === 'calendar_written') return GROUP_PLAN_CALENDAR_WRITTEN_TEMPLATE;
  if (kind === 'calendar_moved') return GROUP_PLAN_CALENDAR_MOVED_TEMPLATE;
  return GROUP_PLAN_CALENDAR_REMOVED_TEMPLATE;
}

function ledgeredSend(ports: GroupPlanRsvpInboundPorts) {
  return (line: { chatId: string; text: string; kind?: 'plan' | 'poll' }) =>
    ports.send
      ? ports.send({ chatId: line.chatId, text: line.text })
      : sendGroupPlanRsvpLine(ports.database, {
          chatId: line.chatId,
          text: line.text,
          templateKey: groupTemplate(line.kind),
          now: ports.now,
        });
}

/** A `reply` answers that parent's own message in this turn. Nothing else does. */
type CalendarSpeech = 'reply' | 'unprompted';

/**
 * The one way a calendar line leaves. Everything that decides whether it may is read here,
 * after it was written: the row it is about, the parent's seat in that household and this
 * group, their own 1:1 thread, and, for a line nobody texted for, their household's own
 * place in the group, a hold on their number and an erasure of their family. An earlier read only saves a model call.
 */
function privateCalendarSend(ports: CalendarSendPorts, speech: CalendarSpeech) {
  return {
    async send(line: CalendarPrivateLine) {
      const refused = await calendarLineRefused(ports, line, speech);
      if (refused) {
        console.info(
          { outcome: `group_plan_calendar_${refused}`, kind: line.kind },
          'group plan calendar: this parent may not hear it, nothing sent',
        );
        return { status: 'skipped' as const, reason: refused };
      }
      const templateKey = calendarTemplate(line.kind);
      const result = await sendHouseholdPrivateLine(ports.database, {
        familyId: line.familyId,
        userId: line.userId,
        body: line.text,
        templateKey,
        dedupeKey: `${templateKey}:${line.consentId}`,
        final: line.kind === 'calendar_written' || line.kind === 'calendar_removed',
        now: ports.now,
        ...(ports.oneToOne ? { send: ports.oneToOne } : {}),
      });
      return result.status === 'sent'
        ? result
        : { status: 'skipped' as const, reason: result.status };
    },
  };
}

type CalendarSendPorts = Pick<
  GroupPlanRsvpInboundPorts,
  'database' | 'now' | 'oneToOne' | 'findDirectChat'
>;

async function calendarLineRefused(
  ports: CalendarSendPorts,
  line: CalendarPrivateLine,
  speech: CalendarSpeech,
): Promise<CalendarUnsentReason | null> {
  if (!line.userId) return 'no_parent';
  if (
    (line.kind === 'calendar_ask' || line.kind === 'calendar_moved') &&
    !(await calendarStillOwed(ports.database, line.consentId))
  ) {
    return 'withdrawn';
  }
  const [plan] = await ports.database
    .select({ chatId: schema.linqGroupPlans.chatId })
    .from(schema.linqGroupPlans)
    .where(eq(schema.linqGroupPlans.id, line.planId))
    .limit(1);
  if (!plan) return 'withdrawn';
  const home = await postgresGroupPlanHouseholds(ports.database).resolve({
    chatId: plan.chatId,
    userId: line.userId,
  });
  if (home.status !== 'one' || home.familyId !== line.familyId) return 'not_a_parent';
  if (
    speech === 'unprompted' &&
    !(await householdInChat(ports.database, { chatId: plan.chatId, familyId: line.familyId }))
  ) {
    return 'not_a_parent';
  }
  // Hale never texts a number first. A written-copy line answers that parent's own 1:1 OK
  // in the same turn; every other calendar line needs a thread they started.
  if (line.kind === 'calendar_written') return null;
  const proof = await payerThreadProof(ports.database, line.userId, {
    before: null,
    findDirectChat: ports.findDirectChat ?? ((phone) => findHaleDirectChat(phone)),
  });
  if (proof !== 'thread') return proof === 'unread' ? 'thread_unread' : 'no_thread';
  if (speech === 'reply') return null;
  const gate = await googleSendGate(ports.database, {
    familyId: line.familyId,
    parentUserId: line.userId,
  });
  if (gate === 'stopped') return 'no_parent';
  return gate === 'open' ? null : gate;
}

/**
 * The native card for a group poll, through the shared `sendChoicePoll` ledger
 * (`linq:poll`, audit `linq_poll_sent`). Each option carries the poll id and its
 * key, so a tap resolves without reading any text.
 */
export function postgresGroupPollCard(database: Database): GroupPollCardPort {
  return {
    enabled: linqPollsEnabled,
    async send(input) {
      const parentUserId = await primaryParentId(database, input.familyId);
      if (!parentUserId) return { status: 'skipped', reason: 'not_configured' };
      const sent = await sendChoicePoll(database, {
        chatId: input.chatId,
        prompt: null,
        options: input.options.map((option) => ({
          text: option.text,
          pollKind: GROUP_POLL_KIND,
          subjectKey: input.pollId,
          choiceKind: GROUP_POLL_CHOICE_KIND,
          choiceValue: option.key,
        })),
        familyId: input.familyId,
        parentUserId,
        now: input.now,
        idempotencyKey: `poll:group:${input.pollId}`,
      });
      if (sent.status === 'sent') {
        const store = createPostgresGroupPlanRsvpStore(database);
        return {
          status: 'sent',
          providerMessageId: sent.providerMessageId,
          options: await store.cardOptions(sent.providerMessageId),
        };
      }
      if (sent.status === 'held') return { status: 'skipped', reason: sent.reason };
      if (sent.status === 'skipped' && sent.reason === 'flag_off') {
        return { status: 'skipped', reason: 'polls_off' };
      }
      if (sent.status === 'skipped' && sent.reason === 'not_configured') {
        return { status: 'skipped', reason: 'not_configured' };
      }
      return { status: 'skipped', reason: 'refused' };
    },
  };
}

export async function considerGroupPlanRsvp(
  ports: GroupPlanRsvpInboundPorts,
  input: {
    chatId: string;
    senderHandle: string;
    senderUserId?: string | null;
    text: string;
    tapback: LinqTapback | null;
    /** VIL-686: Secret Santa runs in this chat. */
    secretSanta?: boolean;
  },
): Promise<GroupPlanRsvpTurnOutcome> {
  if (!linqGroupPlanRsvpEnabled() && !linqGroupPollsEnabled()) return { handled: false };
  const store = createPostgresGroupPlanRsvpStore(ports.database);
  const live = linqGroupPlanRsvpEnabled() ? await store.loadLivePlan(input.chatId) : null;
  const livePoll = linqGroupPollsEnabled() ? await store.loadLivePoll(input.chatId) : null;
  const cover = await store.coveringFamily(input.chatId);
  const hostFamilyId = await hostFamilyIdForPlan(
    postgresGroupPlanHouseholds(ports.database),
    cover,
    { chatId: input.chatId, userId: input.senderUserId },
  );
  if (!live && !livePoll && !hostFamilyId) return { handled: false };

  return takeGroupPlanRsvpTurn(
    {
      chatId: input.chatId,
      senderHandle: input.senderHandle,
      senderName: await senderNameOf(ports.database, input.senderUserId ?? null),
      senderUserId: input.senderUserId ?? null,
      text: input.text,
      tapback: input.tapback,
      secretSanta: input.secretSanta,
      language: 'en',
      calendarLanguage: await calendarHouseholdLanguage(
        ports.database,
        input.chatId,
        input.senderUserId ?? null,
      ),
      now: ports.now,
    },
    {
      store,
      reader: ports.reader,
      composer: ports.composer,
      send: ledgeredSend(ports),
      pollCard: ports.pollCard ?? postgresGroupPollCard(ports.database),
      households: postgresGroupPlanHouseholds(ports.database),
      calendar: postgresGroupPlanCalendarWriter(ports.database),
      consentReader: ports.consentReader ?? sharedCalendarConsentReader(),
      privateSend: privateCalendarSend(ports, 'reply'),
      pager: ports.pager ?? failurePageOpsPager(() => ports.database),
    },
  );
}

function calendarPorts(
  ports: Pick<
    GroupPlanRsvpInboundPorts,
    'database' | 'now' | 'composer' | 'consentReader' | 'oneToOne' | 'findDirectChat' | 'pager'
  >,
  speech: CalendarSpeech,
) {
  return {
    households: postgresGroupPlanHouseholds(ports.database),
    calendar: postgresGroupPlanCalendarWriter(ports.database),
    consentReader: ports.consentReader ?? sharedCalendarConsentReader(),
    composer: ports.composer,
    privateSend: privateCalendarSend(ports, speech),
    pager: ports.pager ?? failurePageOpsPager(() => ports.database),
  };
}

function calendarOutcome(
  answered: Awaited<ReturnType<typeof answerPendingCalendarAsk>>,
  tally: PlanTally,
): GroupPlanRsvpTurnOutcome {
  if (!answered.consumed) return { handled: false };
  const outcome =
    answered.kind === 'written'
      ? 'group_plan_calendar_written'
      : answered.kind === 'declined'
        ? 'group_plan_calendar_declined'
        : answered.kind === 'asked'
          ? 'group_plan_calendar_asked'
          : 'group_plan_calendar_unwritten';
  return {
    handled: true,
    outcome,
    count: answered.notice === 'sent' ? 'intake' : 'ignored',
    ...(answered.notice ? { notice: answered.notice } : {}),
    tally,
    calendar: answered.effect,
  };
}

type PrivateCalendarCandidate = Awaited<
  ReturnType<ReturnType<typeof createPostgresGroupPlanRsvpStore>['listOpenCalendarAsks']>
>[number];

/**
 * One ask is that ask. Several asks: the reader keeps the one this message
 * decides, and leaves the turn alone when none or more than one fit.
 */
async function pickPrivateCalendarAsk(
  ports: GroupPlanRsvpInboundPorts,
  input: { senderName: string | null; text: string },
  open: PrivateCalendarCandidate[],
): Promise<
  | { kind: 'none' }
  | { kind: 'ambiguous' }
  | {
      kind: 'one';
      plan: PrivateCalendarCandidate['plan'];
      consent: PrivateCalendarCandidate['consent'];
      decided?: CalendarConsentReading;
    }
> {
  const only = open[0];
  if (open.length === 0 || !only) return { kind: 'none' };
  if (open.length === 1) return { kind: 'one', plan: only.plan, consent: only.consent };
  const reader = ports.consentReader ?? sharedCalendarConsentReader();
  const hits: { item: PrivateCalendarCandidate; reading: CalendarConsentReading }[] = [];
  for (const item of open) {
    const reading = await reader.read({
      text: input.text,
      tapback: null,
      senderName: input.senderName,
      consent: item.consent.status === 'declined' ? 'declined' : 'asked',
      ask: {
        title: item.plan.title,
        startsAt: item.plan.startsAt?.toISOString() ?? null,
        location: item.plan.location,
        displayName: item.consent.displayName,
        householdLabel: item.consent.householdLabel,
      },
    });
    if (!reading || reading.confidence !== 'high' || reading.decision === 'not_this') continue;
    if (item.consent.status === 'declined' && reading.decision !== 'reopen') continue;
    if (item.consent.status !== 'declined' && reading.decision === 'reopen') continue;
    hits.push({ item, reading });
  }
  const hit = hits[0];
  if (!hit) return { kind: 'none' };
  if (hits.length > 1) return { kind: 'ambiguous' };
  return { kind: 'one', plan: hit.item.plan, consent: hit.item.consent, decided: hit.reading };
}

/**
 * A 1:1 reply to the private calendar ask. The group chat is not this message's
 * chat. One open ask for this parent is answered here; anything else is left
 * for the normal 1:1 door.
 *
 * An open ask is answerable only while Hale's last 1:1 line is one of the asks.
 * Once Hale has asked something else, a yes answers that, not the calendar. A
 * decline stays readable: only the reader's `reopen` (they brought the calendar
 * up themselves) changes it.
 */
export async function considerPrivateCalendarReply(
  ports: GroupPlanRsvpInboundPorts,
  input: { senderUserId: string; senderName: string | null; chatId: string; text: string },
): Promise<GroupPlanRsvpTurnOutcome | { handled: false }> {
  if (!linqGroupPlanRsvpCalendarEnabled()) return { handled: false };
  const store = createPostgresGroupPlanRsvpStore(ports.database);
  const listed = await store.listOpenCalendarAsks(input.senderUserId);
  const lastLine = listed.some((item) => item.consent.status === 'asked')
    ? await lastOneToOneLineId(ports.database, {
        parentUserId: input.senderUserId,
        chatId: input.chatId,
      })
    : null;
  // Only the ask that is Hale's last 1:1 line can take this reply. Any other open ask
  // is not a candidate, so the model never chooses among asks.
  const lastLineAsk = listed.filter(
    (item) =>
      item.consent.status === 'asked' &&
      lastLine !== null &&
      item.consent.askProviderMessageId === lastLine,
  );
  const open =
    lastLineAsk.length > 0
      ? lastLineAsk
      : listed.filter((item) => item.consent.status === 'declined');
  if (open.length < listed.length) {
    console.info(
      { outcome: 'group_plan_calendar_ask_not_last_line', count: listed.length - open.length },
      'group plan calendar: 1:1 reply left to the 1:1 door',
    );
  }
  const picked = await pickPrivateCalendarAsk(ports, input, open);
  if (picked.kind === 'none') return { handled: false };
  if (picked.kind === 'ambiguous') {
    return { handled: true, outcome: 'group_plan_calendar_unwritten', count: 'ignored' };
  }
  const { plan, consent, decided } = picked;
  const answered = await answerPendingCalendarAsk(
    {
      chatId: plan.chatId,
      plan,
      userId: input.senderUserId,
      senderName: input.senderName,
      text: input.text,
      tapback: null,
      language: await householdLanguage(ports.database, consent.familyId),
      now: ports.now,
      consentId: consent.id,
      ...(decided ? { decided } : {}),
    },
    { store, ...calendarPorts(ports, 'reply') },
  );
  if (!answered.consumed) return { handled: false };
  const tally = (await store.loadTally(plan.id)).tally;
  return calendarOutcome(answered, tally);
}

/** A tapback counts only when it lands on the private ask itself. */
export async function considerCalendarTapback(
  ports: GroupPlanRsvpInboundPorts,
  input: {
    senderUserId: string | null;
    senderName: string | null;
    messageId: string;
    tapback: LinqTapback | null;
  },
): Promise<GroupPlanRsvpTurnOutcome | { handled: false }> {
  if (!linqGroupPlanRsvpCalendarEnabled() || !input.tapback) return { handled: false };
  const store = createPostgresGroupPlanRsvpStore(ports.database);
  const found = await store.findCalendarAskByMessage(input.messageId);
  if (!found) return { handled: false };
  const answered = await answerPendingCalendarAsk(
    {
      chatId: found.plan.chatId,
      plan: found.plan,
      userId: input.senderUserId,
      senderName: input.senderName,
      text: '',
      tapback: input.tapback,
      tapbackMessageId: input.messageId,
      language: await householdLanguage(ports.database, found.consent.familyId),
      now: ports.now,
    },
    { store, ...calendarPorts(ports, 'reply') },
  );
  if (!answered.consumed) return { handled: false };
  const tally = (await store.loadTally(found.plan.id)).tally;
  return calendarOutcome(answered, tally);
}

type OwedPorts = Pick<
  GroupPlanRsvpInboundPorts,
  'database' | 'now' | 'composer' | 'oneToOne' | 'findDirectChat' | 'pager'
>;

/** A debt stands a day, which covers a whole night of quiet hours. */
const OWED_FOR_MS = 24 * 60 * 60_000;

/**
 * One household's owed line. A failure pages #ops and leaves the row owed, so the next run
 * tries it again on the same Linq key. A debt that is over (a day old, the plan closed or
 * past, nobody left to tell, or a copy that is not where the plan is) is dropped only after
 * the page that says so has left, and one a later lock or an answer replaced is not paged
 * about: only a lock changes a plan's start, and it gives the row a new id. One to a family
 * that asked to be erased ends with no page: nothing is wrong. No calendar is written here:
 * the lock moved what it was going to.
 */
export async function settleOwedCalendar(
  ports: OwedPorts,
  { consent: row, plan, since }: OwedCalendar,
  inRun: boolean,
): Promise<void> {
  const { database, now } = ports;
  const pager = ports.pager ?? failurePageOpsPager(() => database);
  const store = createPostgresGroupPlanRsvpStore(database);
  const settle = () => settleWrittenCalendar(database, row.id, now);
  const end = async (reason: 'send_failed' | 'erasure_scheduled') => {
    if (row.status === 'written') await settle();
    else await store.releaseCalendarAsk(row.id, null, reason);
  };
  const drop = async (failure: CalendarEndingFailure) => {
    if (!(await calendarStillOwed(database, row.id))) return;
    console.error(
      { outcome: 'group_plan_calendar_dropped', failure, ref: row.id, planId: row.planId },
      "group plan calendar: one household's owed line is over, not sent",
    );
    if (!(await pageCalendar(pager, row.id, failure))) return;
    await end('send_failed');
  };
  try {
    if (
      plan.closedAt ||
      !plan.startsAt ||
      plan.startsAt <= now ||
      now.getTime() - since.getTime() >= OWED_FOR_MS
    ) {
      return await drop('given_up');
    }
    const line = await (row.status === 'written' ? tellMoved : askOwed)(
      {
        plan,
        row,
        userId: await calendarRecipient(database, row),
        language: await householdLanguage(database, row.familyId),
        now,
        holdLine:
          proactiveSendsPaused() ||
          (inRun &&
            followupBlockedByQuietHours(
              now,
              (await store.householdTimeZone(row.familyId)) ?? DEFAULT_TIMEZONE,
            )),
      },
      { store, ...calendarPorts(ports, 'unprompted') },
      settle,
    );
    if (line.status === 'no_recipient' || line.status === 'not_moved') {
      return await drop(line.status);
    }
    if (line.status === 'erasure_scheduled') return await end('erasure_scheduled');
    if (line.status !== 'owed') return;
    console.error(
      { outcome: 'group_plan_calendar_owed', failure: line.failure, ref: row.id },
      'group plan calendar: line not sent, still owed',
    );
    await pageCalendar(pager, row.id, line.failure);
  } catch (err) {
    console.error(
      {
        outcome: 'group_plan_calendar_owed_failed',
        ref: row.id,
        planId: row.planId,
        familyId: row.familyId,
        err: err instanceof Error ? err.name : 'unknown',
      },
      "group plan calendar: one household's work after the lock failed",
    );
    await pageCalendar(pager, row.id, 'follow_up_failed');
  }
}

/** Right after a lock ({@link lockPlanStart} wrote what is owed): every household's line. */
export async function settleCalendarsAfterLock(ports: OwedPorts, planId: string): Promise<void> {
  for (const owed of await listOwedCalendars(ports.database, { planId })) {
    await settleOwedCalendar(ports, owed, false);
  }
}

/**
 * The hourly run: every line a turn left owed, because it failed or its process ended. A
 * row a turn may still be working on is left to it.
 */
export async function retryOwedCalendars(ports: OwedPorts): Promise<{ owed: number }> {
  if (!linqGroupPlanRsvpCalendarEnabled()) return { owed: 0 };
  const since = new Date(ports.now.getTime() - COMPOSE_HOLD_FIRST_GAP_MS);
  const owed = await listOwedCalendars(ports.database, { since });
  for (const household of owed) await settleOwedCalendar(ports, household, true);
  return { owed: owed.length };
}

/**
 * VIL-471 — a tap on a native group poll card (Hale's own, or the VIL-458
 * stuck-group offer). Anyone in the chat counts, Hale customer or not.
 */
export async function considerGroupPollCardVote(
  ports: GroupPlanRsvpInboundPorts,
  input: {
    chatId: string;
    senderHandle: string;
    senderUserId?: string | null;
    event: 'added' | 'removed';
    optionId: string;
    card: {
      providerMessageId: string;
      familyId: string;
      pollKind: string | null;
      subjectKey: string | null;
    };
  },
): Promise<GroupPollTurnResult | { handled: false }> {
  if (!linqGroupPollsEnabled()) return { handled: false };
  const store = createPostgresGroupPlanRsvpStore(ports.database);
  const seated = await store.seatedExpected(input.chatId);
  const senderName = await senderNameOf(ports.database, input.senderUserId ?? null);
  const memberKey = await senderMemberKey({ handle: input.senderHandle }, async () => {
    const poll = await store.pollForCard(input.chatId, input.card.providerMessageId);
    return poll ? store.pollVoterKeys(poll.id) : [];
  });
  const seat = seated.find((person) => person.memberKey === memberKey);
  return takeGroupPollCardVote(
    {
      chatId: input.chatId,
      event: input.event,
      optionId: input.optionId,
      card: input.card,
      voter: {
        memberKey,
        displayName: senderName || seat?.displayName || 'someone',
        userId: seat?.userId ?? input.senderUserId ?? null,
        haleCustomer: seat?.haleCustomer ?? false,
      },
      language: 'en',
      now: ports.now,
    },
    {
      store,
      composer: ports.composer,
      send: ledgeredSend(ports),
      card: ports.pollCard ?? postgresGroupPollCard(ports.database),
    },
  );
}
