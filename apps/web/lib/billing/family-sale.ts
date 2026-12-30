import type { BillingCurrency, BillingPeriod } from '@hale/types';
import { isFamilySaleOpen, parseFoundingPromoEndsAt } from '@hale/types';
import { planV2PriceId } from './plan-v2-prices.js';
import type { CheckoutSku } from './prices.js';

/** Trimmed `false` kills Family checkout. Unset does not. */
export function pricingV2Killed(env: Record<string, string | undefined> = process.env): boolean {
  return env.PRICING_V2_ENABLED?.trim().toLowerCase() === 'false';
}

/**
 * True from the exclusive cutoff. A kill does not change this: a Family
 * checkout that already paid still grants, and a list price still does not.
 */
export function familySaleGrantOpen(
  now: Date,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isFamilySaleOpen(now, parseFoundingPromoEndsAt(env.PROMO_FOUNDING_ENDS_AT));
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
  return familySaleGrantOpen(now, env);
}

/** The four Family ids. Founding and Family+ are not in this set. */
export function familySalePriceIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const ids: string[] = [];
  for (const period of ['monthly', 'annual'] as const) {
    for (const currency of ['CAD', 'USD'] as const) {
      const sku = period === 'monthly' ? 'family_monthly' : 'family_annual';
      const id = planV2PriceId(sku, currency, env);
      if (id) ids.push(id);
    }
  }
  return ids;
}

export function selectFamilySalePrice(input: {
  currency: BillingCurrency;
  period: BillingPeriod;
  env?: Record<string, string | undefined>;
}):
  | {
      status: 'selected';
      priceId: string;
      sku: CheckoutSku;
      currency: BillingCurrency;
      period: BillingPeriod;
    }
  | { status: 'unavailable'; reason: 'no_price' } {
  const env = input.env ?? process.env;
  const sku: CheckoutSku = input.period === 'monthly' ? 'family_monthly' : 'family_annual';
  const priceId = planV2PriceId(sku, input.currency, env);
  if (!priceId) return { status: 'unavailable', reason: 'no_price' };
  return {
    status: 'selected',
    priceId,
    sku,
    currency: input.currency,
    period: input.period,
  };
}
