import type { ReactNode } from 'react';
import { FoundingCheckoutButton } from '~/components/promo/founding-checkout-button';
import { checkoutNeedsTapEnabled } from '~/lib/billing/checkout-tap';
import { familyCheckoutPath } from '~/lib/jan1/family-pricing';

/**
 * Family annual and monthly doors. Same tap, attribution, and consent path as
 * the current Plus and Max buttons. The href is the Family checkout the other
 * PR opens after 2027-01-01 00:00 America/Toronto.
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
      phase="regular"
      currency={currency}
      plan="plus"
      checkoutPath={familyCheckoutPath(interval)}
      interval={interval}
      className={className}
      needsTap={checkoutNeedsTapEnabled()}
    >
      {children}
    </FoundingCheckoutButton>
  );
}
