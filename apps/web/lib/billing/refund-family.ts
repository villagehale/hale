import { type Database, schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import { ENDED_SUBSCRIPTION } from '~/lib/webhooks/stripe-billing';
import {
  STRIPE_LOOKUP_TIMEOUT_MS,
  StripeLookupError,
  isNotFound,
  pinnedGet,
  pinnedHeaders,
  stripeErrorCode,
  stripePlanReaderFromEnv,
} from './stripe-charge-context';

/**
 * Ops path: full refund of a family's latest paid Stripe charge, then cancel
 * the subscription it paid for. Omitting `amount` on Stripe's Refunds API is a full refund
 * of that charge — no pro-rating, no time window. No parent-visible copy.
 * Dry-run unless apply is true. Named outcomes, never a silent no-op (rule #11).
 *
 * Safe to run again after any outcome. It only ever refunds the family's latest paid
 * charge, so a run that finds that charge refunded never moves on to an older one, and a
 * run that finds an earlier refund's subscription still live only ends that subscription.
 */

export type RefundFamilyResult =
  | { status: 'refunded'; familyId: string; refundId: string; subscriptionId: string }
  /** The money went back and the refund is on record. Only the cancel is owed. */
  | {
      status: 'refunded_cancel_failed';
      familyId: string;
      refundId: string;
      chargeId: string;
      subscriptionId: string;
    }
  | { status: 'refunded_no_subscription'; familyId: string; refundId: string; chargeId: string }
  /** No money moved: an earlier refund's subscription was still live, and it is ended now. */
  | { status: 'cancelled'; familyId: string; refundId: string | null; subscriptionId: string }
  | {
      status: 'cancel_failed';
      familyId: string;
      refundId: string | null;
      subscriptionId: string;
    }
  | { status: 'already_refunded'; familyId: string; chargeId: string }
  | {
      status: 'dry_run';
      would: 'refund' | 'cancel_only';
      familyId: string;
      chargeId: string;
      subscriptionId: string;
    }
  | {
      status: 'skipped';
      reason:
        | 'not_configured'
        | 'no_family'
        | 'no_customer'
        | 'no_payment'
        | 'subscription_already_refunded';
    }
  | {
      status: 'failed';
      reason: 'stripe_error' | 'refund_refused' | 'refund_unconfirmed' | 'refund_unrecorded';
    };

export interface PaidCharge {
  chargeId: string;
  created: number;
  refunded: boolean;
}

export interface StripeRefundApi {
  /** The newest paid charge, refunded or not. */
  latestPaidCharge(customerId: string): Promise<PaidCharge | null>;
  /** Through the payment intent and its invoice: `charge.invoice` is null on live charges. */
  subscriptionForCharge(chargeId: string): Promise<string | null>;
  subscriptionLive(subscriptionId: string): Promise<boolean>;
  refundCharge(chargeId: string, familyId: string): Promise<{ refundId: string; status: string }>;
  /** False only when Stripe says the refund failed or was cancelled, so the money never left. */
  refundStands(refundId: string): Promise<boolean>;
  /** A standing refund this script made on the charge, found in Stripe rather than our rows. */
  ownRefund(chargeId: string, familyId: string): Promise<string | null>;
  cancelSubscription(subscriptionId: string): Promise<void>;
}

const REFUND_NOT_MADE: ReadonlySet<string> = new Set(['failed', 'canceled']);

interface RecordedRefund {
  refundId: string;
  chargeId: string;
  subscriptionId: string | null;
}

export async function refundFamilyLatestPayment(input: {
  familyId: string;
  apply: boolean;
  database: Database;
  stripe: StripeRefundApi | null;
  actor?: string;
}): Promise<RefundFamilyResult> {
  const { familyId, apply, database, stripe, actor = 'ops' } = input;
  if (!stripe) {
    console.info('billing refund: skipped', { reason: 'not_configured' });
    return { status: 'skipped', reason: 'not_configured' };
  }

  const rows = await database
    .select({
      id: schema.families.id,
      stripeCustomerId: schema.families.stripeCustomerId,
      stripeSubscriptionId: schema.families.stripeSubscriptionId,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  const family = rows[0];
  if (!family) {
    return { status: 'skipped', reason: 'no_family' };
  }

  const row = { familyId, actor, targetTable: 'families', targetId: familyId };
  const recordRefund = (after: {
    refundId: string;
    chargeId: string;
    subscriptionId: string | null;
    stripeCustomerId: string;
  }) => database.insert(schema.auditLog).values({ ...row, actionTaken: 'billing_refunded', after });
  const recordEnded = (after: {
    subscriptionId: string;
    refundId: string | null;
    chargeId: string;
  }) =>
    database
      .insert(schema.auditLog)
      .values({ ...row, actionTaken: 'billing_subscription_ended', after });

  /** Ends the subscription of a refund already made, and records it. No money moves. */
  const finishCancel = async (
    refundId: string | null,
    chargeId: string,
    subscriptionId: string,
  ): Promise<RefundFamilyResult> => {
    if (!apply) {
      return { status: 'dry_run', would: 'cancel_only', familyId, chargeId, subscriptionId };
    }
    if (!(await cancelled(stripe, subscriptionId))) {
      return { status: 'cancel_failed', familyId, refundId, subscriptionId };
    }
    await recordEnded({ subscriptionId, refundId, chargeId });
    return { status: 'cancelled', familyId, refundId, subscriptionId };
  };

  let target: { charge: PaidCharge; customerId: string; subscriptionId: string | null };
  try {
    const standing: RecordedRefund[] = [];
    for (const refund of await recordedRefunds(database, familyId)) {
      if (await stripe.refundStands(refund.refundId)) standing.push(refund);
    }
    for (const refund of standing) {
      if (refund.subscriptionId && (await stripe.subscriptionLive(refund.subscriptionId))) {
        return await finishCancel(refund.refundId, refund.chargeId, refund.subscriptionId);
      }
    }

    const customerIds = await customersOf(database, familyId, family.stripeCustomerId);
    if (customerIds.length === 0) {
      return { status: 'skipped', reason: 'no_customer' };
    }
    const latest = await newestCharge(stripe, customerIds);
    if (!latest) {
      return { status: 'skipped', reason: 'no_payment' };
    }
    const { charge, customerId } = latest;
    const paidSubscription = await stripe.subscriptionForCharge(charge.chargeId);
    const recorded = standing.find((refund) => refund.chargeId === charge.chargeId);
    if (charge.refunded || recorded) {
      // The refund went through and its row did not: a lost answer, or a lost write.
      const unrecorded = recorded ? null : await stripe.ownRefund(charge.chargeId, familyId);
      const subscriptionId = paidSubscription ?? (unrecorded ? family.stripeSubscriptionId : null);
      if (unrecorded && apply) {
        await recordRefund({
          refundId: unrecorded,
          chargeId: charge.chargeId,
          subscriptionId,
          stripeCustomerId: customerId,
        });
      }
      if (subscriptionId && (await stripe.subscriptionLive(subscriptionId))) {
        const refundId = recorded?.refundId ?? unrecorded;
        return await finishCancel(refundId, charge.chargeId, subscriptionId);
      }
      return { status: 'already_refunded', familyId, chargeId: charge.chargeId };
    }
    const subscriptionId = paidSubscription ?? family.stripeSubscriptionId;
    // Stripe renewed a subscription this script had already refunded. A person decides.
    if (subscriptionId && standing.some((refund) => refund.subscriptionId === subscriptionId)) {
      return { status: 'skipped', reason: 'subscription_already_refunded' };
    }
    target = { charge, customerId, subscriptionId };
  } catch (err) {
    if (!(err instanceof StripeLookupError)) throw err;
    console.warn('billing refund: stripe_error', { familyId });
    return { status: 'failed', reason: 'stripe_error' };
  }

  const { charge, customerId, subscriptionId } = target;
  const { chargeId } = charge;
  if (!apply) {
    return {
      status: 'dry_run',
      would: 'refund',
      familyId,
      chargeId,
      subscriptionId: subscriptionId ?? '',
    };
  }

  let refund: { refundId: string; status: string };
  try {
    refund = await stripe.refundCharge(chargeId, familyId);
  } catch (err) {
    if (!(err instanceof StripeLookupError)) throw err;
    const reason = err.kind === 'transient' ? 'refund_unconfirmed' : 'refund_refused';
    console.warn('billing refund: refund not confirmed', { familyId, reason });
    return { status: 'failed', reason };
  }
  const { refundId } = refund;
  if (REFUND_NOT_MADE.has(refund.status)) {
    return { status: 'failed', reason: 'refund_refused' };
  }
  try {
    await recordRefund({
      refundId,
      chargeId,
      subscriptionId,
      stripeCustomerId: customerId,
    });
  } catch (err) {
    console.error('billing refund: refund made, row not written', {
      familyId,
      err: err instanceof Error ? err.name : 'unknown',
    });
    return { status: 'failed', reason: 'refund_unrecorded' };
  }
  if (!subscriptionId) {
    return { status: 'refunded_no_subscription', familyId, refundId, chargeId };
  }
  if (!(await cancelled(stripe, subscriptionId))) {
    return { status: 'refunded_cancel_failed', familyId, refundId, chargeId, subscriptionId };
  }
  await recordEnded({ subscriptionId, refundId, chargeId });
  return { status: 'refunded', familyId, refundId, subscriptionId };
}

async function cancelled(stripe: StripeRefundApi, subscriptionId: string): Promise<boolean> {
  try {
    await stripe.cancelSubscription(subscriptionId);
    return true;
  } catch (err) {
    if (!(err instanceof StripeLookupError)) throw err;
    console.warn('billing refund: cancel failed', { subscriptionId });
    return false;
  }
}

/** This script's own rows. The webhook's carry no charge id. */
async function recordedRefunds(database: Database, familyId: string): Promise<RecordedRefund[]> {
  return database
    .select({
      refundId: sql<string>`${schema.auditLog.after}->>'refundId'`,
      chargeId: sql<string>`${schema.auditLog.after}->>'chargeId'`,
      subscriptionId: sql<string | null>`${schema.auditLog.after}->>'subscriptionId'`,
    })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, 'billing_refunded'),
        sql`${schema.auditLog.after}->>'refundId' is not null`,
        sql`${schema.auditLog.after}->>'chargeId' is not null`,
      ),
    );
}

/** A direct checkout's customer may be nowhere but its own row: the bind's copy is best-effort. */
async function customersOf(
  database: Database,
  familyId: string,
  stored: string | null,
): Promise<string[]> {
  const purchases = await database
    .select({ customerId: schema.pricingCheckoutPayments.stripeCustomerId })
    .from(schema.pricingCheckoutPayments)
    .where(eq(schema.pricingCheckoutPayments.boundFamilyId, familyId));
  return [...new Set([stored, ...purchases.map((row) => row.customerId)])].filter(
    (id): id is string => id !== null && id.length > 0,
  );
}

async function newestCharge(
  stripe: StripeRefundApi,
  customerIds: readonly string[],
): Promise<{ charge: PaidCharge; customerId: string } | null> {
  let newest: { charge: PaidCharge; customerId: string } | null = null;
  for (const customerId of customerIds) {
    const charge = await stripe.latestPaidCharge(customerId);
    if (charge && (!newest || charge.created > newest.charge.created)) {
      newest = { charge, customerId };
    }
  }
  return newest;
}

/** What the operator does next. Printed by scripts/stripe-refund-family.ts. */
export function refundNextStep(result: RefundFamilyResult): string {
  switch (result.status) {
    case 'refunded':
      return 'Done. The refund was made and the subscription was cancelled.';
    case 'refunded_cancel_failed':
      return 'The refund was made and recorded. The cancel failed, so the subscription can still renew. Run this command again: it will retry only the cancel and refund nothing.';
    case 'refunded_no_subscription':
      return 'The refund was made and recorded. Stripe names no subscription for this charge, so nothing was cancelled. Check the customer in Stripe.';
    case 'cancelled':
      return 'Done. An earlier refund had left this subscription live. It is cancelled now, and nothing was refunded by this run.';
    case 'cancel_failed':
      return 'Nothing was refunded by this run. The cancel failed again, so the subscription can still renew. Run this command again, or cancel it in Stripe.';
    case 'already_refunded':
      return 'Nothing to do. The latest payment is already refunded and no live subscription is tied to it. An older payment is never refunded here: use Stripe if one is owed.';
    case 'dry_run':
      return result.would === 'refund'
        ? 'Dry run. With --apply this refunds the charge in full and cancels the subscription.'
        : 'Dry run. The charge is already refunded. With --apply this only cancels the subscription.';
    case 'skipped':
      return result.reason === 'subscription_already_refunded'
        ? 'Nothing was done. This subscription was already refunded once and a later charge was paid on it. Check the charges in Stripe and refund there if one is owed.'
        : 'Nothing was done.';
    case 'failed':
      return {
        stripe_error: 'Nothing was done. Stripe could not be read. Run this command again.',
        refund_refused:
          'No refund was made by this run: Stripe refused it. Check the charge in Stripe before you run this again.',
        refund_unconfirmed:
          'Stripe did not answer, so the refund may or may not have been made. Run this command again: it reads the charge first and never refunds it twice.',
        refund_unrecorded:
          'The refund was made, its audit row was not written, and nothing was cancelled. Run this command again: it will write the row and cancel, and refund nothing.',
      }[result.reason];
  }
}

export function stripeRefundApiFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): StripeRefundApi | null {
  const secret = env.STRIPE_SECRET_KEY?.trim();
  const reader = stripePlanReaderFromEnv(env, fetchImpl);
  if (!secret || !reader) return null;
  const get = (path: string) => pinnedGet(secret, path, fetchImpl);
  const list = async (path: string): Promise<Array<Record<string, unknown>>> => {
    const { data } = await get(path);
    if (!Array.isArray(data)) throw new StripeLookupError('refused', null);
    return data as Array<Record<string, unknown>>;
  };
  return {
    async latestPaidCharge(customerId) {
      const query = new URLSearchParams({ customer: customerId, limit: '100' });
      const charge = (await list(`/v1/charges?${query}`)).find((row) => row.paid === true);
      if (!charge) return null;
      if (typeof charge.id !== 'string' || typeof charge.created !== 'number') {
        throw new StripeLookupError('refused', null);
      }
      return { chargeId: charge.id, created: charge.created, refunded: charge.refunded === true };
    },
    async subscriptionForCharge(chargeId) {
      return (await reader.refundedCharge(chargeId)).subscriptionId;
    },
    async subscriptionLive(subscriptionId) {
      try {
        const { status } = await get(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
        if (typeof status !== 'string') throw new StripeLookupError('refused', null);
        return !ENDED_SUBSCRIPTION.has(status);
      } catch (err) {
        if (isNotFound(err)) return false;
        throw err;
      }
    },
    async refundCharge(chargeId, familyId) {
      // Full refund of this charge: Stripe refunds the whole amount when
      // `amount` is omitted. Do not add a window or a partial amount here.
      let res: Response;
      try {
        res = await fetchImpl('https://api.stripe.com/v1/refunds', {
          method: 'POST',
          headers: {
            ...pinnedHeaders(secret),
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            charge: chargeId,
            'metadata[familyId]': familyId,
          }).toString(),
          signal: AbortSignal.timeout(STRIPE_LOOKUP_TIMEOUT_MS),
        });
      } catch {
        throw new StripeLookupError('transient', null);
      }
      if (!res.ok) {
        const transient = res.status === 429 || res.status >= 500;
        throw new StripeLookupError(
          transient ? 'transient' : 'refused',
          res.status,
          transient ? null : await stripeErrorCode(res),
        );
      }
      const json = (await res.json().catch(() => ({}))) as { id?: unknown; status?: unknown };
      // Accepted, but the answer is unreadable: the next run reads the charge.
      if (typeof json.id !== 'string' || typeof json.status !== 'string') {
        throw new StripeLookupError('transient', res.status);
      }
      return { refundId: json.id, status: json.status };
    },
    async refundStands(refundId) {
      const { status } = await get(`/v1/refunds/${encodeURIComponent(refundId)}`);
      return typeof status !== 'string' || !REFUND_NOT_MADE.has(status);
    },
    async ownRefund(chargeId, familyId) {
      const query = new URLSearchParams({ charge: chargeId, limit: '100' });
      const own = (await list(`/v1/refunds?${query}`)).find(
        (row) =>
          (row.metadata as { familyId?: unknown } | null | undefined)?.familyId === familyId &&
          !REFUND_NOT_MADE.has(String(row.status)),
      );
      return typeof own?.id === 'string' ? own.id : null;
    },
    cancelSubscription: (subscriptionId) => reader.cancelSubscription(subscriptionId),
  };
}
