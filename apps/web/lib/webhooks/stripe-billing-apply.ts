import { type Database, schema } from '@hale/db';
import { pricingV2Enabled } from '@hale/flags';
import type { PlanTier } from '@hale/types';
import { and, eq } from 'drizzle-orm';
import { grantedPlanTier } from '~/lib/billing/comp-entitlement';
import { familySaleGrantOpen } from '~/lib/billing/family-sale';
import {
  stripeBillingRevokeEnabled,
  stripeClearDeletedSubscriptionEnabled,
  stripeRefundEndsSubscriptionEnabled,
} from '~/lib/billing/flags';
import { pricingPurchaseFor } from '~/lib/billing/pricing-checkout';
import {
  decidePaidSessionGrant,
  directMonthlyTierFromEvent,
} from '~/lib/billing/session-price-guard';
import {
  type RefundedCharge,
  type StripeChargeLookup,
  stripeChargeLookupFromEnv,
  stripeDisputeChargeLookupFromEnv,
} from '~/lib/billing/stripe-charge-context';
import { db as defaultDb } from '~/lib/db';
import { alertDisallowedCheckoutPrice } from '~/lib/monitoring/billing-disallowed-price';
import { alertUnresolvedBillingRevoke } from '~/lib/monitoring/billing-tier-alert';
import type { FailurePageDeps } from '~/lib/monitoring/failure-page';
import type { OpsPageOutcome } from '~/lib/monitoring/ops-slack';
import {
  type PlanHoldReason,
  type PlanRetry,
  type PlanSignal,
  claimEvent,
  eventAlreadyClaimed,
  planReaderFor,
  retryFromFailure,
  settleFamilyPlan,
  settleUnboundRefund,
  writeHeldRow,
} from './settle-family-plan.js';
import {
  type ChargeRevokeDecision,
  LIVE_SUBSCRIPTION,
  type PaidTier,
  type PriceTierMap,
  type StripeTierOptions,
  chargeLinkFromStripeEvent,
  chargeRevokeDecision,
  eventIdFromStripeEvent,
  familyIdFromStripeEvent,
  paidEventOccurredAt,
  paymentLinkTierOptionsFromEnv,
  planTierFromStripeEvent,
  priceTierMapFromEnv,
  stripeRefsFromStripeEvent,
} from './stripe-billing.js';

/**
 * Applies a VERIFIED Stripe billing event to the family's plan_tier. Called only
 * after the route's signature gate returns `verified` — this never authenticates.
 *
 * Exactly-once by construction: the event id is claimed in stripe_billing_events
 * inside the SAME transaction as the plan_tier write + audit row, so a redelivered
 * event (Stripe retries every non-2xx) conflicts on the unique index and applies
 * nothing a second time. An event that maps to no tier (unrelated type / unknown
 * price) or carries no family reference writes nothing — an unknown price must
 * never silently grant a tier (rule #1), and an unattributable event has no family
 * to write. Every applied transition writes an immutable audit_log row (rule #6).
 *
 * Every outcome is TERMINAL — the caller returns 200 so Stripe stops retrying — EXCEPT
 * `retry` (the route answers 503: Stripe has not given a final answer, nothing is claimed)
 * and a thrown DB error (a genuine transient failure), which the route lets 500 so Stripe
 * retries. `unknown_family` (the event names a family that isn't in our DB) is terminal
 * too: the ledger still claims the event, we log, and we acknowledge rather than loop.
 * `refund_ready` is terminal as well: a paid session used a disallowed price (list
 * during the founding window, or a Payment Link with no founding price). Plan is not
 * granted; an audit marker is left; #ops is posted; nothing is auto-refunded. The
 * Slack outcome is named on the result (`opsAlert`) so a skip is never counted as
 * delivered (rule #11). `blocked` is terminal too: a later event for a subscription
 * already marked refund-ready does not grant and does not page #ops a second time.
 */
export type ApplyStripeBillingResult =
  | { status: 'applied'; tier: PlanTier }
  | { status: 'duplicate' }
  | { status: 'no_tier' }
  | { status: 'unbound' }
  /** A direct checkout no family has bound: its subscription ended and it cannot be bound. */
  | { status: 'unbound_ended' }
  | { status: 'unknown_family' }
  | { status: 'ignored' }
  | { status: 'refund_ready'; opsAlert: OpsPageOutcome }
  | { status: 'blocked' }
  | {
      status: 'kept';
      reason:
        | 'partial_refund'
        | 'active_subscription'
        | 'plan_unchanged'
        | 'older_invoice'
        | 'not_entitled';
    }
  | {
      status: 'unresolved';
      reason:
        | 'no_family'
        | 'dispute_needs_review'
        | 'partial_refund_unresolved'
        | 'refund_failed'
        | PlanHoldReason;
      opsAlert: OpsPageOutcome;
    }
  | PlanRetry;

type UnresolvedRevokeReason =
  | 'no_family'
  | 'subscription_unresolved'
  | 'dispute_needs_review'
  | 'partial_refund_unresolved'
  | 'refund_failed';

/** What a charge event read through the pinned reader is about. */
type LinkedChargeKind = 'refund' | 'partial_refund' | 'dispute' | 'refund_failed';

/** The reason a charge event of each kind pages under when nothing ties it to a plan. */
const UNTIED_REASON: Record<LinkedChargeKind, UnresolvedRevokeReason> = {
  refund: 'subscription_unresolved',
  partial_refund: 'partial_refund_unresolved',
  dispute: 'dispute_needs_review',
  refund_failed: 'refund_failed',
};

export interface ApplyStripeBillingDeps {
  now?: Date;
  env?: Record<string, string | undefined>;
  onDisallowedPrice?: (info: {
    eventId: string;
    sessionId: string | null;
    priceIds: readonly string[];
    reason: string;
  }) => Promise<OpsPageOutcome | undefined>;
  /** Test seam. Production queries billing_refund_ready audit rows. */
  subscriptionBlocked?: (familyId: string, subscriptionId: string) => Promise<boolean>;
  /**
   * Charge → subscription lookup. Omitted uses STRIPE_SECRET_KEY when set.
   * Null skips the network (tests that already expanded the payload).
   */
  chargeLookup?: StripeChargeLookup | null;
  /** Test seam for the unresolved #ops page. */
  onUnresolvedRevoke?: (info: {
    eventId: string;
    reason: UnresolvedRevokeReason;
  }) => Promise<OpsPageOutcome | undefined>;
  /** The Stripe transport for the flag-on reads and the cancel. */
  stripeFetch?: typeof fetch;
  /** Test seam for the page when a plan is held. */
  onPlanUnsettled?: (info: {
    eventId: string;
    reason: string;
    /** The tier moved in the same step. The subscription may still be live. */
    planChanged?: boolean;
  }) => Promise<OpsPageOutcome | undefined>;
  /** Test seam for the refused-Stripe and refund-pending pages. */
  pageDeps?: FailurePageDeps;
  /**
   * Overrides the pricing_v2 read. Omitted reads `pricingV2Enabled`. The name
   * stays `planV2` because `decidePaidSessionGrant` still calls the option that.
   */
  planV2?: boolean;
}

export async function applyStripeBillingEvent(
  event: unknown,
  database: Database = defaultDb(),
  priceTierMap: PriceTierMap = priceTierMapFromEnv(),
  tierOptions: StripeTierOptions = paymentLinkTierOptionsFromEnv(),
  deps: ApplyStripeBillingDeps = {},
): Promise<ApplyStripeBillingResult> {
  const eventId = eventIdFromStripeEvent(event);
  if (!eventId) {
    return { status: 'ignored' };
  }
  const now = paidEventOccurredAt(event, deps.now ?? new Date());
  const env = deps.env ?? process.env;
  const planV2 = deps.planV2 ?? ((await pricingV2Enabled(env)) || familySaleGrantOpen(now, env));
  const priceDecision = decidePaidSessionGrant(event, now, env, { planV2 });
  if (priceDecision.status === 'disallowed') {
    return markRefundReady(event, eventId, priceDecision, database, priceTierMap, deps);
  }
  if (stripeBillingRevokeEnabled(env)) {
    if (stripeRefundEndsSubscriptionEnabled(env) && stripeEventType(event) === 'refund.failed') {
      return settleRefundFailed(event, eventId, database, deps);
    }
    const revoke = chargeRevokeDecision(event);
    if (revoke.action !== 'ignore') {
      if (stripeRefundEndsSubscriptionEnabled(env) && isFullRefund(revoke)) {
        return settleRefund(event, eventId, database, priceTierMap, deps);
      }
      if (stripeRefundEndsSubscriptionEnabled(env) && revoke.kind === 'refund') {
        return recordPartialRefund(event, eventId, database, deps);
      }
      if (stripeRefundEndsSubscriptionEnabled(env) && revoke.kind === 'dispute') {
        return settleDispute(event, eventId, database, deps);
      }
      return applyChargeRevoke(event, eventId, revoke, database, deps);
    }
  }
  let eventTier = planTierFromStripeEvent(event, priceTierMap, tierOptions);
  // The v2 grant map stores every v2 price as family. While pricing v2 is off
  // and the cutoff has not passed, a Plus monthly price stays plus and a Max
  // monthly price stays family. From the cutoff, family_monthly is Family.
  if (!planV2) {
    const monthlyTier = directMonthlyTierFromEvent(event, env);
    if (monthlyTier) eventTier = monthlyTier;
  }
  if (eventTier === null) {
    return { status: 'no_tier' };
  }
  const familyId = familyIdFromStripeEvent(event);
  if (!familyId) {
    return { status: 'unbound' };
  }
  const tier = grantedPlanTier(familyId, eventTier);

  const refs = stripeRefsFromStripeEvent(event);
  const clearDeletedSubscription =
    tier === 'free' &&
    stripeEventType(event) === 'customer.subscription.deleted' &&
    stripeClearDeletedSubscriptionEnabled(env);
  if (
    refs.subscriptionId &&
    (await isSubscriptionBlocked(database, familyId, refs.subscriptionId, deps))
  ) {
    return claimBlockedGrant(eventId, familyId, refs.subscriptionId, database);
  }
  if (stripeBillingRevokeEnabled(env) && stripeRefundEndsSubscriptionEnabled(env)) {
    return settleFamilyPlan(
      familyId,
      lifecycleSignal(event, eventId, refs, tier === 'free' ? null : tier),
      database,
      priceTierMap,
      deps,
    );
  }

  return database.transaction(async (tx) => {
    const claim = await tx
      .insert(schema.stripeBillingEvents)
      .values({ eventId })
      .onConflictDoNothing()
      .returning({ id: schema.stripeBillingEvents.id });
    if (claim.length === 0) {
      return { status: 'duplicate' };
    }

    const existing = await tx
      .select({
        planTier: schema.families.planTier,
        stripeSubscriptionId: schema.families.stripeSubscriptionId,
      })
      .from(schema.families)
      .where(eq(schema.families.id, familyId))
      .limit(1);

    const storedSubscriptionId = existing[0]?.stripeSubscriptionId ?? null;
    const clearingDeleted =
      clearDeletedSubscription &&
      refs.subscriptionId !== null &&
      storedSubscriptionId === refs.subscriptionId;
    // The match is part of the write. A replacement checkout that commits
    // between this read and the update no longer equals the deleted id, so
    // the clear does not erase it. A deletion that is not that id also leaves
    // the stored customer alone: copying the canceled subscription's customer
    // onto a different stored subscription splits the two references.
    if (clearingDeleted && refs.subscriptionId) {
      const cleared = await tx
        .update(schema.families)
        .set({ planTier: tier, stripeSubscriptionId: null, updatedAt: new Date() })
        .where(
          and(
            eq(schema.families.id, familyId),
            eq(schema.families.stripeSubscriptionId, refs.subscriptionId),
          ),
        )
        .returning({ id: schema.families.id });
      if (cleared.length > 0) {
        await tx.insert(schema.auditLog).values({
          familyId,
          actor: 'system',
          actionTaken: 'family_plan_updated',
          targetTable: 'families',
          targetId: familyId,
          before: {
            planTier: existing[0]?.planTier ?? null,
            stripeSubscriptionId: storedSubscriptionId,
          },
          after: {
            planTier: tier,
            source: 'stripe',
            stripeEventId: eventId,
            stripeSubscriptionId: null,
          },
        });
        return { status: 'applied', tier };
      }
    }
    const patch: {
      planTier: PlanTier;
      updatedAt: Date;
      stripeCustomerId?: string;
      stripeSubscriptionId?: string | null;
    } = { planTier: tier, updatedAt: new Date() };
    if (refs.customerId && !clearDeletedSubscription) patch.stripeCustomerId = refs.customerId;
    if (!clearDeletedSubscription && refs.subscriptionId) {
      patch.stripeSubscriptionId = refs.subscriptionId;
    }

    const updated = await tx
      .update(schema.families)
      .set(patch)
      .where(eq(schema.families.id, familyId))
      .returning({ id: schema.families.id });
    if (updated.length === 0) {
      // The event references a family we don't have (deleted, or a forged-but-signed
      // metadata). Terminal: the ledger already claimed the event id, so we log and
      // acknowledge rather than let Stripe retry forever. No plan write, no audit.
      console.warn(
        `stripe billing: event ${eventId} references unknown family ${familyId} — acknowledged, not applied`,
      );
      return { status: 'unknown_family' };
    }

    await tx.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'family_plan_updated',
      targetTable: 'families',
      targetId: familyId,
      before: { planTier: existing[0]?.planTier ?? null },
      after: { planTier: tier, source: 'stripe', stripeEventId: eventId },
    });

    return { status: 'applied', tier };
  });
}

function stripeEventType(event: unknown): string | null {
  if (typeof event !== 'object' || event === null) return null;
  const type = (event as { type?: unknown }).type;
  return typeof type === 'string' && type.length > 0 ? type : null;
}

function isFullRefund(decision: Exclude<ChargeRevokeDecision, { action: 'ignore' }>): boolean {
  return (
    decision.kind === 'refund' &&
    !(decision.action === 'keep' && decision.reason === 'partial_refund')
  );
}

function eventCreatedSeconds(event: unknown): number | null {
  if (typeof event !== 'object' || event === null) return null;
  const created = (event as { created?: unknown }).created;
  return typeof created === 'number' ? created : null;
}

function lifecycleSignal(
  event: unknown,
  eventId: string,
  refs: { customerId: string | null; subscriptionId: string | null },
  eventTier: PaidTier | null,
): PlanSignal {
  const type = (event as { type?: unknown }).type;
  return {
    kind: 'lifecycle',
    eventId,
    eventCreated: eventCreatedSeconds(event),
    customerId: refs.customerId,
    subscriptionId: refs.subscriptionId,
    eventTier,
    paidEvent: type !== 'customer.subscription.deleted',
  };
}

/**
 * Links the charge through the pinned read. `done` is an outcome to return as it stands.
 * `familyId: null` is a paid direct checkout no family has bound yet.
 */
async function readLinkedCharge(
  event: unknown,
  eventId: string,
  kind: LinkedChargeKind,
  database: Database,
  deps: ApplyStripeBillingDeps,
): Promise<
  | { done: ApplyStripeBillingResult }
  | { charge: RefundedCharge; familyId: string }
  | { charge: RefundedCharge; familyId: null; purchaseId: string }
> {
  if (await eventAlreadyClaimed(database, eventId)) return { done: { status: 'duplicate' } };
  const { chargeId } = chargeLinkFromStripeEvent(event);
  const named = {
    familyId: familyIdFromStripeEvent(event),
    customerId: stripeRefsFromStripeEvent(event).customerId,
    subscriptionId: null,
  };
  const namedFamily =
    (await familyIdForLinkedCharge(named, database)) ??
    (await pricingPurchaseFor(database, named))?.boundFamilyId ??
    null;
  // Stripe can name a family Hale has erased. audit_log's foreign key would throw,
  // the claim would roll back, and Stripe would retry with no page.
  if (namedFamily && !(await familyOnFile(database, namedFamily))) {
    return { done: await unresolvedRevoke(eventId, 'no_family', null, database, deps, true) };
  }
  const knownFamily = namedFamily;
  if (!chargeId) {
    return {
      done: knownFamily
        ? await unresolvedRevoke(eventId, UNTIED_REASON[kind], knownFamily, database, deps, true)
        : await unresolvedRevoke(eventId, 'no_family', null, database, deps, true),
    };
  }
  let charge: RefundedCharge;
  try {
    charge = await planReaderFor(deps).refundedCharge(chargeId);
  } catch (err) {
    const retry = await retryFromFailure(
      err,
      {
        eventId,
        familyId: knownFamily,
        eventCreated: eventCreatedSeconds(event),
        refund: kind === 'refund',
        subscriptionId: null,
        periodEnd: null,
      },
      database,
      deps,
    );
    if (retry) return { done: retry };
    throw err;
  }
  const purchase = await pricingPurchaseFor(database, charge);
  const familyId =
    knownFamily ??
    (await familyIdForLinkedCharge(
      { familyId: charge.familyId, customerId: charge.customerId },
      database,
    )) ??
    purchase?.boundFamilyId ??
    null;
  if (!familyId && purchase && !purchase.bound) {
    return { charge, familyId: null, purchaseId: purchase.id };
  }
  if (!familyId || !(await familyOnFile(database, familyId))) {
    return { done: await unresolvedRevoke(eventId, 'no_family', null, database, deps, true) };
  }
  return { charge, familyId };
}

/** The id is one Hale still has a row for. A missing row cannot take an audit write. */
async function familyOnFile(database: Database, familyId: string): Promise<boolean> {
  const [row] = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  return row !== undefined;
}

async function settleRefund(
  event: unknown,
  eventId: string,
  database: Database,
  priceTierMap: PriceTierMap,
  deps: ApplyStripeBillingDeps,
): Promise<ApplyStripeBillingResult> {
  const read = await readLinkedCharge(event, eventId, 'refund', database, deps);
  if ('done' in read) return read.done;
  const { charge, familyId } = read;
  if (!charge.subscriptionId || !charge.invoice) {
    return unresolvedRevoke(eventId, 'subscription_unresolved', familyId, database, deps, true);
  }
  const signal: Extract<PlanSignal, { kind: 'refund' }> = {
    kind: 'refund',
    eventId,
    eventCreated: eventCreatedSeconds(event),
    customerId: charge.customerId,
    subscriptionId: charge.subscriptionId,
    invoice: charge.invoice,
    chargeId: charge.chargeId,
    chargeAmountCaptured: charge.amountCaptured,
  };
  if (read.familyId !== null) {
    return settleFamilyPlan(read.familyId, signal, database, priceTierMap, deps);
  }
  const settled = await settleUnboundRefund(signal, read.purchaseId, database, deps);
  return settled === 'bound' ? settleRefund(event, eventId, database, priceTierMap, deps) : settled;
}

/**
 * A dispute never changes the plan and never cancels: a person decides. Stripe can still
 * name a family Hale has erased, and audit_log's foreign key would refuse that row.
 */
async function settleDispute(
  event: unknown,
  eventId: string,
  database: Database,
  deps: ApplyStripeBillingDeps,
): Promise<ApplyStripeBillingResult> {
  const read = await readLinkedCharge(event, eventId, 'dispute', database, deps);
  if ('done' in read) return read.done;
  if (read.familyId === null) {
    return unresolvedRevoke(eventId, 'dispute_needs_review', null, database, deps, true);
  }
  const [family] = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, read.familyId))
    .limit(1);
  return family
    ? unresolvedRevoke(eventId, 'dispute_needs_review', family.id, database, deps, true)
    : unresolvedRevoke(eventId, 'no_family', null, database, deps, true);
}

/**
 * Part of a payment back never ends the plan or the subscription. It is recorded against
 * the subscription it paid, and a person is paged when Stripe does not say which one.
 */
async function recordPartialRefund(
  event: unknown,
  eventId: string,
  database: Database,
  deps: ApplyStripeBillingDeps,
): Promise<ApplyStripeBillingResult> {
  const read = await readLinkedCharge(event, eventId, 'partial_refund', database, deps);
  if ('done' in read) return read.done;
  const { charge, familyId } = read;
  if (!charge.subscriptionId || !charge.invoice) {
    return unresolvedRevoke(eventId, 'partial_refund_unresolved', familyId, database, deps, true);
  }
  return database.transaction(async (tx): Promise<ApplyStripeBillingResult> => {
    if (!(await claimEvent(tx, eventId))) return { status: 'duplicate' };
    // No family holds this purchase yet, so there is no plan to keep and no row to write.
    if (familyId === null) return { status: 'kept', reason: 'partial_refund' };
    const [current] = await tx
      .select({ planTier: schema.families.planTier })
      .from(schema.families)
      .where(eq(schema.families.id, familyId))
      .limit(1);
    if (!current) return { status: 'unknown_family' };
    await tx.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'billing_refunded',
      targetTable: 'families',
      targetId: familyId,
      after: {
        planTier: current.planTier,
        source: 'stripe',
        stripeEventId: eventId,
        stripeCustomerId: charge.customerId,
        subscriptionId: charge.subscriptionId,
        reason: 'partial_refund',
        tierChanged: false,
      },
    });
    return { status: 'kept', reason: 'partial_refund' };
  });
}

/**
 * Stripe can fail a refund after it succeeded, by which time the plan may have moved and
 * the subscription been cancelled. A cancel cannot be undone, so a person is paged.
 */
async function settleRefundFailed(
  event: unknown,
  eventId: string,
  database: Database,
  deps: ApplyStripeBillingDeps,
): Promise<ApplyStripeBillingResult> {
  const read = await readLinkedCharge(event, eventId, 'refund_failed', database, deps);
  if ('done' in read) return read.done;
  return unresolvedRevoke(eventId, 'refund_failed', read.familyId, database, deps, true);
}

interface LinkedCharge {
  familyId: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  subscriptionStatus: string | null;
}

async function applyChargeRevoke(
  event: unknown,
  eventId: string,
  decision: Exclude<ChargeRevokeDecision, { action: 'ignore' }>,
  database: Database,
  deps: ApplyStripeBillingDeps,
): Promise<ApplyStripeBillingResult> {
  const linked = await linkCharge(event, deps, decision.kind);
  const familyId = await familyIdForLinkedCharge(linked, database);
  const claimUnresolved = isFullRefund(decision);
  if (!familyId) {
    return unresolvedRevoke(eventId, 'no_family', null, database, deps, claimUnresolved);
  }

  type ChargeTxResult =
    | Exclude<ApplyStripeBillingResult, { status: 'unresolved' }>
    | { status: 'leave_unresolved' };

  return database
    .transaction(async (tx): Promise<ChargeTxResult> => {
      const existing = await tx
        .select({
          planTier: schema.families.planTier,
          stripeSubscriptionId: schema.families.stripeSubscriptionId,
        })
        .from(schema.families)
        .where(eq(schema.families.id, familyId))
        .limit(1);
      if (existing.length === 0) {
        console.warn(
          `stripe billing: event ${eventId} references unknown family ${familyId} — acknowledged, not applied`,
        );
        return { status: 'unknown_family' };
      }
      const current = existing[0];
      if (!current) return { status: 'unknown_family' };

      const partial = decision.action === 'keep' && decision.reason === 'partial_refund';
      const live =
        linked.subscriptionStatus !== null && LIVE_SUBSCRIPTION.has(linked.subscriptionStatus);
      const otherSubscription = Boolean(
        linked.subscriptionId &&
          current.stripeSubscriptionId &&
          linked.subscriptionId !== current.stripeSubscriptionId,
      );
      const tiedToCurrent =
        linked.subscriptionId !== null &&
        current.stripeSubscriptionId !== null &&
        linked.subscriptionId === current.stripeSubscriptionId;
      const nothingLiveOnFile = !current.stripeSubscriptionId;

      if (partial || live || otherSubscription) {
        const reason = partial ? 'partial_refund' : 'active_subscription';
        const claimed = await claimEvent(tx, eventId);
        if (!claimed) return { status: 'duplicate' };
        if (decision.kind === 'dispute') {
          // A dispute is not a refund. History reads billing_refunded as
          // "Hale refunded a payment". The plan decision is unchanged.
          await tx.insert(schema.auditLog).values({
            familyId,
            actor: 'system',
            actionTaken: 'billing_revoke_unresolved',
            targetTable: 'families',
            targetId: familyId,
            after: {
              source: 'stripe',
              stripeEventId: eventId,
              reason: 'dispute_needs_review',
              tierChanged: false,
            },
          });
          return { status: 'kept', reason };
        }
        await tx.insert(schema.auditLog).values({
          familyId,
          actor: 'system',
          actionTaken: 'billing_refunded',
          targetTable: 'families',
          targetId: familyId,
          after: {
            planTier: current.planTier,
            source: 'stripe',
            stripeEventId: eventId,
            reason,
            tierChanged: false,
          },
        });
        return { status: 'kept', reason };
      }

      if (!tiedToCurrent && !nothingLiveOnFile) {
        return { status: 'leave_unresolved' };
      }

      const claimed = await claimEvent(tx, eventId);
      if (!claimed) return { status: 'duplicate' };
      const nextTier = grantedPlanTier(familyId, 'free');
      if (nextTier === current.planTier) {
        await tx.insert(schema.auditLog).values({
          familyId,
          actor: 'system',
          actionTaken: 'billing_refunded',
          targetTable: 'families',
          targetId: familyId,
          after: {
            planTier: current.planTier,
            source: 'stripe',
            stripeEventId: eventId,
            reason: 'comp_held',
            tierChanged: false,
          },
        });
        return { status: 'kept', reason: 'plan_unchanged' };
      }
      await tx
        .update(schema.families)
        .set({ planTier: nextTier, updatedAt: new Date() })
        .where(eq(schema.families.id, familyId));
      await tx.insert(schema.auditLog).values({
        familyId,
        actor: 'system',
        actionTaken: 'family_plan_updated',
        targetTable: 'families',
        targetId: familyId,
        before: { planTier: current.planTier },
        after: {
          planTier: nextTier,
          source: 'stripe',
          stripeEventId: eventId,
          reason: decision.kind,
        },
      });
      return { status: 'applied', tier: nextTier };
    })
    .then(async (result): Promise<ApplyStripeBillingResult> => {
      if (result.status === 'leave_unresolved') {
        return unresolvedRevoke(
          eventId,
          'subscription_unresolved',
          familyId,
          database,
          deps,
          claimUnresolved,
        );
      }
      return result;
    });
}

async function linkCharge(
  event: unknown,
  deps: ApplyStripeBillingDeps,
  kind: 'refund' | 'dispute',
): Promise<LinkedCharge> {
  const link = chargeLinkFromStripeEvent(event);
  const base: LinkedCharge = {
    familyId: familyIdFromStripeEvent(event),
    customerId: stripeRefsFromStripeEvent(event).customerId,
    subscriptionId: link.subscriptionId,
    subscriptionStatus: link.subscriptionStatus,
  };
  // Refunds may be tied through the payment intent. Disputes keep the invoice-only
  // lookup, so a live chargeback is not newly resolved into a refund record.
  const needsLookup =
    kind === 'refund'
      ? !base.subscriptionId || !base.subscriptionStatus || (!base.familyId && !base.customerId)
      : !base.subscriptionId || (!base.familyId && !base.customerId);
  if (!needsLookup || !link.chargeId) return base;
  const lookup =
    deps.chargeLookup !== undefined
      ? deps.chargeLookup
      : kind === 'refund'
        ? stripeChargeLookupFromEnv(deps.env ?? process.env)
        : stripeDisputeChargeLookupFromEnv(deps.env ?? process.env);
  if (!lookup) return base;
  const found = await lookup.lookupCharge(link.chargeId);
  const sameSubscription =
    base.subscriptionId === null || base.subscriptionId === found.subscriptionId;
  return {
    familyId: base.familyId ?? found.familyId,
    customerId: base.customerId ?? found.customerId,
    subscriptionId: base.subscriptionId ?? found.subscriptionId,
    subscriptionStatus:
      base.subscriptionStatus ?? (sameSubscription ? found.subscriptionStatus : null),
  };
}

async function familyIdForLinkedCharge(
  linked: Pick<LinkedCharge, 'familyId' | 'customerId'>,
  database: Database,
): Promise<string | null> {
  if (linked.familyId) return linked.familyId;
  if (!linked.customerId) return null;
  const rows = await database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.stripeCustomerId, linked.customerId))
    .limit(1);
  return rows[0]?.id ?? null;
}

async function unresolvedAlreadyRecorded(
  database: Pick<Database, 'select'>,
  familyId: string,
  eventId: string,
): Promise<boolean> {
  const rows = await database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, 'billing_revoke_unresolved'),
      ),
    )
    .limit(20);
  return rows.some((row) => auditEventId(row.after) === eventId);
}

async function unresolvedRevoke(
  eventId: string,
  reason: UnresolvedRevokeReason,
  familyId: string | null,
  database: Database,
  deps: ApplyStripeBillingDeps,
  claim: boolean,
): Promise<ApplyStripeBillingResult> {
  const row = (id: string) => ({
    familyId: id,
    actor: 'system',
    actionTaken: 'billing_revoke_unresolved',
    targetTable: 'families',
    targetId: id,
    after: { source: 'stripe', stripeEventId: eventId, reason, tierChanged: false },
  });
  if (claim) {
    const claimed = await database.transaction(async (tx) => {
      if (!(await claimEvent(tx, eventId))) return false;
      if (!familyId) return true;
      if (await unresolvedAlreadyRecorded(tx, familyId, eventId)) return false;
      await tx.insert(schema.auditLog).values(row(familyId));
      return true;
    });
    if (!claimed) return { status: 'duplicate' };
  } else {
    if (familyId && (await unresolvedAlreadyRecorded(database, familyId, eventId))) {
      return { status: 'duplicate' };
    }
    if (familyId) await database.insert(schema.auditLog).values(row(familyId));
  }
  const alert = deps.onUnresolvedRevoke ?? alertUnresolvedBillingRevoke;
  const posted = await alert({ eventId, reason });
  const opsAlert = posted ?? 'sent';
  console.warn('stripe billing: revoke unresolved', { eventId, reason, opsAlert });
  return { status: 'unresolved', reason, opsAlert };
}

async function isSubscriptionBlocked(
  database: Database,
  familyId: string,
  subscriptionId: string,
  deps: ApplyStripeBillingDeps,
): Promise<boolean> {
  if (deps.subscriptionBlocked) {
    return deps.subscriptionBlocked(familyId, subscriptionId);
  }
  const rows = await database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, 'billing_refund_ready'),
      ),
    )
    .limit(50);
  return rows.some((row) => auditSubscriptionId(row.after) === subscriptionId);
}

async function claimBlockedGrant(
  eventId: string,
  familyId: string,
  subscriptionId: string,
  database: Database,
): Promise<ApplyStripeBillingResult> {
  return database.transaction(async (tx) => {
    const claim = await tx
      .insert(schema.stripeBillingEvents)
      .values({ eventId })
      .onConflictDoNothing()
      .returning({ id: schema.stripeBillingEvents.id });
    if (claim.length === 0) {
      return { status: 'duplicate' };
    }
    const existing = await tx
      .select({ planTier: schema.families.planTier })
      .from(schema.families)
      .where(eq(schema.families.id, familyId))
      .limit(1);
    if (existing.length === 0) {
      return { status: 'blocked' };
    }
    await tx.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'billing_grant_blocked',
      targetTable: 'families',
      targetId: familyId,
      after: {
        stripeEventId: eventId,
        subscriptionId,
        prior: 'billing_refund_ready',
      },
    });
    return { status: 'blocked' };
  });
}

async function markRefundReady(
  event: unknown,
  eventId: string,
  decision: {
    priceIds: string[];
    reason: string;
    sessionId: string | null;
  },
  database: Database,
  priceTierMap: PriceTierMap,
  deps: ApplyStripeBillingDeps,
): Promise<ApplyStripeBillingResult> {
  const familyId = familyIdFromStripeEvent(event);
  const refs = stripeRefsFromStripeEvent(event);
  const env = deps.env ?? process.env;
  const settlesPlan = stripeBillingRevokeEnabled(env) && stripeRefundEndsSubscriptionEnabled(env);
  const claimed = await database.transaction(async (tx) => {
    const claim = await tx
      .insert(schema.stripeBillingEvents)
      .values({ eventId })
      .onConflictDoNothing()
      .returning({ id: schema.stripeBillingEvents.id });
    if (claim.length === 0) return false;
    if (!familyId) return true;
    const existing = await tx
      .select({ planTier: schema.families.planTier })
      .from(schema.families)
      .where(eq(schema.families.id, familyId))
      .limit(1);
    if (existing.length === 0) return true;
    await tx.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'billing_refund_ready',
      targetTable: 'families',
      targetId: familyId,
      after: {
        stripeEventId: eventId,
        sessionId: decision.sessionId,
        subscriptionId: refs.subscriptionId,
        priceIds: decision.priceIds,
        reason: decision.reason,
        refund: 'ready',
        autoRefund: false,
      },
    });
    // Moves the row version, so a settle already past its read cannot grant this subscription.
    if (settlesPlan) {
      await tx
        .update(schema.families)
        .set({ updatedAt: new Date() })
        .where(eq(schema.families.id, familyId));
    }
    return true;
  });
  if (!claimed) {
    // A crash right after the marker is corrected here, on the redelivery.
    if (settlesPlan && familyId) {
      await resettleAfterMarker(event, eventId, familyId, refs, database, priceTierMap, deps);
    }
    return { status: 'duplicate' };
  }
  const alert = deps.onDisallowedPrice ?? alertDisallowedCheckoutPrice;
  const posted = await alert({
    eventId,
    sessionId: decision.sessionId,
    priceIds: decision.priceIds,
    reason: decision.reason,
  });
  const opsAlert = posted ?? 'sent';
  console.warn('stripe billing: refund-ready ops alert', {
    eventId,
    sessionId: decision.sessionId,
    opsAlert,
  });
  if (settlesPlan && familyId) {
    await resettleAfterMarker(event, eventId, familyId, refs, database, priceTierMap, deps);
  }
  return { status: 'refund_ready', opsAlert };
}

async function resettleAfterMarker(
  event: unknown,
  eventId: string,
  familyId: string,
  refs: { customerId: string | null; subscriptionId: string | null },
  database: Database,
  priceTierMap: PriceTierMap,
  deps: ApplyStripeBillingDeps,
): Promise<void> {
  const claimKey = `${eventId}:refund_ready`;
  const settled = await settleFamilyPlan(
    familyId,
    lifecycleSignal(event, claimKey, refs, null),
    database,
    priceTierMap,
    deps,
  );
  if (settled.status === 'retry') {
    await writeHeldRow(
      familyId,
      claimKey,
      'resettle_failed',
      { subscriptionId: refs.subscriptionId, periodEnd: null, clearsOn: 'decision' },
      database,
      deps,
    );
  }
}

function auditSubscriptionId(after: unknown): string | null {
  if (typeof after !== 'object' || after === null || Array.isArray(after)) return null;
  const id = (after as { subscriptionId?: unknown }).subscriptionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function auditEventId(after: unknown): string | null {
  if (typeof after !== 'object' || after === null || Array.isArray(after)) return null;
  const id = (after as { stripeEventId?: unknown }).stripeEventId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}
