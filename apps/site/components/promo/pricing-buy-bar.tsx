import type { Locale } from '~/i18n/routing';
import type { PromoPhase } from '~/lib/promo/holiday';
import { pricingBarGetMax, promoPriceLabel } from '~/lib/promo/promo-copy';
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
}: {
  locale: Locale;
  phase: PromoPhase;
  currency: 'CAD' | 'USD';
  query: string;
  maxSaleLabel: string;
}) {
  const price = promoPriceLabel(locale, maxSaleLabel);
  return (
    <PricingBuyBarFrame>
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
    </PricingBuyBarFrame>
  );
}
