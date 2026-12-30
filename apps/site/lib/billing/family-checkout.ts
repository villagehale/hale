import {
  type BillingCurrency,
  type BillingPeriod,
  isFamilySaleOpen,
  parseFoundingPromoEndsAt,
} from '@hale/types';

/**
 * Family checkout link for the marketing site. Annual is `/api/checkout?plan=family`.
 * Monthly adds `interval=monthly`. The route sells this only from the cutoff.
 */
export function familyCheckoutPath(interval: BillingPeriod = 'annual'): string {
  return interval === 'monthly'
    ? '/api/checkout?plan=family&interval=monthly'
    : '/api/checkout?plan=family';
}

const FAMILY_PRICE_ENV = {
  monthly: {
    CAD: 'STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD',
    USD: 'STRIPE_PRICE_V2_FAMILY_MONTHLY_USD',
  },
  annual: {
    CAD: 'STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD',
    USD: 'STRIPE_PRICE_V2_FAMILY_ANNUAL_USD',
  },
} as const;

function trimId(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Trimmed `false` kills Family checkout. Unset does not. */
export function pricingV2Killed(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRICING_V2_ENABLED?.trim().toLowerCase() === 'false';
}

/**
 * Family is the only paid plan from the cutoff. A trimmed `false` on
 * PRICING_V2_ENABLED stops the sale and does not reopen Plus or Max.
 */
export function familySaleCheckoutOpen(
  now: Date,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (pricingV2Killed(env)) return false;
  return isFamilySaleOpen(now, parseFoundingPromoEndsAt(env.PROMO_FOUNDING_ENDS_AT));
}

export function familyPriceId(
  period: BillingPeriod,
  currency: BillingCurrency,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return trimId(env[FAMILY_PRICE_ENV[period][currency]]);
}

export type FamilyCheckoutPrice =
  | {
      status: 'selected';
      priceId: string;
      sku: 'family_monthly' | 'family_annual';
      currency: BillingCurrency;
      period: BillingPeriod;
    }
  | { status: 'unavailable'; reason: 'flag_off' | 'no_price' };

/**
 * Charge the Family price for this currency and period. A missing id is
 * unavailable. It does not fall through to a promo, list, founding, or Family+ id.
 */
export function selectFamilyCheckoutPrice(input: {
  currency: BillingCurrency;
  period: BillingPeriod;
  now: Date;
  env?: Record<string, string | undefined>;
}): FamilyCheckoutPrice {
  const env = input.env ?? process.env;
  if (!familySaleCheckoutOpen(input.now, env)) {
    return { status: 'unavailable', reason: 'flag_off' };
  }
  const priceId = familyPriceId(input.period, input.currency, env);
  if (!priceId) return { status: 'unavailable', reason: 'no_price' };
  return {
    status: 'selected',
    priceId,
    sku: input.period === 'monthly' ? 'family_monthly' : 'family_annual',
    currency: input.currency,
    period: input.period,
  };
}
