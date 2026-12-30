import {
  type BillingCurrency,
  FAMILY_PRICE_DISPLAY,
  MAX_LIST_PRICE_DISPLAY,
  PLUS_LIST_PRICE_DISPLAY,
  isFamilySaleOpen,
  parseFoundingPromoEndsAt,
} from '@hale/types';
import { FOUNDING_REFUND_LINE, type HolidayPromo } from '~/lib/promo/holiday';

/**
 * Non-promo price sentences. Amounts come from the list display in @hale/types.
 * The label is already a plain "$"; this module only picks the visitor's row.
 * Max has an annual amount and no monthly amount in that table.
 */

export const REFUND_LINE = FOUNDING_REFUND_LINE;

/** Plus and Max are the paid tiers, refund anytime. No prices invented, and no price-word pitch. */
export const PAID_PLANS_LINE =
  'Paid plans are Plus and Max. Full refund anytime if it’s not for you.';

export const TEXTING_COST_ANSWER = PAID_PLANS_LINE;

export const FAMILY_PLANS_LINE =
  'The paid plan is Family. Full refund anytime if it’s not for you.';

export function familySaleCopyOpen(
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.HOLIDAY_PROMO_ENABLED !== 'true') return false;
  return isFamilySaleOpen(now, parseFoundingPromoEndsAt(env.PROMO_FOUNDING_ENDS_AT));
}

export function familyMonthlyLabel(currency: BillingCurrency): string {
  return FAMILY_PRICE_DISPLAY[currency].monthlyLabel;
}

export function familyAnnualLabel(currency: BillingCurrency): string {
  return FAMILY_PRICE_DISPLAY[currency].annualLabel;
}

export function familyPriceSentence(currency: BillingCurrency): string {
  return `Family is ${familyMonthlyLabel(currency)} or ${familyAnnualLabel(currency)}.`;
}

export function familyPriceStartSentence(currency: BillingCurrency): string {
  return `${familyPriceSentence(currency)} Text Hale to start.`;
}

export function familyCloseSentence(currency: BillingCurrency): string {
  return `${familyPriceSentence(currency)} ${REFUND_LINE}`;
}

export function familyYearlyAnswer(currency: BillingCurrency): string {
  return `Family is ${familyAnnualLabel(currency)}. ${REFUND_LINE}`;
}

export function plusMonthlyLabel(currency: BillingCurrency): string {
  return PLUS_LIST_PRICE_DISPLAY[currency].monthlyLabel;
}

export function plusAnnualLabel(currency: BillingCurrency): string {
  return PLUS_LIST_PRICE_DISPLAY[currency].annualLabel;
}

export function maxAnnualLabel(currency: BillingCurrency): string {
  return MAX_LIST_PRICE_DISPLAY[currency].annualLabel;
}

export function orAnnualLabel(currency: BillingCurrency): string {
  return `or ${plusAnnualLabel(currency)}`;
}

export function plusPriceSentence(currency: BillingCurrency): string {
  return `Plus is ${plusMonthlyLabel(currency)} or ${plusAnnualLabel(currency)}.`;
}

export function plusPriceStartSentence(currency: BillingCurrency): string {
  return `${plusPriceSentence(currency)} Text Hale to start.`;
}

export function plusCloseSentence(currency: BillingCurrency): string {
  return `${plusPriceSentence(currency)} ${REFUND_LINE}`;
}

/** Location-specific cost answer. Default geo (no header) is CAD, same as checkout. */
export function paidPlansCostAnswer(currency: BillingCurrency): string {
  return `Plus is ${plusMonthlyLabel(currency)} or ${plusAnnualLabel(currency)}, and Max is ${maxAnnualLabel(currency)}. ${REFUND_LINE}`;
}

/**
 * The FAQ's "What do paid plans cost?" sentence, and the FAQPage JSON-LD that
 * repeats it. Yearly only. While the English promo is on, the sale labels;
 * otherwise the list annual labels for the visitor's currency. Both come from
 * the pricing page's helpers. A promo in another currency is ignored, and
 * French and Chinese pass null so the promo stays English-only.
 * JSON-LD is built in the same request as the row, so it is the price the
 * page renders for that geo.
 */
export function paidPlansYearlyAnswer(
  currency: BillingCurrency,
  promo: HolidayPromo | null = null,
): string {
  if (!promo && familySaleCopyOpen()) return familyYearlyAnswer(currency);
  const plus =
    promo && promo.currency === currency ? promo.plus.saleLabel : plusAnnualLabel(currency);
  const max = promo && promo.currency === currency ? promo.max.saleLabel : maxAnnualLabel(currency);
  return `Plus is ${plus}, and Max is ${max}. ${REFUND_LINE}`;
}
