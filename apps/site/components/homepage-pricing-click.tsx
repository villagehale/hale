'use client';

import { useEffect } from 'react';
import {
  homepagePricingLink,
  reportHomepagePricingClick,
} from '~/lib/analytics/homepage-pricing-click';
import { useAnalytics, useAnalyticsReady } from '~/lib/analytics/posthog-provider';

/** A second listener on the page must not count the same tap again. */
const counted = new WeakSet<Event>();

/**
 * Counts a tap from the homepage through to pricing. Renders nothing. It is one listener on
 * the document rather than a handler on each door, so a new door is counted too, and it runs
 * after the link's own handlers, so it knows whether they prevented the tap.
 */
export function HomepagePricingClick({ sendTo }: { sendTo: string | null }): null {
  const capture = useAnalytics();
  const ready = useAnalyticsReady();
  useEffect(() => {
    const onClick = (event: MouseEvent): void => {
      const link = homepagePricingLink(event);
      if (!link || counted.has(event)) return;
      counted.add(event);
      reportHomepagePricingClick({
        link,
        sendTo,
        capture: ready ? (properties) => capture('homepage_pricing_click', properties) : null,
      });
    };
    document.addEventListener('click', onClick);
    document.addEventListener('auxclick', onClick);
    return () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('auxclick', onClick);
    };
  }, [capture, ready, sendTo]);
  return null;
}
