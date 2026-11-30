'use client';

import { useEffect, useState } from 'react';
import type { Locale } from '~/i18n/routing';
import type { PromoPhase } from '~/lib/promo/holiday';
import { pricingBarGetMax, promoPriceLabel } from '~/lib/promo/promo-copy';
import { FoundingCheckoutLink } from './founding-checkout-link';

/**
 * Phone buy bar for /pricing. It appears after the first-screen buttons have
 * scrolled off, and stays hidden while the cookie notice is open, while the
 * plan cards are on screen, and while the footer is on screen.
 */
export function pricingBuyBarVisible(input: {
  heroBottom: number;
  cardsTop: number;
  cardsBottom: number;
  footerTop: number;
  footerBottom: number;
  viewportHeight: number;
  consentOpen: boolean;
}): boolean {
  if (input.consentOpen) return false;
  if (input.heroBottom > 0) return false;
  const inView = (top: number, bottom: number) => top < input.viewportHeight && bottom > 0;
  if (inView(input.cardsTop, input.cardsBottom)) return false;
  if (inView(input.footerTop, input.footerBottom)) return false;
  return true;
}

/** The notice is open when no choice is stored, or when Cookie settings reopens it. */
export function consentBannerOpen(doc: Document = document): boolean {
  const banner = doc.querySelector('.consent-banner');
  if (!banner) return false;
  if (banner.classList.contains('is-open')) return true;
  if (doc.documentElement.hasAttribute('data-consent')) return false;
  return true;
}

function rectOf(selector: string): { top: number; bottom: number } | null {
  const el = document.querySelector(selector);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom };
}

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
  const [show, setShow] = useState(false);
  useEffect(() => {
    const update = () => {
      const hero = rectOf('.promo-buy-first .promo-ctas');
      const cards = rectOf('.hs-tiers');
      const footer = rectOf('footer');
      setShow(
        pricingBuyBarVisible({
          heroBottom: hero?.bottom ?? 1,
          cardsTop: cards?.top ?? Number.POSITIVE_INFINITY,
          cardsBottom: cards?.bottom ?? Number.POSITIVE_INFINITY,
          footerTop: footer?.top ?? Number.POSITIVE_INFINITY,
          footerBottom: footer?.bottom ?? Number.POSITIVE_INFINITY,
          viewportHeight: window.innerHeight,
          consentOpen: consentBannerOpen(),
        }),
      );
    };
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-consent'],
    });
    const banner = document.querySelector('.consent-banner');
    if (banner) observer.observe(banner, { attributes: true, attributeFilter: ['class'] });
    update();
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      observer.disconnect();
    };
  }, []);
  const price = promoPriceLabel(locale, maxSaleLabel);
  return (
    <div
      className="pricing-buybar"
      data-show={show ? 'true' : 'false'}
      inert={!show}
      aria-hidden={show ? undefined : true}
    >
      <div className="pricing-buybar-in">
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
      </div>
    </div>
  );
}
