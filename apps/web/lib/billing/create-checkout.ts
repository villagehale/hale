import { type Database, schema } from '@hale/db';
import {
  type Attribution,
  type BillingCurrency,
  type BillingPeriod,
  analyticsRequestSkipped,
  isInternalTraffic,
} from '@hale/types';
import { eq } from 'drizzle-orm';
import { type FunnelSender, captureFunnelEvent, posthogFunnelSender } from '~/lib/analytics/funnel';
import { requireUserIdForUser, resolveFamilyForUser } from '~/lib/family';
import { type OpsPage, type OpsPagerOutcome, pageOps } from '~/lib/monitoring/failure-page';
import type { PaidTier } from '~/lib/webhooks/stripe-billing';
import type { AdsCheckoutContext } from './ads-context.js';
import { familyAlreadySubscribed } from './already-subscribed.js';
import { mintCheckoutProof } from './checkout-proof.js';
import { checkoutCancelUrl, checkoutSuccessUrl } from './checkout-session.js';
import {
  checkoutSuccessStatesEnabled,
  holidayPromoEnabled,
  oneOpenCheckoutEnabled,
} from './flags.js';
import { createOneOpenCheckout, settleCloseAfterAnswer } from './one-open-checkout.js';
import {
  type CheckoutSku,
  foundingWindowOpen,
  isPromoAnnualSku,
  isPromoPriceId,
} from './prices.js';
import { isPromoPreviewFamily } from './promo-preview.js';
import type { CheckoutSessionParams, StripeCheckoutClient } from './stripe-client.js';

/**
 * Creates a Stripe Checkout session for the caller's family and records the
 * billing intent (rule #6). Pure of env/auth reads — the route owns the auth gate,
 * the Stripe-configured gate, and price/client/identity resolution, then injects
 * them here — so this is exercised with fakes (no live Stripe, no real DB).
 *
 * Returns not_found (and creates nothing) when the caller has no family, matching
 * the other family-scoped mutations. already_paid when the family is on plus or
 * family — a leftover stripeSubscriptionId after cancel/delete is not live.
 * Duplicate live subscriptions are blocked by that tier check plus reusing the
 * Stripe Customer, and with ONE_OPEN_CHECKOUT_ENABLED by holding at most one payable
 * session per family (one-open-checkout.ts). The audit row is the billing intent,
 * written once the session is created.
 */
export type CreateBillingCheckoutResult =
  | { status: 'created'; url: string }
  | { status: 'not_found' }
  | { status: 'already_paid' }
  | { status: 'founding_only' };

export { familyAlreadySubscribed } from './already-subscribed.js';

export async function createBillingCheckout(input: {
  tier: PaidTier;
  period: BillingPeriod;
  priceId: string;
  externalAuthId: string;
  /**
   * Prefills the Stripe page, and is allowed to be absent. A family that arrived by
   * text has no address on file (`users.email` is NULL by construction), and refusing
   * checkout over that would lock every phone-born family out of paying forever —
   * Stripe collects one on its own page instead, which is where a billing address
   * belongs anyway.
   */
  customerEmail: string | null;
  database: Database;
  client: StripeCheckoutClient;
  origin: string;
  /** Marketing origin — Google Ads gtag lives on villagehale.com, not the app. */
  marketingOrigin: string;
  sku?: CheckoutSku;
  currency?: BillingCurrency;
  attribution?: Attribution;
  adsContext?: AdsCheckoutContext;
  /** When set, skip the session family lookup (the ads new-visitor path). */
  familyId?: string;
  /**
   * Defaults to the settings billing hash. The public join page passes a cancel
   * URL back to /join. With CHECKOUT_SUCCESS_STATES_ENABLED every checkout
   * cancels to the pricing page instead.
   */
  cancelUrl?: string;
  now?: Date;
  env?: Record<string, string | undefined>;
  /** checkout_started goes out through this; defaults to PostHog. */
  funnel?: FunnelSender;
  /**
   * The app's analytics opt-out cookie was on this request. Checkout still
   * proceeds; the family-linked PostHog event does not.
   */
  analyticsOptOut?: boolean;
  /** How this reaches #ops under ONE_OPEN_CHECKOUT_ENABLED. */
  page?: (database: Database, page: OpsPage) => Promise<OpsPagerOutcome>;
  /** Vercel `x-vercel-ip-city`, when the route has it. A datacenter city skips analytics. */
  analyticsCity?: string | null;
  /** The founder's family, resolved by the route. Matching this family is internal. */
  founderFamilyId?: string | null;
  /**
   * Plan v2 already chose a Family, Family+, or founding Price. The promo
   * window does not rewrite it, and there is no first-year schedule on it.
   */
  planV2?: boolean;
}): Promise<CreateBillingCheckoutResult> {
  const {
    tier,
    period,
    priceId,
    externalAuthId,
    customerEmail,
    database,
    client,
    origin,
    marketingOrigin,
    sku,
    currency,
    attribution,
    adsContext,
  } = input;

  const familyId = input.familyId ?? (await resolveFamilyForUser(externalAuthId, database));
  if (!familyId) {
    return { status: 'not_found' };
  }
  const userId = await requireUserIdForUser(externalAuthId, database);

  const [family] = await database
    .select({
      planTier: schema.families.planTier,
      stripeSubscriptionId: schema.families.stripeSubscriptionId,
      stripeCustomerId: schema.families.stripeCustomerId,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  if (!family) {
    return { status: 'not_found' };
  }
  const env = input.env ?? process.env;
  /** Every answer without a checkout: most of them never read the family's last session. */
  const refused = <T>(result: T): T => {
    if (oneOpenCheckoutEnabled(env)) settleCloseAfterAnswer({ database, client, familyId });
    return result;
  };
  if (familyAlreadySubscribed(family)) {
    return refused({ status: 'already_paid' });
  }

  const now = input.now ?? new Date();
  const promoActive =
    foundingWindowOpen(now, env) &&
    (holidayPromoEnabled(env) || isPromoPreviewFamily(familyId, env));
  if (!input.planV2 && promoActive && (!isPromoPriceId(priceId, env) || period !== 'annual')) {
    return refused({ status: 'founding_only' });
  }

  const proof = mintCheckoutProof();
  const params: CheckoutSessionParams = {
    priceId,
    familyId,
    tier,
    period,
    successUrl: checkoutSuccessUrl(marketingOrigin, proof.nonce),
    proofHash: proof.hash,
    cancelUrl: checkoutSuccessStatesEnabled(env)
      ? checkoutCancelUrl(marketingOrigin)
      : (input.cancelUrl ??
        (sku && isPromoAnnualSku(sku)
          ? `${origin}/settings/founding?checkout=cancelled`
          : `${origin}/settings?checkout=cancelled#billing`)),
    customerEmail: family.stripeCustomerId ? null : customerEmail,
    customerId: family.stripeCustomerId,
    sku,
    currency,
    attribution,
    adsContext,
  };
  const audit = { tier, period, sku: sku ?? null, currency: currency ?? null };

  let url: string;
  let opened = true;
  if (oneOpenCheckoutEnabled(env)) {
    const result = await createOneOpenCheckout({
      database,
      client,
      familyId,
      userId,
      params,
      audit,
      page: input.page ?? pageOps,
    });
    if (result.status !== 'created') return refused(result);
    url = result.url;
    opened = !result.reused;
  } else {
    ({ url } = await client.createCheckoutSession(params));
    await database.insert(schema.auditLog).values({
      familyId,
      actor: userId,
      actionTaken: 'billing_checkout_started',
      targetTable: 'families',
      targetId: familyId,
      after: audit,
    });
  }

  if (opened && !input.analyticsOptOut) {
    const skipped = analyticsRequestSkipped({
      userAgent: adsContext?.clientUserAgent,
      ip: adsContext?.clientIp,
      city: input.analyticsCity,
    });
    if (skipped) {
      console.info('analytics: checkout_started skipped', { reason: skipped });
    } else {
      const internal = isInternalTraffic({
        attribution,
        userAgent: adsContext?.clientUserAgent,
        founderFamily: Boolean(input.founderFamilyId && input.founderFamilyId === familyId),
      });
      await captureFunnelEvent(
        {
          event: 'checkout_started',
          familyId,
          attribution: attribution ?? {},
          properties: {
            plan: tier,
            period,
            ...(adsContext?.clientIp ? { $ip: adsContext.clientIp } : {}),
            ...(adsContext?.clientUserAgent ? { $raw_user_agent: adsContext.clientUserAgent } : {}),
            ...(internal ? { is_internal: true } : {}),
          },
          ...(internal ? { set: { is_internal: true } } : {}),
        },
        { sender: input.funnel ?? posthogFunnelSender, env },
      );
    }
  }

  return { status: 'created', url };
}
