import { MONTHLY_PRICE_DISPLAY } from '@hale/types';
import type { Locale } from '~/i18n/routing';
import type { PromoPhase } from '~/lib/promo/holiday';
import { monthlyPriceLabel, pricingBarGetMax, promoPriceLabel } from '~/lib/promo/promo-copy';
import { FoundingCheckoutLink } from './founding-checkout-link';
import { PricingBuyBarFrame } from './pricing-buy-bar-frame';

/**
 * Phone buy bar for /pricing. The links are rendered here, on the server,
 * so the checkout flag and its node crypto stay out of the browser bundle.
 */
export function PricingBuyBar({
  locale,
  phase,
  currency,
  query,
  maxSaleLabel,
  monthly = false,
}: {
  locale: Locale;
  phase: PromoPhase;
  currency: 'CAD' | 'USD';
  query: string;
  maxSaleLabel: string;
  /** Both monthly price ids for this currency are set. */
  monthly?: boolean;
}) {
  const price = promoPriceLabel(locale, maxSaleLabel);
  const annual = (
    <>
      <p className="pricing-buybar-plan">
        <strong>Max</strong>
        <span>{price}</span>
      </p>
      <FoundingCheckoutLink
        className="pricing-buybar-max"
        placement="pricing_sticky_max"
        phase={phase}
        currency={currency}
        plan="max"
        query={query}
      >
        {pricingBarGetMax(locale)}
      </FoundingCheckoutLink>
      <FoundingCheckoutLink
        className="pricing-buybar-plus"
        placement="pricing_sticky_plus"
        phase={phase}
        currency={currency}
        plan="plus"
        query={query}
      >
        Plus
      </FoundingCheckoutLink>
    </>
  );
  if (!monthly) return <PricingBuyBarFrame>{annual}</PricingBuyBarFrame>;
  const maxMonthly = monthlyPriceLabel(locale, MONTHLY_PRICE_DISPLAY.family[currency].perMonth);
  return (
    <PricingBuyBarFrame>
      <div className="bill-annual">{annual}</div>
      <div className="bill-monthly">
        <p className="pricing-buybar-plan">
          <strong>Max</strong>
          <span>{maxMonthly}</span>
        </p>
        <FoundingCheckoutLink
          className="pricing-buybar-max"
          placement="pricing_sticky_max"
          phase={phase}
          currency={currency}
          plan="max"
          query={query}
          interval="monthly"
        >
          {pricingBarGetMax(locale)}
        </FoundingCheckoutLink>
        <FoundingCheckoutLink
          className="pricing-buybar-plus"
          placement="pricing_sticky_plus"
          phase={phase}
          currency={currency}
          plan="plus"
          query={query}
          interval="monthly"
        >
          Plus
        </FoundingCheckoutLink>
      </div>
    </PricingBuyBarFrame>
  );
}
