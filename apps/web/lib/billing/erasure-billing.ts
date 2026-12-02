import { type Database, schema } from '@hale/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { GOOGLE_REVOKE_PENDING_RETENTION_MS } from '~/lib/integrations/google-disconnect';
import { type FailurePageDeps, type OpsPagerOutcome, pageOps } from '~/lib/monitoring/failure-page';
import { CUSTOMER_MEMORY_VERBS } from '~/lib/webhooks/settle-family-plan';
import { ENDED_SUBSCRIPTION } from '~/lib/webhooks/stripe-billing';
import { stripeBillingRevokeEnabled, stripeRefundEndsSubscriptionEnabled } from './flags';
import { pricingPurchaseFor } from './pricing-checkout';
import { StripeLookupError, stripePlanReaderFromEnv } from './stripe-charge-context';

/**
 * A family that is erased must not go on being billed. With both refund flags on, the
 * deletion sweep ends every subscription Stripe still has for the family before the row
 * goes, through the same cancel the refund path uses: at once, no proration, nothing
 * invoiced. A subscription set to end at period end could still be resumed and charge a
 * family that no longer exists. When Stripe will not end one, the family is kept for the
 * next sweep and #ops is paged, but only for the erasure wait the sweep also gives Google:
 * past it the family is erased anyway, so the deletion window still has an end, and the
 * sweep records a page with its id beside the DELETE (recordErasureBillingNotEnded).
 *
 * An unbound direct checkout is not the family's. Its phone is only what somebody typed at
 * Stripe, and whoever paid can still bind it, so it is never cancelled here: the sweep pages
 * #ops with its subscription instead (UNBOUND_CHECKOUT_REASON).
 */

type NotEndedReason = 'no_key' | 'stripe_refused' | 'stripe_unavailable' | 'truncated';

export type ErasureBillingOutcome =
  | { status: 'off' }
  /** `subscriptionIds` are the ones on file that this run asked Stripe about. */
  | { status: 'ended'; cancelled: number; subscriptionIds: readonly string[] }
  | { status: 'not_ended'; reason: NotEndedReason; cancelled: number; opsAlert: OpsPagerOutcome }
  /** `subscriptionIds` are the ones on file: a direct checkout's may name no family in Stripe. */
  | {
      status: 'past_wait';
      reason: NotEndedReason;
      cancelled: number;
      subscriptionIds: readonly string[];
    };

export interface ErasureBillingDeps {
  env?: Record<string, string | undefined>;
  now?: Date;
  stripeFetch?: typeof fetch;
  pageDeps?: FailurePageDeps;
}

export async function endBillingForFamilyErasure(
  database: Database,
  familyId: string,
  deps: ErasureBillingDeps = {},
): Promise<ErasureBillingOutcome> {
  const env = deps.env ?? process.env;
  if (!stripeBillingRevokeEnabled(env) || !stripeRefundEndsSubscriptionEnabled(env)) {
    return { status: 'off' };
  }
  const [family] = await database
    .select({
      customerId: schema.families.stripeCustomerId,
      subscriptionId: schema.families.stripeSubscriptionId,
      scheduledDeletionAt: schema.families.scheduledDeletionAt,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  const now = deps.now ?? new Date();
  const pastWait =
    family?.scheduledDeletionAt != null &&
    now.getTime() - family.scheduledDeletionAt.getTime() >= GOOGLE_REVOKE_PENDING_RETENTION_MS;
  const remembered = await database
    .select({
      customerId: sql<string | null>`${schema.auditLog.after}->>'stripeCustomerId'`,
      subscriptionId: sql<string | null>`${schema.auditLog.after}->>'subscriptionId'`,
    })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        inArray(schema.auditLog.actionTaken, [...CUSTOMER_MEMORY_VERBS, 'billing_refund_ready']),
      ),
    );
  const bound = await database
    .select({
      customerId: schema.pricingCheckoutPayments.stripeCustomerId,
      subscriptionId: schema.pricingCheckoutPayments.stripeSubscriptionId,
    })
    .from(schema.pricingCheckoutPayments)
    .where(eq(schema.pricingCheckoutPayments.boundFamilyId, familyId));
  const present = (id: string | null | undefined): id is string =>
    typeof id === 'string' && id.length > 0;
  const customerIds = [
    ...new Set(
      [family?.customerId, ...[...remembered, ...bound].map((row) => row.customerId)].filter(
        present,
      ),
    ),
  ];
  // A refund-ready purchase stores no customer id, and search may not have indexed it yet.
  const onFile = [
    ...new Set(
      [
        family?.subscriptionId,
        ...[...remembered, ...bound].map((row) => row.subscriptionId),
      ].filter(present),
    ),
  ];
  const subscriptionIds: string[] = [];
  for (const id of onFile) {
    if (!(await boundToAnotherFamily(database, id, familyId))) subscriptionIds.push(id);
  }

  let cancelled = 0;
  const notEnded = async (reason: NotEndedReason): Promise<ErasureBillingOutcome> =>
    pastWait
      ? { status: 'past_wait', reason, cancelled, subscriptionIds }
      : {
          status: 'not_ended',
          reason,
          cancelled,
          opsAlert: await pageOps(
            database,
            { site: 'erasure_billing_not_ended', facts: { reason } },
            deps.pageDeps,
          ),
        };

  const reader = stripePlanReaderFromEnv(env, deps.stripeFetch);
  if (!reader) return notEnded('no_key');
  try {
    const { subscriptions, truncated } = await reader.familySubscriptions({
      familyId,
      eventCustomerId: null,
      eventSubscriptionId: null,
      rememberedCustomerIds: customerIds,
      rememberedSubscriptionIds: subscriptionIds,
    });
    let refused: StripeLookupError | null = null;
    for (const subscription of subscriptions) {
      if (ENDED_SUBSCRIPTION.has(subscription.status)) continue;
      // Listed from a customer the family remembers, which Stripe's metadata need not settle.
      if (await boundToAnotherFamily(database, subscription.id, familyId)) {
        console.info('erasure billing: a subscription bound to another family is left alone');
        continue;
      }
      try {
        await reader.cancelSubscription(subscription.id);
      } catch (err) {
        if (!(err instanceof StripeLookupError)) throw err;
        refused = err;
        continue;
      }
      cancelled += 1;
      // The family may stand after this (Google, a refused cancel, a purge that throws).
      await database.insert(schema.auditLog).values({
        familyId,
        actor: 'system',
        actionTaken: 'billing_subscription_ended',
        targetTable: 'families',
        targetId: familyId,
        after: { subscriptionId: subscription.id, reason: 'family_erasure' },
      });
    }
    if (refused) throw refused;
    if (truncated) return notEnded('truncated');
    return { status: 'ended', cancelled, subscriptionIds };
  } catch (err) {
    if (!(err instanceof StripeLookupError)) throw err;
    return notEnded(err.kind === 'transient' ? 'stripe_unavailable' : 'stripe_refused');
  }
}

/** A verified code bound the direct checkout this subscription came from to another family. */
async function boundToAnotherFamily(
  database: Database,
  subscriptionId: string,
  familyId: string,
): Promise<boolean> {
  const purchase = await pricingPurchaseFor(database, { subscriptionId, customerId: null });
  return (
    purchase !== null && purchase.boundFamilyId !== null && purchase.boundFamilyId !== familyId
  );
}
