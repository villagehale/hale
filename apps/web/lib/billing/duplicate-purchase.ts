import { type Database, schema } from '@hale/db';
import { type SQL, type SQLWrapper, and, asc, eq, gt, isNotNull, lt, sql } from 'drizzle-orm';
import {
  CLAIM_EPOCH,
  OPS_PAGE_ROUTE,
  type OpsPager,
  recordErasureBillingNotEnded,
} from '~/lib/monitoring/failure-page';
import { ENDED_SUBSCRIPTION, LIVE_SUBSCRIPTION } from '~/lib/webhooks/stripe-billing';
import { familyAlreadySubscribed } from './already-subscribed';
import { duplicatePurchaseRecancelEnabled } from './flags';
import { pinnedGet, stripePlanReaderFromEnv } from './stripe-charge-context';

/**
 * VIL-835 · a family on a paid plan that buys again on /pricing is left with two
 * subscriptions, and the confirmation asks Stripe to end the new one. Stripe can refuse, the
 * answer can be lost and the process can end, so the confirmation's audit row with no
 * billing_subscription_ended row beside it is a subscription nobody has shown ended.
 *
 * Every failure-page run reads those at Stripe. One that has ended is put on record, and no
 * one is paged. One that has not is paged, and with DUPLICATE_PURCHASE_RECANCEL_ENABLED on is
 * asked for again first. That ask takes a plan away on nobody's tap, so it is made only
 * while the family is on a paid plan, the subscription on its row is another one, and Stripe
 * itself shows that other one live, paid and not set to end: the row can still say paid after
 * it has ended, and then the duplicate is the only plan the parent has. Anything else is for
 * the person paged.
 *
 * Older than three days it is left alone: by then somebody may have swapped the two by hand.
 */

const PAGE_SITE = 'checkout_duplicate_payment';
/** The confirmation's own cancel is still on its way. */
const GRACE_MS = 2 * 60_000;
const WINDOW_MS = 72 * 3_600_000;
/** Stripe's part of a run that the function's own time limit would otherwise cut. */
const STRIPE_BUDGET_MS = 12_000;
/** Kept in rate_limits, like a page's claim, and released when its run is done with it. */
const LEASE_ROUTE = 'billing:duplicate-purchase';
/** Longer than a run can live, so only a run that died leaves one to be taken over. */
const LEASE_SECONDS = 120;
/** A page's claim carries only the hour it was made in, so a claim that began under two hours
 * ago can be a page of the last sixty minutes. */
const RECENT_PAGE_MS = 2 * 3_600_000;

interface DuplicatePurchase {
  familyId: string;
  subscriptionId: string;
}

interface Stripe {
  env?: Record<string, string | undefined>;
  stripeFetch?: typeof fetch;
}

interface AtStripe {
  status: string;
  /** Set to end, though it is live today. */
  ending: boolean;
}

/** Null without a key, and when Stripe names no status. */
async function subscriptionAtStripe(
  subscriptionId: string,
  { env = process.env, stripeFetch = fetch }: Stripe,
): Promise<AtStripe | null> {
  const secret = env.STRIPE_SECRET_KEY?.trim();
  if (!secret) return null;
  const path = `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`;
  const { status, cancel_at, cancel_at_period_end } = await pinnedGet(secret, path, stripeFetch);
  if (typeof status !== 'string') return null;
  return { status, ending: cancel_at_period_end === true || typeof cancel_at === 'number' };
}

/** A run that listed the purchase before another settled it adds no second row. */
async function recordEnded(database: Database, purchase: DuplicatePurchase): Promise<void> {
  const { familyId, subscriptionId } = purchase;
  await database.execute(sql`
    insert into audit_log (family_id, actor, action_taken, target_table, target_id, after)
    select ${familyId}::uuid, 'system', 'billing_subscription_ended', 'families',
      ${familyId}::uuid,
      jsonb_build_object(
        'subscriptionId', ${subscriptionId}::text, 'reason', 'duplicate_purchase'
      )
    where not exists (
      select 1 from audit_log
      where family_id = ${familyId}::uuid
        and action_taken = 'billing_subscription_ended'
        and after->>'subscriptionId' = ${subscriptionId}::text
    )
  `);
  console.info({ event: 'pricing_checkout_cancel' }, 'pricing checkout');
}

/**
 * Asks Stripe to end a duplicate, and puts it on record once Stripe shows it ended. Stripe is
 * read after a yes too: a cancel it has accepted may not have happened.
 */
export async function endDuplicateSubscription(
  database: Database,
  purchase: DuplicatePurchase,
  stripe: Stripe = {},
): Promise<'ended' | 'not_configured' | 'not_ended'> {
  const reader = stripePlanReaderFromEnv(stripe.env, stripe.stripeFetch);
  if (!reader) {
    console.warn(
      { event: 'pricing_checkout_cancel_skipped', reason: 'not_configured' },
      'pricing checkout',
    );
    return 'not_configured';
  }
  let read: AtStripe | null = null;
  try {
    await reader.cancelSubscription(purchase.subscriptionId);
    read = await subscriptionAtStripe(purchase.subscriptionId, stripe);
  } catch (err) {
    logNotEnded(err);
    return 'not_ended';
  }
  if (!read || !ENDED_SUBSCRIPTION.has(read.status)) {
    logNotEnded();
    return 'not_ended';
  }
  await recordEnded(database, purchase);
  return 'ended';
}

function logNotEnded(err?: unknown): void {
  console.warn(
    {
      event: 'pricing_checkout_cancel_failed',
      ...(err !== undefined ? { name: err instanceof Error ? err.name : 'unknown' } : {}),
    },
    'pricing checkout',
  );
}

/** Confirmed as a duplicate, and not on record as ended. */
function openDuplicate(purchase: {
  familyId: string | SQLWrapper;
  sessionId: string | SQLWrapper;
  subscriptionId: string | SQLWrapper;
}): SQL<boolean> {
  return sql<boolean>`(
    exists (
      select 1 from audit_log confirmed
      where confirmed.family_id = ${purchase.familyId}
        and confirmed.action_taken = 'pricing_checkout_duplicate'
        and confirmed.after->>'sessionId' = ${purchase.sessionId}
    )
    and not exists (
      select 1 from audit_log ended
      where ended.family_id = ${purchase.familyId}
        and ended.action_taken = 'billing_subscription_ended'
        and ended.after->>'subscriptionId' = ${purchase.subscriptionId}
    )
  )`;
}

export interface DuplicatePurchaseSweep {
  /** On record as ended by this run. */
  ended: number;
  /** Not shown ended. Paged, unless #ops heard within the hour. */
  open: number;
  /** Another run has it. */
  busy: number;
  /** A read or a write of Hale's own threw. */
  failed: number;
}

export async function sweepDuplicatePurchases(
  database: Database,
  { now, pager, ...deps }: { now: Date; pager: OpsPager } & Stripe,
): Promise<DuplicatePurchaseSweep> {
  const purchase = schema.pricingCheckoutPayments;
  const owed = await database
    .select({
      id: purchase.id,
      tier: purchase.tier,
      familyId: sql<string>`${purchase.boundFamilyId}`,
      subscriptionId: sql<string>`${purchase.stripeSubscriptionId}`,
    })
    .from(purchase)
    .where(
      and(
        isNotNull(purchase.stripeSubscriptionId),
        lt(purchase.boundAt, new Date(now.getTime() - GRACE_MS)),
        gt(purchase.boundAt, new Date(now.getTime() - WINDOW_MS)),
        openDuplicate({
          familyId: purchase.boundFamilyId,
          sessionId: purchase.stripeSessionId,
          subscriptionId: purchase.stripeSubscriptionId,
        }),
      ),
    )
    .orderBy(asc(purchase.boundAt));
  const counts: DuplicatePurchaseSweep = { ended: 0, open: 0, busy: 0, failed: 0 };
  const stripe = { ...deps, stripeFetch: withinBudget(deps.stripeFetch ?? fetch) };
  for (const row of owed) {
    try {
      const outcome = await settle(database, row, now, stripe);
      counts[outcome] += 1;
      if (outcome === 'open') await pageOpen(database, row, now, pager);
    } catch (err) {
      counts.failed += 1;
      console.error(
        { err: err instanceof Error ? err.name : 'unknown' },
        'failure page: a duplicate purchase could not be settled',
      );
    }
  }
  return counts;
}

function withinBudget(stripeFetch: typeof fetch): typeof fetch {
  const budget = AbortSignal.timeout(STRIPE_BUDGET_MS);
  return (input, init) =>
    stripeFetch(input, {
      ...init,
      signal: AbortSignal.any([budget, ...(init?.signal ? [init.signal] : [])]),
    });
}

interface OwedPurchase extends DuplicatePurchase {
  id: string;
  tier: 'plus' | 'family';
}

async function settle(
  database: Database,
  purchase: OwedPurchase,
  now: Date,
  stripe: Stripe,
): Promise<'ended' | 'open' | 'busy'> {
  const stamp = Math.floor(now.getTime() / 1000);
  if (!(await takeLease(database, purchase.id, stamp))) return 'busy';
  try {
    // Before anything is cancelled: a yes whose process ended, or a cancel made by hand.
    const read = await readSubscription(purchase.subscriptionId, stripe);
    if (read === null) return 'open';
    if (ENDED_SUBSCRIPTION.has(read.status)) {
      await recordEnded(database, purchase);
      return 'ended';
    }
    if (!duplicatePurchaseRecancelEnabled(stripe.env)) return 'open';
    if (!(await holdsAnotherLivePlan(database, purchase, stripe))) return 'open';
    const asked = await endDuplicateSubscription(database, purchase, stripe);
    return asked === 'ended' ? 'ended' : 'open';
  } finally {
    await releaseLease(database, purchase.id, stamp);
  }
}

async function holdsAnotherLivePlan(
  database: Database,
  { familyId, subscriptionId }: OwedPurchase,
  stripe: Stripe,
): Promise<boolean> {
  const family = await planOf(database, familyId);
  if (!family || !familyAlreadySubscribed(family)) return false;
  const stored = family.stripeSubscriptionId;
  if (!stored || stored === subscriptionId) return false;
  const plan = await readSubscription(stored, stripe);
  if (plan === null || !LIVE_SUBSCRIPTION.has(plan.status)) return false;
  // Failing or about to end, it may not be the one to leave the parent with.
  return plan.status !== 'past_due' && !plan.ending;
}

/** A Stripe that does not answer has shown nothing: neither ended nor live. */
async function readSubscription(subscriptionId: string, stripe: Stripe): Promise<AtStripe | null> {
  try {
    return await subscriptionAtStripe(subscriptionId, stripe);
  } catch (err) {
    console.warn(
      {
        event: 'pricing_checkout_duplicate_unread',
        name: err instanceof Error ? err.name : 'unknown',
      },
      'pricing checkout',
    );
    return null;
  }
}

async function planOf(database: Database, familyId: string) {
  const [family] = await database
    .select({
      planTier: schema.families.planTier,
      stripeSubscriptionId: schema.families.stripeSubscriptionId,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  return family ?? null;
}

async function pageOpen(
  database: Database,
  { familyId, tier }: OwedPurchase,
  now: Date,
  pager: OpsPager,
): Promise<void> {
  const claims = schema.rateLimits;
  const [recent] = await database
    .select({ id: claims.id })
    .from(claims)
    .where(
      and(
        eq(claims.route, OPS_PAGE_ROUTE),
        eq(claims.identifier, `${PAGE_SITE}:${familyId}`),
        gt(claims.windowStart, new Date(now.getTime() - RECENT_PAGE_MS)),
      ),
    )
    .limit(1);
  if (recent) return;
  const family = await planOf(database, familyId);
  if (!family) return;
  const transition = family.planTier === tier ? 'same_plan' : 'other_plan';
  await pager.page({ site: PAGE_SITE, facts: { transition }, ref: familyId });
}

async function takeLease(database: Database, purchaseId: string, stamp: number): Promise<boolean> {
  const leases = schema.rateLimits;
  const taken = await database
    .insert(leases)
    .values({
      identifier: purchaseId,
      route: LEASE_ROUTE,
      windowStart: CLAIM_EPOCH,
      count: stamp,
    })
    .onConflictDoUpdate({
      target: [leases.identifier, leases.route, leases.windowStart],
      set: { count: stamp },
      setWhere: lt(leases.count, stamp - LEASE_SECONDS),
    })
    .returning({ id: leases.id });
  return taken.length > 0;
}

async function releaseLease(database: Database, purchaseId: string, stamp: number): Promise<void> {
  const leases = schema.rateLimits;
  await database
    .delete(leases)
    .where(
      and(
        eq(leases.identifier, purchaseId),
        eq(leases.route, LEASE_ROUTE),
        eq(leases.windowStart, CLAIM_EPOCH),
        eq(leases.count, stamp),
      ),
    );
}

/**
 * In the transaction that erases a family's purchases while nothing ends its subscriptions
 * (the refund flags are off): the row is the last thing in Hale that names an open duplicate,
 * so the page that names it is owed before the row is gone.
 */
export async function recordErasedOpenDuplicates(
  tx: Database,
  familyId: string,
  erased: ReadonlyArray<{
    sessionId: string;
    subscriptionId: string | null;
  }>,
): Promise<void> {
  const open: string[] = [];
  for (const { sessionId, subscriptionId } of erased) {
    if (!subscriptionId) continue;
    const [found] = await tx
      .select({ id: schema.families.id })
      .from(schema.families)
      .where(
        and(
          eq(schema.families.id, familyId),
          openDuplicate({ familyId, sessionId, subscriptionId }),
        ),
      );
    if (found) open.push(subscriptionId);
  }
  if (open.length === 0) return;
  await recordErasureBillingNotEnded(tx, {
    familyId,
    reason: 'duplicate_purchase_open',
    subscriptionIds: open,
  });
}
