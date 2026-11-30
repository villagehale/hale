'use client';

import { type CSSProperties, type ReactNode, useEffect, useState } from 'react';

/**
 * Phone buy bar for /pricing. It appears once the first-screen buttons have
 * scrolled off, and hides only while a plan card's own checkout button is on
 * screen. The cookie notice does not hide it: the bar stacks above the notice.
 */
export function pricingBuyBarVisible(input: {
  heroBottom: number;
  cardCheckoutInView: boolean;
}): boolean {
  if (input.heroBottom > 0) return false;
  if (input.cardCheckoutInView) return false;
  return true;
}

/** True when any plan-card checkout control intersects the viewport. */
export function cardCheckoutOnScreen(doc: Document, viewportHeight: number): boolean {
  const buttons = doc.querySelectorAll('.hs-tiers a[href*="/api/checkout"]');
  for (const button of buttons) {
    const rect = button.getBoundingClientRect();
    if (rect.top < viewportHeight && rect.bottom > 0) return true;
  }
  return false;
}

/** The notice is open when no choice is stored, or when Cookie settings reopens it. */
export function consentBannerOpen(doc: Document = document): boolean {
  const banner = doc.querySelector('.consent-banner');
  if (!banner) return false;
  if (banner.classList.contains('is-open')) return true;
  if (doc.documentElement.hasAttribute('data-consent')) return false;
  return true;
}

function heroBottom(): number {
  const el = document.querySelector('.promo-buy-first .promo-ctas');
  if (!el) return 1;
  return el.getBoundingClientRect().bottom;
}

function noticeLift(): number {
  if (!consentBannerOpen()) return 0;
  const banner = document.querySelector('.consent-banner');
  if (!banner) return 0;
  return banner.getBoundingClientRect().height;
}

/** The scrolling shell. Checkout links stay in the server parent, off this bundle. */
export function PricingBuyBarFrame({ children }: { children: ReactNode }) {
  const [show, setShow] = useState(false);
  const [lift, setLift] = useState(0);
  useEffect(() => {
    const update = () => {
      setShow(
        pricingBuyBarVisible({
          heroBottom: heroBottom(),
          cardCheckoutInView: cardCheckoutOnScreen(document, window.innerHeight),
        }),
      );
      setLift(noticeLift());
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
  return (
    <div
      className="pricing-buybar"
      data-show={show ? 'true' : 'false'}
      inert={!show}
      aria-hidden={show ? undefined : true}
      style={{ '--buybar-lift': `${lift}px` } as CSSProperties}
    >
      <div className="pricing-buybar-in site-glass">{children}</div>
    </div>
  );
}
