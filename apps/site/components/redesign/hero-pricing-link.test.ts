import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RedesignHome } from '~/components/redesign/home';

/**
 * Dec 1 ad-funnel read: 97% of Meta paid visitors were on a phone, where the header hides
 * its Pricing link, and none reached /pricing from the homepage. The hero carries a
 * pricing link in the first screen. homepage_pricing_click counts it under its own placement.
 */
const EXPECTED = {
  en: { href: '/pricing', label: 'See pricing' },
  fr: { href: '/fr/pricing', label: 'Voir les tarifs' },
  zh: { href: '/zh/pricing', label: '查看价格' },
} as const;

describe('the hero pricing link', () => {
  for (const locale of ['en', 'fr', 'zh'] as const) {
    it(`sits in the hero CTA row and names its placement (${locale})`, () => {
      const html = renderToStaticMarkup(
        createElement(RedesignHome, {
          locale,
          smsNumber: '+16475551234',
          prefill: 'Hi',
        }),
      );
      const row = html.match(/<div class="cta-row">[\s\S]*?<\/div>/)?.[0] ?? '';
      const link = row.match(/<a class="rd-textlink hero-pricing"[^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
      expect(link).toContain(`href="${EXPECTED[locale].href}"`);
      expect(link).toContain('data-cta-placement="hero_pricing"');
      expect(link).toContain(EXPECTED[locale].label);
      expect(html.match(/hero-pricing/g)).toHaveLength(1);
    });
  }
});
