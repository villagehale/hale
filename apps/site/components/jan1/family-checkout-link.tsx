import type { ReactNode } from 'react';
import { FoundingCheckoutButton } from '~/components/promo/founding-checkout-button';
import { checkoutNeedsTapEnabled } from '~/lib/billing/checkout-tap';

/**
 * Family annual and monthly doors. Same tap, attribution, and consent path as
 * the current sale buttons. The href is familyCheckoutPath. Checkout sells it
 * only from the Family cutoff.
 */
export function FamilyCheckoutLink({
  placement,
  currency,
  interval = 'annual',
  className,
  children,
}: {
  placement: string;
  currency: 'CAD' | 'USD';
  interval?: 'annual' | 'monthly';
  className?: string;
  children: ReactNode;
}) {
  return (
    <FoundingCheckoutButton
      placement={placement}
      phase="holiday"
      currency={currency}
      plan="plus"
      family
      interval={interval}
      className={className}
      needsTap={checkoutNeedsTapEnabled()}
    >
      {children}
    </FoundingCheckoutButton>
  );
}
