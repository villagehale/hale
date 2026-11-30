'use client';

import { useEffect } from 'react';
import { useAnalytics } from '~/lib/analytics/posthog-provider';
import { pricingTap } from '~/lib/analytics/pricing-tap';

/**
 * What a visitor taps on /pricing, by name. Renders nothing. It is one listener rather than
 * a handler on each element, because an FAQ row and most doors are shared with other pages
 * and only this page asks.
 */
export function PricingTapAnalytics(): null {
  const capture = useAnalytics();
  useEffect(() => {
    const onClick = (event: MouseEvent): void => {
      const tap = pricingTap(event.target);
      if (tap) capture('pricing_tap', tap);
    };
    document.addEventListener('click', onClick, { capture: true });
    return () => document.removeEventListener('click', onClick, { capture: true });
  }, [capture]);
  return null;
}
