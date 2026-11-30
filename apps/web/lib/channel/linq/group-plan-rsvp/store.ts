import { type Database, schema } from '@hale/db';
import { and, asc, eq, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { noteTaskCompleted } from '~/lib/analytics/product-hooks';
import { knownHouseholdTimezone } from '~/lib/channel/household-timezone';
import { householdOccasionId, lockHouseholdOffers } from '~/lib/integrations/email-alert-offer';
import { readGroupMembership } from '../group-membership';
import { createFamilyEventsCopyStore } from '../group-plan-invites';
import { householdInChat, postgresGroupPlanHouseholds } from './calendar';
import { memberKeyFromHandle, memberKeyFromName } from './member-key';
import { type GroupPollStore, createPostgresGroupPollStore } from './poll-store';
import {
  type PlanExpectedRow,
  type PlanRsvpResponse,
  type PlanTally,
  type PlanTallyRow,
  tallyPlanRsvps,
} from './tally';

export interface GroupPlanRecord {
  id: string;
  chatId: string;
  familyId: string;
  title: string;
  startsAt: Date | null;
  location: string | null;
  rsvpDeadlineAt: Date | null;
  expectedCount: number;
}

export interface ExpectedPerson {
  memberKey: string;
  displayName: string;
  userId: string | null;
  haleCustomer: boolean;
}

export interface UpsertRsvpInput {
  planId: string;
  memberKey: string;
  displayName: string;
  householdLabel: string | null;
  userId: string | null;
  haleCustomer: boolean;
  response: PlanRsvpResponse;
  headcount: number;
  source: 'text' | 'tapback' | 'on_behalf';
  coversKeys: readonly string[];
  verbatim: string | null;
  now: Date;
}

export interface CreatePlanInput {
  chatId: string;
  familyId: string;
  title: string;
  startsAt: Date | null;
  location: string | null;
  rsvpDeadlineAt: Date | null;
  createdByUserId: string | null;
  expected: readonly ExpectedPerson[];
  now: Date;
}

export type CalendarConsentStatus = 'asked' | 'declined' | 'written';

export interface CalendarConsentRow {
  /** The ask's own id. A withdrawn ask and the one asked after it never share it. */
  id: string;
  planId: string;
  familyId: string;
  /** The parent this row asks or tells: who said the yes, or reopened the no. */
  memberKey: string;
  displayName: string;
  householdLabel: string | null;
  status: CalendarConsentStatus;
  /**
   * The copy Hale wrote for this OK, and the only event a lock may move for it. A `written`
   * row names it until that household's no takes the copy off and the row with it, so no
   * ask is ever open beside a copy of Hale's. Null on a `written` row: the week already
   * held the occasion, and Hale has no copy.
   */
  familyEventId: string | null;
  /** The ask this parent was sent. Null on an `asked` row: Linq has not taken one yet. */
  askProviderMessageId: string | null;
}

export interface ClaimCalendarAskInput {
  planId: string;
  familyId: string;
  memberKey: string;
  displayName: string;
  householdLabel: string | null;
  now: Date;
}

/** Why an open calendar ask was dropped. The trail sentence is this fact, not a fixed cause. */
export const CALENDAR_WITHDRAW_REASONS = [
  'send_failed',
  'household_said_no',
  'household_said_maybe',
  'plan_changed',
  'no_thread',
  'erasure_scheduled',
] as const;
export type CalendarWithdrawReason = (typeof CALENDAR_WITHDRAW_REASONS)[number];

export interface GroupPlanRsvpStore extends GroupPollStore {
  coveringFamily(chatId: string): Promise<{ familyId: string; timeZone: string } | null>;
  loadLivePlan(chatId: string): Promise<GroupPlanRecord | null>;
  createPlan(input: CreatePlanInput): Promise<GroupPlanRecord>;
  loadTally(
    planId: string,
  ): Promise<{ tally: PlanTally; rows: PlanTallyRow[]; expected: PlanExpectedRow[] }>;
  upsertRsvp(input: UpsertRsvpInput): Promise<{ edited: boolean }>;
  addExpected(planId: string, person: ExpectedPerson): Promise<void>;
  seatedExpected(chatId: string): Promise<ExpectedPerson[]>;
  claimFollowup(planId: string, wave: number, now: Date): Promise<boolean>;
  markFollowupSent(planId: string, wave: number, now: Date): Promise<void>;
  releaseFollowup(planId: string, wave: number): Promise<void>;
  listDueFollowups(
    now: Date,
  ): Promise<{ plan: GroupPlanRecord; timeZone: string; waitingNames: string[] }[]>;
  loadCalendarConsent(planId: string, familyId: string): Promise<CalendarConsentRow | null>;
  /** Inserts `asked`. Null when this household already has a row for the plan. */
  claimCalendarAsk(input: ClaimCalendarAskInput): Promise<CalendarConsentRow | null>;
  /**
   * This decline becomes an ask of the parent who reopened it, under a new id. Null when it
   * is no longer the household's decline, or that parent has no number.
   */
  reopenCalendarAsk(input: {
    consentId: string;
    planId: string;
    actorUserId: string | null;
    displayName: string;
    now: Date;
  }): Promise<CalendarConsentRow | null>;
  /** Drops this unanswered ask. Audits only when it went, with the reason that happened. */
  releaseCalendarAsk(
    consentId: string,
    actorUserId: string | null,
    reason: CalendarWithdrawReason,
  ): Promise<boolean>;
  listYesRsvps(planId: string): Promise<{ memberKey: string; userId: string | null }[]>;
  findCalendarAskByMessage(
    providerMessageId: string,
  ): Promise<{ plan: GroupPlanRecord; consent: CalendarConsentRow } | null>;
  listOpenCalendarAsks(
    userId: string,
  ): Promise<{ plan: GroupPlanRecord; consent: CalendarConsentRow }[]>;
  /** The household's own zone, or null when Hale does not know it. Never a product default. */
  householdTimeZone(familyId: string): Promise<string | null>;
  /** Drops a written row so a later yes can ask again. */
  deleteCalendarConsent(
    planId: string,
    familyId: string,
    status: CalendarConsentStatus,
  ): Promise<boolean>;
  noteCalendarRemoved(input: {
    planId: string;
    familyId: string;
    familyEventId: string;
    actorUserId: string | null;
  }): Promise<void>;
  /**
   * Linq took this ask: its message id, when, and the audit row naming who was asked, in
   * one transaction. Nothing is written for an ask a lock or an answer has since replaced.
   */
  noteCalendarAsked(input: {
    consentId: string;
    providerMessageId: string;
    actorUserId: string | null;
  }): Promise<void>;
  /** Where this copy is on the household's calendar now. Null: it is not on it. */
  copyStart(copy: { familyEventId: string; familyId: string }): Promise<Date | null>;
  /** Declines this ask, with its audit row. False, and nothing written, when it is gone. */
  markCalendarDeclined(input: {
    consentId: string;
    actorUserId: string | null;
    now: Date;
  }): Promise<boolean>;
  /**
   * Writes the household's copy only while this exact ask is still open, in one
   * transaction with marking it written. An ask a lock withdrew writes nothing.
   */
  commitCalendarWrite(input: {
    consentId: string;
    planId: string;
    chatId: string;
    familyId: string;
    actorUserId: string | null;
    now: Date;
  }): Promise<CalendarCommit>;
}

export type CalendarCommit =
  | { status: 'written'; familyEventId: string }
  | { status: 'withdrawn' }
  | { status: 'no_start' }
  | { status: 'failed' };

function flag(value: boolean): 'true' | 'false' {
  return value ? 'true' : 'false';
}

function parseCovers(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
  } catch {
    return [];
  }
}

export function expectedFromSeats(
  members: readonly {
    userId: string;
    haleCustomer: boolean;
    displayName: string;
    memberKey: string;
  }[],
): ExpectedPerson[] {
  return members.map((member) => ({
    memberKey: member.memberKey,
    displayName: member.displayName,
    userId: member.userId,
    haleCustomer: member.haleCustomer,
  }));
}

export async function postgresSeatedExpected(
  database: Database,
  chatId: string,
): Promise<ExpectedPerson[]> {
  const membership = await readGroupMembership(database, chatId);
  if (!membership) return [];
  const seats = await database
    .select({
      userId: schema.linqGroupMembers.userId,
      phoneHash: schema.linqGroupMembers.phoneE164Hash,
    })
    .from(schema.linqGroupMembers)
    .where(
      and(
        eq(schema.linqGroupMembers.chatId, chatId),
        eq(schema.linqGroupMembers.familyId, membership.familyId),
        isNull(schema.linqGroupMembers.removedAt),
      ),
    );
  const names = await database
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.users);
  const byId = new Map(names.map((row) => [row.id, row.name]));
  return seats.map((seat) => {
    const member = membership.members.find((m) => m.userId === seat.userId);
    const displayName = byId.get(seat.userId)?.trim().split(/\s+/)[0] || 'someone';
    return {
      memberKey: seat.phoneHash,
      displayName,
      userId: seat.userId,
      haleCustomer: member?.haleCustomer ?? false,
    };
  });
}

export function createPostgresGroupPlanRsvpStore(database: Database): GroupPlanRsvpStore {
  return {
    ...createPostgresGroupPollStore(database),

    async coveringFamily(chatId) {
      const [family] = await database
        .select({ id: schema.families.id })
        .from(schema.families)
        .where(eq(schema.families.linqGroupChatId, chatId))
        .limit(1);
      if (!family) return null;
      const [host] = await database
        .select({ timezone: schema.users.timezone })
        .from(schema.familyMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.familyMembers.userId))
        .where(eq(schema.familyMembers.familyId, family.id))
        .limit(1);
      return { familyId: family.id, timeZone: host?.timezone?.trim() || 'America/Toronto' };
    },

    async loadLivePlan(chatId) {
      const [row] = await database
        .select()
        .from(schema.linqGroupPlans)
        .where(
          and(eq(schema.linqGroupPlans.chatId, chatId), isNull(schema.linqGroupPlans.closedAt)),
        )
        .limit(1);
      if (!row || row.chatId !== chatId) return null;
      return {
        id: row.id,
        chatId: row.chatId,
        familyId: row.familyId,
        title: row.title,
        startsAt: row.startsAt,
        location: row.location,
        rsvpDeadlineAt: row.rsvpDeadlineAt,
        expectedCount: row.expectedCount,
      };
    },

    async createPlan(input) {
      return database.transaction(async (tx) => {
        const [plan] = await tx
          .insert(schema.linqGroupPlans)
          .values({
            chatId: input.chatId,
            familyId: input.familyId,
            title: input.title,
            startsAt: input.startsAt,
            location: input.location,
            rsvpDeadlineAt: input.rsvpDeadlineAt,
            expectedCount: input.expected.length,
            createdByUserId: input.createdByUserId,
            createdAt: input.now,
            updatedAt: input.now,
          })
          .returning();
        if (!plan) throw new Error('createPlan: linq_group_plans insert returned no row');
        if (input.expected.length > 0) {
          await tx.insert(schema.linqGroupPlanExpected).values(
            input.expected.map((person) => ({
              planId: plan.id,
              memberKey: person.memberKey,
              displayName: person.displayName,
              userId: person.userId,
              haleCustomer: flag(person.haleCustomer),
              createdAt: input.now,
            })),
          );
        }
        await tx.insert(schema.auditLog).values({
          familyId: input.familyId,
          actor: input.createdByUserId ?? 'system',
          actionTaken: 'linq_group_plan_started',
          targetTable: 'linq_group_plans',
          targetId: plan.id,
          after: { title: input.title, expected: input.expected.length },
        });
        return {
          id: plan.id,
          chatId: plan.chatId,
          familyId: plan.familyId,
          title: plan.title,
          startsAt: plan.startsAt,
          location: plan.location,
          rsvpDeadlineAt: plan.rsvpDeadlineAt,
          expectedCount: plan.expectedCount,
        };
      });
    },

    async loadTally(planId) {
      const rsvpRows = await database
        .select()
        .from(schema.linqGroupPlanRsvps)
        .where(eq(schema.linqGroupPlanRsvps.planId, planId));
      const expectedRows = await database
        .select()
        .from(schema.linqGroupPlanExpected)
        .where(eq(schema.linqGroupPlanExpected.planId, planId));
      const rows: PlanTallyRow[] = rsvpRows.map((row) => ({
        memberKey: row.memberKey,
        displayName: row.displayName,
        response: row.response as PlanRsvpResponse,
        headcount: row.headcount,
        householdLabel: row.householdLabel,
        coversKeys: parseCovers(row.coversKeys),
      }));
      const expected: PlanExpectedRow[] = expectedRows.map((row) => ({
        memberKey: row.memberKey,
        displayName: row.displayName,
      }));
      return { tally: tallyPlanRsvps(rows, expected), rows, expected };
    },

    async upsertRsvp(input) {
      const existing = await database
        .select({
          id: schema.linqGroupPlanRsvps.id,
          response: schema.linqGroupPlanRsvps.response,
          headcount: schema.linqGroupPlanRsvps.headcount,
        })
        .from(schema.linqGroupPlanRsvps)
        .where(
          and(
            eq(schema.linqGroupPlanRsvps.planId, input.planId),
            eq(schema.linqGroupPlanRsvps.memberKey, input.memberKey),
          ),
        )
        .limit(1);
      const prior = existing[0];
      const edited =
        !!prior && (prior.response !== input.response || prior.headcount !== input.headcount);

      await database.transaction(async (tx) => {
        const [plan] = await tx
          .select({ familyId: schema.linqGroupPlans.familyId })
          .from(schema.linqGroupPlans)
          .where(eq(schema.linqGroupPlans.id, input.planId))
          .limit(1);
        if (!plan) throw new Error('upsertRsvp: plan missing');
        await tx
          .insert(schema.linqGroupPlanRsvps)
          .values({
            planId: input.planId,
            memberKey: input.memberKey,
            displayName: input.displayName,
            householdLabel: input.householdLabel,
            userId: input.userId,
            haleCustomer: flag(input.haleCustomer),
            response: input.response,
            headcount: input.headcount,
            source: input.source,
            coversKeys: JSON.stringify([...input.coversKeys]),
            verbatim: input.verbatim,
            createdAt: input.now,
            updatedAt: input.now,
          })
          .onConflictDoUpdate({
            target: [schema.linqGroupPlanRsvps.planId, schema.linqGroupPlanRsvps.memberKey],
            set: {
              displayName: input.displayName,
              householdLabel: input.householdLabel,
              response: input.response,
              headcount: input.headcount,
              source: input.source,
              coversKeys: JSON.stringify([...input.coversKeys]),
              verbatim: input.verbatim,
              updatedAt: input.now,
            },
          });
        await tx.insert(schema.auditLog).values({
          familyId: plan.familyId,
          actor: input.userId ?? 'system',
          actionTaken: edited ? 'linq_group_plan_rsvp_edited' : 'linq_group_plan_rsvp_recorded',
          targetTable: 'linq_group_plan_rsvps',
          targetId: input.planId,
          after: { response: input.response, headcount: input.headcount, edited },
        });
        if (!prior) {
          noteTaskCompleted({ familyId: plan.familyId, type: 'rsvp', source: 'group' });
        }
      });
      return { edited };
    },

    async addExpected(planId, person) {
      await database
        .insert(schema.linqGroupPlanExpected)
        .values({
          planId,
          memberKey: person.memberKey,
          displayName: person.displayName,
          userId: person.userId,
          haleCustomer: flag(person.haleCustomer),
        })
        .onConflictDoNothing();
      const expected = await database
        .select({ id: schema.linqGroupPlanExpected.id })
        .from(schema.linqGroupPlanExpected)
        .where(eq(schema.linqGroupPlanExpected.planId, planId));
      await database
        .update(schema.linqGroupPlans)
        .set({ expectedCount: expected.length })
        .where(eq(schema.linqGroupPlans.id, planId));
    },

    seatedExpected: (chatId) => postgresSeatedExpected(database, chatId),

    async claimFollowup(planId, wave, now) {
      const existing = await database
        .select({
          id: schema.linqGroupPlanFollowups.id,
          claimedAt: schema.linqGroupPlanFollowups.claimedAt,
          sentAt: schema.linqGroupPlanFollowups.sentAt,
        })
        .from(schema.linqGroupPlanFollowups)
        .where(
          and(
            eq(schema.linqGroupPlanFollowups.planId, planId),
            eq(schema.linqGroupPlanFollowups.wave, wave),
          ),
        )
        .limit(1);
      const row = existing[0];
      if (row?.sentAt || row?.claimedAt) return false;
      if (!row) {
        await database.insert(schema.linqGroupPlanFollowups).values({
          planId,
          wave,
          claimedAt: now,
        });
        return true;
      }
      const claimed = await database
        .update(schema.linqGroupPlanFollowups)
        .set({ claimedAt: now })
        .where(
          and(
            eq(schema.linqGroupPlanFollowups.id, row.id),
            isNull(schema.linqGroupPlanFollowups.claimedAt),
            isNull(schema.linqGroupPlanFollowups.sentAt),
          ),
        )
        .returning({ id: schema.linqGroupPlanFollowups.id });
      return claimed.length > 0;
    },

    async markFollowupSent(planId, wave, now) {
      await database
        .update(schema.linqGroupPlanFollowups)
        .set({ sentAt: now })
        .where(
          and(
            eq(schema.linqGroupPlanFollowups.planId, planId),
            eq(schema.linqGroupPlanFollowups.wave, wave),
          ),
        );
    },

    async releaseFollowup(planId, wave) {
      await database
        .update(schema.linqGroupPlanFollowups)
        .set({ claimedAt: null })
        .where(
          and(
            eq(schema.linqGroupPlanFollowups.planId, planId),
            eq(schema.linqGroupPlanFollowups.wave, wave),
            isNull(schema.linqGroupPlanFollowups.sentAt),
          ),
        );
    },

    async listDueFollowups(now) {
      const plans = await database
        .select()
        .from(schema.linqGroupPlans)
        .where(isNull(schema.linqGroupPlans.closedAt));
      const due: { plan: GroupPlanRecord; timeZone: string; waitingNames: string[] }[] = [];
      for (const row of plans) {
        if (row.rsvpDeadlineAt && row.rsvpDeadlineAt.getTime() > now.getTime()) continue;
        const { tally } = await this.loadTally(row.id);
        if (tally.toGo === 0) continue;
        const sent = await database
          .select({ sentAt: schema.linqGroupPlanFollowups.sentAt })
          .from(schema.linqGroupPlanFollowups)
          .where(
            and(
              eq(schema.linqGroupPlanFollowups.planId, row.id),
              eq(schema.linqGroupPlanFollowups.wave, 1),
            ),
          )
          .limit(1);
        if (sent[0]?.sentAt) continue;
        due.push({
          plan: {
            id: row.id,
            chatId: row.chatId,
            familyId: row.familyId,
            title: row.title,
            startsAt: row.startsAt,
            location: row.location,
            rsvpDeadlineAt: row.rsvpDeadlineAt,
            expectedCount: row.expectedCount,
          },
          timeZone: (await this.householdTimeZone(row.familyId)) ?? 'America/Toronto',
          waitingNames: tally.waitingNames,
        });
      }
      return due;
    },

    async loadCalendarConsent(planId, familyId) {
      const [row] = await database
        .select()
        .from(schema.linqGroupPlanCalendarConsents)
        .where(
          and(
            eq(schema.linqGroupPlanCalendarConsents.planId, planId),
            eq(schema.linqGroupPlanCalendarConsents.familyId, familyId),
          ),
        )
        .limit(1);
      if (!row || row.familyId !== familyId) return null;
      return consentFromRow(row);
    },

    async claimCalendarAsk(input) {
      return database.transaction(async (tx) => {
        await holdPlan(tx as unknown as Database, input.planId);
        const [inserted] = await tx
          .insert(schema.linqGroupPlanCalendarConsents)
          .values({
            planId: input.planId,
            familyId: input.familyId,
            memberKey: input.memberKey,
            displayName: input.displayName,
            householdLabel: input.householdLabel,
            status: 'asked',
            askedAt: input.now,
            createdAt: input.now,
            updatedAt: input.now,
          })
          .onConflictDoNothing({
            target: [
              schema.linqGroupPlanCalendarConsents.planId,
              schema.linqGroupPlanCalendarConsents.familyId,
            ],
          })
          .returning();
        return inserted ? consentFromRow(inserted) : null;
      });
    },

    async reopenCalendarAsk(input) {
      if (!input.actorUserId) return null;
      const c = schema.linqGroupPlanCalendarConsents;
      const [channel] = await database
        .select({ memberKey: schema.parentChannels.phoneE164Hash })
        .from(schema.parentChannels)
        .where(
          and(
            eq(schema.parentChannels.userId, input.actorUserId),
            eq(schema.parentChannels.kind, 'sms'),
            isNull(schema.parentChannels.revokedAt),
          ),
        )
        .limit(1);
      if (!channel) return null;
      return database.transaction(async (tx) => {
        await holdPlan(tx as unknown as Database, input.planId);
        const [row] = await tx
          .update(c)
          .set({
            id: sql`gen_random_uuid()`,
            memberKey: channel.memberKey,
            displayName: input.displayName,
            status: 'asked',
            askProviderMessageId: null,
            askedAt: input.now,
            decidedAt: null,
            createdAt: input.now,
            updatedAt: input.now,
          })
          .where(and(eq(c.id, input.consentId), eq(c.status, 'declined')))
          .returning();
        return row ? consentFromRow(row) : null;
      });
    },

    async releaseCalendarAsk(consentId, actorUserId, reason) {
      return database.transaction(async (tx) => {
        const [deleted] = await tx
          .delete(schema.linqGroupPlanCalendarConsents)
          .where(
            and(
              eq(schema.linqGroupPlanCalendarConsents.id, consentId),
              eq(schema.linqGroupPlanCalendarConsents.status, 'asked'),
            ),
          )
          .returning();
        if (!deleted) return false;
        await tx.insert(schema.auditLog).values({
          familyId: deleted.familyId,
          actor: actorUserId ?? 'system',
          actionTaken: 'linq_group_plan_calendar_withdrawn',
          targetTable: 'linq_group_plan_calendar_consents',
          targetId: deleted.planId,
          // That they have no thread with Hale is about this one adult.
          audience: reason === 'no_thread' ? actorUserId : null,
          after: { familyId: deleted.familyId, reason },
        });
        return true;
      });
    },

    async listYesRsvps(planId) {
      const rows = await database
        .select({
          memberKey: schema.linqGroupPlanRsvps.memberKey,
          userId: schema.linqGroupPlanRsvps.userId,
          response: schema.linqGroupPlanRsvps.response,
        })
        .from(schema.linqGroupPlanRsvps)
        .where(eq(schema.linqGroupPlanRsvps.planId, planId));
      return rows
        .filter((row) => row.response === 'yes')
        .map((row) => ({ memberKey: row.memberKey, userId: row.userId }));
    },

    async findCalendarAskByMessage(providerMessageId) {
      const [row] = await database
        .select()
        .from(schema.linqGroupPlanCalendarConsents)
        .where(eq(schema.linqGroupPlanCalendarConsents.askProviderMessageId, providerMessageId))
        .limit(1);
      if (!row || row.status !== 'asked') return null;
      const [plan] = await database
        .select()
        .from(schema.linqGroupPlans)
        .where(eq(schema.linqGroupPlans.id, row.planId))
        .limit(1);
      if (!plan || plan.closedAt) return null;
      return {
        plan: {
          id: plan.id,
          chatId: plan.chatId,
          familyId: plan.familyId,
          title: plan.title,
          startsAt: plan.startsAt,
          location: plan.location,
          rsvpDeadlineAt: plan.rsvpDeadlineAt,
          expectedCount: plan.expectedCount,
        },
        consent: {
          id: row.id,
          planId: row.planId,
          familyId: row.familyId,
          memberKey: row.memberKey,
          displayName: row.displayName,
          householdLabel: row.householdLabel,
          status: 'asked',
          familyEventId: row.familyEventId,
          askProviderMessageId: row.askProviderMessageId,
        },
      };
    },

    async listOpenCalendarAsks(userId) {
      const memberships = await database
        .select({ familyId: schema.familyMembers.familyId, role: schema.familyMembers.role })
        .from(schema.familyMembers)
        .where(eq(schema.familyMembers.userId, userId));
      const families = memberships
        .filter((row) => row.role === 'primary_parent' || row.role === 'co_parent')
        .map((row) => row.familyId);
      if (families.length === 0) return [];
      const homes = postgresGroupPlanHouseholds(database);
      const mine = await database
        .select()
        .from(schema.linqGroupPlanCalendarConsents)
        .where(
          and(
            inArray(schema.linqGroupPlanCalendarConsents.status, ['asked', 'declined']),
            inArray(schema.linqGroupPlanCalendarConsents.familyId, families),
          ),
        );
      const out: { plan: GroupPlanRecord; consent: CalendarConsentRow }[] = [];
      for (const row of mine) {
        const [plan] = await database
          .select()
          .from(schema.linqGroupPlans)
          .where(eq(schema.linqGroupPlans.id, row.planId))
          .limit(1);
        if (!plan || plan.closedAt) continue;
        // The same rule the answer uses: this sender's seat in the chat must
        // resolve to this row's household, never just to some seat in the chat.
        const home = await homes.resolve({ chatId: plan.chatId, userId });
        if (home.status !== 'one' || home.familyId !== row.familyId) continue;
        out.push({
          plan: {
            id: plan.id,
            chatId: plan.chatId,
            familyId: plan.familyId,
            title: plan.title,
            startsAt: plan.startsAt,
            location: plan.location,
            rsvpDeadlineAt: plan.rsvpDeadlineAt,
            expectedCount: plan.expectedCount,
          },
          consent: {
            id: row.id,
            planId: row.planId,
            familyId: row.familyId,
            memberKey: row.memberKey,
            displayName: row.displayName,
            householdLabel: row.householdLabel,
            status: row.status === 'declined' ? 'declined' : 'asked',
            familyEventId: row.familyEventId,
            askProviderMessageId: row.askProviderMessageId,
          },
        });
      }
      return out;
    },

    async householdTimeZone(familyId) {
      return knownHouseholdTimezone(database, familyId);
    },

    async deleteCalendarConsent(planId, familyId, status) {
      const deleted = await database
        .delete(schema.linqGroupPlanCalendarConsents)
        .where(
          and(
            eq(schema.linqGroupPlanCalendarConsents.planId, planId),
            eq(schema.linqGroupPlanCalendarConsents.familyId, familyId),
            eq(schema.linqGroupPlanCalendarConsents.status, status),
          ),
        )
        .returning({ id: schema.linqGroupPlanCalendarConsents.id });
      return deleted.length > 0;
    },

    async noteCalendarRemoved(input) {
      await database.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: input.actorUserId ?? 'system',
        actionTaken: 'linq_group_plan_calendar_removed',
        targetTable: 'family_events',
        targetId: input.familyEventId,
        after: { familyId: input.familyId },
      });
    },

    async noteCalendarAsked(input) {
      const c = schema.linqGroupPlanCalendarConsents;
      await database.transaction(async (tx) => {
        const now = new Date();
        const [row] = await tx
          .update(c)
          .set({ askProviderMessageId: input.providerMessageId, askedAt: now, updatedAt: now })
          .where(and(eq(c.id, input.consentId), eq(c.status, 'asked')))
          .returning();
        if (!row) return;
        await tx.insert(schema.auditLog).values({
          familyId: row.familyId,
          actor: input.actorUserId ?? 'system',
          actionTaken: 'linq_group_plan_calendar_asked',
          targetTable: 'linq_group_plan_calendar_consents',
          targetId: row.planId,
          after: { familyId: row.familyId },
        });
      });
    },

    async copyStart({ familyEventId, familyId }) {
      return createFamilyEventsCopyStore(database).copyStart(familyEventId, familyId);
    },

    async markCalendarDeclined(input) {
      const c = schema.linqGroupPlanCalendarConsents;
      return database.transaction(async (tx) => {
        const [row] = await tx
          .update(c)
          .set({ status: 'declined', decidedAt: input.now, updatedAt: input.now })
          .where(and(eq(c.id, input.consentId), eq(c.status, 'asked')))
          .returning();
        if (!row) return false;
        await tx.insert(schema.auditLog).values({
          familyId: row.familyId,
          actor: input.actorUserId ?? 'system',
          actionTaken: 'linq_group_plan_calendar_declined',
          targetTable: 'linq_group_plan_calendar_consents',
          targetId: row.planId,
          after: { familyId: row.familyId },
        });
        return true;
      });
    },

    async commitCalendarWrite(input) {
      const c = schema.linqGroupPlanCalendarConsents;
      try {
        return await database.transaction(async (transaction) => {
          const tx = transaction as unknown as Database;
          // A lock waits here for this write and then moves its copy, or ran first and left
          // nothing to claim.
          const plan = await holdPlan(tx, input.planId);
          if (!plan?.startsAt) return { status: 'no_start' as const };
          const [claimed] = await tx
            .update(c)
            .set({ status: 'written', decidedAt: input.now, updatedAt: input.now })
            .where(
              and(eq(c.id, input.consentId), eq(c.planId, input.planId), eq(c.status, 'asked')),
            )
            .returning({ id: c.id });
          if (!claimed) return { status: 'withdrawn' as const };
          await lockHouseholdOffers(tx, input.familyId);
          const heldId = await householdOccasionId(tx, {
            familyId: input.familyId,
            title: plan.title,
            startsAt: plan.startsAt,
          });
          const familyEventId =
            heldId ??
            (
              await createFamilyEventsCopyStore(tx).upsertCopy(
                {
                  groupPlanId: plan.id,
                  chatId: input.chatId,
                  title: plan.title,
                  startsAt: plan.startsAt,
                  endsAt: null,
                  location: plan.location,
                  cancelled: false,
                },
                input.familyId,
              )
            ).familyEventId;
          await tx
            .update(c)
            .set({ familyEventId: heldId === null ? familyEventId : null })
            .where(eq(c.id, claimed.id));
          await tx.insert(schema.auditLog).values({
            familyId: input.familyId,
            actor: input.actorUserId ?? 'system',
            actionTaken: 'linq_group_plan_calendar_written',
            targetTable: 'family_events',
            targetId: familyEventId,
            after: { familyId: input.familyId },
          });
          return { status: 'written' as const, familyEventId };
        });
      } catch (err) {
        console.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'group plan calendar: write failed',
        );
        return { status: 'failed' };
      }
    },
  };
}

function consentFromRow(
  row: typeof schema.linqGroupPlanCalendarConsents.$inferSelect,
): CalendarConsentRow {
  return {
    id: row.id,
    planId: row.planId,
    familyId: row.familyId,
    memberKey: row.memberKey,
    displayName: row.displayName,
    householdLabel: row.householdLabel,
    status: row.status as CalendarConsentStatus,
    familyEventId: row.familyEventId,
    askProviderMessageId: row.askProviderMessageId,
  };
}

/**
 * A household's ask, OK and reopen take turns with a lock on the plan's row, which
 * {@link lockPlanStart} updates before it reads anything else. Holding the consent row is
 * not enough: an ask not yet written has none.
 */
async function holdPlan(tx: Database, planId: string) {
  const [plan] = await tx
    .select()
    .from(schema.linqGroupPlans)
    .where(eq(schema.linqGroupPlans.id, planId))
    .for('share');
  return plan ?? null;
}

/** What a lock did with the copy a household's row names. */
type CopyAfterLock =
  | 'moved'
  /** They took it off their calendar. It is not put back. */
  | 'gone'
  /** They left the group since they agreed, back in it or not: its words change nothing. */
  | 'left'
  /** An event of their own is already there. Neither it nor the copy is touched. */
  | 'week_holds_it'
  | 'failed';

async function moveCopyWithPlan(
  tx: Database,
  plan: { id: string; chatId: string; title: string; startsAt: Date },
  copy: { familyId: string; familyEventId: string; askedAt: Date | null },
): Promise<CopyAfterLock> {
  const { familyId, familyEventId, askedAt } = copy;
  await lockHouseholdOffers(tx, familyId);
  const copies = createFamilyEventsCopyStore(tx);
  const was = await copies.copyStart(familyEventId, familyId);
  if (!was) return 'gone';
  if (!askedAt || !(await householdInChat(tx, { chatId: plan.chatId, familyId, since: askedAt }))) {
    return 'left';
  }
  if (was.getTime() === plan.startsAt.getTime()) return 'moved';
  const heldId = await householdOccasionId(tx, { ...plan, familyId });
  if (heldId !== null && heldId !== familyEventId) return 'week_holds_it';
  if (!(await copies.moveCopy(familyEventId, plan.startsAt))) return 'gone';
  await tx.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'linq_group_plan_calendar_moved',
    targetTable: 'family_events',
    targetId: familyEventId,
    after: { familyId, startsAt: plan.startsAt.toISOString() },
  });
  return 'moved';
}

/**
 * A group locked a new start. In one transaction: close the time poll (so a retry of
 * the same webhook finds nothing to lock), move the plan, and give every consent row of
 * the plan a new id, which is the one Linq key its next line goes out under and is what
 * an OK still being read no longer matches. An open ask becomes an ask Linq has not taken;
 * so does a yes Hale has no copy for. A copy Hale wrote moves here or never, and its row
 * goes on naming it: what is owed after ({@link listOwedCalendars}) is only the word about
 * it, to the parent when the copy is at the plan's start and to #ops when it is not. One
 * household's failed move undoes that household's and no other. The rows are found through
 * the plan, never its RSVP rows. False when the poll was already closed: another delivery
 * of this lock did the work.
 */
export async function lockPlanStart(
  database: Database,
  input: { planId: string; pollId: string; startsAt: Date; now: Date },
): Promise<boolean> {
  const c = schema.linqGroupPlanCalendarConsents;
  const round = { id: sql`gen_random_uuid()`, createdAt: input.now, updatedAt: input.now };
  return database.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    const [closed] = await tx
      .update(schema.linqGroupExperience)
      .set({ closedAt: input.now, updatedAt: input.now })
      .where(
        and(
          eq(schema.linqGroupExperience.id, input.pollId),
          isNull(schema.linqGroupExperience.closedAt),
        ),
      )
      .returning({ id: schema.linqGroupExperience.id });
    if (!closed) return false;
    const [plan] = await tx
      .update(schema.linqGroupPlans)
      .set({ startsAt: input.startsAt })
      .where(
        and(
          eq(schema.linqGroupPlans.id, input.planId),
          or(
            isNull(schema.linqGroupPlans.startsAt),
            ne(schema.linqGroupPlans.startsAt, input.startsAt),
          ),
        ),
      )
      .returning({
        id: schema.linqGroupPlans.id,
        chatId: schema.linqGroupPlans.chatId,
        title: schema.linqGroupPlans.title,
      });
    if (!plan) return true;
    const asked = await tx
      .update(c)
      .set({ ...round, status: 'asked', askProviderMessageId: null, decidedAt: null })
      .where(
        and(
          eq(c.planId, input.planId),
          or(eq(c.status, 'asked'), and(eq(c.status, 'written'), isNull(c.familyEventId))),
        ),
      )
      .returning({ familyId: c.familyId });
    if (asked.length > 0) {
      await tx.insert(schema.auditLog).values(
        asked.map((row) => ({
          familyId: row.familyId,
          actor: 'system',
          actionTaken: 'linq_group_plan_calendar_withdrawn',
          targetTable: 'linq_group_plan_calendar_consents',
          targetId: input.planId,
          after: { familyId: row.familyId, reason: 'plan_changed' as const },
        })),
      );
    }
    // In one order for every lock, so two that share households never wait on each other.
    const written = await tx
      .select({
        id: c.id,
        familyId: c.familyId,
        familyEventId: c.familyEventId,
        askedAt: c.askedAt,
      })
      .from(c)
      .where(and(eq(c.planId, input.planId), eq(c.status, 'written')))
      .orderBy(asc(c.familyId));
    for (const { id, familyId, familyEventId, askedAt } of written) {
      if (!familyEventId) continue;
      const copy = await tx
        .transaction((savepoint) =>
          moveCopyWithPlan(
            savepoint as unknown as Database,
            { ...plan, startsAt: input.startsAt },
            { familyId, familyEventId, askedAt },
          ),
        )
        .catch((err: unknown): CopyAfterLock => {
          console.error(
            { err: err instanceof Error ? err.name : 'unknown' },
            'group plan calendar: move failed',
          );
          return 'failed';
        });
      if (copy !== 'moved') {
        console.warn(
          { outcome: 'group_plan_calendar_not_moved', reason: copy, planId: input.planId },
          "group plan calendar: one household's copy stays where it was",
        );
      }
      await tx
        .update(c)
        .set({ ...round, decidedAt: null })
        .where(eq(c.id, id));
    }
    return true;
  });
}

export interface OwedCalendar {
  consent: CalendarConsentRow;
  /** When the debt began: the first ask's claim, or the lock. */
  since: Date;
  plan: GroupPlanRecord & { closedAt: Date | null };
}

const owedCalendar = () =>
  or(
    and(
      eq(schema.linqGroupPlanCalendarConsents.status, 'asked'),
      isNull(schema.linqGroupPlanCalendarConsents.askProviderMessageId),
    ),
    and(
      eq(schema.linqGroupPlanCalendarConsents.status, 'written'),
      isNull(schema.linqGroupPlanCalendarConsents.decidedAt),
    ),
  );

/** Every household a 1:1 line is owed to: an ask Linq has not taken, or a move to tell. */
export async function listOwedCalendars(
  database: Database,
  scope: { planId: string } | { since: Date },
): Promise<OwedCalendar[]> {
  const c = schema.linqGroupPlanCalendarConsents;
  const rows = await database
    .select({ consent: c, plan: schema.linqGroupPlans })
    .from(c)
    .innerJoin(schema.linqGroupPlans, eq(schema.linqGroupPlans.id, c.planId))
    .where(
      and(
        owedCalendar(),
        'planId' in scope ? eq(c.planId, scope.planId) : lte(c.createdAt, scope.since),
      ),
    )
    .orderBy(asc(c.createdAt));
  return rows.map(({ consent, plan }) => ({
    consent: consentFromRow(consent),
    since: consent.createdAt,
    plan: {
      id: plan.id,
      chatId: plan.chatId,
      familyId: plan.familyId,
      title: plan.title,
      startsAt: plan.startsAt,
      location: plan.location,
      rsvpDeadlineAt: plan.rsvpDeadlineAt,
      expectedCount: plan.expectedCount,
      closedAt: plan.closedAt,
    },
  }));
}

export async function calendarStillOwed(database: Database, consentId: string): Promise<boolean> {
  const [row] = await database
    .select({ id: schema.linqGroupPlanCalendarConsents.id })
    .from(schema.linqGroupPlanCalendarConsents)
    .where(and(eq(schema.linqGroupPlanCalendarConsents.id, consentId), owedCalendar()))
    .limit(1);
  return row !== undefined;
}

/** The written copy's lock is over: the parent was told, or nobody is left to tell. */
export async function settleWrittenCalendar(
  database: Database,
  consentId: string,
  now: Date,
): Promise<void> {
  const c = schema.linqGroupPlanCalendarConsents;
  await database
    .update(c)
    .set({ decidedAt: now, updatedAt: now })
    .where(and(eq(c.id, consentId), eq(c.status, 'written')));
}

/**
 * Who this household's line is for: the parent this row belongs to, through a retry and a
 * lock. Whether they may still hear it is read when the line leaves.
 */
export async function calendarRecipient(
  database: Database,
  row: CalendarConsentRow,
): Promise<string | null> {
  const [channel] = await database
    .select({ userId: schema.parentChannels.userId })
    .from(schema.parentChannels)
    .where(
      and(
        eq(schema.parentChannels.phoneE164Hash, row.memberKey),
        isNull(schema.parentChannels.revokedAt),
      ),
    )
    .limit(1);
  return channel?.userId ?? null;
}

export { memberKeyFromHandle, memberKeyFromName };
