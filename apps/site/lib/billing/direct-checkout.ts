import {
  ANALYTICS_DISTINCT_ID_KEY,
  ANALYTICS_FALLBACK_ID_KEY,
  ANALYTICS_SESSION_ID_KEY,
  ATTRIBUTION_KEYS,
  type Attribution,
  type BillingCurrency,
  CHECKOUT_PROOF_METADATA_KEY,
  CHECKOUT_REF_KEY,
  PRICING_HEADLINE_KEY,
  type PricingHeadline,
  analyticsDistinctId,
  analyticsFallbackId,
  analyticsSessionId,
  checkoutRef,
  firstYearRenewalLine,
  isBlackFridayWindowOpen,
  isFamilySaleOpen,
  parseAttribution,
  parseFoundingPromoEndsAt,
} from '@hale/types';
import type { Locale } from '~/i18n/routing';
import { siteCheckoutAnalyticsEnabled } from '../analytics/checkout-analytics';

/**
 * Price selection for a Checkout Session opened from /pricing, with no account.
 *
 * This mirrors `resolveCheckoutPrice` in apps/web/lib/billing/prices.ts. The site
 * cannot import that module. Amounts are display-only (`PROMO_PRICE_DISPLAY`);
 * the charge is the Stripe price id named here. A missing id is unavailable,
 * never a list price swapped in during the promo window.
 *
 * While HOLIDAY_PROMO_ENABLED is the exact bytes `true` and the founding window
 * is open, the yearly id is STRIPE_PRICE_PROMO_{PLUS,MAX}_ANNUAL_{CAD,USD}.
 * From 2027-01-01 00:00 America/Toronto this selector sells nothing. Family
 * checkout is `selectFamilyCheckoutPrice`.
 *
 * `interval=monthly` is a separate selector. It charges
 * STRIPE_PRICE_V2_FAMILY_MONTHLY_{CAD,USD} for Plus and
 * STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_{CAD,USD} for Max. Those names match
 * PLAN_V2_PRICE_ENV in apps/web/lib/billing/plan-v2-prices.ts. The site cannot
 * import that module. A missing monthly id is unavailable, never a list price.
 */

const PROMO_PLUS_CAD = 'STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD';
const PROMO_PLUS_USD = 'STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD';
const PROMO_MAX_CAD = 'STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD';
const PROMO_MAX_USD = 'STRIPE_PRICE_PROMO_MAX_ANNUAL_USD';
const BF_PLUS_CAD = 'STRIPE_PRICE_BF_PLUS_ANNUAL_CAD';
const BF_PLUS_USD = 'STRIPE_PRICE_BF_PLUS_ANNUAL_USD';
const BF_MAX_CAD = 'STRIPE_PRICE_BF_MAX_ANNUAL_CAD';
const BF_MAX_USD = 'STRIPE_PRICE_BF_MAX_ANNUAL_USD';
const V2_FAMILY_MONTHLY_CAD = 'STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD';
const V2_FAMILY_MONTHLY_USD = 'STRIPE_PRICE_V2_FAMILY_MONTHLY_USD';
const V2_FAMILY_PLUS_MONTHLY_CAD = 'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD';
const V2_FAMILY_PLUS_MONTHLY_USD = 'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD';

export type DirectTier = 'plus' | 'family';
export type DirectSku =
  | 'promo_plus_annual'
  | 'promo_max_annual'
  | 'bf_plus_annual'
  | 'bf_max_annual'
  | 'plus_annual'
  | 'max_annual'
  | 'family_monthly'
  | 'family_annual'
  | 'family_plus_monthly';

export type DirectCheckoutPrice =
  | {
      status: 'selected';
      priceId: string;
      sku: DirectSku;
      currency: BillingCurrency;
      tier: DirectTier;
    }
  | { status: 'unavailable'; reason: 'flag_off' | 'no_price' };

function trimId(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function directCheckoutTier(value: string | null): DirectTier | null {
  const token = value?.trim().toLowerCase();
  if (token === 'plus') return 'plus';
  if (token === 'max' || token === 'family') return 'family';
  return null;
}

/** `max` in the URL is PlanTier `family`. */
export function directCheckoutTierQuery(tier: DirectTier): 'plus' | 'max' {
  return tier === 'family' ? 'max' : 'plus';
}

/** Parent-facing plan. `family` is Max during the sale. After the cutoff, Family. */
export function directCheckoutPlan(
  tier: DirectTier,
  sku?: DirectSku,
): 'plus' | 'max' | 'family' {
  if (sku === 'family_annual' || (sku === 'family_monthly' && tier === 'family')) return 'family';
  return directCheckoutTierQuery(tier);
}

/** Every direct /pricing price is annual today. A `_monthly` sku stays honest. */
export function directCheckoutInterval(sku: string): 'annual' | 'monthly' {
  return sku.endsWith('_monthly') ? 'monthly' : 'annual';
}

/** CAD is Canada. USD is the United States. */
export function directCheckoutRegion(currency: BillingCurrency): 'CA' | 'US' {
  return currency === 'USD' ? 'US' : 'CA';
}

function promoId(
  tier: DirectTier,
  currency: BillingCurrency,
  env: Record<string, string | undefined>,
): string | null {
  if (tier === 'family') {
    return currency === 'USD' ? trimId(env[PROMO_MAX_USD]) : trimId(env[PROMO_MAX_CAD]);
  }
  return currency === 'USD' ? trimId(env[PROMO_PLUS_USD]) : trimId(env[PROMO_PLUS_CAD]);
}

/** Black Friday yearly id. Null when that env var is missing, so the caller keeps the regular price. */
export function bfAnnualPriceId(
  tier: DirectTier,
  currency: BillingCurrency,
  env: Record<string, string | undefined>,
): string | null {
  if (tier === 'family') {
    return currency === 'USD' ? trimId(env[BF_MAX_USD]) : trimId(env[BF_MAX_CAD]);
  }
  return currency === 'USD' ? trimId(env[BF_PLUS_USD]) : trimId(env[BF_PLUS_CAD]);
}

export function selectDirectCheckoutPrice(input: {
  tier: DirectTier;
  currency: BillingCurrency;
  now: Date;
  env?: Record<string, string | undefined>;
}): DirectCheckoutPrice {
  const env = input.env ?? process.env;
  if (env.HOLIDAY_PROMO_ENABLED !== 'true') return { status: 'unavailable', reason: 'flag_off' };
  // From the cutoff the holiday selector sells nothing. Family checkout is
  // selectFamilyCheckoutPrice, and a kill does not reopen this path.
  if (isFamilySaleOpen(input.now, parseFoundingPromoEndsAt(env.PROMO_FOUNDING_ENDS_AT))) {
    return { status: 'unavailable', reason: 'flag_off' };
  }
  if (isBlackFridayWindowOpen(input.now)) {
    const priceId = bfAnnualPriceId(input.tier, input.currency, env);
    if (priceId) {
      return {
        status: 'selected',
        priceId,
        sku: input.tier === 'family' ? 'bf_max_annual' : 'bf_plus_annual',
        currency: input.currency,
        tier: input.tier,
      };
    }
  }
  const priceId = promoId(input.tier, input.currency, env);
  if (!priceId) return { status: 'unavailable', reason: 'no_price' };
  return {
    status: 'selected',
    priceId,
    sku: input.tier === 'family' ? 'promo_max_annual' : 'promo_plus_annual',
    currency: input.currency,
    tier: input.tier,
  };
}

/** Monthly id beside the annual sale. Null when that env var is blank. */
export function directMonthlyPriceId(
  tier: DirectTier,
  currency: BillingCurrency,
  env: Record<string, string | undefined>,
): string | null {
  if (tier === 'family') {
    return currency === 'USD'
      ? trimId(env[V2_FAMILY_PLUS_MONTHLY_USD])
      : trimId(env[V2_FAMILY_PLUS_MONTHLY_CAD]);
  }
  return currency === 'USD'
    ? trimId(env[V2_FAMILY_MONTHLY_USD])
    : trimId(env[V2_FAMILY_MONTHLY_CAD]);
}

/**
 * Plus or Max monthly, from the v2 monthly price ids.
 * Does not read the sale flag, the date, or PRICING_V2_ENABLED.
 * A missing id is unavailable. It does not fall through to a list price.
 */
export function selectDirectMonthlyPrice(input: {
  tier: DirectTier;
  currency: BillingCurrency;
  env?: Record<string, string | undefined>;
}): DirectCheckoutPrice {
  const env = input.env ?? process.env;
  const priceId = directMonthlyPriceId(input.tier, input.currency, env);
  if (!priceId) return { status: 'unavailable', reason: 'no_price' };
  return {
    status: 'selected',
    priceId,
    sku: input.tier === 'family' ? 'family_plus_monthly' : 'family_monthly',
    currency: input.currency,
    tier: input.tier,
  };
}

/** Both monthly ids for this currency are set, so /pricing can offer the choice. */
export function directMonthlyPricesReady(
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    selectDirectMonthlyPrice({ tier: 'plus', currency, env }).status === 'selected' &&
    selectDirectMonthlyPrice({ tier: 'family', currency, env }).status === 'selected'
  );
}

export const CHECKOUT_SESSION_ID_PLACEHOLDER = '{CHECKOUT_SESSION_ID}';

export function directCheckoutSuccessUrl(origin: string): string {
  return `${origin.replace(/\/$/, '')}/checkout/success?session_id=${CHECKOUT_SESSION_ID_PLACEHOLDER}`;
}

export function directCheckoutCancelUrl(origin: string): string {
  return `${origin.replace(/\/$/, '')}/pricing?checkout=cancelled`;
}

/**
 * Hosted Checkout collects a phone when this is enabled, and the phone is required.
 * `card` is what turns on Apple Pay and Google Pay: they are wallets on the card
 * method, not their own `payment_method_types`. Hosted Checkout shows them on
 * checkout.stripe.com when the device supports them. That domain is Stripe's, so
 * villagehale.com and a Preview host do not register an Apple Pay domain for this
 * redirect. Link is listed beside card.
 *
 * The submit line sits above the pay button, in the language of the page the
 * tap came from. Stripe does not translate it.
 */
export const DIRECT_CHECKOUT_SUBMIT_MESSAGE: Record<Locale, string> = {
  en: "Full refund anytime if it's not for you. Hale texts you here.",
  fr: 'Remboursement complet en tout temps si ce n’est pas pour toi. Hale t’écrit ici.',
  zh: '不合适可随时全额退款。Hale 会在这里给你发消息。',
};

/** Sale skus. Their price covers the first year, then the plan renews at the regular price. */
export function isFirstYearSku(sku: DirectSku): boolean {
  return (
    sku === 'promo_plus_annual' ||
    sku === 'promo_max_annual' ||
    sku === 'bf_plus_annual' ||
    sku === 'bf_max_annual'
  );
}

/**
 * The submit line for one checkout. A sale price leads with the first-year line
 * and the regular price it renews at (Barton, 2026-12-01 2:53 PM ET).
 */
export function directCheckoutSubmitMessage(input: {
  locale: Locale;
  tier: DirectTier;
  sku: DirectSku;
  currency: BillingCurrency;
}): string {
  const base = DIRECT_CHECKOUT_SUBMIT_MESSAGE[input.locale];
  if (!isFirstYearSku(input.sku)) return base;
  const firstYear = firstYearRenewalLine(input.locale, input.tier, input.currency);
  return input.locale === 'zh' ? `${firstYear}${base}` : `${firstYear} ${base}`;
}

export function directCheckoutForm(input: {
  priceId: string;
  tier: DirectTier;
  sku: DirectSku;
  currency: BillingCurrency;
  successUrl: string;
  cancelUrl: string;
  /** SHA-256 of the nonce in this browser's cookie. Session metadata only. */
  proofHash: string;
  locale: Locale;
  attribution?: Attribution;
  /** Consented PostHog distinct id. Written while checkout analytics is on. */
  analyticsDistinctId?: string | null;
  /**
   * Person key when the click had no browser id. Written only then, and only
   * while checkout analytics is on. It does not carry a session or a checkout ref.
   */
  analyticsFallbackId?: string | null;
  /** The consented PostHog session id. Written beside the distinct id, never without it. */
  analyticsSessionId?: string | null;
  /** The pricing headline they were shown. Written beside the distinct id, never without it. */
  pricingHeadline?: PricingHeadline | null;
  /** This server's name for the checkout. Written beside the distinct id, never without it. */
  checkoutRef?: string | null;
  /** Meta click cookies. Session metadata only, never the subscription. */
  ads?: {
    fbp?: string;
    fbc?: string;
    clientIp?: string;
    clientUserAgent?: string;
  };
  env?: Record<string, string | undefined>;
}): URLSearchParams {
  // client_reference_id stays unset. hale-web reads it as the family id, so a
  // PostHog distinct id there would mark this checkout unknown_family and skip
  // the unbound purchase. The consented id is metadata[ph_distinct_id].
  const form = new URLSearchParams({
    mode: 'subscription',
    'line_items[0][price]': input.priceId,
    'line_items[0][quantity]': '1',
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    'phone_number_collection[enabled]': 'true',
    'custom_text[submit][message]': directCheckoutSubmitMessage(input),
    'payment_method_types[0]': 'card',
    'payment_method_types[1]': 'link',
    'metadata[tier]': input.tier,
    'metadata[plan]': directCheckoutPlan(input.tier, input.sku),
    'metadata[sku]': input.sku,
    'metadata[interval]': directCheckoutInterval(input.sku),
    'metadata[currency]': input.currency,
    'metadata[region]': directCheckoutRegion(input.currency),
    'metadata[source]': 'pricing_direct',
    [`metadata[${CHECKOUT_PROOF_METADATA_KEY}]`]: input.proofHash,
    'subscription_data[metadata][tier]': input.tier,
    'subscription_data[metadata][plan]': directCheckoutPlan(input.tier, input.sku),
    'subscription_data[metadata][sku]': input.sku,
    'subscription_data[metadata][interval]': directCheckoutInterval(input.sku),
    'subscription_data[metadata][currency]': input.currency,
    'subscription_data[metadata][source]': 'pricing_direct',
  });
  const env = input.env ?? process.env;
  const analyticsOn = siteCheckoutAnalyticsEnabled(env);
  const attribution = input.attribution ?? {};
  for (const key of ATTRIBUTION_KEYS) {
    if (key === 'source_code' && !analyticsOn) continue;
    const value = attribution[key];
    if (!value) continue;
    form.set(`metadata[${key}]`, value);
    form.set(`subscription_data[metadata][${key}]`, value);
  }
  const distinct = analyticsOn ? analyticsDistinctId(input.analyticsDistinctId) : null;
  if (distinct) form.set(`metadata[${ANALYTICS_DISTINCT_ID_KEY}]`, distinct);
  const fallback = analyticsOn && !distinct ? analyticsFallbackId(input.analyticsFallbackId) : null;
  if (fallback) form.set(`metadata[${ANALYTICS_FALLBACK_ID_KEY}]`, fallback);
  const session = distinct ? analyticsSessionId(input.analyticsSessionId) : null;
  if (session) form.set(`metadata[${ANALYTICS_SESSION_ID_KEY}]`, session);
  const headline = distinct ? input.pricingHeadline : null;
  if (headline) form.set(`metadata[${PRICING_HEADLINE_KEY}]`, headline);
  const ref = distinct ? checkoutRef(input.checkoutRef) : null;
  if (ref) form.set(`metadata[${CHECKOUT_REF_KEY}]`, ref);
  if (input.ads?.fbp) form.set('metadata[fbp]', input.ads.fbp);
  if (input.ads?.fbc) form.set('metadata[fbc]', input.ads.fbc);
  if (input.ads?.clientIp) form.set('metadata[client_ip]', input.ads.clientIp);
  if (input.ads?.clientUserAgent) form.set('metadata[client_ua]', input.ads.clientUserAgent);
  return form;
}

export function attributionFromCheckoutUrl(url: URL): Attribution {
  return parseAttribution(url.searchParams);
}

/** A browser prefetch must not mint a Checkout Session. */
export function isCheckoutPrefetch(request: Request): boolean {
  const purpose = `${request.headers.get('purpose') ?? ''} ${request.headers.get('sec-purpose') ?? ''}`;
  if (purpose.toLowerCase().includes('prefetch')) return true;
  const next =
    request.headers.get('next-router-prefetch') ?? request.headers.get('x-middleware-prefetch');
  return next === '1';
}

export function stripeHostedCheckoutUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com') return null;
    return url.toString();
  } catch {
    return null;
  }
}
