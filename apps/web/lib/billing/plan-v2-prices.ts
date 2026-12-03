import type { BillingCurrency, BillingPeriod } from '@hale/types';
import type { CheckoutSku } from './prices.js';

/**
 * Plan v2 price ids. Amounts live in create-prices.ts and the Stripe Price,
 * never here: checkout only reads the id for the currency and period it was
 * asked for.
 *
 * These names are distinct from STRIPE_PRICE_FAMILY_{MONTHLY,ANNUAL} (the old
 * Max list ids, no currency) and from STRIPE_PRICE_FOUNDING_ANNUAL_{CAD,USD}
 * (leftover, not a checkout price).
 */
export const FOUNDING_FAMILY_LIMIT = 100;

export const PLAN_V2_PRICE_ENV = {
  family_monthly: {
    CAD: 'STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD',
    USD: 'STRIPE_PRICE_V2_FAMILY_MONTHLY_USD',
  },
  family_annual: {
    CAD: 'STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD',
    USD: 'STRIPE_PRICE_V2_FAMILY_ANNUAL_USD',
  },
  family_plus_monthly: {
    CAD: 'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD',
    USD: 'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD',
  },
  family_plus_annual: {
    CAD: 'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_CAD',
    USD: 'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_USD',
  },
  founding_family_annual: {
    CAD: 'STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD',
    USD: 'STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_USD',
  },
} as const;

export type PlanV2SellTier = 'family' | 'family_plus';

export type PlanV2Sku = {
  [K in keyof typeof PLAN_V2_PRICE_ENV]: K;
}[keyof typeof PLAN_V2_PRICE_ENV];

const OLD_TIER = new Set([
  'plus',
  'max',
  'promo',
  'bf',
  'holiday',
  'founding',
  'founding_family',
  'promo_plus',
  'promo_max',
  'bf_plus',
  'bf_max',
  'plus_monthly',
  'plus_annual',
  'max_monthly',
  'max_annual',
  'promo_plus_annual',
  'promo_max_annual',
  'bf_plus_annual',
  'bf_max_annual',
]);

export function planV2PriceEnvNames(): string[] {
  const names: string[] = [];
  for (const row of Object.values(PLAN_V2_PRICE_ENV)) {
    names.push(row.CAD, row.USD);
  }
  return names;
}

function trimId(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function planV2PriceId(
  sku: PlanV2Sku,
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return trimId(env[PLAN_V2_PRICE_ENV[sku][currency]]);
}

/** Every configured v2 price id. Unset vars are omitted, so an empty env adds nothing. */
export function planV2PriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const ids: string[] = [];
  for (const name of planV2PriceEnvNames()) {
    const id = trimId(env[name]);
    if (id) ids.push(id);
  }
  return ids;
}

/** Grant map for a paid v2 price. Every v2 price stores plan_tier `family`. */
export function planV2GrantMapFromEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, 'family'> {
  const map: Record<string, 'family'> = {};
  for (const id of planV2PriceIdsFromEnv(env)) map[id] = 'family';
  return map;
}

/**
 * What a checkout body may buy on the v2 path. Omitted is invalid: the old
 * default of Plus would sell a SKU this path refuses. `family+` and
 * `family plus` are Family+. plus, max, promo, and bf are the retired SKUs.
 */
export function parsePlanV2SellTier(
  value: unknown,
): { status: 'ok'; tier: PlanV2SellTier } | { status: 'old_sku' } | { status: 'invalid' } {
  if (typeof value !== 'string') return { status: 'invalid' };
  const token = value
    .trim()
    .toLowerCase()
    .replace(/\+/g, '_plus')
    .replace(/[\s-]+/g, '_');
  if (token === 'family') return { status: 'ok', tier: 'family' };
  if (token === 'family_plus') return { status: 'ok', tier: 'family_plus' };
  if (
    OLD_TIER.has(token) ||
    token.includes('promo') ||
    token.includes('holiday') ||
    token.includes('bf') ||
    token.includes('plus') ||
    token.includes('max') ||
    token.includes('founding')
  ) {
    return { status: 'old_sku' };
  }
  return { status: 'invalid' };
}

export function foundingSlotClaimsPrice(input: {
  tier: PlanV2SellTier;
  period: BillingPeriod;
  foundingNumber: number | null;
}): boolean {
  return (
    input.tier === 'family' &&
    input.period === 'annual' &&
    typeof input.foundingNumber === 'number' &&
    Number.isInteger(input.foundingNumber) &&
    input.foundingNumber >= 1 &&
    input.foundingNumber <= FOUNDING_FAMILY_LIMIT
  );
}

export type PlanV2PriceSelection =
  | {
      status: 'selected';
      priceId: string;
      sku: CheckoutSku;
      currency: BillingCurrency;
      period: BillingPeriod;
      planTier: 'family';
    }
  | { status: 'unavailable'; reason: 'flag_off' | 'no_price' };

/**
 * The Stripe Price a v2 checkout charges. Founding is the annual Family price
 * for a family whose founding_number is 1–100. Monthly never uses it. 101 and
 * a missing number pay the Family list price for that period. Family+ is
 * unsold while its flag is off.
 */
export function selectPlanV2Price(input: {
  tier: PlanV2SellTier;
  currency: BillingCurrency;
  period: BillingPeriod;
  foundingNumber: number | null;
  familyPlusEnabled: boolean;
  env?: Record<string, string | undefined>;
}): PlanV2PriceSelection {
  if (input.tier === 'family_plus' && !input.familyPlusEnabled) {
    return { status: 'unavailable', reason: 'flag_off' };
  }
  const sku: PlanV2Sku = foundingSlotClaimsPrice(input)
    ? 'founding_family_annual'
    : (`${input.tier}_${input.period}` as PlanV2Sku);
  const env = input.env ?? process.env;
  const priceId = planV2PriceId(sku, input.currency, env);
  if (!priceId) return { status: 'unavailable', reason: 'no_price' };
  return {
    status: 'selected',
    priceId,
    sku,
    currency: input.currency,
    period: input.period,
    planTier: 'family',
  };
}
