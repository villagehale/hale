import { type Database, schema } from '@hale/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { ENDED_SUBSCRIPTION } from '~/lib/webhooks/stripe-billing';
import { pricingPurchaseFor } from './pricing-checkout';
import {
  STRIPE_LOOKUP_TIMEOUT_MS,
  StripeLookupError,
  familyFromMetadata,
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
 * Every refund is named on record (`billing_refund_started`) before Stripe is asked for it.
 * A run first finishes what an earlier run left open: it writes the missing row, ends the
 * subscription, and refunds nothing, whatever was paid since. Only with nothing open does
 * it refund, and only the latest paid charge, never an older one.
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
  | {
      status: 'cancelled';
      familyId: string;
      refundId: string | null;
      subscriptionId: string;
      /** Paid on that subscription after the refund, and not refunded. A person decides. */
      unrefundedChargeId: string | null;
    }
  | {
      status: 'cancel_failed';
      familyId: string;
      refundId: string | null;
      subscriptionId: string;
    }
  | {
      status: 'already_refunded';
      familyId: string;
      chargeId: string;
      unrefundedChargeId: string | null;
    }
  | {
      status: 'dry_run';
      would: 'refund' | 'cancel_only';
      familyId: string;
      chargeId: string;
      subscriptionId: string;
    }
  /** The payment or the subscription to cancel is another family's. Nothing is moved. */
  | { status: 'other_family'; familyId: string; chargeId: string; subscriptionId: string | null }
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
    }
  /** A read that will be refused again: a missing key scope, or the wrong account or mode. */
  | { status: 'failed'; reason: 'stripe_refused'; statusCode: number | null }
  | { status: 'failed'; reason: 'refund_unknown'; refundId: string };

export interface PaidCharge {
  chargeId: string;
  created: number;
  refunded: boolean;
}

export interface StripeRefundApi {
  /** The newest paid charge, refunded or not. */
  latestPaidCharge(customerId: string): Promise<PaidCharge | null>;
  /** Through the payment intent and its invoice: `charge.invoice` is null on live charges. */
  chargeLink(chargeId: string): Promise<{ subscriptionId: string | null; familyId: string | null }>;
  subscription(subscriptionId: string): Promise<{ live: boolean; familyId: string | null }>;
  refundCharge(chargeId: string, familyId: string): Promise<{ refundId: string; status: string }>;
  /** False only when Stripe says the refund failed or was cancelled, so the money never left. */
  refundStands(refundId: string): Promise<boolean>;
  /** A standing refund this script made on the charge, found in Stripe rather than our rows. */
  ownRefund(chargeId: string, familyId: string): Promise<string | null>;
  cancelSubscription(subscriptionId: string): Promise<void>;
}

const REFUND_NOT_MADE: ReadonlySet<string> = new Set(['failed', 'canceled']);

interface StartedRefund {
  chargeId: string;
  subscriptionId: string | null;
  stripeCustomerId: string | null;
}

interface RecordedRefund extends StartedRefund {
  refundId: string;
}

/** A refund that went through and that an earlier run did not finish. */
interface OpenRefund {
  refund: RecordedRefund;
  recorded: boolean;
  live: boolean;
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
  const recordStarted = (after: StartedRefund) =>
    database
      .insert(schema.auditLog)
      .values({ ...row, actionTaken: 'billing_refund_started', after });
  const recordRefund = (after: RecordedRefund) =>
    database.insert(schema.auditLog).values({ ...row, actionTaken: 'billing_refunded', after });
  const recordEnded = (after: {
    subscriptionId: string;
    refundId: string | null;
    chargeId: string;
  }) =>
    database
      .insert(schema.auditLog)
      .values({ ...row, actionTaken: 'billing_subscription_ended', after });

  /** By Stripe's metadata on the charge or the subscription, or a direct checkout's bind. */
  const othersFamily = async (
    subscriptionId: string | null,
    namedByCharge: string | null,
  ): Promise<boolean> => {
    const purchase = await pricingPurchaseFor(database, { subscriptionId, customerId: null });
    const named = [
      namedByCharge,
      purchase?.boundFamilyId ?? null,
      subscriptionId ? (await stripe.subscription(subscriptionId)).familyId : null,
    ];
    return named.some((id) => id !== null && id !== familyId);
  };

  /** Ends the subscription of a refund already made, and records it. No money moves. */
  const finishCancel = async (
    refundId: string | null,
    chargeId: string,
    subscriptionId: string,
    unrefundedChargeId: string | null,
  ): Promise<RefundFamilyResult> => {
    if (await othersFamily(subscriptionId, null)) {
      return { status: 'other_family', familyId, chargeId, subscriptionId };
    }
    if (!apply) {
      return { status: 'dry_run', would: 'cancel_only', familyId, chargeId, subscriptionId };
    }
    if (!(await cancelled(stripe, subscriptionId))) {
      return { status: 'cancel_failed', familyId, refundId, subscriptionId };
    }
    await recordEnded({ subscriptionId, refundId, chargeId });
    return { status: 'cancelled', familyId, refundId, subscriptionId, unrefundedChargeId };
  };

  const finishOpen = async (
    { refund, recorded, live }: OpenRefund,
    unrefundedChargeId: string | null,
  ): Promise<RefundFamilyResult> => {
    const { refundId, chargeId, subscriptionId } = refund;
    if (apply && !recorded) await recordRefund(refund);
    if (subscriptionId && live) {
      return finishCancel(refundId, chargeId, subscriptionId, unrefundedChargeId);
    }
    if (apply && subscriptionId) await recordEnded({ subscriptionId, refundId, chargeId });
    return { status: 'already_refunded', familyId, chargeId, unrefundedChargeId };
  };

  let target: { charge: PaidCharge; customerId: string; subscriptionId: string | null };
  try {
    const { started, recorded, endedRefundIds } = await refundRows(database, familyId);
    const standing: RecordedRefund[] = [];
    for (const refund of recorded) {
      try {
        if (await stripe.refundStands(refund.refundId)) standing.push(refund);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        return { status: 'failed', reason: 'refund_unknown', refundId: refund.refundId };
      }
    }
    const open: OpenRefund[] = [];
    const isLive = async (subscriptionId: string | null) =>
      subscriptionId !== null && (await stripe.subscription(subscriptionId)).live;
    for (const refund of standing) {
      if (!refund.subscriptionId || endedRefundIds.has(refund.refundId)) continue;
      open.push({ refund, recorded: true, live: await isLive(refund.subscriptionId) });
    }
    const unrecorded = new Map(started.map((refund) => [refund.chargeId, refund]));
    for (const { chargeId } of standing) unrecorded.delete(chargeId);
    for (const refund of unrecorded.values()) {
      const refundId = await stripe.ownRefund(refund.chargeId, familyId);
      if (!refundId) continue;
      open.push({
        refund: { ...refund, refundId },
        recorded: false,
        live: await isLive(refund.subscriptionId),
      });
    }

    const customerIds = await customersOf(database, familyId, family.stripeCustomerId);
    const latest = await newestCharge(stripe, customerIds);
    const link = latest ? await stripe.chargeLink(latest.charge.chargeId) : null;
    const paidSubscription = link?.subscriptionId ?? null;
    const subscriptionId = paidSubscription ?? family.stripeSubscriptionId;

    let finished: RefundFamilyResult | null = null;
    for (const item of open) {
      const later =
        latest &&
        !latest.charge.refunded &&
        latest.charge.chargeId !== item.refund.chargeId &&
        item.refund.subscriptionId === subscriptionId;
      const outcome = await finishOpen(item, later ? latest.charge.chargeId : null);
      // The first one that leaves something to a person is the one reported.
      if (!finished || !refundNeedsOperator(finished)) finished = outcome;
    }
    if (finished) return finished;

    if (customerIds.length === 0) {
      return { status: 'skipped', reason: 'no_customer' };
    }
    if (!latest) {
      return { status: 'skipped', reason: 'no_payment' };
    }
    const { charge, customerId } = latest;
    if (await othersFamily(subscriptionId, link?.familyId ?? null)) {
      return { status: 'other_family', familyId, chargeId: charge.chargeId, subscriptionId };
    }
    const mine = standing.find((refund) => refund.chargeId === charge.chargeId);
    if (charge.refunded || mine) {
      if (paidSubscription && (await stripe.subscription(paidSubscription)).live) {
        const refundId = mine?.refundId ?? null;
        return await finishCancel(refundId, charge.chargeId, paidSubscription, null);
      }
      return {
        status: 'already_refunded',
        familyId,
        chargeId: charge.chargeId,
        unrefundedChargeId: null,
      };
    }
    // A renewal of a subscription this script refunded, or two payments Stripe ties to
    // none. A person decides.
    if (standing.some((refund) => refund.subscriptionId === subscriptionId)) {
      return { status: 'skipped', reason: 'subscription_already_refunded' };
    }
    target = { charge, customerId, subscriptionId };
  } catch (err) {
    if (!(err instanceof StripeLookupError)) throw err;
    const reason = err.kind === 'transient' ? 'stripe_error' : 'stripe_refused';
    console.warn('billing refund: Stripe not read', { familyId, reason, code: err.statusCode });
    return reason === 'stripe_error'
      ? { status: 'failed', reason }
      : { status: 'failed', reason, statusCode: err.statusCode };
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

  const started = { chargeId, subscriptionId, stripeCustomerId: customerId };
  await recordStarted(started);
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
    await recordRefund({ ...started, refundId });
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

/** This script's own rows. The webhook's `billing_refunded` rows carry no charge id. */
async function refundRows(
  database: Database,
  familyId: string,
): Promise<{
  started: StartedRefund[];
  recorded: RecordedRefund[];
  endedRefundIds: ReadonlySet<string>;
}> {
  const rows = await database
    .select({
      verb: schema.auditLog.actionTaken,
      refundId: sql<string | null>`${schema.auditLog.after}->>'refundId'`,
      chargeId: sql<string>`${schema.auditLog.after}->>'chargeId'`,
      subscriptionId: sql<string | null>`${schema.auditLog.after}->>'subscriptionId'`,
      stripeCustomerId: sql<string | null>`${schema.auditLog.after}->>'stripeCustomerId'`,
    })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        inArray(schema.auditLog.actionTaken, [
          'billing_refund_started',
          'billing_refunded',
          'billing_subscription_ended',
        ]),
        sql`${schema.auditLog.after}->>'chargeId' is not null`,
      ),
    );
  const refundIds = (verb: string) =>
    rows.flatMap(({ verb: found, refundId, ...row }) =>
      found === verb && refundId ? [{ ...row, refundId }] : [],
    );
  return {
    started: rows.flatMap(({ verb, refundId, ...row }) =>
      verb === 'billing_refund_started' ? [row] : [],
    ),
    recorded: refundIds('billing_refunded'),
    endedRefundIds: new Set(
      refundIds('billing_subscription_ended').map(({ refundId }) => refundId),
    ),
  };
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
      return result.unrefundedChargeId
        ? `An earlier refund had left this subscription live. It is cancelled now, and nothing was refunded by this run. ${laterPayment(result.unrefundedChargeId)}`
        : 'Done. An earlier refund had left this subscription live. It is cancelled now, and nothing was refunded by this run.';
    case 'cancel_failed':
      return result.refundId
        ? 'Nothing was refunded by this run. The cancel failed again, so the subscription can still renew. Run this command again, or cancel it in Stripe.'
        : 'Nothing was refunded by this run. The payment was refunded outside this command and the cancel failed, so the subscription can still renew. Cancel it in Stripe. Do not run this command again after it renews: it would refund the renewal.';
    case 'already_refunded':
      return `Nothing was refunded by this run. Payment ${result.chargeId} is already refunded and no live subscription is tied to it. ${
        result.unrefundedChargeId
          ? laterPayment(result.unrefundedChargeId)
          : 'An older payment is never refunded here: use Stripe if one is owed. To refund a newer purchase on another subscription, run this command again.'
      }`;
    case 'dry_run':
      return result.would === 'refund'
        ? 'Dry run. With --apply this refunds the charge in full and cancels the subscription.'
        : 'Dry run. The charge is already refunded. With --apply this only cancels the subscription.';
    case 'other_family':
      return `Payment ${result.chargeId} (${result.subscriptionId ? `subscription ${result.subscriptionId}` : 'no subscription'}) belongs to another family, so no refund was made and nothing was cancelled for it. Running this again will not help. Check whose it is in Stripe, and refund or cancel there if it is owed.`;
    case 'skipped':
      return result.reason === 'subscription_already_refunded'
        ? 'Nothing was done. This command already refunded a payment that the latest one may renew. Check the charges in Stripe and refund there if one is owed.'
        : 'Nothing was done.';
    case 'failed':
      return failedNextStep(result);
  }
}

function laterPayment(chargeId: string): string {
  return `Payment ${chargeId} was paid on this subscription after the refund and has not been refunded. Refund it in Stripe if it is owed.`;
}

function failedNextStep(result: Extract<RefundFamilyResult, { status: 'failed' }>): string {
  switch (result.reason) {
    case 'stripe_error':
      return 'Nothing was done. Stripe could not be read. Run this command again.';
    case 'stripe_refused':
      return `Nothing was done. Stripe refused a read (${result.statusCode === null ? 'an answer this command cannot use' : `HTTP ${result.statusCode}`}). Running this again will not help. Check that STRIPE_SECRET_KEY is for the right account and mode, and that a restricted key has Charges and Refunds write, Invoices read, Payment Intents read, Subscriptions write.`;
    case 'refund_unknown':
      return `Nothing was done. The audit log names refund ${result.refundId} and Stripe does not know it. Running this again will not help. Check that STRIPE_SECRET_KEY is for the account and mode that made it.`;
    case 'refund_refused':
      return 'No refund was made by this run: Stripe refused it. Check the charge in Stripe before you run this again.';
    case 'refund_unconfirmed':
      return 'Stripe did not answer, so the refund may or may not have been made. Run this command again: it looks for that refund first. If it was made, that run only records it and cancels.';
    case 'refund_unrecorded':
      return 'The refund was made, its audit row was not written, and nothing was cancelled. Run this command again: it will write the row and cancel, and refund nothing.';
  }
}

/** The command exits 1 on these. */
export function refundNeedsOperator(result: RefundFamilyResult): boolean {
  switch (result.status) {
    case 'failed':
    case 'refunded_cancel_failed':
    case 'refunded_no_subscription':
    case 'cancel_failed':
    case 'other_family':
      return true;
    case 'cancelled':
    case 'already_refunded':
      return result.unrefundedChargeId !== null;
    case 'skipped':
      return result.reason === 'subscription_already_refunded';
    case 'refunded':
    case 'dry_run':
      return false;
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
    async chargeLink(chargeId) {
      const { subscriptionId, familyId } = await reader.refundedCharge(chargeId);
      return { subscriptionId, familyId };
    },
    async subscription(subscriptionId) {
      try {
        const row = await get(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
        if (typeof row.status !== 'string') throw new StripeLookupError('refused', null);
        return { live: !ENDED_SUBSCRIPTION.has(row.status), familyId: familyFromMetadata(row) };
      } catch (err) {
        if (isNotFound(err)) return { live: false, familyId: null };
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
