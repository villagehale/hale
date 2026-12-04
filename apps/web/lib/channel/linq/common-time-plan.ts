import { type Database, schema } from '@hale/db';
import type { CalendarInviteSender } from '@hale/worker/executor';
import { and, desc, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { productionChannels } from '~/lib/channel/adapters/production';
import { createCalendarInviteSender } from '~/lib/loop/calendar-invite';
import { withInviteUnwrittenPage } from '~/lib/loop/calendar-invite-page';
import { loopTemplateRenderer } from '~/lib/loop/templates/registry';
import { productionCalendarCancelVoice } from '~/lib/loop/voice/calendar-cancel-voice';
import { productionCalendarInviteVoice } from '~/lib/loop/voice/calendar-invite-voice';
import { failurePageOpsPager } from '~/lib/monitoring/failure-page';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { COMMON_TIME_MINUTES } from './common-time';
import {
  type CommonTimeCalendarAsk,
  productionCommonTimeCalendarAsk,
} from './common-time-calendar-ok';
import { linqChatAuditKey } from './family-audit';
import {
  type GroupFamilyDirectory,
  type GroupPlan,
  type GroupPlanAttendanceReader,
  type GroupPlanFanOutReport,
  type GroupPlanMessage,
  type GroupPlanNoteWriter,
  createFamilyEventsCopyStore,
  createGroupPlanAttendanceReader,
  createGroupPlanNoteWriter,
  driveGroupPlan,
  existingCopyFamilies,
} from './group-plan-invites';
import type { SendOneToOne } from './group-private-aside';

/**
 * VIL-459 — a time the group picks from Hale's proposal becomes a plan on each family's
 * calendar, through the VIL-455 fan-out: one `family_events` copy and one invite per
 * family that said it is in, in its own words. The plan is the proposal (its audit row id
 * is the plan id), so a second pick never makes a second plan: the same pick changes
 * nothing, and a different offered time moves every copy.
 */

export const COMMON_TIME_PROPOSED = 'linq_multi_family_common_time_proposed';
export const COMMON_TIME_PICKED = 'linq_multi_family_common_time_picked';
export const COMMON_TIME_PLACED = 'linq_multi_family_common_time_placed';
export const COMMON_TIME_PLACE_FAILED = 'linq_multi_family_common_time_place_failed';
const NOTE_TEMPLATE = 'linq:multi_family_common_time_note';
/** What the attendance read sees: each family's own newest lines since the proposal. */
const PLAN_MESSAGES_PER_FAMILY = 30;

export interface CommonTimeProposal {
  id: string;
  occurredAt: Date;
  /** Offered starts still ahead. */
  slots: Date[];
  title: string | null;
}

export interface CommonTimePlanPorts {
  reader: GroupPlanAttendanceReader;
  invites: CalendarInviteSender;
  noteWriter: GroupPlanNoteWriter;
  sendOneToOne: SendOneToOne;
  /** Set in production. A miss while private OK is on is logged, and no copy is written. */
  calendarAsk?: CommonTimeCalendarAsk;
}

/**
 * The newest proposal the group actually saw in this chat, with the offered times still
 * ahead. Null when there is none, it never landed, or every time has passed.
 */
export async function latestCommonTimeProposal(
  database: Database,
  input: { chatId: string; familyIds: readonly string[]; now: Date },
): Promise<CommonTimeProposal | null> {
  if (input.familyIds.length === 0) return null;
  const a = schema.auditLog;
  const [row] = await database
    .select({ id: a.id, occurredAt: a.occurredAt, after: a.after })
    .from(a)
    .where(
      and(
        inArray(a.familyId, [...input.familyIds]),
        eq(a.actionTaken, COMMON_TIME_PROPOSED),
        sql`${a.after}->>'chatKey' = ${linqChatAuditKey(input.chatId).chatKey}`,
      ),
    )
    .orderBy(desc(a.occurredAt))
    .limit(1);
  if (!row) return null;
  const after = row.after as { slots?: unknown; notice?: unknown; title?: unknown };
  if (after.notice !== 'sent' && after.notice !== 'already_sent') return null;
  const slots = (Array.isArray(after.slots) ? after.slots : [])
    .filter((slot): slot is string => typeof slot === 'string')
    .map((slot) => new Date(slot))
    .filter((slot) => slot.getTime() > input.now.getTime());
  if (slots.length === 0) return null;
  return {
    id: row.id,
    occurredAt: row.occurredAt,
    slots,
    title: typeof after.title === 'string' ? after.title : null,
  };
}

/**
 * VIL-643: true when this chat has already sent a proposal built from at least one
 * family's busy times, so a later proposal does not say so again.
 */
export async function chatAlreadyProposedFromBusy(
  database: Database,
  input: { chatId: string; familyIds: readonly string[] },
): Promise<boolean> {
  if (input.familyIds.length === 0) return false;
  const a = schema.auditLog;
  const rows = await database
    .select({ after: a.after })
    .from(a)
    .where(
      and(
        inArray(a.familyId, [...input.familyIds]),
        eq(a.actionTaken, COMMON_TIME_PROPOSED),
        sql`${a.after}->>'chatKey' = ${linqChatAuditKey(input.chatId).chatKey}`,
      ),
    );
  return rows.some((row) => {
    const after = row.after as { checked?: unknown; notice?: unknown };
    if (after.notice !== 'sent' && after.notice !== 'already_sent') return false;
    return typeof after.checked === 'number' && after.checked > 0;
  });
}

/**
 * Linked parents' own lines in this chat after the proposal (never the ask), oldest first.
 * Read per family, so a busy chat never pushes one family's yes out of the read.
 */
async function planMessages(
  database: Database,
  input: {
    chatId: string;
    since: Date;
    familyIds: readonly string[];
    names: ReadonlyMap<string, string | null>;
    stopped: ReadonlySet<string>;
  },
): Promise<GroupPlanMessage[]> {
  const m = schema.channelMessages;
  const stopped = [...input.stopped];
  const perFamily = await Promise.all(
    input.familyIds.map((familyId) =>
      database
        .select({ familyId: m.familyId, userId: m.parentUserId, body: m.body, sentAt: m.sentAt })
        .from(m)
        .where(
          and(
            eq(m.providerChatId, input.chatId),
            eq(m.direction, 'in'),
            eq(m.familyId, familyId),
            gt(m.sentAt, input.since),
            isNotNull(m.body),
            stopped.length > 0
              ? or(isNull(m.parentUserId), notInArray(m.parentUserId, stopped))
              : undefined,
          ),
        )
        .orderBy(desc(m.sentAt))
        .limit(PLAN_MESSAGES_PER_FAMILY),
    ),
  );
  return perFamily
    .flat()
    .filter((row): row is typeof row & { sentAt: Date } => row.sentAt !== null && !!row.body)
    .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
    .map((row) => ({
      familyId: row.familyId,
      senderName: (row.userId && input.names.get(row.userId)) || null,
      text: row.body as string,
    }));
}

export type PickedTimeReport =
  | GroupPlanFanOutReport
  /** The picker's family has no live, consented join here: nothing is written. */
  | { status: 'picker_not_joined' }
  /** The picker stopped Hale in this chat: nothing is written. */
  | { status: 'picker_stopped' };

/**
 * Place the picked time. Families come from the directory (live joins carrying their own
 * consent for this chat), so a family that left or withdrew gets nothing, and only a
 * member of one of those families who has not stopped Hale here can pick. Writes one
 * audit row on the picker's family and one on each family whose calendar copy changed
 * or failed to.
 */
export async function placePickedTime(
  database: Database,
  input: {
    chatId: string;
    proposal: CommonTimeProposal;
    picked: Date;
    title: string;
    /** The parent who picked: the pick's own audit row is on their family. */
    picker: { familyId: string; userId: string };
    directory: GroupFamilyDirectory;
    /** First name the group uses, by user id. */
    names: ReadonlyMap<string, string | null>;
    /** Users who stopped Hale in this chat: their lines are not read. */
    stopped: ReadonlySet<string>;
  },
  ports: CommonTimePlanPorts,
): Promise<PickedTimeReport> {
  if (input.stopped.has(input.picker.userId)) {
    console.warn({ outcome: 'common_time_pick_stopped' }, 'linq multi-family: pick not placed');
    return { status: 'picker_stopped' };
  }
  const plan: GroupPlan = {
    groupPlanId: input.proposal.id,
    chatId: input.chatId,
    title: input.title,
    startsAt: input.picked,
    endsAt: new Date(input.picked.getTime() + COMMON_TIME_MINUTES * 60_000),
    location: null,
    cancelled: false,
  };
  const families = await input.directory.familiesInGroup(input.chatId);
  if (!families.some((family) => family.familyId === input.picker.familyId)) {
    console.warn({ outcome: 'common_time_pick_not_joined' }, 'linq multi-family: pick not placed');
    return { status: 'picker_not_joined' };
  }
  const familyIds = families.map((family) => family.familyId);
  const messages = await planMessages(database, {
    chatId: input.chatId,
    since: input.proposal.occurredAt,
    familyIds,
    names: input.names,
    stopped: input.stopped,
  });
  const existing = await existingCopyFamilies(database, plan, familyIds);
  const report = await driveGroupPlan(
    {
      directory: { familiesInGroup: async () => families },
      reader: ports.reader,
      copies: createFamilyEventsCopyStore(database),
      invites: ports.invites,
      noteWriter: ports.noteWriter,
      privateNotes: {
        async send({ familyId, text }) {
          const sent = await ports.sendOneToOne({
            familyId,
            text,
            dedupeKey: `${NOTE_TEMPLATE}:${plan.groupPlanId}:${familyId}:${plan.startsAt.toISOString()}`,
          });
          return sent === 'failed' ? 'not_sent' : 'sent';
        },
      },
    },
    plan,
    messages,
    existing,
  );
  const chatKey = linqChatAuditKey(input.chatId);
  const slot = plan.startsAt.toISOString();
  const placed = report.status === 'done' ? report.families : [];
  const outcomes: Record<string, number> = {};
  for (const family of placed) outcomes[family.outcome] = (outcomes[family.outcome] ?? 0) + 1;
  await database.insert(schema.auditLog).values({
    familyId: input.picker.familyId,
    actor: input.picker.userId,
    actionTaken: COMMON_TIME_PICKED,
    targetTable: 'audit_log',
    targetId: input.proposal.id,
    after: { ...chatKey, slot, status: report.status, outcomes },
  });
  const waiting = placed.filter((family) => family.outcome === 'awaiting_private_ok');
  if (waiting.length > 0) {
    if (!ports.calendarAsk) {
      console.error(
        { outcome: 'common_time_calendar_ask_unconfigured', count: waiting.length },
        'linq multi-family: calendar ask not sent',
      );
    } else {
      for (const family of waiting) {
        const label = families.find((row) => row.familyId === family.familyId)?.label ?? '';
        const asked = await ports.calendarAsk.ask({
          chatId: input.chatId,
          plan,
          familyId: family.familyId,
          displayName: label,
          householdLabel: label,
        });
        if (asked !== 'asked') {
          console.error(
            { outcome: 'common_time_calendar_ask_unsent' },
            'linq multi-family: calendar ask not sent',
          );
        }
      }
    }
  }
  const touched = placed.filter(
    (family) =>
      family.outcome !== 'not_in' &&
      family.outcome !== 'unchanged' &&
      family.outcome !== 'awaiting_private_ok',
  );
  if (touched.length > 0) {
    await database.insert(schema.auditLog).values(
      touched.map((family) => ({
        familyId: family.familyId,
        actor: 'system',
        actionTaken:
          family.outcome === 'invited' || family.outcome === 'cancelled'
            ? COMMON_TIME_PLACED
            : COMMON_TIME_PLACE_FAILED,
        targetTable: 'audit_log',
        targetId: input.proposal.id,
        after: {
          ...chatKey,
          slot,
          outcome: family.outcome,
          ...(family.note ? { note: family.note } : {}),
        },
      })),
    );
  }
  return report;
}

/** Production: the same invite sender a 1:1 placement uses (VIL-249), model reads and notes. */
export function productionCommonTimePlanPorts(
  database: Database,
  sendOneToOne: SendOneToOne,
): CommonTimePlanPorts {
  const client = () => budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'plan' });
  return {
    reader: createGroupPlanAttendanceReader(client),
    // VIL-719: an invite text the model cannot write tells #ops while the ask policy is on.
    invites: withInviteUnwrittenPage(
      createCalendarInviteSender(database, {
        channels: productionChannels(database),
        renderer: loopTemplateRenderer,
        inviteVoice: productionCalendarInviteVoice(),
        cancelVoice: productionCalendarCancelVoice(),
      }),
      failurePageOpsPager(() => database),
    ),
    noteWriter: createGroupPlanNoteWriter(client),
    sendOneToOne,
    calendarAsk: productionCommonTimeCalendarAsk(database),
  };
}
