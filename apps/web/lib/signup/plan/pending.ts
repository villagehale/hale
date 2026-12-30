import { type Database, type SignupPlanPendingNotice, schema } from '@hale/db';
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { markOffer } from '../store';
import { writePlanAudit } from './store';

/**
 * VIL-874. The status change and the owed notice commit together. A kill after this
 * returns leaves a row the next sweep can tell from, and no window where the plan is
 * finished and the notice exists only in memory.
 */
export async function commitPlanEnding(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    from: 'submitting';
    status: 'completed' | 'handed_back';
    now: Date;
    pending: SignupPlanPendingNotice;
  },
): Promise<boolean> {
  return database.transaction(async (tx) => {
    const marked = await markOffer(tx as unknown as Database, {
      offerId: input.offerId,
      familyId: input.familyId,
      from: input.from,
      status: input.status,
      now: input.now,
    });
    if (!marked) return false;
    await tx
      .update(schema.authorizedSignupOffers)
      .set({ planPendingNotice: input.pending })
      .where(
        and(
          eq(schema.authorizedSignupOffers.id, input.offerId),
          eq(schema.authorizedSignupOffers.familyId, input.familyId),
        ),
      );
    return true;
  });
}

export async function replacePlanPendingNotice(
  database: Database,
  input: { offerId: string; familyId: string; pending: SignupPlanPendingNotice },
): Promise<void> {
  await database
    .update(schema.authorizedSignupOffers)
    .set({ planPendingNotice: input.pending })
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, input.offerId),
        eq(schema.authorizedSignupOffers.familyId, input.familyId),
      ),
    );
}

export async function clearPlanPendingNotice(
  database: Database,
  input: { offerId: string; familyId: string },
): Promise<void> {
  await database
    .update(schema.authorizedSignupOffers)
    .set({ planPendingNotice: null })
    .where(
      and(
        eq(schema.authorizedSignupOffers.id, input.offerId),
        eq(schema.authorizedSignupOffers.familyId, input.familyId),
      ),
    );
}

export interface UnnoticedPlan {
  offerId: string;
  familyId: string;
  parentUserId: string;
  /** Null when the stored notice is not a notice. The caller pages and clears it. */
  pending: SignupPlanPendingNotice | null;
}

function readPending(value: unknown): SignupPlanPendingNotice | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Partial<SignupPlanPendingNotice>;
  if (row.charged !== 'nothing' && row.charged !== 'unknown' && row.charged !== 'charged') {
    return null;
  }
  if (typeof row.outcome !== 'string' || typeof row.detail !== 'string') return null;
  if (
    row.alreadyTold !== null &&
    row.alreadyTold !== 'sent' &&
    row.alreadyTold !== 'failed' &&
    row.alreadyTold !== 'withheld'
  ) {
    return null;
  }
  return {
    outcome: row.outcome,
    detail: row.detail,
    charged: row.charged,
    confirmed: row.confirmed === true,
    choiceIndex: typeof row.choiceIndex === 'number' ? row.choiceIndex : null,
    cartTotalCents: typeof row.cartTotalCents === 'number' ? row.cartTotalCents : null,
    amountChargedCents: typeof row.amountChargedCents === 'number' ? row.amountChargedCents : null,
    holdExpiresAt: typeof row.holdExpiresAt === 'string' ? row.holdExpiresAt : null,
    receiptOwed: row.receiptOwed === true,
    alreadyTold: row.alreadyTold ?? null,
    runId: typeof row.runId === 'string' && row.runId.trim() ? row.runId.trim() : null,
  };
}

/**
 * Plans whose ending was stored and whose finish was not. One at a time, under a row
 * lock, so two sweeps cannot each tell the parent. The caller sends (or names that it
 * will not) and this writes `plan_finished` and clears the stored notice.
 */
export async function claimUnnoticedPlan(database: Database): Promise<UnnoticedPlan | null> {
  return database.transaction(async (tx) => {
    const offers = schema.authorizedSignupOffers;
    const [row] = await tx
      .select({
        id: offers.id,
        familyId: offers.familyId,
        parentUserId: offers.parentUserId,
        pending: offers.planPendingNotice,
      })
      .from(offers)
      .where(
        and(
          inArray(offers.status, ['completed', 'handed_back']),
          isNotNull(offers.planPendingNotice),
          sql`not exists (
            select 1 from audit_log a
            where a.target_id = ${offers.id}::text
              and a.action_taken = 'authorized_signup_step'
              and a.after->>'step' = 'plan_finished'
          )`,
        ),
      )
      .orderBy(asc(offers.updatedAt))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!row) return null;
    const pending = readPending(row.pending);
    return {
      offerId: row.id,
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      pending,
    };
  });
}

export async function finishStoredNotice(
  database: Database,
  input: {
    offer: UnnoticedPlan & { pending: SignupPlanPendingNotice };
    notice: 'sent' | 'failed' | 'withheld';
    host: string | null;
  },
): Promise<void> {
  await writePlanAudit(database, {
    familyId: input.offer.familyId,
    actor: input.offer.parentUserId,
    offerId: input.offer.offerId,
    after: {
      step: 'plan_finished',
      outcome: input.offer.pending.outcome,
      detail: input.offer.pending.detail,
      charged: input.offer.pending.charged,
      confirmed: input.offer.pending.confirmed,
      notice: input.notice,
      host: input.host,
      resumed: true,
    },
  });
  await clearPlanPendingNotice(database, {
    offerId: input.offer.offerId,
    familyId: input.offer.familyId,
  });
}
