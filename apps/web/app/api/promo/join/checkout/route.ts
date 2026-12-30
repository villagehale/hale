import { readPricingV2 } from '@hale/flags';
import { resolveBlackFridayNow } from '@hale/types';
import { NextResponse } from 'next/server';
import { founderFamilyIdOrNull } from '~/lib/analytics/founder-family';
import { cookieHeaderHasAnalyticsOptOut } from '~/lib/analytics/opt-out';
import { adsContextFromRequest } from '~/lib/billing/ads-context';
import { attributionFromRequest } from '~/lib/billing/attribution';
import { billingWebhookReady } from '~/lib/billing/billing-live';
import { alreadyPaidParentHasThread } from '~/lib/billing/checkout-payer';
import { decideCheckoutCurrency, decideCheckoutTier } from '~/lib/billing/checkout-request';
import { checkoutMarketingOrigin } from '~/lib/billing/checkout-session';
import { createBillingCheckout } from '~/lib/billing/create-checkout';
import { familySaleCheckoutOpen, pricingV2Killed } from '~/lib/billing/family-sale';
import { holidayPromoEnabled } from '~/lib/billing/flags';
import { completePlanV2Checkout } from '~/lib/billing/plan-v2-checkout';
import { foundingWindowOpen } from '~/lib/billing/prices';
import { isPromoAnnualSku, paidTierFromSku, resolveCheckoutPrice } from '~/lib/billing/prices';
import { newVisitorFoundingAllowedFromRequest } from '~/lib/billing/promo-access';
import { PROMO_JOIN_COOKIE, readPromoJoinBinding } from '~/lib/billing/promo-join-cookie';
import {
  promoPreviewCookieFromHeader,
  promoPreviewTokenFromSearch,
  promoPreviewTokenMatches,
  readPromoPreviewCookie,
} from '~/lib/billing/promo-preview';
import { stripeCheckoutClientFromEnv } from '~/lib/billing/stripe-client';
import { db as defaultDb } from '~/lib/db';
import { MARKETING_SITE_URL } from '~/lib/legal-links';

export const runtime = 'nodejs';

/**
 * POST /api/promo/join/checkout — Stripe Checkout for the pending family bound
 * by the join cookie. No Auth.js session: the parent has not texted Hale yet.
 * pricing_v2 on sells Family through the same checkout as the signed-in route.
 * Off, or refused because a Family price id is blank, the holiday path below
 * is unchanged. PLAN_V2_ENABLED does not choose this path.
 */
export async function POST(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const now = resolveBlackFridayNow({
    now: new Date(),
    env: process.env,
    bf: url.searchParams.get('bf'),
    bfNow: url.searchParams.get('bf_now'),
  });
  const pricing = await readPricingV2();
  if (!foundingWindowOpen(now) && pricingV2Killed()) {
    return NextResponse.json(
      { error: 'stripe_billing_not_live', reason: 'flag_off' },
      { status: 501 },
    );
  }
  const cutoffPassed = !foundingWindowOpen(now);
  const clockFamily = familySaleCheckoutOpen(now) && holidayPromoEnabled();
  if (pricing.enabled || clockFamily) return postPlanV2(req, { familyOnly: cutoffPassed });
  const token = promoPreviewTokenFromSearch(url.searchParams);
  if (!newVisitorFoundingAllowedFromRequest(req, now)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  const cookieHeader = req.headers.get('cookie');
  const raw = cookieValue(cookieHeader, PROMO_JOIN_COOKIE);
  const binding = readPromoJoinBinding(raw ?? undefined);
  if (!binding) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }

  const origin = process.env.APP_URL;
  const client = stripeCheckoutClientFromEnv();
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

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const tierDecision = decideCheckoutTier(body?.tier ?? body?.plan);
  if (tierDecision.status === 'invalid_tier') {
    return NextResponse.json({ error: 'invalid_tier' }, { status: 400 });
  }
  const tier = tierDecision.tier;
  const currencyDecision = decideCheckoutCurrency({
    countryHeader: req.headers.get('x-vercel-ip-country'),
    expectedCurrency: body?.expectedCurrency,
  });
  if (currencyDecision.status !== 'ok') {
    return NextResponse.json(
      { error: currencyDecision.status },
      { status: currencyDecision.status === 'region_unsupported' ? 403 : 409 },
    );
  }
  const currency = currencyDecision.currency;
  const selected = resolveCheckoutPrice({
    currency,
    period: 'annual',
    now,
    preview:
      promoPreviewTokenMatches(token) ||
      readPromoPreviewCookie(promoPreviewCookieFromHeader(cookieHeader)),
    tier,
  });
  if (selected.status === 'unavailable' || !isPromoAnnualSku(selected.price.sku)) {
    return NextResponse.json(
      {
        error: 'stripe_billing_not_live',
        reason: selected.status === 'unavailable' ? selected.reason : 'not_promo',
      },
      { status: 501 },
    );
  }
  const attribution = attributionFromRequest({
    cookieHeader,
    search: url.searchParams,
    body,
  });
  const adsContext = adsContextFromRequest({
    cookieHeader,
    headers: req.headers,
    fbclid: attribution.fbclid ?? null,
  });

  try {
    const result = await createBillingCheckout({
      tier: paidTierFromSku(selected.price.sku),
      period: selected.price.period,
      priceId: selected.price.priceId,
      sku: selected.price.sku,
      currency: selected.price.currency,
      attribution,
      adsContext,
      analyticsCity: req.headers.get('x-vercel-ip-city'),
      founderFamilyId: await founderFamilyIdOrNull(defaultDb()),
      externalAuthId: binding.externalAuthId,
      familyId: binding.familyId,
      customerEmail: null,
      database: defaultDb(),
      client,
      origin,
      marketingOrigin: checkoutMarketingOrigin(MARKETING_SITE_URL, process.env),
      cancelUrl: `${origin}/join?checkout=cancelled`,
      analyticsOptOut: cookieHeaderHasAnalyticsOptOut(cookieHeader),
    });
    if (result.status === 'not_found') {
      return NextResponse.json({ error: 'no_family' }, { status: 404 });
    }
    if (result.status === 'already_paid') {
      const hasThread = await alreadyPaidParentHasThread(
        defaultDb(),
        binding.familyId,
        binding.userId,
      );
      return NextResponse.json(
        { error: 'already_paid', ...(hasThread === false ? {} : { hasThread }) },
        { status: 409 },
      );
    }
    if (result.status === 'founding_only') {
      return NextResponse.json({ error: 'founding_unavailable' }, { status: 409 });
    }
    return NextResponse.json({ url: result.url }, { status: 200 });
  } catch {
    return NextResponse.json({ error: 'stripe_checkout_failed' }, { status: 502 });
  }
}

async function postPlanV2(req: Request, options?: { familyOnly?: boolean }): Promise<Response> {
  const cookieHeader = req.headers.get('cookie');
  const binding = readPromoJoinBinding(cookieValue(cookieHeader, PROMO_JOIN_COOKIE) ?? undefined);
  if (!binding) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  const origin = process.env.APP_URL;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const tierRaw = body?.tier ?? body?.plan;
  return completePlanV2Checkout({
    req,
    familyId: binding.familyId,
    externalAuthId: binding.externalAuthId,
    customerEmail: null,
    tierRaw: tierRaw === undefined || tierRaw === null ? 'family' : tierRaw,
    periodRaw: 'annual',
    expectedCurrency: body?.expectedCurrency,
    body,
    cancelUrl: origin ? `${origin}/join?checkout=cancelled` : undefined,
    alreadyPaid: async () => {
      const hasThread = await alreadyPaidParentHasThread(
        defaultDb(),
        binding.familyId,
        binding.userId,
      );
      return NextResponse.json(
        { error: 'already_paid', ...(hasThread === false ? {} : { hasThread }) },
        { status: 409 },
      );
    },
    familyOnly: options?.familyOnly,
  });
}

function cookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}
