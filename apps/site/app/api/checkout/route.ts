import {
  analyticsFallbackIdFromSeed,
  analyticsRequestSkipped,
  isFamilySaleOpen,
  isInternalTraffic,
  parseFoundingPromoEndsAt,
  resolveBlackFridayNow,
} from '@hale/types';
import { NextResponse } from 'next/server';
import { adsCurrency, metaEventSourceUrl, sendSiteMetaCapi } from '~/lib/analytics/meta-capi';
import { captureSiteCheckoutStarted } from '~/lib/analytics/server-capture';
import { adsContextFromRequest } from '~/lib/billing/ads-context';
import { CHECKOUT_JSON_HEADER } from '~/lib/billing/checkout-client';
import { checkoutSetCookies, mintCheckoutProof } from '~/lib/billing/checkout-cookie';
import {
  type CheckoutTap,
  checkoutRefOf,
  checkoutTapFromRequest,
  createStripeCheckoutSession,
  idsOfConsentedFetch,
  isOpenTabCheckout,
  isReplayedSession,
  localeOfReferer,
  redirectToPricing,
  tapAlreadySpent,
} from '~/lib/billing/checkout-tap';
import {
  CHECKOUT_SESSION_ID_PLACEHOLDER,
  attributionFromCheckoutUrl,
  directCheckoutCancelUrl,
  directCheckoutForm,
  directCheckoutInterval,
  directCheckoutPlan,
  directCheckoutRegion,
  directCheckoutSuccessUrl,
  directCheckoutTier,
  isCheckoutPrefetch,
  selectDirectCheckoutPrice,
  selectDirectMonthlyPrice,
  stripeHostedCheckoutUrl,
} from '~/lib/billing/direct-checkout';
import {
  type FamilyCheckoutPrice,
  familySaleCheckoutOpen,
  pricingV2Killed,
  selectFamilyCheckoutPrice,
} from '~/lib/billing/family-checkout';
import { familySaleCopyOpen } from '~/lib/billing/plain-price';
import {
  type HeldCheckout,
  heldCheckoutCookie,
  oneOpenCheckoutEnabled,
  settleHeldCheckout,
} from '~/lib/billing/held-checkout';
import { visitorCurrencyFromHeaders } from '~/lib/billing/visitor-currency';

export const dynamic = 'force-dynamic';

/**
 * Preview can ask for CA or US. Vercel overwrites the geo header from the
 * caller IP, so a query is the only way to open both currencies from one
 * machine. Production ignores it and uses the edge country.
 */
function currencyHeaders(request: Request, url: URL): Headers {
  const headers = new Headers(request.headers);
  if (process.env.VERCEL_ENV === 'production') return headers;
  const country = url.searchParams.get('country')?.trim().toUpperCase();
  if (country === 'CA' || country === 'US') headers.set('x-vercel-ip-country', country);
  return headers;
}

/**
 * A same-origin click fetch that carries both PostHog ids. A plain GET, a
 * prefetch, and a link unfurl are none of these, so they create no session.
 */
function isBrowserClickCheckout(request: Request): boolean {
  if (!isOpenTabCheckout(request)) return false;
  const ids = idsOfConsentedFetch(request);
  return Boolean(ids?.distinctId && ids.sessionId);
}

/**
 * The href of the Plus and Max buttons. Link previews, crawlers and prefetches
 * request it too. A GET creates a session only for a real click that sends the
 * browser's distinct id and session id (VIL-782, VIL-903).
 */
export async function GET(request: Request): Promise<Response> {
  if (isCheckoutPrefetch(request)) return new NextResponse(null, { status: 204 });
  if (!isBrowserClickCheckout(request)) return redirectToPricing(request);
  return openCheckoutSession(request, null);
}

/** A tap on a sale button. The tap is what creates the session. */
export async function POST(request: Request): Promise<Response> {
  const tap = await checkoutTapFromRequest(request);
  if (!tap) return redirectToPricing(request);
  return openCheckoutSession(request, tap);
}

/**
 * The one place this site creates a Checkout Session. Nothing is created before
 * Stripe: no code, no account. The browser is sent to Checkout.
 */
async function openCheckoutSession(request: Request, tap: CheckoutTap | null): Promise<Response> {
  const url = new URL(request.url);
  const now = resolveBlackFridayNow({
    now: new Date(),
    env: process.env,
    bf: url.searchParams.get('bf'),
    bfNow: url.searchParams.get('bf_now'),
  });
  const plan = url.searchParams.get('plan')?.trim().toLowerCase() ?? '';
  const monthly = url.searchParams.get('interval') === 'monthly';
  const familySale = familySaleCheckoutOpen(now);
  const cutoffPassed = isFamilySaleOpen(now, parseFoundingPromoEndsAt(process.env.PROMO_FOUNDING_ENDS_AT));

  // A kill after the cutoff stops the sale. It does not reopen Plus or Max.
  if (cutoffPassed && pricingV2Killed()) {
    return NextResponse.json(
      { error: 'stripe_billing_not_live', reason: 'flag_off' },
      { status: 501 },
    );
  }
  // Before the cutoff, plan=family sells nothing. After it, Family is the only sale.
  if (plan === 'family' && !familySale) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (familySale && !familySaleCopyOpen(now)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (familySale && plan !== 'family') {
    return NextResponse.json({ error: 'sku_retired' }, { status: 409 });
  }

  const currency = visitorCurrencyFromHeaders(currencyHeaders(request, url));
  if (!currency) return NextResponse.json({ error: 'region_unsupported' }, { status: 403 });

  const selected = familySale
    ? familyDirectSelection(selectFamilyCheckoutPrice({
        currency,
        period: monthly ? 'monthly' : 'annual',
        now,
      }))
    : (() => {
        const tier = directCheckoutTier(url.searchParams.get('tier'));
        if (!tier) return { status: 'invalid_tier' as const };
        return monthly
          ? selectDirectMonthlyPrice({ tier, currency })
          : selectDirectCheckoutPrice({ tier, currency, now });
      })();
  if (selected.status === 'invalid_tier') {
    return NextResponse.json({ error: 'invalid_tier' }, { status: 400 });
  }
  if (selected.status === 'unavailable' && selected.reason === 'flag_off') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (selected.status === 'unavailable') {
    return NextResponse.json(
      { error: 'stripe_billing_not_live', reason: 'no_price' },
      { status: 501 },
    );
  }

  const secret = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: 'stripe_billing_not_live', reason: 'no_key' },
      { status: 501 },
    );
  }

  const origin = url.origin;
  const attribution = attributionFromCheckoutUrl(url);
  const ids = tap ? tap.ids : idsOfConsentedFetch(request);
  const browserDistinctId = ids?.distinctId ?? null;
  const browserSessionId = ids?.sessionId ?? null;
  const realIdentity = Boolean(browserDistinctId && browserSessionId);
  const fallbackId = realIdentity || !tap ? null : analyticsFallbackIdFromSeed(tap.idempotencyKey);
  const join = {
    analyticsDistinctId: realIdentity ? browserDistinctId : null,
    analyticsSessionId: realIdentity ? browserSessionId : null,
    analyticsFallbackId: fallbackId,
    pricingHeadline: realIdentity ? (ids?.headline ?? null) : null,
    checkoutRef: realIdentity ? checkoutRefOf(tap) : null,
  };
  const ads = adsContextFromRequest({
    // The pixel's cookies can appear between two requests of an early tap, and Stripe
    // answers the second one only if it builds the form the first one built.
    cookieHeader: tap?.early ? null : request.headers.get('cookie'),
    headers: request.headers,
    fbclid: attribution.fbclid,
    nowMs: tap?.atMs,
  });
  const proof = await mintCheckoutProof(tap?.idempotencyKey ?? null, secret);
  const form = directCheckoutForm({
    priceId: selected.priceId,
    tier: selected.tier,
    sku: selected.sku,
    currency: selected.currency,
    successUrl: directCheckoutSuccessUrl(origin),
    cancelUrl: directCheckoutCancelUrl(origin),
    proofHash: proof.hash,
    locale: localeOfReferer(request, origin),
    attribution,
    ...join,
    ads,
  });

  if (oneOpenCheckoutEnabled()) {
    const held = await settleHeldCheckout(request.headers.get('cookie'), form, secret);
    if (held.status !== 'none') return answerHeldCheckout(request, held, origin);
  }

  let checkoutUrl: string | null = null;
  let sessionId: string | null = null;
  let checkoutValue: number | null = null;
  let checkoutCurrency: 'CAD' | 'USD' | null = null;
  let amountTotal: number | null = null;
  let replayed = false;
  try {
    const res = await createStripeCheckoutSession(secret, form, tap);
    if (tap && (await tapAlreadySpent(res))) {
      console.warn({ event: 'pricing_checkout_tap_spent', status: res.status }, 'pricing checkout');
      return redirectToPricing(request);
    }
    if (!res.ok) {
      console.warn(
        { event: 'pricing_checkout_create_failed', status: res.status },
        'pricing checkout',
      );
      return NextResponse.json({ error: 'stripe_unavailable' }, { status: 502 });
    }
    const json = (await res.json()) as {
      url?: unknown;
      id?: unknown;
      amount_total?: unknown;
      currency?: unknown;
    };
    checkoutUrl = stripeHostedCheckoutUrl(json.url);
    sessionId = typeof json.id === 'string' ? json.id : null;
    amountTotal = typeof json.amount_total === 'number' ? json.amount_total : null;
    const charged = adsCurrency(
      typeof json.currency === 'string' ? json.currency : selected.currency,
    );
    const cents =
      typeof json.amount_total === 'number' && Number.isFinite(json.amount_total)
        ? json.amount_total
        : null;
    checkoutValue = charged && cents !== null && cents >= 0 ? cents / 100 : null;
    checkoutCurrency = charged;
    replayed = isReplayedSession(res);
  } catch (err) {
    console.warn(
      {
        event: 'pricing_checkout_create_failed',
        name: err instanceof Error ? err.name : 'unknown',
      },
      'pricing checkout',
    );
    return NextResponse.json({ error: 'stripe_unavailable' }, { status: 502 });
  }
  if (!checkoutUrl) return NextResponse.json({ error: 'stripe_unavailable' }, { status: 502 });

  if (sessionId && !replayed) {
    const userAgent = ads.clientUserAgent ?? request.headers.get('user-agent');
    const skipped = analyticsRequestSkipped({
      userAgent,
      ip: ads.clientIp,
      city: request.headers.get('x-vercel-ip-city'),
    });
    if (skipped) {
      console.info('analytics: checkout_started skipped', { reason: skipped });
    } else {
      const internal = !realIdentity || isInternalTraffic({ attribution, userAgent });
      try {
        await captureSiteCheckoutStarted({
          sessionId,
          tier: selected.tier,
          plan: directCheckoutPlan(selected.tier, selected.sku),
          sku: selected.sku,
          interval: directCheckoutInterval(selected.sku),
          currency: selected.currency,
          region: directCheckoutRegion(selected.currency),
          amount: checkoutValue,
          attribution,
          ...join,
          identityFallback: !realIdentity,
          internal,
          ip: ads.clientIp,
          userAgent,
        });
      } catch (err) {
        console.warn(
          {
            event: 'pricing_checkout_started_failed',
            name: err instanceof Error ? err.name : 'unknown',
          },
          'pricing checkout',
        );
      }
    }
    const consentedCheckout = request.headers.get(CHECKOUT_JSON_HEADER) === 'json';
    if (!skipped && consentedCheckout && checkoutCurrency && checkoutValue !== null) {
      try {
        const sourceUrl = metaEventSourceUrl(request.headers.get('referer'));
        if (!sourceUrl) {
          console.info('analytics: meta capi skipped', {
            reason: 'no_source',
            event: 'InitiateCheckout',
          });
        } else {
          await sendSiteMetaCapi({
            eventName: 'InitiateCheckout',
            eventId: sessionId,
            sourceUrl,
            value: checkoutValue,
            currency: checkoutCurrency,
            ads,
          });
        }
      } catch (err) {
        console.warn(
          {
            event: 'pricing_checkout_meta_failed',
            name: err instanceof Error ? err.name : 'unknown',
          },
          'pricing checkout',
        );
      }
    }
  }

  const headers = new Headers({ 'cache-control': 'no-store' });
  if (sessionId) {
    const held = { sessionId, created: proof.nonce, returned: null };
    for (const cookie of await checkoutSetCookies(held)) headers.append('set-cookie', cookie);
  }
  if (process.env.VERCEL_ENV !== 'production') {
    headers.set('x-hale-price-id', selected.priceId);
    if (amountTotal !== null) headers.set('x-hale-amount-total', String(amountTotal));
  }

  if (oneOpenCheckoutEnabled() && sessionId) {
    headers.append('set-cookie', heldCheckoutCookie(sessionId, secret));
  }

  if (request.headers.get(CHECKOUT_JSON_HEADER) === 'json') {
    return NextResponse.json(
      {
        url: checkoutUrl,
        sessionId,
        ...(checkoutCurrency && checkoutValue !== null
          ? { value: checkoutValue, currency: checkoutCurrency }
          : {}),
      },
      { headers },
    );
  }

  headers.set('location', checkoutUrl);
  return new NextResponse(null, { status: 303, headers });
}

function familyDirectSelection(selected: FamilyCheckoutPrice) {
  if (selected.status !== 'selected') return selected;
  return { ...selected, tier: 'family' as const };
}

/**
 * Nothing is created and nothing is recorded: this browser's session was counted when it
 * was made. A paid one goes to the success page, where its buyer confirms the number.
 */
function answerHeldCheckout(
  request: Request,
  held: Exclude<HeldCheckout, { status: 'none' }>,
  origin: string,
): Response {
  if (held.status === 'unsettled') {
    return NextResponse.json({ error: 'stripe_unavailable' }, { status: 502 });
  }
  const location =
    held.status === 'open'
      ? held.url
      : directCheckoutSuccessUrl(origin).replace(CHECKOUT_SESSION_ID_PLACEHOLDER, held.sessionId);
  const headers = { 'cache-control': 'no-store' };
  if (request.headers.get(CHECKOUT_JSON_HEADER) === 'json') {
    return NextResponse.json({ url: location }, { headers });
  }
  return new NextResponse(null, { status: 303, headers: { ...headers, location } });
}
