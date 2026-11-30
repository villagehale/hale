import type { ReplyLanguage } from '~/lib/channel/language';
import { inviteWhenLabel } from '~/lib/loop/templates/calendar-invite/sms';
import type { OpsPager } from '~/lib/monitoring/failure-page';
import type { LinqTapback } from '../transport';
import {
  type CalendarAskFacts,
  type CalendarConsentReader,
  type CalendarConsentReading,
  type CalendarPrivateKind,
  type CalendarPrivateSender,
  type CalendarUnsentReason,
  GROUP_PLAN_RSVP_CALENDAR_MOVED_SKILL,
  type GroupPlanCalendarWriter,
  type GroupPlanHouseholdResolver,
  type HouseholdResolution,
  calendarAskTapback,
  groupPlanCalendarLineInput,
  sharedCalendarConsentReader,
} from './calendar';
import type { CalendarConsentRow, GroupPlanRecord, GroupPlanRsvpStore } from './store';
import type { PlanRsvpResponse } from './tally';
import {
  type GroupPlanRsvpComposer,
  type GroupPlanRsvpVoiceSkip,
  composeGroupPlanRsvpLine,
  productionGroupPlanRsvpComposer,
} from './voice';

/**
 * VIL-503 — the calendar half of a group-plan turn.
 *
 * A yes opens one model-written ask, sent 1:1 to that household's parent.
 * The group hears the RSVP only. A later message is an OK, a no, or a reopen
 * only when the consent reader says so. The write and the removal use the
 * consent row's family id. A removal soft-deletes the copy Hale placed and
 * leaves a row the parent added themselves.
 */

export type CalendarSkipReason =
  | 'no_household'
  | 'ambiguous_household'
  | 'no_start'
  | 'not_configured'
  | GroupPlanRsvpVoiceSkip
  | CalendarUnsentReason
  | 'write_failed'
  | 'remove_failed';

export type CalendarEffect =
  | { status: 'asked' }
  | { status: 'written'; familyId: string; familyEventId: string }
  | { status: 'declined' }
  | { status: 'removed'; familyId: string; familyEventId: string }
  | { status: 'moved'; familyId: string; familyEventId: string }
  | { status: 'skipped'; reason: CalendarSkipReason };

export interface CalendarTurnPorts {
  store: GroupPlanRsvpStore;
  households?: GroupPlanHouseholdResolver;
  calendar?: GroupPlanCalendarWriter;
  consentReader?: CalendarConsentReader;
  composer?: GroupPlanRsvpComposer;
  /** 1:1 to the household parent. This port has no group chat id. */
  privateSend?: CalendarPrivateSender;
  /** A line that did not go pages #ops, once a day per household. Absent is logged. */
  pager?: OpsPager;
}

export type PendingCalendarAnswer =
  | { consumed: false }
  | {
      consumed: true;
      kind: 'written' | 'declined' | 'unwritten' | 'asked';
      effect: CalendarEffect;
      notice?: 'sent' | { skipped: GroupPlanRsvpVoiceSkip | 'not_sent' };
    };

async function householdStillComing(
  ports: CalendarTurnPorts,
  chatId: string,
  planId: string,
  familyId: string,
): Promise<boolean> {
  if (!ports.households) return false;
  const yeses = await ports.store.listYesRsvps(planId);
  for (const yes of yeses) {
    if (!yes.userId) continue;
    const home = await ports.households.resolve({ chatId, userId: yes.userId });
    if (home.status === 'one' && home.familyId === familyId) return true;
  }
  return false;
}

function skipFor(resolution: HouseholdResolution): CalendarEffect | null {
  if (resolution.status === 'one') return null;
  if (resolution.status === 'ambiguous') {
    return { status: 'skipped', reason: 'ambiguous_household' };
  }
  return { status: 'skipped', reason: 'no_household' };
}

function askFacts(
  plan: GroupPlanRecord,
  displayName: string,
  householdLabel: string | null,
): CalendarAskFacts {
  return {
    title: plan.title,
    startsAt: plan.startsAt?.toISOString() ?? null,
    location: plan.location,
    displayName,
    householdLabel,
  };
}

/**
 * The start as this household reads it on their own clock. The writer never
 * converts an instant itself; with no known zone it gets no clock time at all.
 */
function householdWhen(startsAt: Date | null, timeZone: string | null): string | null {
  if (!startsAt || !timeZone) return null;
  try {
    return inviteWhenLabel(startsAt, timeZone);
  } catch (err) {
    if (err instanceof RangeError) return null;
    throw err;
  }
}

type HouseholdLookup = HouseholdResolution | { status: 'skipped'; reason: 'not_configured' };

async function resolveHousehold(
  ports: CalendarTurnPorts,
  chatId: string,
  userId: string | null,
): Promise<HouseholdLookup> {
  if (!ports.households) {
    console.warn({ outcome: 'not_configured' }, 'group plan calendar: no household resolver');
    return { status: 'skipped', reason: 'not_configured' };
  }
  return ports.households.resolve({ chatId, userId });
}

type Delivered =
  | { status: 'sent'; providerMessageId: string }
  | { status: 'skipped'; reason: CalendarSkipReason };

async function deliverPrivate(
  ports: CalendarTurnPorts,
  input: {
    plan: GroupPlanRecord;
    row: CalendarConsentRow;
    userId: string | null;
    language: ReplyLanguage | null;
    /** The parent's own message, or null when this turn has no words. */
    parentWords: string | null;
    kind: CalendarPrivateKind;
  },
): Promise<Delivered> {
  const { familyId } = input.row;
  const timeZone = await ports.store.householdTimeZone(familyId);
  const facts = {
    ...askFacts(input.plan, input.row.displayName, input.row.householdLabel),
    startsAt: householdWhen(input.plan.startsAt, timeZone),
  };
  const spoken = await composeGroupPlanRsvpLine(
    input.kind === 'calendar_moved'
      ? {
          skill: GROUP_PLAN_RSVP_CALENDAR_MOVED_SKILL,
          kind: input.kind,
          language: input.language,
          parentWords: null,
          facts,
          questions: 0,
        }
      : groupPlanCalendarLineInput({
          kind: input.kind,
          language: input.language,
          parentWords: input.parentWords,
          facts,
        }),
    ports.composer ?? productionGroupPlanRsvpComposer(),
  );
  if (spoken.status === 'skipped') return { status: 'skipped', reason: spoken.reason };
  if (!ports.privateSend) {
    console.warn({ outcome: 'not_configured' }, 'group plan calendar: no private sender');
    return { status: 'skipped', reason: 'not_configured' };
  }
  return ports.privateSend.send({
    consentId: input.row.id,
    planId: input.plan.id,
    familyId,
    userId: input.userId,
    text: spoken.line,
    kind: input.kind,
  });
}

/**
 * Asks this household, about the plan as it stands now: the caller read it before a model
 * call, and a lock may have moved it since. The row is asked once Linq took the ask.
 */
async function askHousehold(
  ports: CalendarTurnPorts,
  input: {
    chatId: string;
    row: CalendarConsentRow;
    userId: string | null;
    language: ReplyLanguage | null;
    parentWords: string | null;
  },
): Promise<CalendarEffect> {
  const plan = await ports.store.loadLivePlan(input.chatId);
  if (plan?.id !== input.row.planId || !plan.startsAt) {
    return { status: 'skipped', reason: 'no_start' };
  }
  const sent = await deliverPrivate(ports, { ...input, plan, kind: 'calendar_ask' });
  if (sent.status === 'skipped') return sent;
  await ports.store.noteCalendarAsked({
    consentId: input.row.id,
    providerMessageId: sent.providerMessageId,
    actorUserId: input.userId,
  });
  return { status: 'asked' };
}

const ENDING_FAILURES = ['no_recipient', 'given_up', 'not_moved'] as const;
/** A debt that is over: the page is the last anybody hears of it. */
export type CalendarEndingFailure = (typeof ENDING_FAILURES)[number];

type CalendarPageFailure =
  | CalendarEndingFailure
  | 'line_unwritten'
  | 'line_unsent'
  | 'follow_up_failed';

const isEnding = (failure: CalendarPageFailure): failure is CalendarEndingFailure =>
  (ENDING_FAILURES as readonly string[]).includes(failure);

/**
 * Whether #ops now has this page, so a debt it ends may be dropped. A page another process
 * has claimed has not left yet. With no Slack configured there is nobody to tell.
 */
export async function pageCalendar(
  pager: OpsPager | undefined,
  consentId: string,
  failure: CalendarPageFailure,
): Promise<boolean> {
  if (!pager) {
    console.error(
      { outcome: 'not_configured', failure, ref: consentId },
      'group plan calendar: no pager, #ops not told',
    );
    return true;
  }
  const outcome = await pager.page(
    isEnding(failure)
      ? { site: 'group_plan_calendar_over', facts: { failure }, ref: consentId }
      : { site: 'group_plan_calendar_move', facts: { failure }, ref: consentId },
  );
  return outcome === 'paged' || outcome === 'page_not_configured';
}

function isVoiceSkip(reason: CalendarSkipReason): reason is GroupPlanRsvpVoiceSkip {
  return (
    reason === 'voice_unavailable' ||
    reason === 'skill_unavailable' ||
    reason === 'model_failed' ||
    reason === 'unusable'
  );
}

/** What #ops hears for a line that did not go. Null: nobody was owed it. */
function unsentFailure(reason: CalendarSkipReason): CalendarPageFailure | null {
  if (isVoiceSkip(reason)) return 'line_unwritten';
  if (reason === 'no_thread' || reason === 'no_parent' || reason === 'not_a_parent') {
    return 'no_recipient';
  }
  return reason === 'withdrawn' || reason === 'no_start' ? null : 'line_unsent';
}

function privateNotice(reason: CalendarSkipReason): {
  skipped: GroupPlanRsvpVoiceSkip | 'not_sent';
} {
  return { skipped: isVoiceSkip(reason) ? reason : 'not_sent' };
}

/**
 * When this sender's household has an open ask, or a decline they might
 * reopen, the reader decides the message. Anything else leaves the RSVP door
 * the turn.
 */
export async function answerPendingCalendarAsk(
  input: {
    chatId: string;
    plan: GroupPlanRecord;
    userId: string | null;
    senderName: string | null;
    text: string;
    tapback: LinqTapback | null;
    /** The message the tapback landed on. A reaction on anything else is not this ask. */
    tapbackMessageId?: string | null;
    language: ReplyLanguage | null;
    now: Date;
    /** The row the caller found. Another row in its place is another ask, not this answer's. */
    consentId?: string;
    /** A reading already taken while choosing among several asks. */
    decided?: CalendarConsentReading;
  },
  ports: CalendarTurnPorts,
): Promise<PendingCalendarAnswer> {
  const resolved = await resolveHousehold(ports, input.chatId, input.userId);
  if (!('status' in resolved) || resolved.status !== 'one') return { consumed: false };
  const familyId = resolved.familyId;
  const row = await ports.store.loadCalendarConsent(input.plan.id, familyId);
  if (!row || (row.status !== 'asked' && row.status !== 'declined')) return { consumed: false };
  if (input.consentId && input.consentId !== row.id) return { consumed: false };

  const tapback =
    input.tapback &&
    input.tapbackMessageId &&
    row.askProviderMessageId &&
    input.tapbackMessageId === row.askProviderMessageId
      ? input.tapback
      : null;
  const reader = ports.consentReader ?? sharedCalendarConsentReader();
  // A bare tapback is protocol. Only heart, thumbs-up, and thumbs-down on this
  // ask decide it. Laugh, emphasize, question, and any other message do not,
  // and the model is not asked to overrule that.
  const tapbackDecision =
    !input.text.trim() && tapback && row.status === 'asked' ? calendarAskTapback(tapback) : null;
  if (!input.decided && !input.text.trim() && !tapbackDecision) return { consumed: false };

  const reading = input.decided
    ? input.decided
    : tapbackDecision
      ? { decision: tapbackDecision, confidence: 'high' as const }
      : await reader.read({
          text: input.text,
          tapback,
          senderName: input.senderName,
          consent: row.status,
          ask: askFacts(input.plan, row.displayName, row.householdLabel),
        });
  if (!reading || reading.confidence !== 'high' || reading.decision === 'not_this') {
    return { consumed: false };
  }

  if (row.status === 'declined') {
    if (reading.decision !== 'reopen') return { consumed: false };
    return reopenCalendarAsk({ ...input, parentWords: input.text.trim() || null }, ports, row);
  }

  if (reading.decision === 'reopen') return { consumed: false };
  if (reading.decision === 'decline') {
    const declined = await ports.store.markCalendarDeclined({
      consentId: row.id,
      actorUserId: input.userId,
      now: input.now,
    });
    if (!declined) {
      return {
        consumed: true,
        kind: 'unwritten',
        effect: { status: 'skipped', reason: 'withdrawn' },
      };
    }
    return { consumed: true, kind: 'declined', effect: { status: 'declined' } };
  }

  if (!input.plan.startsAt) {
    return {
      consumed: true,
      kind: 'unwritten',
      effect: { status: 'skipped', reason: 'no_start' },
    };
  }

  const written = await ports.store.commitCalendarWrite({
    consentId: row.id,
    planId: input.plan.id,
    chatId: input.chatId,
    familyId,
    actorUserId: input.userId,
    now: input.now,
  });
  if (written.status !== 'written') {
    const reason =
      written.status === 'withdrawn'
        ? 'withdrawn'
        : written.status === 'no_start'
          ? 'no_start'
          : 'write_failed';
    console.warn(
      { outcome: 'group_plan_calendar_unwritten', reason },
      'group plan calendar: no write',
    );
    return { consumed: true, kind: 'unwritten', effect: { status: 'skipped', reason } };
  }

  const notice = await deliverPrivate(ports, {
    plan: input.plan,
    row,
    userId: input.userId,
    language: input.language,
    parentWords: input.text.trim() || null,
    kind: 'calendar_written',
  });
  if (notice.status === 'skipped') {
    await pageUnsent(ports, row.id, notice.reason);
    console.warn(
      { outcome: 'group_plan_calendar_notice_unsent', reason: notice.reason },
      'group plan calendar: confirmation not sent',
    );
    return {
      consumed: true,
      kind: 'written',
      effect: { status: 'written', familyId, familyEventId: written.familyEventId },
      notice: privateNotice(notice.reason),
    };
  }
  return {
    consumed: true,
    kind: 'written',
    effect: { status: 'written', familyId, familyEventId: written.familyEventId },
    notice: 'sent',
  };
}

async function reopenCalendarAsk(
  input: {
    plan: GroupPlanRecord;
    userId: string | null;
    senderName: string | null;
    language: ReplyLanguage | null;
    parentWords: string | null;
    now: Date;
  },
  ports: CalendarTurnPorts,
  row: CalendarConsentRow,
): Promise<PendingCalendarAnswer> {
  const claimed = await ports.store.reopenCalendarAsk({
    consentId: row.id,
    planId: input.plan.id,
    actorUserId: input.userId,
    displayName: input.senderName?.trim() || 'someone',
    now: input.now,
  });
  if (!claimed) return { consumed: false };
  const asked = await askHousehold(ports, { ...input, chatId: input.plan.chatId, row: claimed });
  if (asked.status === 'skipped') {
    console.warn(
      { outcome: 'group_plan_calendar_reopen_unsent', reason: asked.reason },
      'group plan calendar: reopen ask not sent',
    );
    if (await unaskedIsOver(ports, claimed, asked.reason)) {
      await ports.store.markCalendarDeclined({
        consentId: claimed.id,
        actorUserId: input.userId,
        now: input.now,
      });
    }
    return { consumed: true, kind: 'unwritten', effect: asked };
  }
  return { consumed: true, kind: 'asked', effect: asked };
}

async function pageUnsent(
  ports: CalendarTurnPorts,
  consentId: string,
  reason: CalendarSkipReason,
): Promise<boolean> {
  const failure = unsentFailure(reason);
  return failure === null || pageCalendar(ports.pager, consentId, failure);
}

/**
 * The turn's own ask did not go. One that may have reached them, or whose page did not
 * leave, keeps its row, so the next run tries it on the same key. Any other is over, and
 * their next yes or reopen asks afresh. A parent with no 1:1 thread was never going to be
 * asked, so #ops is not told.
 */
async function unaskedIsOver(
  ports: CalendarTurnPorts,
  row: CalendarConsentRow,
  reason: CalendarSkipReason,
): Promise<boolean> {
  if (reason === 'no_thread') return true;
  return (await pageUnsent(ports, row.id, reason)) && reason !== 'unconfirmed';
}

/**
 * After a yes is recorded, ask once, 1:1. A no or a maybe withdraws an open
 * ask. A no or a maybe after a write removes only Hale's copy and confirms
 * in private when the model can write that line.
 */
export async function settleCalendarAfterAnswer(
  input: {
    chatId: string;
    plan: GroupPlanRecord;
    userId: string | null;
    memberKey: string;
    displayName: string;
    householdLabel: string | null;
    response: PlanRsvpResponse;
    language: ReplyLanguage | null;
    parentWords: string | null;
    now: Date;
  },
  ports: CalendarTurnPorts,
): Promise<CalendarEffect | undefined> {
  const resolved = await resolveHousehold(ports, input.chatId, input.userId);
  if (resolved.status !== 'one') {
    if (input.response !== 'yes') return undefined;
    if (resolved.status === 'skipped') return resolved;
    return skipFor(resolved) ?? undefined;
  }
  const familyId = resolved.familyId;

  if (input.response !== 'yes') {
    const row = await ports.store.loadCalendarConsent(input.plan.id, familyId);
    if (row && (await householdStillComing(ports, input.chatId, input.plan.id, familyId))) {
      return undefined;
    }
    if (row?.status === 'asked') {
      await ports.store.releaseCalendarAsk(
        row.id,
        input.userId,
        input.response === 'maybe' ? 'household_said_maybe' : 'household_said_no',
      );
    }
    if (row?.status === 'written') {
      return removeWrittenCopy(input, ports, familyId, row);
    }
    return undefined;
  }

  if (!input.plan.startsAt) return { status: 'skipped', reason: 'no_start' };
  if (!ports.calendar) {
    console.warn({ outcome: 'not_configured' }, 'group plan calendar: no writer');
    return { status: 'skipped', reason: 'not_configured' };
  }

  const existing = await ports.store.loadCalendarConsent(input.plan.id, familyId);
  if (existing) return undefined;

  const claimed = await ports.store.claimCalendarAsk({
    planId: input.plan.id,
    familyId,
    memberKey: input.memberKey,
    displayName: input.displayName,
    householdLabel: input.householdLabel,
    now: input.now,
  });
  if (!claimed) return undefined;

  const asked = await askHousehold(ports, { ...input, row: claimed });
  if (asked.status === 'skipped') {
    console.warn(
      { outcome: 'group_plan_calendar_ask_unsent', reason: asked.reason },
      'group plan calendar: ask not sent',
    );
    if (await unaskedIsOver(ports, claimed, asked.reason)) {
      await ports.store.releaseCalendarAsk(
        claimed.id,
        input.userId,
        asked.reason === 'no_thread' ? 'no_thread' : 'send_failed',
      );
    }
  }
  return asked;
}

async function removeWrittenCopy(
  input: {
    plan: GroupPlanRecord;
    userId: string | null;
    language: ReplyLanguage | null;
    parentWords: string | null;
  },
  ports: CalendarTurnPorts,
  familyId: string,
  row: CalendarConsentRow,
): Promise<CalendarEffect> {
  if (!ports.calendar) {
    console.warn({ outcome: 'not_configured' }, 'group plan calendar: no writer');
    return { status: 'skipped', reason: 'not_configured' };
  }
  const removed = await ports.calendar.remove({ planId: input.plan.id, familyId });
  if (removed.status === 'failed') return { status: 'skipped', reason: 'remove_failed' };
  if (removed.status === 'none') {
    await ports.store.deleteCalendarConsent(input.plan.id, familyId, 'written');
    return { status: 'skipped', reason: 'remove_failed' };
  }
  await ports.store.noteCalendarRemoved({
    planId: input.plan.id,
    familyId,
    familyEventId: removed.familyEventId,
    actorUserId: input.userId,
  });
  await ports.store.deleteCalendarConsent(input.plan.id, familyId, 'written');
  const notice = await deliverPrivate(ports, { ...input, row, kind: 'calendar_removed' });
  if (notice.status === 'skipped') {
    await pageUnsent(ports, row.id, notice.reason);
    console.warn(
      { outcome: 'group_plan_calendar_removal_unsent', reason: notice.reason },
      'group plan calendar: removal confirmation not sent',
    );
  }
  return { status: 'removed', familyId, familyEventId: removed.familyEventId };
}

export type OwedLine =
  /** Linq took it, or a later lock or answer took the row. Nothing is owed here now. */
  | { status: 'settled' }
  /** Still owed, and why. */
  | { status: 'owed'; failure: CalendarPageFailure }
  /** Owed, and not now: it waits for the run's hours, or for a hold to be lifted. */
  | { status: 'held' }
  /** Nobody in the household may be told. */
  | { status: 'no_recipient' }
  /** This household's copy is not where the plan is. */
  | { status: 'not_moved' }
  /** Nothing unprompted goes to this family any more. */
  | { status: 'erasure_scheduled' };

function owedLine(reason: CalendarSkipReason): OwedLine {
  if (reason === 'held' || reason === 'erasure_scheduled') return { status: reason };
  const failure = unsentFailure(reason);
  if (failure === null) return { status: 'settled' };
  return failure === 'no_recipient' ? { status: failure } : { status: 'owed', failure };
}

interface OwedInput {
  plan: GroupPlanRecord;
  row: CalendarConsentRow;
  userId: string | null;
  language: ReplyLanguage | null;
  now: Date;
  /** A line waits for the run's hours and for a pause. */
  holdLine: boolean;
}

/** An ask Linq has not taken: asked once, about the plan's start now. */
export async function askOwed(input: OwedInput, ports: CalendarTurnPorts): Promise<OwedLine> {
  if (input.holdLine) return { status: 'held' };
  if (!input.userId) return { status: 'no_recipient' };
  const asked = await askHousehold(ports, {
    ...input,
    chatId: input.plan.chatId,
    parentWords: null,
  });
  return asked.status === 'skipped' ? owedLine(asked.reason) : { status: 'settled' };
}

/**
 * The one copy this row names is where the plan is now, and the parent who agreed hears it
 * in a line the model writes; or it is somewhere else (the lock could not move it, or the
 * parent changed it since), and only #ops can say so. A copy the household took off its
 * calendar, before the lock or after, is nobody's news.
 */
export async function tellMoved(
  input: OwedInput,
  ports: CalendarTurnPorts,
  settle: () => Promise<void>,
): Promise<OwedLine> {
  const { familyEventId, familyId } = input.row;
  const start = familyEventId ? await ports.store.copyStart({ familyEventId, familyId }) : null;
  if (!start) {
    await settle();
    return { status: 'settled' };
  }
  if (start.getTime() !== input.plan.startsAt?.getTime()) return { status: 'not_moved' };
  if (input.holdLine) return { status: 'held' };
  if (!input.userId) return { status: 'no_recipient' };
  const sent = await deliverPrivate(ports, {
    ...input,
    parentWords: null,
    kind: 'calendar_moved',
  });
  if (sent.status === 'skipped') return owedLine(sent.reason);
  await settle();
  return { status: 'settled' };
}
