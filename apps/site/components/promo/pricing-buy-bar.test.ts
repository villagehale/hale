// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { heroCompactButton, openingCheckoutLabel, pricingBarGetMax } from '~/lib/promo/promo-copy';
import {
  cardCheckoutOnScreen,
  consentBannerOpen,
  pricingBuyBarVisible,
} from './pricing-buy-bar-frame';

const here = dirname(fileURLToPath(import.meta.url));
const frameSource = readFileSync(join(here, 'pricing-buy-bar-frame.tsx'), 'utf8');
const barSource = readFileSync(join(here, 'pricing-buy-bar.tsx'), 'utf8');
const promoCss = readFileSync(join(here, '../../app/promo.css'), 'utf8');

describe('pricing buy bar', () => {
  it('stays hidden while the first-screen buttons are still on the page', () => {
    expect(pricingBuyBarVisible({ heroBottom: 40, cardCheckoutInView: false })).toBe(false);
    expect(pricingBuyBarVisible({ heroBottom: 800, cardCheckoutInView: false })).toBe(false);
  });

  it('shows once those buttons have scrolled off, even while the notice is open', () => {
    expect(pricingBuyBarVisible({ heroBottom: -8, cardCheckoutInView: false })).toBe(true);
  });

  it('hides only while a plan card checkout button is on screen', () => {
    expect(pricingBuyBarVisible({ heroBottom: -8, cardCheckoutInView: true })).toBe(false);
    document.body.innerHTML =
      '<section class="hs-tiers"><a href="/api/checkout?tier=max">Max</a></section>';
    const link = document.querySelector('a');
    if (!link) throw new Error('missing card checkout');
    const rect = (top: number): DOMRect =>
      ({
        top,
        bottom: top + 44,
        left: 0,
        right: 80,
        width: 80,
        height: 44,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    link.getBoundingClientRect = () => rect(400);
    expect(cardCheckoutOnScreen(document, 700)).toBe(true);
    link.getBoundingClientRect = () => rect(800);
    expect(cardCheckoutOnScreen(document, 700)).toBe(false);
    document.body.innerHTML = '';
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
    expect(frameSource).toContain('.hs-tiers a[href*="/api/checkout"]');
    expect(frameSource).toContain('--buybar-lift');
  });

  it('moves the hidden bar’s bottom with its transform so the notice lift does not reveal it', () => {
    const rule = promoCss.slice(promoCss.indexOf('.pricing-buybar {', promoCss.indexOf('phone buy bar')));
    const phone = rule.slice(0, rule.indexOf('.pricing-buybar[data-show="true"]'));
    expect(phone).toContain('bottom 260ms cubic-bezier(0.4, 0, 0.2, 1)');
    expect(phone).toContain('transform 260ms cubic-bezier(0.4, 0, 0.2, 1)');
    expect(phone).toContain('var(--buybar-lift, 0px)');
  });

  it('keeps a 44px price, a natural Max chip, and an 8px gap on a short phone', () => {
    const short = promoCss.slice(
      promoCss.indexOf('@media (max-width: 767.98px) and (max-height: 700px)'),
    );
    const price = short.slice(short.indexOf('.promo-price-num {'), short.indexOf('.promo-price {'));
    expect(price).toContain('font-size: 44px');
    expect(short).toContain('column-gap: 8px');
    expect(short).toContain('line-height: 1.4');
    expect(short).toContain('height: auto');
    expect(promoCss).toContain('@media (max-width: 379.98px)');
    expect(promoCss).not.toContain('399.98px');
    expect(promoCss).toContain('body:has(.pricing-buybar) footer .shell');
    expect(promoCss).toContain('padding-bottom: 152px');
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
    expect(heroCompactButton('en', 'max', '$99/yr')).toBe('Get Max · $99');
    expect(heroCompactButton('fr', 'max', '$99/yr')).toBe('Prends Max · 99 $');
    expect(heroCompactButton('zh', 'max', '$99/yr')).toBe('开通 Max · $99');
    expect(heroCompactButton('en', 'plus', '$59/yr')).toBe('Get Plus · $59');
    expect(heroCompactButton('fr', 'plus', '$39/yr')).toBe('Prends Plus · 39 $');
    expect(heroCompactButton('zh', 'plus', '$49/yr')).toBe('开通 Plus · $49');
    for (const locale of ['en', 'fr', 'zh'] as const) {
      expect(openingCheckoutLabel(locale)).not.toMatch(/CAD|USD|C\$|today/i);
      expect(pricingBarGetMax(locale)).not.toMatch(/CAD|USD|C\$|today/i);
    }
  });
});
