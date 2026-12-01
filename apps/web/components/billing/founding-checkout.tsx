'use client';

import {
  type Attribution,
  type BillingCurrency,
  PROMO_PRICE_DISPLAY,
  type PromoPhase,
  regularAnnualLabel,
} from '@hale/types';
import { ArrowLeft, ArrowRight, Check, LockKeyhole } from 'lucide-react';
import { useState } from 'react';
import type { PaidTier } from '~/lib/webhooks/stripe-billing';
import styles from './founding-checkout.module.css';

interface Props {
  currency: BillingCurrency;
  phase: PromoPhase;
  /** A page without a configured price never offers a dead pay button. */
  ready: boolean;
  attribution: Attribution;
  /** Non-production visual review: never creates a Stripe session. */
  reviewOnly?: boolean;
  /** Back from Stripe's cancel link. */
  cancelled?: boolean;
  /** plus or family (Max). */
  tier?: PaidTier;
  /** Set for the one-day price. Omitted, the season amount is shown. */
  annualAmount?: number;
  /** The one-day price does not last until Dec 31. */
  todayOnly?: boolean;
  /** Preview-only clock query, already rejected in production by the server. */
  checkoutSearch?: string;
}

const ERROR_TEXT: Record<string, string> = {
  unauthenticated: 'Please sign in again, then come back to this page.',
  no_family: 'Text Hale first so your family is ready, then come back to this page.',
  currency_changed:
    'Your location changed. Reload this page to check the price before you continue.',
  founding_unavailable: 'This offer isn’t available right now. Please try again later.',
  stripe_billing_not_live:
    'Checkout isn’t open yet. You haven’t been charged. Please try again later.',
  stripe_checkout_failed: 'We couldn’t open checkout. You haven’t been charged. Please try again.',
  not_found: 'Checkout isn’t open yet. You haven’t been charged. Please try again later.',
};

/**
 * A confirmation before Stripe: price, annual recurrence, and that the sale
 * price covers the first year before the regular renewal price, are all visible before a parent taps through. The server route still owns the
 * currency, promo window and price id; nothing charged comes from this client.
 */
export function FoundingCheckout({
  currency,
  phase,
  ready,
  attribution,
  reviewOnly = false,
  cancelled = false,
  tier = 'plus',
  annualAmount,
  todayOnly = false,
  checkoutSearch = '',
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = PROMO_PRICE_DISPLAY[tier][currency];
  const amount = annualAmount ?? base.amount;
  const perYear = `$${amount}/yr`;
  const display = { symbol: base.symbol, amount, perYear };
  const planName = tier === 'family' ? 'Max' : 'Plus';
  const regular = regularAnnualLabel('en', tier, currency);
  // Holiday Sale in both phases. Cyber Monday is only the one-day site price.
  const saleName = 'Holiday Sale';
  void phase;

  async function begin() {
    if (busy || !ready) return;
    if (reviewOnly) {
      setError('This is the design preview. No checkout was created and nothing was charged.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/billing/checkout${checkoutSearch ? `?${checkoutSearch}` : ''}`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            period: 'annual',
            offer: 'promo',
            tier,
            expectedCurrency: currency,
            ...attribution,
          }),
        },
      );
      const body = (await response.json()) as { url?: unknown; error?: unknown };
      if (response.ok && typeof body.url === 'string') {
        // Stripe is the only allowed off-origin next hop. Never navigate to an
        // arbitrary URL from a surprising API response.
        const next = new URL(body.url);
        if (next.protocol !== 'https:' || next.hostname !== 'checkout.stripe.com')
          throw new Error('bad_checkout_url');
        window.location.assign(next.href);
        return;
      }
      const key = typeof body.error === 'string' ? body.error : '';
      setError(
        ERROR_TEXT[key] ?? 'We couldn’t open checkout. You haven’t been charged. Please try again.',
      );
    } catch {
      setError(
        'We couldn’t reach checkout. You haven’t been charged. Check your connection and try again.',
      );
    }
    setBusy(false);
  }

  return (
    <section className={styles.card} aria-labelledby={`founding-title-${tier}`}>
      <a href="/settings/plan" className={styles.back}>
        <ArrowLeft aria-hidden="true" /> Your plan
      </a>
      <div className={styles.grid}>
        <div>
          <p className={styles.kicker}>{planName}</p>
          <h1 id={`founding-title-${tier}`} className={styles.sale}>
            {saleName}
          </h1>
          <p className={styles.price} aria-label={`${display.perYear.replace('/yr', ' a year')}`}>
            <span className={styles.symbol} aria-hidden="true">
              {display.symbol}
            </span>
            <span className={styles.amount} aria-hidden="true">
              {display.amount}
            </span>
            <span className={styles.per} aria-hidden="true">
              /yr
            </span>
          </p>
          <p className={styles.lede}>
            Your {planName} price for the first year. It renews at the regular price, {regular}.
          </p>
          <p className={styles.after}>
            {todayOnly ? 'Today only. Refund anytime.' : 'Join by Dec 31. Refund anytime.'}
          </p>
        </div>
        <div className={styles.summary}>
          {cancelled ? (
            <output className={styles.cancelled}>
              Checkout closed before payment. You haven’t been charged.
            </output>
          ) : null}
          <h2>Before you continue</h2>
          <ul>
            <li>
              <Check aria-hidden="true" />
              <span>Billed {display.perYear} for the first year.</span>
            </li>
            <li>
              <Check aria-hidden="true" />
              <span>
                Renews once a year at the regular price, {regular}, while you stay subscribed.
              </span>
            </li>
            <li>
              <Check aria-hidden="true" />
              <span>
                Cancel or request a refund anytime at{' '}
                <a href="mailto:aloha@villagehale.com">aloha@villagehale.com</a>.
              </span>
            </li>
          </ul>
          <p className={styles.note}>Your payment details go directly to Stripe.</p>
          {!ready ? (
            <output className={styles.error}>
              Checkout isn’t open yet. You haven’t been charged. Please try again later.
            </output>
          ) : null}
          <button type="button" className={styles.button} onClick={begin} disabled={busy || !ready}>
            {busy ? 'Opening checkout…' : `Continue to checkout · ${display.perYear}`}
            <ArrowRight aria-hidden="true" />
          </button>
          <p className={styles.secure}>
            <LockKeyhole aria-hidden="true" /> Secure checkout with Stripe. No charge until you
            confirm.
          </p>
          <output className={styles.error} aria-live="polite">
            {error}
          </output>
        </div>
      </div>
    </section>
  );
}
