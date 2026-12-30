import type { BillingCurrency, BillingPeriod } from '@hale/types';
import {
  BLACK_FRIDAY_PRICE_DISPLAY,
  isBlackFridayWindowOpen,
  isFoundingPromoWindowOpen,
  parseFoundingPromoEndsAt,
} from '@hale/types';
import { familySaleCheckoutOpen, pricingV2Killed, selectFamilySalePrice } from './family-sale.js';
import { holidayPromoEnabled } from './flags.js';
import { promoPriceLabel } from './price-display.js';
import { stripePaymentLinkUrl } from './promo-preview.js';

export type PaidTier = 'plus' | 'family';

/**
 * Env-driven Stripe price selection for the holiday promo.
 *
 * Amounts are never read here. Promo yearly ids arrive as
 * STRIPE_PRICE_PROMO_{PLUS,MAX}_ANNUAL_{CAD,USD}. Leftover
 * STRIPE_PRICE_FOUNDING_ANNUAL_* names are not selected for checkout, not
 * on the grant map, and not in the lockdown keep-alive set.
 *
 * While the holiday flag is on and the founding window is open, every new
 * checkout is that tier's promo yearly price for the visitor's currency.
 * From 2027-01-01 00:00 America/Toronto, Family is the only paid plan:
 * `STRIPE_PRICE_V2_FAMILY_{MONTHLY,ANNUAL}_{CAD,USD}`. A trimmed `false` on
 * `PRICING_V2_ENABLED` stops that sale and does not reopen the promo. A
 * missing Family id is unavailable. The promo price covers the first year
 * only; `firstYearRenewal` names the regular price it renews at.
 */

export const STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD_ENV = 'STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD';
export const STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD_ENV = 'STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD';
export const STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD_ENV = 'STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD';
export const STRIPE_PRICE_PROMO_MAX_ANNUAL_USD_ENV = 'STRIPE_PRICE_PROMO_MAX_ANNUAL_USD';
export const STRIPE_PRICE_FOUNDING_ANNUAL_CAD_ENV = 'STRIPE_PRICE_FOUNDING_ANNUAL_CAD';
export const STRIPE_PRICE_FOUNDING_ANNUAL_USD_ENV = 'STRIPE_PRICE_FOUNDING_ANNUAL_USD';
export const STRIPE_PRICE_PLUS_MONTHLY_USD_ENV = 'STRIPE_PRICE_PLUS_MONTHLY_USD';
export const STRIPE_PRICE_PLUS_ANNUAL_USD_ENV = 'STRIPE_PRICE_PLUS_ANNUAL_USD';
export const STRIPE_PRICE_MAX_ANNUAL_CAD_ENV = 'STRIPE_PRICE_MAX_ANNUAL_CAD';
export const STRIPE_PRICE_MAX_ANNUAL_USD_ENV = 'STRIPE_PRICE_MAX_ANNUAL_USD';
export const STRIPE_PRICE_BF_PLUS_ANNUAL_CAD_ENV = 'STRIPE_PRICE_BF_PLUS_ANNUAL_CAD';
export const STRIPE_PRICE_BF_PLUS_ANNUAL_USD_ENV = 'STRIPE_PRICE_BF_PLUS_ANNUAL_USD';
export const STRIPE_PRICE_BF_MAX_ANNUAL_CAD_ENV = 'STRIPE_PRICE_BF_MAX_ANNUAL_CAD';
export const STRIPE_PRICE_BF_MAX_ANNUAL_USD_ENV = 'STRIPE_PRICE_BF_MAX_ANNUAL_USD';
export const PROMO_FOUNDING_ENDS_AT_ENV = 'PROMO_FOUNDING_ENDS_AT';

export type CheckoutSku =
  | 'promo_plus_annual'
  | 'promo_max_annual'
  | 'bf_plus_annual'
  | 'bf_max_annual'
  | 'plus_monthly'
  | 'plus_annual'
  | 'max_annual'
  | 'family_monthly'
  | 'family_annual'
  | 'family_plus_monthly'
  | 'family_plus_annual'
  | 'founding_family_annual';

export const CHECKOUT_SKU_PERIOD: Readonly<Record<CheckoutSku, BillingPeriod>> = {
  promo_plus_annual: 'annual',
  promo_max_annual: 'annual',
  bf_plus_annual: 'annual',
  bf_max_annual: 'annual',
  plus_monthly: 'monthly',
  plus_annual: 'annual',
  max_annual: 'annual',
  family_monthly: 'monthly',
  family_annual: 'annual',
  family_plus_monthly: 'monthly',
  family_plus_annual: 'annual',
  founding_family_annual: 'annual',
};

export interface CheckoutPrice {
  readonly priceId: string;
  readonly sku: CheckoutSku;
  readonly currency: BillingCurrency;
  readonly period: BillingPeriod;
}

export type ResolveCheckoutPriceResult =
  | { status: 'selected'; price: CheckoutPrice }
  | { status: 'unavailable'; reason: 'flag_off' | 'no_price' };

function trimId(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function foundingPromoEndsAt(env: Record<string, string | undefined> = process.env): Date {
  return parseFoundingPromoEndsAt(env[PROMO_FOUNDING_ENDS_AT_ENV]);
}

export function foundingPromoOpen(
  now: Date,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return holidayPromoEnabled(env) && isFoundingPromoWindowOpen(now, foundingPromoEndsAt(env));
}

/** Time window only. Does not consult HOLIDAY_PROMO_ENABLED. */
export function foundingWindowOpen(
  now: Date,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isFoundingPromoWindowOpen(now, foundingPromoEndsAt(env));
}

/**
 * The old Dashboard Payment Link URL, if anyone still has it in env.
 * Always null during the founding window — never serve or redirect to it
 * while the promo is active.
 */
export function paymentLinkUrlWhilePromoAllows(
  now: Date,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (foundingWindowOpen(now, env)) return null;
  if (familySaleCheckoutOpen(now, env) || pricingV2Killed(env)) return null;
  return stripePaymentLinkUrl(env);
}

/** `max` is the public name for PlanTier `family`. Unrecognised values are Plus. */
export function paidTierFromUnknown(value: unknown): PaidTier {
  if (value === 'family' || value === 'max') return 'family';
  return 'plus';
}

/**
 * Case-insensitive plus / max / family. Anything else, including a present
 * unknown string, is null so checkout can answer 400 instead of selling Plus.
 * Omitted (undefined / null) is also null; the route treats that as Plus only
 * when the caller sent no tier at all.
 */
export function parsePaidTier(value: unknown): PaidTier | null {
  if (typeof value !== 'string') return null;
  const token = value.trim().toLowerCase();
  if (token === 'plus') return 'plus';
  if (token === 'family' || token === 'max') return 'family';
  return null;
}

export function isPromoAnnualSku(sku: CheckoutSku): boolean {
  return (
    sku === 'promo_plus_annual' ||
    sku === 'promo_max_annual' ||
    sku === 'bf_plus_annual' ||
    sku === 'bf_max_annual'
  );
}

export function paidTierFromSku(sku: CheckoutSku): PaidTier {
  switch (sku) {
    case 'promo_max_annual':
    case 'max_annual':
    case 'bf_max_annual':
    case 'family_monthly':
    case 'family_annual':
    case 'family_plus_monthly':
    case 'family_plus_annual':
    case 'founding_family_annual':
      return 'family';
    case 'promo_plus_annual':
    case 'bf_plus_annual':
    case 'plus_monthly':
    case 'plus_annual':
      return 'plus';
  }
}

export function promoPlusAnnualPriceId(
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return currency === 'USD'
    ? trimId(env[STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD_ENV])
    : trimId(env[STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD_ENV]);
}

export function promoMaxAnnualPriceId(
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return currency === 'USD'
    ? trimId(env[STRIPE_PRICE_PROMO_MAX_ANNUAL_USD_ENV])
    : trimId(env[STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD_ENV]);
}

export function promoAnnualPriceId(
  tier: PaidTier,
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return tier === 'family'
    ? promoMaxAnnualPriceId(currency, env)
    : promoPlusAnnualPriceId(currency, env);
}

/** Black Friday yearly id for one tier and currency. Null when the env var is unset. */
export function bfAnnualPriceId(
  tier: PaidTier,
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (tier === 'family') {
    return currency === 'USD'
      ? trimId(env[STRIPE_PRICE_BF_MAX_ANNUAL_USD_ENV])
      : trimId(env[STRIPE_PRICE_BF_MAX_ANNUAL_CAD_ENV]);
  }
  return currency === 'USD'
    ? trimId(env[STRIPE_PRICE_BF_PLUS_ANNUAL_USD_ENV])
    : trimId(env[STRIPE_PRICE_BF_PLUS_ANNUAL_CAD_ENV]);
}

export function bfPlusPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    trimId(env[STRIPE_PRICE_BF_PLUS_ANNUAL_CAD_ENV]),
    trimId(env[STRIPE_PRICE_BF_PLUS_ANNUAL_USD_ENV]),
  ].filter((id): id is string => id !== null);
}

export function bfMaxPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    trimId(env[STRIPE_PRICE_BF_MAX_ANNUAL_CAD_ENV]),
    trimId(env[STRIPE_PRICE_BF_MAX_ANNUAL_USD_ENV]),
  ].filter((id): id is string => id !== null);
}

export function bfPriceIdsFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  return [...new Set([...bfPlusPriceIdsFromEnv(env), ...bfMaxPriceIdsFromEnv(env)])];
}

export function plusListPriceId(
  currency: BillingCurrency,
  period: BillingPeriod,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (currency === 'USD') {
    return period === 'annual'
      ? trimId(env[STRIPE_PRICE_PLUS_ANNUAL_USD_ENV])
      : trimId(env[STRIPE_PRICE_PLUS_MONTHLY_USD_ENV]);
  }
  return period === 'annual'
    ? trimId(env.STRIPE_PRICE_PLUS_ANNUAL)
    : trimId(env.STRIPE_PRICE_PLUS_MONTHLY);
}

/** Legacy $79/$59 ids. Lockdown archives them; checkout and grants ignore them. */
export function leftoverFoundingPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    trimId(env[STRIPE_PRICE_FOUNDING_ANNUAL_CAD_ENV]),
    trimId(env[STRIPE_PRICE_FOUNDING_ANNUAL_USD_ENV]),
  ].filter((id): id is string => id !== null);
}

export function promoPlusPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    trimId(env[STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD_ENV]),
    trimId(env[STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD_ENV]),
  ].filter((id): id is string => id !== null);
}

export function promoMaxPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    trimId(env[STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD_ENV]),
    trimId(env[STRIPE_PRICE_PROMO_MAX_ANNUAL_USD_ENV]),
  ].filter((id): id is string => id !== null);
}

/** The four promo yearly ids. Leftover founding names are not in this set. */
export function promoPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [...new Set([...promoPlusPriceIdsFromEnv(env), ...promoMaxPriceIdsFromEnv(env)])];
}

/** @deprecated Prefer promoPriceIdsFromEnv. */
export function foundingPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return promoPriceIdsFromEnv(env);
}

/** Plus list monthly/annual ids. Never a promo yearly id. */
export function listPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    trimId(env.STRIPE_PRICE_PLUS_MONTHLY),
    trimId(env.STRIPE_PRICE_PLUS_ANNUAL),
    trimId(env[STRIPE_PRICE_PLUS_MONTHLY_USD_ENV]),
    trimId(env[STRIPE_PRICE_PLUS_ANNUAL_USD_ENV]),
  ].filter((id): id is string => id !== null);
}

export function maxListAnnualPriceId(
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (currency === 'USD') return trimId(env[STRIPE_PRICE_MAX_ANNUAL_USD_ENV]);
  return trimId(env[STRIPE_PRICE_MAX_ANNUAL_CAD_ENV]);
}

/** Family/Max list ids. Allowed after the cutoff; refused during the window. */
export function familyPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    trimId(env.STRIPE_PRICE_FAMILY_MONTHLY),
    trimId(env.STRIPE_PRICE_FAMILY_ANNUAL),
    trimId(env[STRIPE_PRICE_MAX_ANNUAL_CAD_ENV]),
    trimId(env[STRIPE_PRICE_MAX_ANNUAL_USD_ENV]),
  ].filter((id): id is string => id !== null);
}

/**
 * Price ids that grant Plus, including promo Plus yearly and USD list.
 * Fed to the webhook's price→tier map so invoice.paid on a promo Plus price
 * still applies plus after the cutoff. Max promo ids and leftover founding
 * $79/$59 ids are not in this list.
 */
export function plusPriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    ...listPriceIdsFromEnv(env),
    ...promoPlusPriceIdsFromEnv(env),
    ...bfPlusPriceIdsFromEnv(env),
  ];
}

export function isPromoPriceId(
  priceId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return promoPriceIdsFromEnv(env).includes(priceId) || bfPriceIdsFromEnv(env).includes(priceId);
}

/** @deprecated Prefer isPromoPriceId. */
export function isFoundingPriceId(
  priceId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isPromoPriceId(priceId, env);
}

/** What a subscription renews onto after its first year. */
export type FirstYearRenewal =
  /** Not a sale price: the subscription keeps renewing on the price it has. */
  | { kind: 'unchanged' }
  /** A sale price: year one stays on it, then the subscription renews at this price. */
  | { kind: 'renew_at'; priceId: string; tier: PaidTier; currency: BillingCurrency }
  /** A sale price whose regular price id is not in env. Nothing is scheduled. */
  | { kind: 'missing_regular_price'; envVar: string; tier: PaidTier; currency: BillingCurrency };

const SALE_PRICE_ENVS: ReadonlyArray<{
  env: string;
  tier: PaidTier;
  currency: BillingCurrency;
}> = [
  { env: STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD_ENV, tier: 'plus', currency: 'CAD' },
  { env: STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD_ENV, tier: 'plus', currency: 'USD' },
  { env: STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD_ENV, tier: 'family', currency: 'CAD' },
  { env: STRIPE_PRICE_PROMO_MAX_ANNUAL_USD_ENV, tier: 'family', currency: 'USD' },
  { env: STRIPE_PRICE_BF_PLUS_ANNUAL_CAD_ENV, tier: 'plus', currency: 'CAD' },
  { env: STRIPE_PRICE_BF_PLUS_ANNUAL_USD_ENV, tier: 'plus', currency: 'USD' },
  { env: STRIPE_PRICE_BF_MAX_ANNUAL_CAD_ENV, tier: 'family', currency: 'CAD' },
  { env: STRIPE_PRICE_BF_MAX_ANNUAL_USD_ENV, tier: 'family', currency: 'USD' },
];

/** The env var holding a tier's regular annual price id in one currency. */
export function regularAnnualPriceEnv(tier: PaidTier, currency: BillingCurrency): string {
  if (tier === 'family') {
    return currency === 'USD' ? STRIPE_PRICE_MAX_ANNUAL_USD_ENV : STRIPE_PRICE_MAX_ANNUAL_CAD_ENV;
  }
  return currency === 'USD' ? STRIPE_PRICE_PLUS_ANNUAL_USD_ENV : 'STRIPE_PRICE_PLUS_ANNUAL';
}

/**
 * Sale prices are first-year prices (Barton, 2026-12-01 2:53 PM ET). A subscription
 * on a promo or Black Friday yearly id pays it for one year, then renews at the
 * same tier's regular annual price in the same currency:
 * Plus $159 / $119, Max $329 / $259. The id comes from env, never an amount.
 * Any other price keeps renewing as it is.
 */
export function firstYearRenewal(
  existingPriceId: string,
  env: Record<string, string | undefined> = process.env,
): FirstYearRenewal {
  const sale = SALE_PRICE_ENVS.find((entry) => trimId(env[entry.env]) === existingPriceId);
  if (!sale) return { kind: 'unchanged' };
  const envVar = regularAnnualPriceEnv(sale.tier, sale.currency);
  const priceId = trimId(env[envVar]);
  if (!priceId) {
    return { kind: 'missing_regular_price', envVar, tier: sale.tier, currency: sale.currency };
  }
  return { kind: 'renew_at', priceId, tier: sale.tier, currency: sale.currency };
}

/**
 * The price a subscription renews onto after its first year. A sale price
 * renews at the regular price; anything else renews on itself. Null when the
 * subscription is on a sale price but the regular id is not configured.
 */
export function renewalPriceIdForSubscription(
  existingPriceId: string,
  now: Date,
  env: Record<string, string | undefined> = process.env,
): string | null {
  void now;
  const renewal = firstYearRenewal(existingPriceId, env);
  if (renewal.kind === 'unchanged') return existingPriceId;
  if (renewal.kind === 'renew_at') return renewal.priceId;
  return null;
}

function promoSelection(
  tier: PaidTier,
  currency: BillingCurrency,
  env: Record<string, string | undefined>,
): CheckoutPrice | null {
  const priceId = promoAnnualPriceId(tier, currency, env);
  if (!priceId) return null;
  return {
    priceId,
    sku: tier === 'family' ? 'promo_max_annual' : 'promo_plus_annual',
    currency,
    period: 'annual',
  };
}

function bfSelection(
  tier: PaidTier,
  currency: BillingCurrency,
  env: Record<string, string | undefined>,
): CheckoutPrice | null {
  const priceId = bfAnnualPriceId(tier, currency, env);
  if (!priceId) return null;
  return {
    priceId,
    sku: tier === 'family' ? 'bf_max_annual' : 'bf_plus_annual',
    currency,
    period: 'annual',
  };
}

/**
 * Pick the Stripe price for a new checkout.
 *
 * 1. Holiday flag off and not a preview caller → unavailable (the route 404s).
 * 2. Black Friday window and the holiday flag on → that tier's one-day id
 *    when it is set. A missing id falls through to the season promo price.
 * 3. Holiday flag on and the founding window open → that tier's promo yearly
 *    id. Client period and list env ids are ignored. A missing promo id is
 *    unavailable, never a list id.
 * 4. From 2027-01-01 00:00 America/Toronto, Family monthly or annual. A
 *    missing Family id is unavailable. A kill does not reopen the promo.
 * 5. Preview with the holiday flag off still gets the promo price only while
 *    the window is open, then `flag_off`. Preview does not get a list price.
 */
export function resolveCheckoutPrice(input: {
  currency: BillingCurrency;
  period: BillingPeriod;
  now: Date;
  env?: Record<string, string | undefined>;
  /** Listed family or /join?preview= token while the live flags stay off. */
  preview?: boolean;
  /** Paid tier to sell. Defaults to plus. `max` is accepted via paidTierFromUnknown. */
  tier?: PaidTier;
}): ResolveCheckoutPriceResult {
  const env = input.env ?? process.env;
  const tier = input.tier ?? 'plus';
  if (!holidayPromoEnabled(env) && !input.preview) {
    return { status: 'unavailable', reason: 'flag_off' };
  }

  // From the cutoff, Family is the only paid plan. Plus, Max, promo, and list
  // ids are not selected. A kill stops the sale and does not reopen the promo.
  // A missing Family id is unavailable.
  if (!foundingWindowOpen(input.now, env)) {
    if (
      !holidayPromoEnabled(env) ||
      pricingV2Killed(env) ||
      !familySaleCheckoutOpen(input.now, env)
    ) {
      return { status: 'unavailable', reason: 'flag_off' };
    }
    const family = selectFamilySalePrice({
      currency: input.currency,
      period: input.period,
      env,
    });
    if (family.status !== 'selected') return { status: 'unavailable', reason: 'no_price' };
    return {
      status: 'selected',
      price: {
        priceId: family.priceId,
        sku: family.sku,
        currency: family.currency,
        period: family.period,
      },
    };
  }

  // Price gate [2026-11-27T05:00Z, 2026-12-01T08:00Z). The holiday flag stays
  // required, so a preview tester with the flag off keeps the season price.
  // A missing BF id falls through.
  if (holidayPromoEnabled(env) && isBlackFridayWindowOpen(input.now)) {
    const bf = bfSelection(tier, input.currency, env);
    if (bf) return { status: 'selected', price: bf };
  }

  // The date does not choose a list price. Promo continues while the holiday
  // flag is on. Preview with that flag off ends when the window ends.
  if (holidayPromoEnabled(env) || foundingWindowOpen(input.now, env)) {
    const promo = promoSelection(tier, input.currency, env);
    if (!promo) return { status: 'unavailable', reason: 'no_price' };
    return { status: 'selected', price: promo };
  }

  return { status: 'unavailable', reason: 'flag_off' };
}

/** The yearly label checkout will charge. The one-day price, or the season price. */
export function chargedAnnualLabel(input: {
  tier: PaidTier;
  currency: BillingCurrency;
  now: Date;
  env?: Record<string, string | undefined>;
  preview?: boolean;
}): string {
  const selected = resolveCheckoutPrice({ ...input, period: 'annual' });
  if (
    selected.status === 'selected' &&
    (selected.price.sku === 'bf_plus_annual' || selected.price.sku === 'bf_max_annual')
  ) {
    const key = selected.price.sku === 'bf_max_annual' ? 'family' : 'plus';
    return BLACK_FRIDAY_PRICE_DISPLAY[key][input.currency].perYear;
  }
  return promoPriceLabel(input.tier, input.currency);
}
