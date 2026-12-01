import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Locale } from '~/i18n/routing';
import { RedesignHome } from '~/components/redesign/home';
import { RedesignPricing } from '~/components/redesign/pricing';
import {
  blackFridayPlanButton,
  blackFridaySeePrices,
  resolveBlackFridayOffer,
} from '~/lib/promo/black-friday';
import { buildHolidayPromo } from '~/lib/promo/holiday';
import { holidayMaxCta, promoSeeOffer, promoTextStart } from '~/lib/promo/promo-copy';

/**
 * /pricing leads with the Max checkout button as the dark primary.
 * Home stays text-first, and still shows See prices plus the sticky bar.
 */

const IDS = {
  HOLIDAY_PROMO_ENABLED: 'true',
  STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
  STRIPE_PRICE_BF_PLUS_ANNUAL_USD: 'price_bf_plus_usd',
  STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
  STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd',
};

const door = { smsNumber: '+16475551234', prefill: 'Hi Hale' };
const locales = ['en', 'fr', 'zh'] as const satisfies readonly Locale[];
const currencies = ['CAD', 'USD'] as const;

function saleCtas(html: string): string {
  const section = html.match(/id="founding"[\s\S]*?<\/section>/)?.[0] ?? '';
  return section.match(/<div class="promo-ctas"[^>]*>[\s\S]*?<\/div>/)?.[0] ?? '';
}

function slots(ctas: string): { weight: string; html: string }[] {
  return [
    ...ctas.matchAll(
      /<span class="promo-cta" data-promo-weight="(primary|secondary)">([\s\S]*?)<\/span>/g,
    ),
  ].map((match) => ({ weight: match[1] ?? '', html: match[2] ?? '' }));
}

describe('pricing sale-card button order and weight', () => {
  const at = new Date('2026-11-30T12:00:00.000Z');

  for (const locale of locales) {
    for (const currency of currencies) {
      const country = currency === 'USD' ? 'US' : 'CA';
      const offer = resolveBlackFridayOffer({ now: at, country, env: IDS });
      const promo = buildHolidayPromo('black_friday', currency);
      const label = blackFridayPlanButton(locale, 'max', offer?.max?.saleLabel ?? '');
      const plusLabel = blackFridayPlanButton(locale, 'plus', offer?.plus?.saleLabel ?? '');
      const textStart = promoTextStart(locale);
      const see = blackFridaySeePrices(locale);

      it(`${locale} ${currency} Cyber Monday: Max is the dark primary and Plus is secondary`, () => {
        expect(offer?.max?.saleLabel).toBeTruthy();
        expect(offer?.plus?.saleLabel).toBeTruthy();
        const html = renderToStaticMarkup(
          createElement(RedesignPricing, { ...door, locale, promo, blackFriday: offer }),
        );
        const ctas = saleCtas(html);
        expect(ctas).toContain('data-promo-cta-order="buy-first"');
        const [first, second] = slots(ctas);
        expect(first?.weight).toBe('primary');
        expect(second?.weight).toBe('secondary');
        expect(first?.html).toContain('class="btn btn-hero promo-btn"');
        expect(first?.html).toContain('href="/api/checkout?tier=max"');
        expect(first?.html).toContain(label);
        expect(first?.html).not.toContain('promo-lockin');
        expect(second?.html).toContain('class="promo-btn-plus"');
        expect(second?.html).toContain('href="/api/checkout?tier=plus"');
        expect(second?.html).toContain(plusLabel);
        expect(ctas).toContain('class="promo-lockin"');
        expect(ctas).toContain(textStart);
        expect(html).toContain('promo-buy-first');
        expect(html).toContain('pricing-buybar');
        expect(html).not.toContain(see);
        expect(html).not.toContain('bf-sticky');
        expect(html).not.toContain('promo-sticky');
        expect(html).not.toContain('<a class="bf-banner-link"');
      });

      it(`${locale} ${currency} home leads with Max during Cyber Monday`, () => {
        const html = renderToStaticMarkup(
          createElement(RedesignHome, { ...door, locale, promo, blackFriday: offer }),
        );
        const ctas = saleCtas(html);
        expect(ctas).toContain('data-promo-cta-order="buy-first"');
        const [first, ...rest] = slots(ctas);
        expect(first?.weight).toBe('primary');
        expect(rest).toEqual([]);
        expect(first?.html).toContain('class="btn btn-hero promo-btn"');
        expect(first?.html).toContain('href="/api/checkout?tier=max"');
        expect(first?.html).toContain(label);
        expect(ctas).toContain('data-promo-weight="text"');
        expect(ctas).toContain('class="promo-lockin"');
        expect(ctas).toContain(textStart);
        expect(ctas.indexOf(textStart)).toBeGreaterThan(ctas.indexOf('/api/checkout?tier=max'));
        expect(ctas).not.toContain('promo-btn-plus');
        expect(html).not.toContain('promo-buy-first');
        expect(html).toContain(see);
        expect(html).toContain('bf-sticky');
        expect(html).toContain('<a class="bf-banner-link"');
      });
    }
  }

  for (const locale of locales) {
    for (const currency of currencies) {
      const promo = buildHolidayPromo('holiday', currency);
      const label = holidayMaxCta(locale, promo.max.saleLabel);
      const plusLabel = blackFridayPlanButton(locale, 'plus', promo.plus.saleLabel);
      const textStart = promoTextStart(locale);

      it(`${locale} ${currency} holiday pricing: Max is the dark primary and Plus is beside it`, () => {
        const html = renderToStaticMarkup(
          createElement(RedesignPricing, { ...door, locale, promo }),
        );
        const ctas = saleCtas(html);
        expect(ctas).toContain('data-promo-cta-order="buy-first"');
        const [first, second] = slots(ctas);
        expect(first?.weight).toBe('primary');
        expect(first?.html).toContain('class="btn btn-hero promo-btn"');
        expect(first?.html).toContain('href="/api/checkout?tier=max"');
        expect(first?.html).toContain(label);
        expect(second?.weight).toBe('secondary');
        expect(second?.html).toContain('class="promo-btn-plus"');
        expect(second?.html).toContain('href="/api/checkout?tier=plus"');
        expect(second?.html).toContain(plusLabel);
        expect(ctas).toContain(textStart);
        expect(ctas).toContain('class="promo-lockin"');
        expect(html).toContain('pricing-buybar');
        expect(html).not.toContain('promo-bar-link');
        expect(html).not.toContain('promo-sticky');
        expect(html).not.toContain(promoSeeOffer(locale));
      });

      it(`${locale} ${currency} holiday home leads with Max, with the jump and the sticky bar`, () => {
        const html = renderToStaticMarkup(createElement(RedesignHome, { ...door, locale, promo }));
        const ctas = saleCtas(html);
        expect(ctas).toContain('data-promo-cta-order="buy-first"');
        const [first, ...rest] = slots(ctas);
        expect(rest).toEqual([]);
        expect(first?.html).toContain('class="btn btn-hero promo-btn"');
        expect(first?.html).toContain(label);
        expect(first?.html).toContain('href="/api/checkout?tier=max"');
        expect(ctas).toContain('class="promo-lockin"');
        expect(ctas).toContain(textStart);
        expect(ctas).not.toContain('promo-btn-plus');
        expect(html).toContain('promo-bar-link');
        expect(html).toContain('promo-sticky');
        expect(html).not.toContain('promo-buy-first');
      });
    }
  }
});
