import type { SiteFees } from './site-choices';

/**
 * A price a signup run actually reported, in cents.
 * The cart total when the run read one. Otherwise the fee total, one fee
 * the run named, or a single price on the choices it copied. Several
 * different prices and no total is not a number to ask about. Zero is not
 * a price: the parent was not shown one.
 */
export function reportedSignupPriceCents(report: {
  cartTotalCents?: number | null;
  fees?: SiteFees | null;
  siteChoices?: readonly { price_cents: number | null }[] | null;
}): number | null {
  const cart = readCents(report.cartTotalCents);
  if (cart != null) return cart;
  const fees = report.fees;
  if (fees) {
    const total = readCents(fees.total_cents);
    if (total != null) return total;
    const parts = [fees.session_cents, fees.admin_cents, fees.membership_cents]
      .map(readCents)
      .filter((cents): cents is number => cents != null);
    if (parts.length === 1) return parts[0] ?? null;
  }
  const choices = (report.siteChoices ?? [])
    .map((choice) => readCents(choice.price_cents))
    .filter((cents): cents is number => cents != null);
  const unique = [...new Set(choices)];
  if (unique.length === 1) return unique[0] ?? null;
  return null;
}

function readCents(cents: number | null | undefined): number | null {
  if (typeof cents !== 'number' || !Number.isInteger(cents) || cents <= 0) return null;
  return cents;
}
