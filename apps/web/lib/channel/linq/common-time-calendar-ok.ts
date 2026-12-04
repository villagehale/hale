import { type Database, schema } from '@hale/db';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { ReplyLanguage } from '~/lib/channel/language';
import { linqGroupCalendarPrivateOkEnabled } from './config';
import { type OneToOneSend, sendHouseholdPrivateLine } from './connect-link-1to1';
import { linqChatAuditKey } from './family-audit';
import {
  type GroupPlan,
  type GroupPlanCopyStore,
  createFamilyEventsCopyStore,
} from './group-plan-invites';
import {
  type CalendarConsentReader,
  groupPlanCalendarLineInput,
  sharedCalendarConsentReader,
} from './group-plan-rsvp/calendar';
import {
  type GroupPlanRsvpComposer,
  composeGroupPlanRsvpLine,
  productionGroupPlanRsvpComposer,
} from './group-plan-rsvp/voice';
import { formatWhen } from './household-calendar';

/**
 * A common-time plan the group already agreed. The calendar copy waits for
 * this parent's own 1:1 OK. Audit rows are insert-only. The chat is stored
 * as its blind index.
 */

export const COMMON_TIME_CALENDAR_ASK = 'linq_multi_family_common_time_calendar_ask';
export const COMMON_TIME_CALENDAR_WRITTEN = 'linq_multi_family_common_time_calendar_written';
export const COMMON_TIME_CALENDAR_DECLINED = 'linq_multi_family_common_time_calendar_declined';

const ASK_TEMPLATE = 'linq:common_time_calendar_ask';
const WRITTEN_TEMPLATE = 'linq:common_time_calendar_written';

const CALENDAR_ACTIONS = [
  COMMON_TIME_CALENDAR_ASK,
  COMMON_TIME_CALENDAR_WRITTEN,
  COMMON_TIME_CALENDAR_DECLINED,
] as const;

export interface CommonTimeCalendarAskInput {
  chatId: string;
  plan: GroupPlan;
  familyId: string;
  displayName: string;
  householdLabel: string | null;
}

export interface CommonTimeCalendarAsk {
  ask(input: CommonTimeCalendarAskInput): Promise<'asked' | 'unsent'>;
}

interface StoredAsk {
  planId: string;
  slot: string;
  endsAt: string | null;
  title: string;
  location: string | null;
  displayName: string;
  householdLabel: string | null;
  spokenStart: string;
  status: (typeof CALENDAR_ACTIONS)[number];
}

export interface CommonTimeCalendarPorts {
  now: Date;
  composer: GroupPlanRsvpComposer | undefined;
  reader: CalendarConsentReader;
  copies: GroupPlanCopyStore;
  send: (input: {
    familyId: string;
    userId: string | null;
    body: string;
    templateKey: string;
    dedupeKey: string;
  }) => Promise<'sent' | 'not_sent' | 'no_parent'>;
}

function spokenStart(startsAt: Date, timeZone: string | null, language: ReplyLanguage): string {
  if (!timeZone) return startsAt.toISOString();
  try {
    return formatWhen(startsAt, timeZone, language);
  } catch {
    return startsAt.toISOString();
  }
}

async function parentClock(
  database: Database,
  familyId: string,
): Promise<{ userId: string | null; timeZone: string | null; name: string | null }> {
  const [row] = await database
    .select({
      userId: schema.users.id,
      timeZone: schema.users.timezone,
      name: schema.users.name,
    })
    .from(schema.familyMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.familyMembers.userId))
    .where(
      and(
        eq(schema.familyMembers.familyId, familyId),
        eq(schema.familyMembers.role, 'primary_parent'),
      ),
    )
    .limit(1);
  return {
    userId: row?.userId ?? null,
    timeZone: row?.timeZone ?? null,
    name: row?.name ?? null,
  };
}

function readAsk(after: unknown, status: StoredAsk['status']): StoredAsk | null {
  if (typeof after !== 'object' || after === null) return null;
  const row = after as Record<string, unknown>;
  if (typeof row.planId !== 'string' || typeof row.slot !== 'string') return null;
  if (row.endsAt !== null && typeof row.endsAt !== 'string') return null;
  if (typeof row.title !== 'string') return null;
  if (typeof row.spokenStart !== 'string' || typeof row.displayName !== 'string') return null;
  return {
    planId: row.planId,
    slot: row.slot,
    endsAt: row.endsAt,
    title: row.title,
    location: typeof row.location === 'string' ? row.location : null,
    displayName: row.displayName,
    householdLabel: typeof row.householdLabel === 'string' ? row.householdLabel : null,
    spokenStart: row.spokenStart,
    status,
  };
}

async function latestByPlan(database: Database, familyId: string): Promise<StoredAsk[]> {
  const rows = await database
    .select({
      actionTaken: schema.auditLog.actionTaken,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        inArray(schema.auditLog.actionTaken, [...CALENDAR_ACTIONS]),
      ),
    )
    .orderBy(desc(schema.auditLog.occurredAt));
  const latest = new Map<string, StoredAsk>();
  for (const row of rows) {
    if (
      row.actionTaken !== COMMON_TIME_CALENDAR_ASK &&
      row.actionTaken !== COMMON_TIME_CALENDAR_WRITTEN &&
      row.actionTaken !== COMMON_TIME_CALENDAR_DECLINED
    ) {
      continue;
    }
    const ask = readAsk(row.after, row.actionTaken);
    if (!ask) continue;
    const key = `${ask.planId}:${ask.slot}`;
    if (latest.has(key)) continue;
    latest.set(key, ask);
  }
  return [...latest.values()];
}

async function record(
  database: Database,
  input: {
    familyId: string;
    actor: string;
    actionTaken: (typeof CALENDAR_ACTIONS)[number];
    ask: Omit<StoredAsk, 'status'>;
    chatId: string;
  },
): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.actor,
    actionTaken: input.actionTaken,
    targetTable: 'audit_log',
    targetId: input.ask.planId,
    after: {
      ...linqChatAuditKey(input.chatId),
      planId: input.ask.planId,
      slot: input.ask.slot,
      endsAt: input.ask.endsAt,
      title: input.ask.title,
      location: input.ask.location,
      displayName: input.ask.displayName,
      householdLabel: input.ask.householdLabel,
      spokenStart: input.ask.spokenStart,
    },
  });
}

/**
 * Text this family, in private, asking whether the plan goes on their calendar.
 * Nothing is written to family_events here. A miss is named and sends nothing.
 */
export async function askCommonTimeCalendar(
  database: Database,
  input: CommonTimeCalendarAskInput,
  ports: Pick<CommonTimeCalendarPorts, 'now' | 'composer' | 'send'>,
): Promise<'asked' | 'unsent'> {
  if (!linqGroupCalendarPrivateOkEnabled()) return 'unsent';
  const open = await latestByPlan(database, input.familyId);
  const slot = input.plan.startsAt.toISOString();
  const already = open.find((ask) => ask.planId === input.plan.groupPlanId && ask.slot === slot);
  if (
    already &&
    (already.status === COMMON_TIME_CALENDAR_ASK || already.status === COMMON_TIME_CALENDAR_WRITTEN)
  ) {
    return 'asked';
  }
  const clock = await parentClock(database, input.familyId);
  const displayName = clock.name ?? input.displayName;
  const spoken = spokenStart(input.plan.startsAt, clock.timeZone, 'en');
  const composed = await composeGroupPlanRsvpLine(
    groupPlanCalendarLineInput({
      kind: 'calendar_ask',
      language: null,
      parentWords: null,
      facts: {
        title: input.plan.title,
        startsAt: spoken,
        location: input.plan.location,
        displayName,
        householdLabel: input.householdLabel,
      },
    }),
    ports.composer,
  );
  if (composed.status !== 'composed') {
    console.error(
      { outcome: 'common_time_calendar_ask_unsent', reason: composed.reason },
      'linq multi-family: calendar ask not sent',
    );
    return 'unsent';
  }
  const ask: Omit<StoredAsk, 'status'> = {
    planId: input.plan.groupPlanId,
    slot,
    endsAt: input.plan.endsAt?.toISOString() ?? null,
    title: input.plan.title,
    location: input.plan.location,
    displayName,
    householdLabel: input.householdLabel,
    spokenStart: spoken,
  };
  const sent = await ports.send({
    familyId: input.familyId,
    userId: clock.userId,
    body: composed.line,
    templateKey: ASK_TEMPLATE,
    dedupeKey: `${ASK_TEMPLATE}:${ask.planId}:${input.familyId}:${ask.slot}`,
  });
  if (sent !== 'sent') {
    console.error(
      { outcome: 'common_time_calendar_ask_unsent', reason: sent },
      'linq multi-family: calendar ask not sent',
    );
    return 'unsent';
  }
  await record(database, {
    familyId: input.familyId,
    actor: 'system',
    actionTaken: COMMON_TIME_CALENDAR_ASK,
    ask,
    chatId: input.chatId,
  });
  return 'asked';
}

export function productionCommonTimeCalendarAsk(
  database: Database,
  oneToOne?: OneToOneSend,
): CommonTimeCalendarAsk {
  return {
    async ask(input) {
      return askCommonTimeCalendar(database, input, {
        now: new Date(),
        composer: productionGroupPlanRsvpComposer(),
        send: async (line) => {
          const result = await sendHouseholdPrivateLine(database, {
            familyId: line.familyId,
            userId: line.userId,
            body: line.body,
            templateKey: line.templateKey,
            dedupeKey: line.dedupeKey,
            now: new Date(),
            ...(oneToOne ? { send: oneToOne } : {}),
          });
          if (result.status === 'sent') return 'sent';
          if (result.status === 'no_parent') return 'no_parent';
          return 'not_sent';
        },
      });
    },
  };
}

export type CommonTimeCalendarReply =
  | { handled: false }
  | { handled: true; outcome: string; count: 'intake' | 'ignored' };

/**
 * A 1:1 reply to an open common-time calendar ask. High-confidence OK writes
 * that family's copy and confirms in the same private chat. A decline is
 * recorded and left for the coach. Anything unclear is left for the coach.
 */
export async function considerCommonTimeCalendarReply(
  database: Database,
  input: {
    familyId: string;
    userId: string;
    senderName: string | null;
    chatId: string;
    text: string;
    now: Date;
    oneToOne?: OneToOneSend;
    reader?: CalendarConsentReader;
    composer?: GroupPlanRsvpComposer;
    copies?: GroupPlanCopyStore;
    send?: CommonTimeCalendarPorts['send'];
  },
): Promise<CommonTimeCalendarReply> {
  if (!linqGroupCalendarPrivateOkEnabled()) return { handled: false };
  let open: StoredAsk[];
  try {
    open = (await latestByPlan(database, input.familyId)).filter(
      (ask) => ask.status === COMMON_TIME_CALENDAR_ASK,
    );
  } catch (err) {
    console.error(
      {
        outcome: 'common_time_calendar_ask_unread',
        err: err instanceof Error ? err.name : 'unknown',
      },
      'linq multi-family: calendar ask not read',
    );
    return { handled: false };
  }
  if (open.length !== 1) {
    if (open.length > 1) {
      console.info(
        { outcome: 'common_time_calendar_ask_ambiguous', count: open.length },
        'linq multi-family: calendar reply left to the 1:1 door',
      );
    }
    return { handled: false };
  }
  const ask = open[0] as StoredAsk;
  const reader = input.reader ?? sharedCalendarConsentReader();
  let reading: Awaited<ReturnType<CalendarConsentReader['read']>>;
  try {
    reading = await reader.read({
      text: input.text,
      tapback: null,
      senderName: input.senderName,
      consent: 'asked',
      ask: {
        title: ask.title,
        startsAt: ask.spokenStart,
        location: ask.location,
        displayName: ask.displayName,
        householdLabel: ask.householdLabel,
      },
    });
  } catch (err) {
    console.error(
      {
        outcome: 'common_time_calendar_consent_unread',
        err: err instanceof Error ? err.name : 'unknown',
      },
      'linq multi-family: calendar reply left to the 1:1 door',
    );
    return { handled: false };
  }
  if (!reading || reading.confidence !== 'high' || reading.decision === 'not_this') {
    return { handled: false };
  }
  if (reading.decision === 'decline' || reading.decision === 'reopen') {
    if (reading.decision === 'decline') {
      await record(database, {
        familyId: input.familyId,
        actor: input.userId,
        actionTaken: COMMON_TIME_CALENDAR_DECLINED,
        ask,
        chatId: input.chatId,
      });
    }
    return { handled: false };
  }
  const copies = input.copies ?? createFamilyEventsCopyStore(database);
  try {
    await copies.upsertCopy(
      {
        groupPlanId: ask.planId,
        chatId: input.chatId,
        title: ask.title,
        startsAt: new Date(ask.slot),
        endsAt: ask.endsAt ? new Date(ask.endsAt) : null,
        location: ask.location,
        cancelled: false,
      },
      input.familyId,
    );
  } catch (err) {
    console.error(
      {
        outcome: 'common_time_calendar_unwritten',
        err: err instanceof Error ? err.name : 'unknown',
      },
      'linq multi-family: calendar copy not written',
    );
    return { handled: true, outcome: 'common_time_calendar_unwritten', count: 'ignored' };
  }
  await record(database, {
    familyId: input.familyId,
    actor: input.userId,
    actionTaken: COMMON_TIME_CALENDAR_WRITTEN,
    ask,
    chatId: input.chatId,
  });
  const composer = input.composer ?? productionGroupPlanRsvpComposer();
  const composed = await composeGroupPlanRsvpLine(
    groupPlanCalendarLineInput({
      kind: 'calendar_written',
      language: null,
      parentWords: input.text,
      facts: {
        title: ask.title,
        startsAt: ask.spokenStart,
        location: ask.location,
        displayName: ask.displayName,
        householdLabel: ask.householdLabel,
      },
    }),
    composer,
  );
  const send =
    input.send ??
    (async (line) => {
      const result = await sendHouseholdPrivateLine(database, {
        familyId: line.familyId,
        userId: line.userId,
        body: line.body,
        templateKey: line.templateKey,
        dedupeKey: line.dedupeKey,
        now: input.now,
        ...(input.oneToOne ? { send: input.oneToOne } : {}),
      });
      if (result.status === 'sent') return 'sent' as const;
      if (result.status === 'no_parent') return 'no_parent' as const;
      return 'not_sent' as const;
    });
  if (composed.status !== 'composed') {
    console.error(
      { outcome: 'common_time_calendar_confirm_unsent', reason: composed.reason },
      'linq multi-family: calendar confirmation not sent',
    );
    return { handled: true, outcome: 'common_time_calendar_confirm_unsent', count: 'ignored' };
  }
  const sent = await send({
    familyId: input.familyId,
    userId: input.userId,
    body: composed.line,
    templateKey: WRITTEN_TEMPLATE,
    dedupeKey: `${WRITTEN_TEMPLATE}:${ask.planId}:${input.familyId}:${ask.slot}`,
  });
  if (sent !== 'sent') {
    console.error(
      { outcome: 'common_time_calendar_confirm_unsent', reason: sent },
      'linq multi-family: calendar confirmation not sent',
    );
    return { handled: true, outcome: 'common_time_calendar_confirm_unsent', count: 'ignored' };
  }
  return { handled: true, outcome: 'common_time_calendar_written', count: 'intake' };
}
