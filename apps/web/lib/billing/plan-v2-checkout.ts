import { schema } from '@hale/db';
import type { BillingCurrency, BillingPeriod } from '@hale/types';
import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { founderFamilyIdOrNull } from '~/lib/analytics/founder-family';
import { cookieHeaderHasAnalyticsOptOut } from '~/lib/analytics/opt-out';
import { adsContextFromRequest } from '~/lib/billing/ads-context';
import { familyAlreadySubscribed } from '~/lib/billing/already-subscribed';
import { attributionFromRequest } from '~/lib/billing/attribution';
import { billingWebhookReady } from '~/lib/billing/billing-live';
import { decideCheckoutCurrency } from '~/lib/billing/checkout-request';
import { checkoutMarketingOrigin } from '~/lib/billing/checkout-session';
import { createBillingCheckout } from '~/lib/billing/create-checkout';
import { familyPlusEnabled } from '~/lib/billing/flags';
import { claimFoundingSlot } from '~/lib/billing/founding-slot';
import {
  type PlanV2Sku,
  parsePlanV2SellTier,
  planV2PriceId,
  selectPlanV2Price,
} from '~/lib/billing/plan-v2-prices';
import { stripeCheckoutClientFromEnv } from '~/lib/billing/stripe-client';
import { db as defaultDb } from '~/lib/db';
import { MARKETING_SITE_URL } from '~/lib/legal-links';

const PERIODS: ReadonlySet<string> = new Set<BillingPeriod>(['monthly', 'annual']);

/**
 * Finishes a plan_v2 checkout after the route has authenticated the caller.
 * Old SKUs are refused. Family+ is 404 while FAMILY_PLUS_ENABLED is off.
 * An annual Family checkout claims a founding slot first; monthly and Family+
 * do not. There is no first-year line and no promo rewrite.
 */
export async function completePlanV2Checkout(input: {
  req: Request;
  familyId: string;
  externalAuthId: string;
  customerEmail: string | null;
  tierRaw: unknown;
  /** Join always sells a year. A signed-in body must say monthly or annual. */
  periodRaw: unknown;
  expectedCurrency: unknown;
  /** Already parsed. The request body cannot be read twice. */
  body: Record<string, unknown> | null;
  cancelUrl?: string;
  alreadyPaid: () => Promise<Response>;
}): Promise<Response> {
  const parsed = parsePlanV2SellTier(input.tierRaw);
  if (parsed.status === 'old_sku') {
    return NextResponse.json({ error: 'sku_retired' }, { status: 409 });
  }
  if (parsed.status !== 'ok') {
    return NextResponse.json({ error: 'invalid_tier' }, { status: 400 });
  }
  if (typeof input.periodRaw !== 'string' || !PERIODS.has(input.periodRaw)) {
    return NextResponse.json({ error: 'invalid_period' }, { status: 400 });
  }
  const period = input.periodRaw as BillingPeriod;
  const currencyDecision = decideCheckoutCurrency({
    countryHeader: input.req.headers.get('x-vercel-ip-country'),
    expectedCurrency: input.expectedCurrency,
  });
  if (currencyDecision.status !== 'ok') {
    return NextResponse.json(
      { error: currencyDecision.status },
      { status: currencyDecision.status === 'region_unsupported' ? 403 : 409 },
    );
  }

  const plusOn = familyPlusEnabled();
  if (parsed.tier === 'family_plus' && !plusOn) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  let foundingNumber: number | null = null;
  if (parsed.tier === 'family' && period === 'annual') {
    const currency = currencyDecision.currency;
    const foundingConfigured = priceConfigured('founding_family_annual', currency);
    const listConfigured = priceConfigured('family_annual', currency);
    if (!foundingConfigured && !listConfigured) {
      return NextResponse.json(
        { error: 'stripe_billing_not_live', reason: 'no_price' },
        { status: 501 },
      );
    }
    // A missing founding Price sells the list price and does not take a slot.
    // An already-paid family does not take one either.
    if (foundingConfigured) {
      const household = await paidHousehold(input.familyId);
      if (household === 'missing') {
        return NextResponse.json({ error: 'no_family' }, { status: 404 });
      }
      if (household === 'subscribed') return input.alreadyPaid();
      const claim = await claimFoundingSlot(defaultDb(), input.familyId);
      foundingNumber = claim.status === 'founding' ? claim.foundingNumber : null;
    }
  }
  const selected = selectPlanV2Price({
    tier: parsed.tier,
    currency: currencyDecision.currency,
    period,
    foundingNumber,
    familyPlusEnabled: plusOn,
  });
  if (selected.status === 'unavailable') {
    if (selected.reason === 'flag_off') {
      return NextResponse.json({ error: 'not_found' }, { status: 404 });
    }
    return NextResponse.json(
      { error: 'stripe_billing_not_live', reason: selected.reason },
      { status: 501 },
    );
  }

  const client = stripeCheckoutClientFromEnv();
  const origin = process.env.APP_URL;
  if (!client || !origin) {
    return NextResponse.json({ error: 'stripe_billing_not_live' }, { status: 501 });
  }
  const webhook = await billingWebhookReady(defaultDb());
  if (!webhook.ready) {
    return NextResponse.json(
      { error: 'stripe_billing_not_live', reason: webhook.reason },
      { status: 501 },
    );
  }

  const url = new URL(input.req.url);
  const attribution = attributionFromRequest({
    cookieHeader: input.req.headers.get('cookie'),
    search: url.searchParams,
    body: input.body,
  });
  const adsContext = adsContextFromRequest({
    cookieHeader: input.req.headers.get('cookie'),
    headers: input.req.headers,
    fbclid: attribution.fbclid ?? null,
  });

  try {
    const result = await createBillingCheckout({
      tier: selected.planTier,
      period: selected.period,
      priceId: selected.priceId,
      sku: selected.sku,
      currency: selected.currency,
      planV2: true,
      attribution,
      adsContext,
      analyticsCity: input.req.headers.get('x-vercel-ip-city'),
      founderFamilyId: await founderFamilyIdOrNull(defaultDb()),
      externalAuthId: input.externalAuthId,
      familyId: input.familyId,
      customerEmail: input.customerEmail,
      database: defaultDb(),
      client,
      origin,
      marketingOrigin: checkoutMarketingOrigin(MARKETING_SITE_URL, process.env),
      cancelUrl: input.cancelUrl,
      analyticsOptOut: cookieHeaderHasAnalyticsOptOut(input.req.headers.get('cookie')),
    });
    if (result.status === 'not_found') {
      return NextResponse.json({ error: 'no_family' }, { status: 404 });
    }
    if (result.status === 'already_paid') return input.alreadyPaid();
    if (result.status === 'founding_only') {
      return NextResponse.json({ error: 'founding_unavailable' }, { status: 409 });
    }
    return NextResponse.json({ url: result.url }, { status: 200 });
  } catch {
    return NextResponse.json({ error: 'stripe_checkout_failed' }, { status: 502 });
  }
}

function priceConfigured(sku: PlanV2Sku, currency: BillingCurrency): boolean {
  return planV2PriceId(sku, currency) !== null;
}

/** A paid household must not consume a founding slot on a checkout it cannot start. */
async function paidHousehold(familyId: string): Promise<'missing' | 'subscribed' | 'open'> {
  const [family] = await defaultDb()
    .select({ planTier: schema.families.planTier })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  if (!family) return 'missing';
  if (familyAlreadySubscribed(family)) return 'subscribed';
  return 'open';
}
