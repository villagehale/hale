import {
  type BillingCurrency,
  FAMILY_PRICE_DISPLAY,
  isFamilySaleOpen,
  parseFoundingPromoEndsAt,
} from '@hale/types';
import { familyCheckoutPath, familySaleCheckoutOpen } from '~/lib/billing/family-checkout';

/**
 * Family display amounts and checkout links for the Jan 1 redesign.
 * Amounts come from FAMILY_PRICE_DISPLAY. The checkout href is familyCheckoutPath.
 * The sale itself opens at the cutoff; isFamilySaleOpen is that clock.
 * Markup must not carry the amounts.
 */

export { familyCheckoutPath };

export interface FamilyPrice {
  currency: BillingCurrency;
  annualAmount: number;
  monthlyAmount: number;
  annualLabel: string;
  monthlyLabel: string;
  annualShort: string;
  monthlyShort: string;
}

export function familyPrice(currency: BillingCurrency): FamilyPrice {
  const row = FAMILY_PRICE_DISPLAY[currency];
  if (!row) {
    throw new Error(`No Family display price for ${currency}`);
  }
  return {
    currency,
    annualAmount: row.annualCents / 100,
    monthlyAmount: row.monthlyCents / 100,
    annualLabel: row.annualLabel,
    monthlyLabel: row.monthlyLabel,
    annualShort: `$${row.annualCents / 100}`,
    monthlyShort: `$${row.monthlyCents / 100}`,
  };
}

/** Text stays $0. The paid plan is Family. */
export function textPriceLabel(): string {
  return '$0';
}

/** True from 2027-01-01 00:00 America/Toronto, unless the sale is killed. */
export function familySaleOpen(
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!isFamilySaleOpen(now, parseFoundingPromoEndsAt(env.PROMO_FOUNDING_ENDS_AT))) {
    return false;
  }
  return familySaleCheckoutOpen(now, env);
}

export function familyCurrencyName(currency: BillingCurrency): 'USD' | 'CAD' {
  return currency;
}
