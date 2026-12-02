'use client';

import type { PricingHeadline } from '@hale/types';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAnalytics, useAnalyticsReady } from '~/lib/analytics/posthog-provider';
import {
  PRICING_HEADLINE_ATTRIBUTE,
  claimPricingHeadlineExposure,
  keepPricingHeadline,
  pricingHeadlineScript,
} from '~/lib/analytics/pricing-headline';

/**
 * The /pricing headline while it is being tested: the one this tab keeps, or else the one
 * this visit drew, and one exposure per assignment once capture can send.
 */
export function PricingHeadlineTest({
  drew,
  lines,
}: {
  drew: PricingHeadline;
  lines: Record<PricingHeadline, string>;
}) {
  const capture = useAnalytics();
  const ready = useAnalyticsReady();
  const [shown, setShown] = useState(drew);
  const sent = useRef(false);
  useLayoutEffect(() => setShown(keepPricingHeadline(drew)), [drew]);
  useEffect(() => {
    if (!ready || sent.current) return;
    sent.current = true;
    if (claimPricingHeadlineExposure()) capture('pricing_headline_exposed');
  }, [capture, ready]);
  return (
    <>
      <h1 className="sp-h1" {...{ [PRICING_HEADLINE_ATTRIBUTE]: shown }} suppressHydrationWarning>
        {lines[shown]}
      </h1>
      <script
        // biome-ignore lint/security/noDangerouslySetInnerHtml: it must run before the headline is painted, and holds only the two in-repo lines.
        dangerouslySetInnerHTML={{
          __html: pricingHeadlineScript(lines, {
            honorOverride: process.env.VERCEL_ENV !== 'production',
          }),
        }}
      />
    </>
  );
}
