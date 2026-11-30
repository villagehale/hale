import type { AgentClient } from '@hale/agent';
import { pickLane } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { ReplyLanguage } from '~/lib/channel/language';
import { loadCronSkill } from '~/lib/cron/skill';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';
import { createFamilyEventsCopyStore } from '../group-plan-invites';
import type { LinqTapback } from '../transport';

/**
 * VIL-503 — consent, then one household's calendar.
 *
 * The model reads whether a message answers the open ask, and writes the ask
 * and the confirmation. Code never matches the parent's words. The calendar
 * copy uses the same per-family key as a group-plan placement, so a second
 * OK cannot place a second row, and another family's id is a different key.
 */

export const GROUP_PLAN_RSVP_CALENDAR_READ_SKILL = 'group-plan-rsvp-calendar-read';
export const GROUP_PLAN_RSVP_CALENDAR_VOICE_SKILL = 'group-plan-rsvp-calendar-voice';
export const GROUP_PLAN_RSVP_CALENDAR_MOVED_SKILL = 'group-plan-rsvp-calendar-moved-voice';

const PARENT_ROLES = ['primary_parent', 'co_parent'] as const;

export type CalendarConsentDecision = 'ok' | 'decline' | 'reopen' | 'not_this';

export interface CalendarAskFacts {
  title: string;
  startsAt: string | null;
  location: string | null;
  displayName: string;
  householdLabel: string | null;
}

export interface CalendarConsentReadInput {
  text: string;
  tapback: LinqTapback | null;
  senderName: string | null;
  /** `asked` is an open OK. `declined` is closed unless they bring it up again. */
  consent: 'asked' | 'declined';
  ask: CalendarAskFacts;
}

export interface CalendarConsentReading {
  decision: CalendarConsentDecision;
  confidence: 'high' | 'low';
}

export interface CalendarConsentReader {
  read(input: CalendarConsentReadInput): Promise<CalendarConsentReading | null>;
}

const consentSchema = z.object({
  decision: z.enum(['ok', 'decline', 'reopen', 'not_this']),
  confidence: z.enum(['high', 'low']),
});

export const CALENDAR_CONSENT_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    decision: { type: 'string', enum: ['ok', 'decline', 'reopen', 'not_this'] },
    confidence: { type: 'string', enum: ['high', 'low'] },
  },
  required: ['decision', 'confidence'],
} as const;

export const CALENDAR_CONSENT_MAX_TOKENS = 200;

/**
 * A tapback on the open private calendar ask. Protocol, not wording.
 * Heart and thumbs-up are a yes. Thumbs-down is a no.
 * Laugh, emphasize, and question are never a decision.
 */
export function calendarAskTapback(tapback: LinqTapback | null): 'ok' | 'decline' | null {
  if (tapback === 'love' || tapback === 'like') return 'ok';
  if (tapback === 'dislike') return 'decline';
  return null;
}

export const CALENDAR_CONSENT_TOOL_NAME = 'group_plan_calendar_consent';
export const CALENDAR_CONSENT_TOOL_DESCRIPTION =
  'Return whether this message answers the open calendar ask.';

/** The user-turn payload. Facts only — no suggested reply. */
export function calendarConsentUserMessage(input: CalendarConsentReadInput): string {
  return JSON.stringify({
    text: input.text,
    tapback: input.tapback,
    senderName: input.senderName,
    consent: input.consent,
    ask: {
      title: input.ask.title,
      startsAt: input.ask.startsAt,
      location: input.ask.location,
      displayName: input.ask.displayName,
      householdLabel: input.ask.householdLabel,
    },
  });
}

export function createCalendarConsentReader(
  clientOrResolver: AgentClient | (() => AgentClient),
): CalendarConsentReader {
  const once = async (input: CalendarConsentReadInput): Promise<CalendarConsentReading | null> => {
    const client = typeof clientOrResolver === 'function' ? clientOrResolver() : clientOrResolver;
    const skill = await loadCronSkill(GROUP_PLAN_RSVP_CALENDAR_READ_SKILL);
    const { value } = await forceToolJson({
      client,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: calendarConsentUserMessage(input),
      toolName: CALENDAR_CONSENT_TOOL_NAME,
      toolDescription: CALENDAR_CONSENT_TOOL_DESCRIPTION,
      inputJsonSchema: CALENDAR_CONSENT_TOOL_SCHEMA,
      schema: consentSchema,
      maxTokens: CALENDAR_CONSENT_MAX_TOKENS,
    });
    return value;
  };
  return {
    async read(input) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const reading = await once(input);
          if (reading) return reading;
        } catch (err) {
          console.warn(
            { attempt, err: err instanceof Error ? err.name : 'unknown' },
            'group plan calendar consent: read failed',
          );
        }
      }
      console.error(
        { outcome: 'group_plan_calendar_consent_unread' },
        'group plan calendar consent: no state change',
      );
      return null;
    },
  };
}

let sharedReader: CalendarConsentReader | null = null;

export function sharedCalendarConsentReader(): CalendarConsentReader {
  sharedReader ??= createCalendarConsentReader(() =>
    budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'group' }),
  );
  return sharedReader;
}

export type GroupPlanCalendarVoiceKind = 'calendar_ask' | 'calendar_written' | 'calendar_removed';

/** A private line to one parent. There is no group chat id on this send. */
export type CalendarPrivateKind = GroupPlanCalendarVoiceKind | 'calendar_moved';

export interface CalendarPrivateLine {
  /** The household's row: with the kind, the one Linq key this line has on every try. */
  consentId: string;
  planId: string;
  familyId: string;
  userId: string | null;
  text: string;
  kind: CalendarPrivateKind;
}

export type CalendarUnsentReason =
  /** Linq did not take it. Nothing reached the parent. */
  | 'not_sent'
  /** It may have reached them, so only a try on the same key may follow. */
  | 'unconfirmed'
  | 'no_parent'
  | 'no_thread'
  | 'thread_unread'
  /** No longer a parent of that household who sits in the group. */
  | 'not_a_parent'
  /** A text of theirs may be a stop that is not recorded yet. */
  | 'held'
  /** Their family asked to be erased. */
  | 'erasure_scheduled'
  /** A lock, or the household's own answer, replaced the row this line is about. */
  | 'withdrawn';

export interface CalendarPrivateSender {
  send(
    line: CalendarPrivateLine,
  ): Promise<
    | { status: 'sent'; providerMessageId: string }
    | { status: 'skipped'; reason: CalendarUnsentReason }
  >;
}

export interface GroupPlanCalendarLineInput {
  skill: typeof GROUP_PLAN_RSVP_CALENDAR_VOICE_SKILL;
  kind: GroupPlanCalendarVoiceKind;
  /** A stored tag, or null when the household has none. Null is not English. */
  language: ReplyLanguage | null;
  /** This parent's own message, or null when the turn has no words. */
  parentWords: string | null;
  facts: CalendarAskFacts;
  questions: 0 | 1;
}

/** The copy a household accepted moved to the group's new start. */
export interface GroupPlanCalendarMovedLineInput {
  skill: typeof GROUP_PLAN_RSVP_CALENDAR_MOVED_SKILL;
  kind: 'calendar_moved';
  language: ReplyLanguage | null;
  parentWords: null;
  facts: CalendarAskFacts;
  questions: 0;
}

export function groupPlanCalendarLineInput(input: {
  kind: GroupPlanCalendarVoiceKind;
  language: ReplyLanguage | null;
  parentWords: string | null;
  facts: CalendarAskFacts;
}): GroupPlanCalendarLineInput {
  return {
    skill: GROUP_PLAN_RSVP_CALENDAR_VOICE_SKILL,
    kind: input.kind,
    language: input.language,
    parentWords: input.parentWords,
    facts: input.facts,
    questions: input.kind === 'calendar_ask' ? 1 : 0,
  };
}

export type HouseholdResolution =
  | { status: 'one'; familyId: string }
  | { status: 'none' }
  | { status: 'ambiguous' };

export interface GroupPlanHouseholdResolver {
  resolve(input: { chatId: string; userId: string | null }): Promise<HouseholdResolution>;
}

/**
 * Household that may host a new plan in this chat.
 *
 * A resolved seat wins. Two matches create nothing — never pick one family's
 * id for a parent who sits in two. A claimed household chat still falls back
 * to the covering family (Instinct, or a sender with no parent seat). A
 * shared chat with no covering family hosts only the sender's resolved
 * household.
 */
export async function hostFamilyIdForPlan(
  resolver: GroupPlanHouseholdResolver | undefined,
  covering: { familyId: string } | null,
  input: { chatId: string; userId: string | null | undefined },
): Promise<string | null> {
  if (input.userId && resolver) {
    const home = await resolver.resolve({ chatId: input.chatId, userId: input.userId });
    if (home.status === 'one') return home.familyId;
    if (home.status === 'ambiguous') return null;
  }
  return covering?.familyId ?? null;
}

/**
 * The household whose calendar an OK may touch.
 *
 * A parent of the family that claimed the chat, or a parent of another family
 * with a live consented join. One match. Zero is none. Two is ambiguous, and
 * neither calendar is written. A caregiver, a nanny, or someone with no Hale
 * family is none.
 */
export function postgresGroupPlanHouseholds(database: Database): GroupPlanHouseholdResolver {
  return {
    async resolve(input) {
      if (!input.userId) return { status: 'none' };
      const memberships = await database
        .select({
          familyId: schema.familyMembers.familyId,
          role: schema.familyMembers.role,
        })
        .from(schema.familyMembers)
        .where(eq(schema.familyMembers.userId, input.userId));
      const parentFamilies = memberships
        .filter((row) => (PARENT_ROLES as readonly string[]).includes(row.role))
        .map((row) => row.familyId);
      if (parentFamilies.length === 0) return { status: 'none' };

      const [covering] = await database
        .select({ id: schema.families.id })
        .from(schema.families)
        .where(eq(schema.families.linqGroupChatId, input.chatId))
        .limit(1);
      const joined = await consentedJoins(database, input.chatId);
      const seated = await liveSeatFamilies(database, input.chatId, input.userId);
      const removed = await removedSeatFamilies(database, input.chatId, input.userId);
      const eligible = parentFamilies.filter((id) => {
        if (removed.has(id) && !seated.has(id)) return false;
        if (id === covering?.id) return true;
        if (seated.has(id) && joined.has(id)) return true;
        // Shared chat (no covering family): a live seat is this household, even
        // before a join row. Two seats stay ambiguous.
        return !covering && seated.has(id);
      });
      if (eligible.length === 1) {
        const familyId = eligible[0];
        return familyId ? { status: 'one', familyId } : { status: 'none' };
      }
      if (eligible.length === 0) return { status: 'none' };
      return { status: 'ambiguous' };
    },
  };
}

/**
 * Whether this household is in the chat now, and has not left it since `since`. A household
 * that ever joined is judged by that alone, claimed chat or not: a live consented join, and
 * a parent of theirs in a live seat of the shared group. One that never joined is there
 * when it claimed the chat and a parent of theirs resolves to it. A seat alone is not
 * enough here: what the group said is about to move this household's copy, or reach a
 * parent of it who asked nothing.
 */
export async function householdInChat(
  database: Database,
  input: { chatId: string; familyId: string; since?: Date },
): Promise<boolean> {
  const { chatId, familyId, since } = input;
  const j = schema.linqMultiFamilyJoins;
  const [everJoined] = await database
    .select({ id: j.id })
    .from(j)
    .where(and(eq(j.chatId, chatId), eq(j.familyId, familyId)))
    .limit(1);
  if (everJoined) {
    const joinedAt = (await consentedJoins(database, chatId)).get(familyId);
    if (!joinedAt || (since && joinedAt > since)) return false;
    const seat = schema.linqMultiFamilyMembers;
    const [seated] = await database
      .select({ id: seat.id })
      .from(seat)
      .innerJoin(
        schema.familyMembers,
        and(
          eq(schema.familyMembers.userId, seat.userId),
          eq(schema.familyMembers.familyId, seat.familyId),
        ),
      )
      .where(
        and(
          eq(seat.chatId, chatId),
          eq(seat.familyId, familyId),
          isNull(seat.removedAt),
          inArray(schema.familyMembers.role, [...PARENT_ROLES]),
        ),
      )
      .limit(1);
    return seated !== undefined;
  }
  const [claimed] = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(and(eq(schema.families.id, familyId), eq(schema.families.linqGroupChatId, chatId)))
    .limit(1);
  if (!claimed) return false;
  const members = await database
    .select({ userId: schema.familyMembers.userId })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.familyId, familyId));
  const homes = postgresGroupPlanHouseholds(database);
  for (const { userId } of members) {
    const home = await homes.resolve({ chatId, userId });
    if (home.status === 'one' && home.familyId === familyId) return true;
  }
  return false;
}

/** A parent who has left the chat is not seated, so they cannot OK a calendar write. */
async function removedSeatFamilies(
  database: Database,
  chatId: string,
  userId: string,
): Promise<Set<string>> {
  const groupSeats = await database
    .select({ familyId: schema.linqGroupMembers.familyId })
    .from(schema.linqGroupMembers)
    .where(
      and(
        eq(schema.linqGroupMembers.chatId, chatId),
        eq(schema.linqGroupMembers.userId, userId),
        isNotNull(schema.linqGroupMembers.removedAt),
      ),
    );
  const sharedSeats = await database
    .select({ familyId: schema.linqMultiFamilyMembers.familyId })
    .from(schema.linqMultiFamilyMembers)
    .where(
      and(
        eq(schema.linqMultiFamilyMembers.chatId, chatId),
        eq(schema.linqMultiFamilyMembers.userId, userId),
        isNotNull(schema.linqMultiFamilyMembers.removedAt),
      ),
    );
  return new Set([...groupSeats, ...sharedSeats].map((row) => row.familyId));
}

async function liveSeatFamilies(
  database: Database,
  chatId: string,
  userId: string,
): Promise<Set<string>> {
  const groupSeats = await database
    .select({ familyId: schema.linqGroupMembers.familyId })
    .from(schema.linqGroupMembers)
    .where(
      and(
        eq(schema.linqGroupMembers.chatId, chatId),
        eq(schema.linqGroupMembers.userId, userId),
        isNull(schema.linqGroupMembers.removedAt),
      ),
    );
  const sharedSeats = await database
    .select({ familyId: schema.linqMultiFamilyMembers.familyId })
    .from(schema.linqMultiFamilyMembers)
    .where(
      and(
        eq(schema.linqMultiFamilyMembers.chatId, chatId),
        eq(schema.linqMultiFamilyMembers.userId, userId),
        isNull(schema.linqMultiFamilyMembers.removedAt),
      ),
    );
  return new Set([...groupSeats, ...sharedSeats].map((row) => row.familyId));
}

/** Each family with a live consented join to this chat, and when it joined. */
async function consentedJoins(
  database: Database,
  chatId: string,
): Promise<Map<string, Date | null>> {
  const joins = await database
    .select({
      familyId: schema.linqMultiFamilyJoins.familyId,
      consentRecordId: schema.linqMultiFamilyJoins.consentRecordId,
      joinedAt: schema.linqMultiFamilyJoins.joinedAt,
    })
    .from(schema.linqMultiFamilyJoins)
    .where(
      and(
        eq(schema.linqMultiFamilyJoins.chatId, chatId),
        isNull(schema.linqMultiFamilyJoins.leftAt),
      ),
    );
  const found = new Map<string, Date | null>();
  for (const join of joins) {
    if (!join.consentRecordId) continue;
    const [consent] = await database
      .select({
        familyId: schema.consentRecords.familyId,
        granted: schema.consentRecords.granted,
        revokedAt: schema.consentRecords.revokedAt,
        consentType: schema.consentRecords.consentType,
        consentScope: schema.consentRecords.consentScope,
      })
      .from(schema.consentRecords)
      .where(eq(schema.consentRecords.id, join.consentRecordId))
      .limit(1);
    if (
      consent &&
      consent.familyId === join.familyId &&
      consent.granted === true &&
      consent.revokedAt == null &&
      consent.consentType === 'multi_family_group' &&
      consent.consentScope === chatId
    ) {
      found.set(join.familyId, join.joinedAt);
    }
  }
  return found;
}

export interface GroupPlanCalendarWrite {
  planId: string;
  chatId: string;
  familyId: string;
  title: string;
  startsAt: Date;
  location: string | null;
}

export interface GroupPlanCalendarWriter {
  write(
    input: GroupPlanCalendarWrite,
  ): Promise<
    | { status: 'written'; familyEventId: string }
    | { status: 'unchanged'; familyEventId: string }
    | { status: 'failed' }
  >;
  /**
   * Soft-deletes the copy Hale placed for this plan and family. A row the
   * parent added themselves has no group-plan key and is left alone.
   */
  remove(input: {
    planId: string;
    familyId: string;
  }): Promise<
    { status: 'removed'; familyEventId: string } | { status: 'none' } | { status: 'failed' }
  >;
}

/** One family_events copy for this family. The key is (plan, family). */
export function postgresGroupPlanCalendarWriter(database: Database): GroupPlanCalendarWriter {
  const copies = createFamilyEventsCopyStore(database);
  return {
    async write(input) {
      try {
        const result = await copies.upsertCopy(
          {
            groupPlanId: input.planId,
            chatId: input.chatId,
            title: input.title,
            startsAt: input.startsAt,
            endsAt: null,
            location: input.location,
            cancelled: false,
          },
          input.familyId,
        );
        return {
          status: result.status === 'written' ? 'written' : 'unchanged',
          familyEventId: result.familyEventId,
        };
      } catch (err) {
        console.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'group plan calendar: write failed',
        );
        return { status: 'failed' };
      }
    },
    async remove(input) {
      try {
        const familyEventId = await copies.cancelCopy(input.planId, input.familyId);
        return familyEventId ? { status: 'removed', familyEventId } : { status: 'none' };
      } catch (err) {
        console.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'group plan calendar: remove failed',
        );
        return { status: 'failed' };
      }
    },
  };
}
