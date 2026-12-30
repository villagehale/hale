import { BLACK_FRIDAY_WINDOW_END_ISO, type BillingCurrency } from '@hale/types';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RedesignHome } from '~/components/redesign/home';
import { RedesignPricing } from '~/components/redesign/pricing';
import { type Locale, routing } from '~/i18n/routing';
import { resolveBlackFridayFromSearch } from '~/lib/promo/black-friday';
import { promoOverrides, resolveHolidayPromo } from '~/lib/promo/holiday';
import { promoPriceLabel } from '~/lib/promo/promo-copy';
import { HALE_SAME_AS } from './social';
import { SALE_PRICE_VALID_UNTIL, aboutJsonLd, pricingJsonLd, siteJsonLd } from './structured-data';

/** The four one-day Stripe prices. Without one, that tier stays on the season amount. */
const ONE_DAY_IDS = {
  HOLIDAY_PROMO_ENABLED: 'true',
  STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
  STRIPE_PRICE_BF_PLUS_ANNUAL_USD: 'price_bf_plus_usd',
  STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
  STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd',
};

/** Last instant the gate is open. Toronto has already flipped to the holiday phase. */
const GATE_OPEN = new Date('2026-12-01T07:59:59.000Z');
/** Exclusive end. The season price is what the page shows again. */
const GATE_CLOSED = new Date('2026-12-01T08:00:00.000Z');

const DOOR = { smsNumber: '+16475551234', prefill: 'Hi Hale' };

type Search = Record<string, string | string[] | undefined>;
type Env = Record<string, string | undefined>;

function applicationOffers(graph: Record<string, unknown>): Array<Record<string, string>> {
  const nodes = graph['@graph'] as Array<Record<string, unknown>>;
  return nodes.find((node) => node['@type'] === 'SoftwareApplication')?.offers as Array<
    Record<string, string>
  >;
}

function offerRow(
  offers: Array<Record<string, string>>,
  name: 'Plus' | 'Max',
  currency: BillingCurrency,
): Record<string, string> {
  const row = offers.find((offer) => offer.name === name && offer.priceCurrency === currency);
  if (!row) throw new Error(`missing ${name} ${currency}`);
  return row;
}

function amountOf(label: string): string {
  const amount = label.match(/(\d+)/)?.[1];
  if (!amount) throw new Error(`no amount in ${label}`);
  return amount;
}

/**
 * The home and pricing pages, fed the same offer the request helpers build,
 * against the JSON-LD those pages emit for that clock.
 */
function expectJsonLdMatchesVisiblePrice(
  locale: Locale,
  now: Date,
  env: Env,
  search?: Search,
): void {
  const clock = { now, env, search };
  const homeOffers = applicationOffers(siteJsonLd(locale, clock));
  const pricingOffers = pricingJsonLd(locale, clock).offers as Array<Record<string, string>>;
  expect(pricingOffers).toEqual(homeOffers);

  for (const currency of ['CAD', 'USD'] as const) {
    const country = currency === 'USD' ? 'US' : 'CA';
    const blackFriday = resolveBlackFridayFromSearch({ now, country, search, env });
    const promo = resolveHolidayPromo({
      now,
      country,
      overrides: promoOverrides(search, env),
      env,
    });
    expect(promo).not.toBeNull();
    if (!promo) return;
    const plusLabel = blackFriday?.plus?.saleLabel ?? promo.plus.saleLabel;
    const maxLabel = blackFriday?.max?.saleLabel ?? promo.max.saleLabel;
    const plusText = promoPriceLabel(locale, plusLabel);
    const maxText = promoPriceLabel(locale, maxLabel);
    const props = { ...DOOR, locale, promo, blackFriday, currency };
    const pricingHtml = renderToStaticMarkup(createElement(RedesignPricing, props));
    const homeHtml = renderToStaticMarkup(createElement(RedesignHome, props));

    expect(pricingHtml).toContain(`class="promo-tier-sale">${plusText}`);
    expect(pricingHtml).toContain(`class="promo-tier-sale">${maxText}`);
    expect(homeHtml).toContain(`<b>${plusText}</b>`);
    expect(homeHtml).toMatch(new RegExp(`class="promo-price-num"[^>]*>${amountOf(maxText)}<`));

    const plus = offerRow(homeOffers, 'Plus', currency);
    const max = offerRow(homeOffers, 'Max', currency);
    expect(plus.price).toBe(amountOf(plusText));
    expect(max.price).toBe(amountOf(maxText));
    const oneDayUntil = blackFriday ? new Date(blackFriday.endsAt).toISOString() : null;
    if (oneDayUntil) expect(oneDayUntil).toBe(BLACK_FRIDAY_WINDOW_END_ISO);
    expect(plus.priceValidUntil).toBe(
      blackFriday?.plus ? BLACK_FRIDAY_WINDOW_END_ISO : SALE_PRICE_VALID_UNTIL,
    );
    expect(max.priceValidUntil).toBe(
      blackFriday?.max ? BLACK_FRIDAY_WINDOW_END_ISO : SALE_PRICE_VALID_UNTIL,
    );
  }
}

describe('siteJsonLd', () => {
  const graph = siteJsonLd()['@graph'] as Array<Record<string, unknown>>;
  const byType = (t: string) => graph.find((n) => n['@type'] === t);

  it('emits the three site-identity nodes', () => {
    expect(graph).toHaveLength(3);
    expect(byType('Organization')).toBeDefined();
    expect(byType('WebSite')).toBeDefined();
    expect(byType('SoftwareApplication')).toBeDefined();
  });

  it('cross-links WebSite and the app to the Organization by @id', () => {
    const orgId = byType('Organization')?.['@id'];
    expect((byType('WebSite')?.publisher as { '@id': string })['@id']).toBe(orgId);
    expect((byType('SoftwareApplication')?.publisher as { '@id': string })['@id']).toBe(orgId);
  });

  it('lists Hale’s profiles on the Organization and no phone number', () => {
    const org = byType('Organization');
    expect(org?.sameAs).toEqual([...HALE_SAME_AS]);
    expect(org).not.toHaveProperty('telephone');
    expect(JSON.stringify(siteJsonLd())).not.toContain('telephone');
    const about = aboutJsonLd().about as Record<string, unknown>;
    expect(about.sameAs).toEqual([...HALE_SAME_AS]);
    expect(about).not.toHaveProperty('telephone');
  });

  it('does not name a country of service', () => {
    expect(byType('Organization')).not.toHaveProperty('areaServed');
    const json = JSON.stringify(siteJsonLd());
    expect(json).not.toContain('areaServed');
    expect(json).not.toContain('Country');
  });

  it('declares the Canada and US sale offers through Dec 31', () => {
    const offers = applicationOffers(
      siteJsonLd('en', { now: new Date('2026-12-01T08:00:00.000Z'), env: ONE_DAY_IDS }),
    );
    expect(offers).toEqual([
      expect.objectContaining({
        name: 'Plus',
        price: '59',
        priceCurrency: 'CAD',
        priceValidUntil: '2026-12-31',
      }),
      expect.objectContaining({
        name: 'Max',
        price: '99',
        priceCurrency: 'CAD',
        priceValidUntil: '2026-12-31',
      }),
      expect.objectContaining({
        name: 'Plus',
        price: '39',
        priceCurrency: 'USD',
        priceValidUntil: '2026-12-31',
      }),
      expect.objectContaining({
        name: 'Max',
        price: '79',
        priceCurrency: 'USD',
        priceValidUntil: '2026-12-31',
      }),
    ]);
    expect(JSON.stringify(offers)).not.toContain('"price":"0"');
  });

  it('declares Family annual and monthly offers after the cutoff', () => {
    const offers = applicationOffers(
      siteJsonLd('en', {
        now: new Date('2027-01-01T00:00:00-05:00'),
        env: { HOLIDAY_PROMO_ENABLED: 'true' },
      }),
    );
    expect(offers).toEqual([
      expect.objectContaining({ name: 'Family', price: '129', priceCurrency: 'CAD' }),
      expect.objectContaining({ name: 'Family', price: '15', priceCurrency: 'CAD' }),
      expect.objectContaining({ name: 'Family', price: '99', priceCurrency: 'USD' }),
      expect.objectContaining({ name: 'Family', price: '12', priceCurrency: 'USD' }),
    ]);
  });

  it.each(routing.locales)('%s describes the org and the app with the one-liner', (locale) => {
    const nodes = siteJsonLd(locale)['@graph'] as Array<Record<string, unknown>>;
    const org = nodes.find((n) => n['@type'] === 'Organization');
    const app = nodes.find((n) => n['@type'] === 'SoftwareApplication');
    const oneLiner = {
      en: 'Hale is an AI family agent. Hale finds swim, skating, art and camp spots that fit. You say yes, Hale fills in the registration and puts it on your calendar. You just tap to pay.',
      fr: 'Hale est l’agent IA de ta famille. Hale trouve la natation, le patin, l’art et les camps qui te vont. Tu dis oui, Hale remplit l’inscription et la met à ton calendrier. Tu touches pour payer.',
      zh: 'Hale 是 AI 家庭智能体。Hale 找到合适的游泳、滑冰、美术和夏令营名额。你说可以，Hale 填好报名并放进日历。你点一下付款。',
    }[locale];
    expect(org?.description).toBe(oneLiner);
    expect(app?.description).toBe(oneLiner);
    const blob = `${org?.description} ${app?.description}`.toLowerCase();
    for (const banned of [
      'village your family lost',
      'passive multi-agent',
      'multi-agent',
      'family ai',
      'activity finder',
      'chief of staff',
      'assistant',
    ]) {
      expect(blob, banned).not.toContain(banned);
    }
  });
});

describe('sale offers follow the visible price', () => {
  it.each(routing.locales)('%s JSON-LD uses the one-day price while the gate is open', (locale) => {
    expectJsonLdMatchesVisiblePrice(locale, GATE_OPEN, ONE_DAY_IDS);
    const canada = resolveBlackFridayFromSearch({
      now: GATE_OPEN,
      country: 'CA',
      env: ONE_DAY_IDS,
    });
    expect(canada?.plus?.sale).toBe(39);
    expect(canada?.max?.sale).toBe(59);
    expect(promoPriceLabel(locale, canada?.plus?.saleLabel ?? '')).toBe(
      promoPriceLabel(locale, '$39/yr'),
    );
  });

  it.each(routing.locales)(
    '%s JSON-LD keeps the season price when the gate is closed',
    (locale) => {
      for (const now of [new Date('2026-11-27T04:59:59.000Z'), GATE_CLOSED]) {
        expect(resolveBlackFridayFromSearch({ now, country: 'US', env: ONE_DAY_IDS })).toBeNull();
        expectJsonLdMatchesVisiblePrice(locale, now, ONE_DAY_IDS);
      }
    },
  );

  it.each(routing.locales)(
    '%s stays on the season price when production ignores a pinned clock',
    (locale) => {
      const now = new Date('2026-11-26T18:00:00.000Z');
      const env = { ...ONE_DAY_IDS, VERCEL_ENV: 'production' };
      const search = { bf: '1', bf_now: GATE_OPEN.toISOString() };
      expect(resolveBlackFridayFromSearch({ now, country: 'CA', env, search })).toBeNull();
      expectJsonLdMatchesVisiblePrice(locale, now, env, search);
    },
  );

  it.each(routing.locales)('%s follows a preview pin onto the one-day price', (locale) => {
    const now = new Date('2026-11-26T18:00:00.000Z');
    const env = { ...ONE_DAY_IDS, VERCEL_ENV: 'preview' };
    const search = { bf_now: GATE_OPEN.toISOString() };
    const pinned = resolveBlackFridayFromSearch({ now, country: 'US', env, search });
    expect(pinned?.plus?.sale).toBe(29);
    expect(pinned?.max?.sale).toBe(49);
    expectJsonLdMatchesVisiblePrice(locale, now, env, search);
  });

  it.each(routing.locales)(
    '%s keeps a tier on the season price when that one-day id is missing',
    (locale) => {
      const env = {
        HOLIDAY_PROMO_ENABLED: 'true',
        STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
        STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd',
      };
      const canada = resolveBlackFridayFromSearch({ now: GATE_OPEN, country: 'CA', env });
      const us = resolveBlackFridayFromSearch({ now: GATE_OPEN, country: 'US', env });
      expect(canada?.plus?.sale).toBe(39);
      expect(canada?.max).toBeNull();
      expect(us?.plus).toBeNull();
      expect(us?.max?.sale).toBe(49);
      expectJsonLdMatchesVisiblePrice(locale, GATE_OPEN, env);
    },
  );

  it('keeps the season offers when the holiday flag is off inside the window', () => {
    const env = { ...ONE_DAY_IDS, HOLIDAY_PROMO_ENABLED: 'false' };
    expect(resolveBlackFridayFromSearch({ now: GATE_OPEN, country: 'CA', env })).toBeNull();
    expect(applicationOffers(siteJsonLd('en', { now: GATE_OPEN, env }))).toEqual(
      applicationOffers(siteJsonLd('en', { now: GATE_CLOSED, env: ONE_DAY_IDS })),
    );
  });
});
