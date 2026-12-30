import { type BillingNotice, schema } from '@hale/db';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { familySaleGrantOpen } from '~/lib/billing/family-sale';
import { PARENT_ROLES } from '~/lib/channel/role-scope';
import { billingPlanName, losesPlan, planBeforeChange } from './facts';
import { mergeNoticeFacts } from './merge';
import { boundPlanChangePayer } from './payer';
import { type NoticeTx, writeNoticeAudit, writeNoticeDrop } from './store';

/** The payer had their text, or only their own thread or settings kept it from them. */
const PAYER_SETTLED = [
  'no_thread',
  'no_consent',
  'category_off',
  'send_retries_exhausted',
  'send_unconfirmed',
] as const;

export function settlesPayer(dropReason: string): boolean {
  return (PAYER_SETTLED as readonly string[]).includes(dropReason);
}

/**
 * VIL-729 · the other parent's row, written in the transaction that ends the payer's, so it
 * exists at most once per payer row and never before the payer was resolved. Code decides
 * it, from the plan before and after: a refund with the plan kept owes nobody else a text.
 * The row holds only the plan they had, so nothing of the payment can reach its facts. The
 * caller holds the family lock.
 */
export async function oweOtherParent(
  tx: NoticeTx,
  notice: BillingNotice,
  payerUserId: string,
  now: Date,
): Promise<void> {
  if (notice.lane !== 'plan_change') return;
  // The rule before this one wrote payers nothing binds, and a crash can leave one to settle.
  if ((await boundPlanChangePayer(tx, notice)) !== payerUserId) return;
  const [family] = await tx
    .select({ planTier: schema.families.planTier })
    .from(schema.families)
    .where(eq(schema.families.id, notice.familyId))
    .limit(1);
  const familySale = familySaleGrantOpen(now);
  const plan = family ? billingPlanName(family.planTier, familySale) : null;
  const lostPlan = await planBeforeChange(tx, notice, familySale);
  if (plan === null || lostPlan === null || lostPlan === 'Free') return;
  if (!losesPlan(lostPlan, plan)) return;

  const seats = await tx
    .select({ userId: schema.familyMembers.userId })
    .from(schema.familyMembers)
    .where(
      and(
        eq(schema.familyMembers.familyId, notice.familyId),
        ne(schema.familyMembers.userId, payerUserId),
        inArray(schema.familyMembers.role, [...PARENT_ROLES]),
      ),
    );
  const [other, ...more] = seats;
  if (!other) return;
  // Every door refuses a second co-parent seat, so this is a state Hale cannot read.
  if (more.length > 0) {
    console.error({ notice: notice.id }, 'billing notice: more than one other parent, none told');
    await writeNoticeAudit.dropped(
      tx,
      { ...notice, lane: 'other_parent', parentUserId: payerUserId },
      { reason: 'other_parent_unresolved', attempts: 0 },
    );
    return;
  }

  const facts = { eventIds: [], lostPlan };
  const [open] = await tx
    .select()
    .from(schema.billingNotices)
    .where(
      and(
        eq(schema.billingNotices.familyId, notice.familyId),
        eq(schema.billingNotices.lane, 'other_parent'),
        eq(schema.billingNotices.status, 'open'),
      ),
    )
    .limit(1);
  if (open && open.parentUserId === other.userId) {
    await tx
      .update(schema.billingNotices)
      .set({
        facts: mergeNoticeFacts(open.facts, facts),
        lastEventAt: notice.lastEventAt > open.lastEventAt ? notice.lastEventAt : open.lastEventAt,
        updatedAt: now,
      })
      .where(eq(schema.billingNotices.id, open.id));
    return;
  }
  if (open) {
    await writeNoticeDrop(tx, open, open, {
      reason: 'replaced',
      attempts: open.attempts,
      now,
      boundPayerOnly: true,
    });
  }
  await tx.insert(schema.billingNotices).values({
    familyId: notice.familyId,
    lane: 'other_parent',
    parentUserId: other.userId,
    facts,
    lastEventAt: notice.lastEventAt,
    nextTryAt: now,
    createdAt: now,
    updatedAt: now,
  });
}
