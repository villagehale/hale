'use client';

import { type ReactNode, createContext, useContext, useState } from 'react';
import type { Locale } from '~/i18n/routing';
import { billingIntervalCopy } from '~/lib/promo/promo-copy';

export type BillingIntervalValue = 'annual' | 'monthly';

const BillingIntervalContext = createContext<{
  interval: BillingIntervalValue;
  setInterval: (next: BillingIntervalValue) => void;
} | null>(null);

/**
 * Annual is the first paint, so a sale ad still matches before anyone taps.
 * The wrapper is display:contents. It only carries the interval for CSS.
 */
export function BillingInterval({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const [interval, setInterval] = useState<BillingIntervalValue>('annual');
  if (!enabled) return children;
  return (
    <BillingIntervalContext.Provider value={{ interval, setInterval }}>
      <div className="bill-root" data-billing-interval={interval}>
        {children}
      </div>
    </BillingIntervalContext.Provider>
  );
}

export function BillingIntervalSwitch({
  locale,
  saleLabel,
}: {
  locale: Locale;
  saleLabel: string;
}) {
  const ctx = useContext(BillingIntervalContext);
  if (!ctx) return null;
  const copy = billingIntervalCopy(locale);
  const { interval, setInterval } = ctx;
  return (
    <div className="bill-switch-row">
      <div className="bill-switch" aria-label={copy.group}>
        <button
          type="button"
          aria-pressed={interval === 'annual'}
          onClick={() => setInterval('annual')}
        >
          <span>{copy.annual}</span>
          <span className="bill-sale">{saleLabel}</span>
        </button>
        <button
          type="button"
          aria-pressed={interval === 'monthly'}
          onClick={() => setInterval('monthly')}
        >
          {copy.monthly}
        </button>
      </div>
    </div>
  );
}
