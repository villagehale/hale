// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openingCheckoutLabel, pricingBarGetMax } from '~/lib/promo/promo-copy';
import { consentBannerOpen, pricingBuyBarVisible } from './pricing-buy-bar-frame';

const here = dirname(fileURLToPath(import.meta.url));
const frameSource = readFileSync(join(here, 'pricing-buy-bar-frame.tsx'), 'utf8');
const barSource = readFileSync(join(here, 'pricing-buy-bar.tsx'), 'utf8');

const view = {
  cardsTop: 900,
  cardsBottom: 1600,
  footerTop: 2400,
  footerBottom: 2800,
  viewportHeight: 700,
  consentOpen: false,
};

describe('pricing buy bar', () => {
  it('stays hidden while the first-screen buttons are still on the page', () => {
    expect(pricingBuyBarVisible({ ...view, heroBottom: 40 })).toBe(false);
    expect(pricingBuyBarVisible({ ...view, heroBottom: 800 })).toBe(false);
  });

  it('shows once those buttons have scrolled off, before the plan cards', () => {
    expect(pricingBuyBarVisible({ ...view, heroBottom: -8 })).toBe(true);
  });

  it('hides while the cookie notice is open', () => {
    expect(pricingBuyBarVisible({ ...view, heroBottom: -8, consentOpen: true })).toBe(false);
  });

  it('hides while the plan cards or the footer are in view', () => {
    expect(pricingBuyBarVisible({ ...view, heroBottom: -8, cardsTop: 400, cardsBottom: 900 })).toBe(
      false,
    );
    expect(
      pricingBuyBarVisible({ ...view, heroBottom: -8, footerTop: 600, footerBottom: 900 }),
    ).toBe(false);
  });

  it('reads the notice as open until a stored choice, and again when settings reopen it', () => {
    document.body.innerHTML = '<section class="consent-banner"></section>';
    expect(consentBannerOpen()).toBe(true);
    document.documentElement.setAttribute('data-consent', 'granted');
    expect(consentBannerOpen()).toBe(false);
    document.querySelector('.consent-banner')?.classList.add('is-open');
    expect(consentBannerOpen()).toBe(true);
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-consent');
  });
});

describe('pricing buy bar bundle', () => {
  it('keeps the checkout links in the server parent', () => {
    expect(frameSource.startsWith("'use client'")).toBe(true);
    expect(frameSource).not.toContain('founding-checkout-link');
    expect(frameSource).not.toContain('node:crypto');
    expect(barSource).not.toContain('use client');
    expect(barSource).toContain('FoundingCheckoutLink');
    expect(barSource).toContain('PricingBuyBarFrame');
  });
});

describe('checkout press copy', () => {
  it('is a spoken line in each language, with no currency code', () => {
    expect(openingCheckoutLabel('en')).toBe('Opening checkout…');
    expect(openingCheckoutLabel('fr')).toBe('On ouvre le paiement…');
    expect(openingCheckoutLabel('zh')).toBe('正在打开付款…');
    expect(pricingBarGetMax('en')).toBe('Get Max');
    expect(pricingBarGetMax('fr')).toBe('Prends Max');
    expect(pricingBarGetMax('zh')).toBe('开通 Max');
    for (const locale of ['en', 'fr', 'zh'] as const) {
      expect(openingCheckoutLabel(locale)).not.toMatch(/CAD|USD|C\$|today/i);
      expect(pricingBarGetMax(locale)).not.toMatch(/CAD|USD|C\$|today/i);
    }
  });
});
