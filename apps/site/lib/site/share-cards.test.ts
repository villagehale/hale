import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BLACK_FRIDAY_PRICE_DISPLAY,
  BLACK_FRIDAY_WINDOW_END_MS,
  BLACK_FRIDAY_WINDOW_START_MS,
  PROMO_PRICE_DISPLAY,
} from '@hale/types';
import { describe, expect, it, vi } from 'vitest';
import { tx } from '~/components/redesign/tx';
import { H1_BRUSH, H1_LEAD } from '~/lib/site/narrative';
import type { Locale } from '~/i18n/routing';
import { allAnswers } from '~/lib/answers/index';
import { SITE_URL } from '~/lib/app-url';
import { generateMetadata as pricingMetadata } from '../../app/[locale]/pricing/page';
import {
  HOME_CARD,
  HOME_SLOGAN,
  SHARE_CARD_IDS,
  SHARE_CARD_VERSION,
  type ShareCardQuery,
  paintAnswerCard,
  paintShareCard,
  shareCardQueryFrom,
  shareCardQueryFromUrl,
  shareCardQueryString,
  shareCardUrl,
  shareCardVisibleText,
  shareImageCacheControl,
} from './share-cards';

/** Cyber Monday home line: Plus first, holiday price struck, today's price beside it. */
const CM_HOME =
  `Plus ${PROMO_PRICE_DISPLAY.plus.CAD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.plus.CAD.perYear}` +
  ` · Max ${PROMO_PRICE_DISPLAY.family.CAD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.family.CAD.perYear}`;
/** Cyber Monday everywhere else: Max first, same struck regulars. */
const CM_LINE =
  `Max ${PROMO_PRICE_DISPLAY.family.CAD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.family.CAD.perYear}` +
  ` · Plus ${PROMO_PRICE_DISPLAY.plus.CAD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.plus.CAD.perYear}`;
const HOLIDAY_LINE = 'Max $329/yr $99/yr · Plus $159/yr $59/yr';
/** Same lines in USD, from the same display tables. */
const CM_HOME_USD =
  `Plus ${PROMO_PRICE_DISPLAY.plus.USD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.plus.USD.perYear}` +
  ` · Max ${PROMO_PRICE_DISPLAY.family.USD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.family.USD.perYear}`;
const CM_LINE_USD =
  `Max ${PROMO_PRICE_DISPLAY.family.USD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.family.USD.perYear}` +
  ` · Plus ${PROMO_PRICE_DISPLAY.plus.USD.perYear} ${BLACK_FRIDAY_PRICE_DISPLAY.plus.USD.perYear}`;
const HOLIDAY_LINE_USD = 'Max $259/yr $79/yr · Plus $119/yr $39/yr';
/** Same Plus-first line, in the pricing page's money style. */
const CM_HOME_FR = 'Plus 59 $/an 39 $/an · Max 99 $/an 59 $/an';
const CM_HOME_ZH = 'Plus 每年 $59 每年 $39 · Max 每年 $99 每年 $59';
const CM_HOME_FR_USD = 'Plus 39 $/an 29 $/an · Max 79 $/an 49 $/an';
const CM_HOME_ZH_USD = 'Plus 每年 $39 每年 $29 · Max 每年 $79 每年 $49';
const HOLIDAY_LINE_FR_USD = 'Max 259 $/an 79 $/an · Plus 119 $/an 39 $/an';
const HOLIDAY_LINE_ZH_USD = 'Max 每年 $259 每年 $79 · Plus 每年 $119 每年 $39';

const LOCALES: Locale[] = ['en', 'fr', 'zh'];
const PHASES = ['black_friday', 'holiday'] as const;
const CURRENCIES = ['CAD', 'USD'] as const;
const BF_ENV = {
  HOLIDAY_PROMO_ENABLED: 'true',
  VERCEL_ENV: 'production',
  STRIPE_PRICE_BF_PLUS_ANNUAL_CAD: 'price_bf_plus_cad',
  STRIPE_PRICE_BF_PLUS_ANNUAL_USD: 'price_bf_plus_usd',
  STRIPE_PRICE_BF_MAX_ANNUAL_CAD: 'price_bf_max_cad',
  STRIPE_PRICE_BF_MAX_ANNUAL_USD: 'price_bf_max_usd',
};

/** Phrases that must not appear on a card. The page descriptions are a different surface. */
const priceWord = 'fr' + 'ee';
const BANNED = new RegExp(
  [
    'biggest sale of the year',
    "your kids[’'] year,\\s*handled",
    "kids[’'] year",
    'lowest price of the year',
    `\\b${priceWord}\\b`,
    'founding',
    'first\\s*100',
    'gratuit',
    'fondat',
    '免费',
    '创始',
    '前\\s*100',
    'AI agent',
    '\\bmonth\\b',
    '\\bmonthly\\b',
    '\\bmois\\b',
    '按月',
    '/mo\\b',
  ].join('|'),
  'i',
);

function query(partial: Partial<ShareCardQuery> & Pick<ShareCardQuery, 'locale'>): ShareCardQuery {
  return {
    phase: 'black_friday',
    currency: 'CAD',
    offer: false,
    paid: false,
    ...partial,
  };
}

describe('share card query', () => {
  const on = { HOLIDAY_PROMO_ENABLED: 'true', VERCEL_ENV: 'production' };

  it('is the black_friday phase through Nov 30 and holiday from Dec 1, Toronto', () => {
    const before = shareCardQueryFrom({
      locale: 'en',
      now: new Date('2026-11-30T23:59:59-05:00'),
      env: on,
    });
    const after = shareCardQueryFrom({
      locale: 'en',
      now: new Date('2026-12-01T00:00:00-05:00'),
      env: on,
    });
    expect(before.phase).toBe('black_friday');
    expect(before.offer).toBe(true);
    expect(after.phase).toBe('holiday');
    expect(after.offer).toBe(true);
  });

  it('paints Family after the cutoff', () => {
    const card = shareCardQueryFrom({
      locale: 'en',
      now: new Date('2027-01-01T00:00:00-05:00'),
      env: on,
    });
    expect(card.family).toBe(true);
    expect(card.offer).toBe(false);
    expect(paintShareCard('pricing', card).prices).toBe('Family $129/yr');
  });

  it('stays off in production when the flag is off, and ignores a review query there', () => {
    const card = shareCardQueryFrom({
      locale: 'en',
      now: new Date('2026-11-20T12:00:00-05:00'),
      search: { promo_phase: 'holiday' },
      env: { VERCEL_ENV: 'production' },
    });
    expect(card.offer).toBe(false);
    expect(card.phase).toBe('black_friday');
  });

  it('lets a preview review query force the holiday card', () => {
    const card = shareCardQueryFrom({
      locale: 'en',
      now: new Date('2026-11-20T12:00:00-05:00'),
      search: { promo_phase: 'holiday', promo_cc: 'US' },
      env: { VERCEL_ENV: 'preview' },
    });
    expect(card).toMatchObject({ locale: 'en', phase: 'holiday', currency: 'USD', offer: true });
    expect(paintShareCard('pricing', card).prices).toBe(HOLIDAY_LINE_USD);
    expect(paintShareCard('pricing', card).prices).not.toMatch(/C\$|US\$|\bCAD\b|\bUSD\b/);
  });

  it('turns the offer on in French and Chinese, including a preview review query', () => {
    for (const locale of ['fr', 'zh'] as const) {
      const card = shareCardQueryFrom({
        locale,
        now: new Date('2026-11-25T12:00:00-05:00'),
        search: { promo_phase: 'black_friday', promo_cc: 'CA' },
        country: 'US',
        env: { HOLIDAY_PROMO_ENABLED: 'true', VERCEL_ENV: 'preview' },
      });
      expect(card.offer, locale).toBe(true);
      expect(card.phase, locale).toBe('black_friday');
      expect(card.currency, locale).toBe('CAD');
    }
  });

  it('puts the phase and the version on the image URL', () => {
    const card = query({ locale: 'zh', phase: 'holiday', currency: 'USD', offer: true });
    expect(shareCardQueryString(card)).toBe(
      `v=${SHARE_CARD_VERSION}&locale=zh&phase=holiday&cc=USD&offer=1&paid=0`,
    );
  });

  it('bumps only the home image during the one-day gate, and paints that line', () => {
    const inside = new Date('2026-11-27T12:00:00.000Z');
    const after = new Date('2026-12-01T08:00:00.000Z');
    const before = new Date('2026-11-27T04:59:59.000Z');
    const open = shareCardQueryFrom({ locale: 'en', now: inside, country: 'CA', env: BF_ENV });
    const shut = shareCardQueryFrom({ locale: 'en', now: after, country: 'CA', env: BF_ENV });
    const early = shareCardQueryFrom({ locale: 'en', now: before, country: 'US', env: BF_ENV });
    const season = `${SITE_URL}/og/home?${shareCardQueryString(open)}`;
    expect(shareCardUrl('home', open)).toBe(`${season}&bf24=1`);
    expect(shareCardUrl('home', shut)).toBe(`${SITE_URL}/og/home?${shareCardQueryString(shut)}`);
    expect(shareCardUrl('home', early)).toBe(`${SITE_URL}/og/home?${shareCardQueryString(early)}`);
    expect(shareCardUrl('pricing', open)).toBe(
      `${SITE_URL}/og/pricing?${shareCardQueryString(open)}&bf24=1`,
    );
    const cad = paintShareCard('home', open);
    expect(cad.flag).toBe('Ends Monday at midnight');
    expect(cad.prices).toBe(CM_HOME);
    expect(cad.priceRuns?.filter((run) => run.strike).map((run) => run.text)).toEqual([
      PROMO_PRICE_DISPLAY.plus.CAD.perYear,
      PROMO_PRICE_DISPLAY.family.CAD.perYear,
    ]);
    expect(cad.headline).toBe(HOME_CARD.en.plain);
    expect(cad.flag).not.toMatch(/PT|ET|time zone/i);
    const usd = shareCardQueryFrom({ locale: 'en', now: inside, country: 'US', env: BF_ENV });
    expect(paintShareCard('home', usd).prices).toBe(CM_HOME_USD);
    expect(usd.currency).toBe('USD');
    expect(shut.phase).toBe('holiday');
    expect(shut.bf24).toBe(false);
    expect(paintShareCard('home', shut).flag).toBe('Holiday Sale');
    expect(paintShareCard('home', shut).prices).toBe(HOLIDAY_LINE);
    const pricing = paintShareCard('pricing', open);
    expect(pricing.headline).toBe('Cyber Monday sale: Max for $59/yr.');
    expect(pricing.alt).toBe('Hale. Cyber Monday sale: Max for $59/yr.');
    expect(pricing.flag).toBe('Cyber Monday sale');
    expect(pricing.prices).toBe(CM_LINE);
    expect(shareCardVisibleText(pricing)).not.toMatch(/Holiday|C\$|US\$|\bCAD\b|\bUSD\b/);
    expect(paintShareCard('pricing', usd).headline).toBe('Cyber Monday sale: Max for $49/yr.');
    expect(paintShareCard('pricing', usd).prices).toBe(CM_LINE_USD);
    const faq = paintShareCard('faq', open);
    expect(faq.flag).toBe('Cyber Monday sale');
    expect(faq.prices).toBe(CM_LINE);
    expect(faq.alt).not.toMatch(/Holiday|C\$/);
    const missing = shareCardQueryFrom({
      locale: 'en',
      now: inside,
      country: 'US',
      env: { HOLIDAY_PROMO_ENABLED: 'true', VERCEL_ENV: 'production' },
    });
    expect(missing.bf24).toBe(true);
    expect(missing.currency).toBe('USD');
    expect(paintShareCard('home', missing).prices).toBe(CM_HOME_USD);
    const french = shareCardQueryFrom({ locale: 'fr', now: inside, country: 'CA', env: BF_ENV });
    expect(french.bf24).toBe(true);
    expect(shareCardUrl('home', french)).toContain('bf24');
    expect(paintShareCard('home', french).flag).toBe('Se termine à minuit.');
    expect(paintShareCard('home', french).prices).toBe(CM_HOME_FR);
    expect(paintShareCard('home', french).prices).not.toMatch(/\/yr/);
    expect(paintShareCard('pricing', french).alt).toBe('Hale. Soldes Cyber Monday : Max à 59 $/an.');
    const chinese = shareCardQueryFrom({ locale: 'zh', now: inside, country: 'CA', env: BF_ENV });
    expect(paintShareCard('home', chinese).flag).toBe('午夜结束。');
    expect(paintShareCard('home', chinese).prices).toBe(CM_HOME_ZH);
    expect(paintShareCard('home', chinese).prices).not.toMatch(/\/yr/);
    expect(paintShareCard('pricing', chinese).alt).toBe('Hale. 网络星期一：Max 每年 $59。');
    const frenchShut = shareCardQueryFrom({ locale: 'fr', now: after, country: 'CA', env: BF_ENV });
    const chineseShut = shareCardQueryFrom({ locale: 'zh', now: after, country: 'CA', env: BF_ENV });
    expect(frenchShut.bf24).toBe(false);
    expect(chineseShut.bf24).toBe(false);
    expect(paintShareCard('home', frenchShut).flag).toBe('Soldes des Fêtes');
    expect(paintShareCard('home', chineseShut).flag).toBe('节日特惠');
    expect(paintShareCard('home', frenchShut).prices).toBe(
      'Max 329 $/an 99 $/an · Plus 159 $/an 59 $/an',
    );
    expect(paintShareCard('home', chineseShut).prices).toBe(
      'Max 每年 $329 每年 $99 · Plus 每年 $159 每年 $59',
    );
  });

  it('keeps Cyber Monday on the pricing card through the Toronto midnight gap', () => {
    const gap = shareCardQueryFrom({
      locale: 'en',
      now: new Date('2026-12-01T06:00:00.000Z'),
      country: 'CA',
      env: BF_ENV,
    });
    expect(gap.phase).toBe('holiday');
    expect(gap.bf24).toBe(true);
    const card = paintShareCard('pricing', gap);
    expect(card.alt).toBe('Hale. Cyber Monday sale: Max for $59/yr.');
    expect(shareCardVisibleText(card)).not.toMatch(/Holiday|C\$/);
    const after = paintShareCard(
      'pricing',
      shareCardQueryFrom({
        locale: 'en',
        now: new Date('2026-12-01T08:00:00.000Z'),
        country: 'CA',
        env: BF_ENV,
      }),
    );
    expect(after.alt).toBe('Hale. Holiday Sale: Max for $99/yr.');
    expect(after.prices).toBe(HOLIDAY_LINE);
    expect(after.priceRuns?.filter((run) => run.strike).map((run) => run.text)).toEqual([
      '$329/yr',
      '$159/yr',
    ]);
    expect(shareCardVisibleText(after)).not.toMatch(/C\$|US\$|\bCAD\b|\bUSD\b/);
  });

  it('lets a preview ?bf force the home card and ignores it in production', () => {
    const now = new Date('2026-11-26T18:00:00.000Z');
    const preview = shareCardQueryFrom({
      locale: 'en',
      now,
      country: 'US',
      search: { bf: '1' },
      env: { ...BF_ENV, VERCEL_ENV: 'preview' },
    });
    expect(shareCardUrl('home', preview)).toContain('&bf24=1&bf=1');
    expect(preview.currency).toBe('USD');
    expect(paintShareCard('home', preview).prices).toBe(CM_HOME_USD);
    const hidden = shareCardQueryFrom({
      locale: 'en',
      now,
      country: 'CA',
      search: { bf_now: '2026-11-28T06:00:00.000Z' },
      env: { ...BF_ENV, VERCEL_ENV: 'preview' },
    });
    expect(hidden.bf24).toBe(true);
    expect(shareCardUrl('home', hidden)).toContain('bf_now=2026-11-28T06%3A00%3A00.000Z');
    const production = shareCardQueryFrom({
      locale: 'en',
      now,
      country: 'US',
      search: { bf: '1', bf_now: '2026-11-27T12:00:00.000Z' },
      env: BF_ENV,
    });
    expect(production.bf24).toBe(false);
    expect(shareCardUrl('home', production)).not.toContain('bf');
    const image = new URL(
      `${SITE_URL}/og/home?v=${SHARE_CARD_VERSION}&locale=en&phase=black_friday&cc=CAD&offer=1&paid=0&bf=1&bf24=1`,
    );
    const forced = shareCardQueryFromUrl(image, now, { ...BF_ENV, VERCEL_ENV: 'preview' });
    expect(paintShareCard('home', forced).prices).toBe(CM_HOME);
    const usdUrl = new URL(image.href.replace('cc=CAD', 'cc=USD'));
    const fromUsd = shareCardQueryFromUrl(usdUrl, now, { ...BF_ENV, VERCEL_ENV: 'preview' });
    expect(fromUsd.currency).toBe('USD');
    expect(paintShareCard('home', fromUsd).prices).toBe(CM_HOME_USD);
    const ignored = shareCardQueryFromUrl(image, now, BF_ENV);
    expect(ignored.bf24).toBe(false);
    expect(paintShareCard('home', ignored).prices).toBe(HOLIDAY_LINE);
    const bumpOnly = new URL(
      `${SITE_URL}/og/home?v=${SHARE_CARD_VERSION}&locale=en&phase=black_friday&cc=CAD&offer=1&paid=0&bf24=1`,
    );
    const stale = shareCardQueryFromUrl(bumpOnly, new Date('2026-12-01T08:00:00.000Z'), {
      ...BF_ENV,
      VERCEL_ENV: 'preview',
    });
    expect(stale.bf24).toBe(false);
    expect(paintShareCard('home', stale).flag).toBe('Holiday Sale');
    expect(paintShareCard('home', stale).prices).toBe(HOLIDAY_LINE);
  });

  it('paints USD for a US viewer and CAD for Canada or an unknown country', () => {
    const during = new Date(BLACK_FRIDAY_WINDOW_END_MS - 60_000);
    const after = new Date(BLACK_FRIDAY_WINDOW_END_MS);
    for (const country of ['US', 'CA', null] as const) {
      const usd = country === 'US';
      for (const locale of LOCALES) {
        const open = shareCardQueryFrom({ locale, now: during, country, env: BF_ENV });
        const shut = shareCardQueryFrom({ locale, now: after, country, env: BF_ENV });
        expect(open.currency, `${locale} ${country}`).toBe(usd ? 'USD' : 'CAD');
        expect(shut.currency, `${locale} ${country}`).toBe(usd ? 'USD' : 'CAD');
        expect(open.bf24, `${locale} ${country}`).toBe(true);
        expect(shut.bf24, `${locale} ${country}`).toBe(false);
        const homeOpen = paintShareCard('home', open);
        const pricingOpen = paintShareCard('pricing', open);
        const homeShut = paintShareCard('home', shut);
        const pricingShut = paintShareCard('pricing', shut);
        expect(homeOpen.prices, `${locale} ${country}`).toBe(
          locale === 'fr'
            ? usd
              ? CM_HOME_FR_USD
              : CM_HOME_FR
            : locale === 'zh'
              ? usd
                ? CM_HOME_ZH_USD
                : CM_HOME_ZH
              : usd
                ? CM_HOME_USD
                : CM_HOME,
        );
        if (locale !== 'en') {
          expect(homeOpen.prices, `${locale} ${country}`).not.toMatch(/\/yr/);
        }
        expect(homeOpen.flag, `${locale} ${country}`).toBe(
          locale === 'fr'
            ? 'Se termine à minuit.'
            : locale === 'zh'
              ? '午夜结束。'
              : 'Ends Monday at midnight',
        );
        expect(homeShut.flag, `${locale} ${country}`).toBe(
          locale === 'fr' ? 'Soldes des Fêtes' : locale === 'zh' ? '节日特惠' : 'Holiday Sale',
        );
        expect(homeOpen.prices, `${locale} ${country}`).not.toMatch(/C\$|US\$|\bCAD\b|\bUSD\b/);
        expect(pricingOpen.prices, `${locale} ${country}`).not.toMatch(/C\$|US\$|\bCAD\b|\bUSD\b/);
        if (!usd) {
          expect(homeOpen.prices, `${locale} ${country}`).not.toMatch(/\$29|\$49/);
          expect(pricingOpen.prices, `${locale} ${country}`).not.toMatch(/\$29|\$49|\$79/);
        }
        if (locale === 'en') {
          expect(pricingOpen.prices).toBe(usd ? CM_LINE_USD : CM_LINE);
          expect(homeShut.prices).toBe(usd ? HOLIDAY_LINE_USD : HOLIDAY_LINE);
          expect(pricingShut.prices).toBe(usd ? HOLIDAY_LINE_USD : HOLIDAY_LINE);
        } else if (locale === 'fr') {
          expect(pricingOpen.prices).toBe(
            usd
              ? 'Max 79 $/an 49 $/an · Plus 39 $/an 29 $/an'
              : 'Max 99 $/an 59 $/an · Plus 59 $/an 39 $/an',
          );
          expect(pricingShut.prices).toBe(
            usd ? HOLIDAY_LINE_FR_USD : 'Max 329 $/an 99 $/an · Plus 159 $/an 59 $/an',
          );
          expect(homeShut.prices).toBe(
            usd ? HOLIDAY_LINE_FR_USD : 'Max 329 $/an 99 $/an · Plus 159 $/an 59 $/an',
          );
        } else {
          expect(pricingOpen.prices).toBe(
            usd
              ? 'Max 每年 $79 每年 $49 · Plus 每年 $39 每年 $29'
              : 'Max 每年 $99 每年 $59 · Plus 每年 $59 每年 $39',
          );
          expect(pricingShut.prices).toBe(
            usd ? HOLIDAY_LINE_ZH_USD : 'Max 每年 $329 每年 $99 · Plus 每年 $159 每年 $59',
          );
          expect(homeShut.prices).toBe(
            usd ? HOLIDAY_LINE_ZH_USD : 'Max 每年 $329 每年 $99 · Plus 每年 $159 每年 $59',
          );
        }
      }
    }
  });

  it('uses CAD when no country is known, and USD for the US even when server currency is on', () => {
    const now = new Date('2026-11-25T12:00:00-05:00');
    const env = { HOLIDAY_PROMO_ENABLED: 'true', VERCEL_ENV: 'production' };
    expect(shareCardQueryFrom({ locale: 'en', now, country: null, env }).currency).toBe('CAD');
    expect(
      shareCardQueryFrom({
        locale: 'en',
        now,
        country: null,
        env: { ...env, CHECKOUT_SERVER_CURRENCY_ENABLED: 'true' },
      }).currency,
    ).toBe('CAD');
    expect(
      shareCardQueryFrom({
        locale: 'en',
        now,
        country: 'CA',
        env: { ...env, CHECKOUT_SERVER_CURRENCY_ENABLED: 'true' },
      }).currency,
    ).toBe('CAD');
    const priced = paintShareCard(
      'home',
      shareCardQueryFrom({
        locale: 'en',
        now,
        country: 'US',
        env: { ...env, CHECKOUT_SERVER_CURRENCY_ENABLED: 'true' },
      }),
    );
    expect(priced.prices).toBe(HOLIDAY_LINE_USD);
  });
});

describe('share image cache', () => {
  it('expires a cyber monday image at the gate, not a day later', () => {
    const now = new Date(BLACK_FRIDAY_WINDOW_END_MS - 125_000);
    expect(shareImageCacheControl(now)).toBe('public, max-age=125, s-maxage=125, must-revalidate');
    expect(shareImageCacheControl(now)).not.toContain('stale-while-revalidate');
  });

  it('does not cache across the gate opening, and caches a day once it has shut', () => {
    const early = new Date(BLACK_FRIDAY_WINDOW_START_MS - 5_000);
    expect(shareImageCacheControl(early)).toBe('public, max-age=5, s-maxage=5, must-revalidate');
    const wayEarly = new Date(BLACK_FRIDAY_WINDOW_START_MS - 3 * 86_400_000);
    expect(shareImageCacheControl(wayEarly)).toContain('max-age=86400');
    expect(shareImageCacheControl(new Date(BLACK_FRIDAY_WINDOW_END_MS))).toContain('max-age=86400');
  });

  it('does not store a preview clock pin', () => {
    expect(
      shareImageCacheControl(new Date(BLACK_FRIDAY_WINDOW_END_MS - 1000), { bypass: true }),
    ).toBe('private, no-store');
  });

  it('reads the viewer country for the image URL and does not read cookies', () => {
    const source = [
      readFileSync(fileURLToPath(new URL('./share-cards.ts', import.meta.url)), 'utf8'),
      readFileSync(
        fileURLToPath(new URL('../../app/og/[card]/route.tsx', import.meta.url)),
        'utf8',
      ),
      readFileSync(
        fileURLToPath(new URL('../../app/og/answers/[slug]/route.tsx', import.meta.url)),
        'utf8',
      ),
    ].join('\n');
    expect(source).toContain('x-vercel-ip-country');
    expect(source).toContain('currencyFromIpCountry');
    expect(source).not.toMatch(/\.get\(['"]cookie['"]\)|request\.cookies/);
    expect(source).not.toContain('max-age=86400');
    expect(source).toContain('shareImageCacheControl');
  });
});

describe('share card copy', () => {
  it('paints the currency named on the query', () => {
    for (const currency of CURRENCIES) {
      const card = paintShareCard(
        'home',
        query({ locale: 'en', currency, offer: true, phase: 'holiday' }),
      );
      expect(card.prices).toBe(currency === 'USD' ? HOLIDAY_LINE_USD : HOLIDAY_LINE);
      expect(card.prices).not.toMatch(/C\$|US\$|\bCAD\b|\bUSD\b/);
      expect(card.flag).toBe('Holiday Sale');
    }
  });

  it('uses the holiday pricing headline when the offer is on and the gate is shut', () => {
    const on = paintShareCard('pricing', query({ locale: 'en', offer: true }));
    expect(on.headline).toBe('Holiday Sale: Max for $99/yr.');
    expect(on.alt).toBe('Hale. Holiday Sale: Max for $99/yr.');
    expect(
      paintShareCard('pricing', query({ locale: 'en', offer: true, currency: 'USD' })).headline,
    ).toBe('Holiday Sale: Max for $79/yr.');
    expect(paintShareCard('pricing', query({ locale: 'en', offer: false })).headline).toBe(
      'Hale gets to know your family and keeps track, season to season.',
    );
    expect(paintShareCard('pricing', query({ locale: 'fr', offer: true })).headline).toBe(
      'Soldes des Fêtes : Max à 99 $/an.',
    );
    expect(paintShareCard('pricing', query({ locale: 'zh', offer: true })).headline).toBe(
      '节日特惠：Max 每年 $99。',
    );
  });

  it('paints the query currency on French and Chinese home and pricing cards', () => {
    for (const locale of ['fr', 'zh'] as const) {
      for (const phase of PHASES) {
        for (const id of SHARE_CARD_IDS) {
          const card = paintShareCard(
            id,
            query({
              locale,
              offer: true,
              phase,
              currency: 'USD',
              paid: id === 'checkout',
            }),
          );
          if (id === 'pricing' || id === 'home') {
            expect(card.flag, `${locale} ${phase} ${id}`).toBe(
              locale === 'fr' ? 'Soldes des Fêtes' : '节日特惠',
            );
            expect(card.prices, `${locale} ${phase} ${id}`).toBe(
              locale === 'fr' ? HOLIDAY_LINE_FR_USD : HOLIDAY_LINE_ZH_USD,
            );
            expect(card.prices, `${locale} ${phase} ${id}`).not.toMatch(/C\$|US\$|\bCAD\b|\bUSD\b/);
            continue;
          }
          expect(card.flag, `${locale} ${phase} ${id}`).toBeNull();
          expect(card.prices, `${locale} ${phase} ${id}`).toBeNull();
        }
      }
    }
  });

  it('localizes subpage headlines with the page strings', () => {
    expect(paintShareCard('faq', query({ locale: 'fr' })).headline).toBe(
      tx('fr', 'Is Hale right for your family?'),
    );
    expect(paintShareCard('faq', query({ locale: 'zh' })).headline).toBe(
      tx('zh', 'Is Hale right for your family?'),
    );
    expect(paintShareCard('about', query({ locale: 'en' })).headline).toBe(HOME_SLOGAN.en.plain);
    expect(paintShareCard('about', query({ locale: 'fr' })).headline).toBe(HOME_SLOGAN.fr.plain);
    expect(paintShareCard('about', query({ locale: 'zh' })).headline).toBe(HOME_SLOGAN.zh.plain);
    expect(paintShareCard('activities', query({ locale: 'fr' })).headline).toBe(
      tx('fr', 'Things to do with your kids, near you.'),
    );
  });

  it('puts Priya first, then the class, then the yes, in each locale', () => {
    const en = paintShareCard('home', query({ locale: 'en' })).chat.lines.map((line) => line.text);
    expect(en).toEqual([
      'we should do something saturday',
      'toddler swim',
      'saturday, 10am',
      'at the community centre',
      'we’re in',
    ]);
    expect(
      paintShareCard('home', query({ locale: 'fr' })).chat.lines.map((line) => line.text),
    ).toEqual([
      'on devrait faire quelque chose samedi',
      'natation pour les tout-petits',
      'samedi à 10 h',
      'au centre communautaire',
      'on est partants',
    ]);
    expect(
      paintShareCard('home', query({ locale: 'zh' })).chat.lines.map((line) => line.text),
    ).toEqual(['我们周六应该做点什么', '幼儿游泳', '周六上午 10 点', '在社区中心', '我们去']);
  });

  it('paints the live hero on the home card in each locale', () => {
    for (const locale of LOCALES) {
      const card = paintShareCard('home', query({ locale }));
      const headline = `${tx(locale, H1_LEAD)} ${tx(locale, H1_BRUSH)}`;
      expect(card.headline, locale).toBe(headline);
      expect(card.alt, locale).toBe(`Hale. ${headline}`);
      expect(card.slogan?.lead, locale).toBe(tx(locale, H1_LEAD));
      expect(card.slogan?.quote, locale).toBe('');
      expect(card.slogan?.marked, locale).toBe(tx(locale, H1_BRUSH));
      expect(card.headline, locale).not.toContain('we should');
    }
    expect(HOME_CARD.en.plain).toBe(`${H1_LEAD} ${H1_BRUSH}`);
    expect(HOME_CARD.en.marked).toBe(H1_BRUSH);
  });

  it('keeps the older group-chat line on the about card', () => {
    const line = 'From \u201cwe should\u201d to \u201cwe\u2019re in.\u201d';
    for (const locale of LOCALES) {
      expect(HOME_SLOGAN[locale].plain, locale).toBe(tx(locale, line));
      expect(paintShareCard('about', query({ locale })).headline, locale).toBe(tx(locale, line));
    }
  });

  it('breaks the French headline into two lines and keeps the Chinese break', () => {
    const nbsp = '\u00A0';
    expect(HOME_SLOGAN.fr.lead).toBe(`De «${nbsp}on${nbsp}devrait${nbsp}»`);
    expect(HOME_SLOGAN.fr.quote).toBe('');
    expect(HOME_SLOGAN.fr.bridge).toBe('à');
    expect(HOME_SLOGAN.fr.marked).toBe(`«${nbsp}on${nbsp}y${nbsp}va${nbsp}».`);
    expect(HOME_SLOGAN.zh.lead).toBe('从“改天吧”');
    expect(HOME_SLOGAN.zh.quote).toBe('');
    expect(HOME_SLOGAN.zh.bridge).toBe('');
    expect(HOME_SLOGAN.zh.marked).toBe('到“就这么定了”。');
    const about = paintShareCard('about', query({ locale: 'fr' }));
    expect(about.slogan?.lead).toBe(HOME_SLOGAN.fr.lead);
    expect(about.slogan?.marked).toBe(HOME_SLOGAN.fr.marked);
  });

  it('paints no banned phrase on any page, locale, phase, or article', () => {
    const blobs: string[] = [];
    for (const locale of LOCALES) {
      for (const phase of PHASES) {
        for (const currency of CURRENCIES) {
          for (const offer of [false, true]) {
            for (const id of SHARE_CARD_IDS) {
              blobs.push(
                shareCardVisibleText(
                  paintShareCard(
                    id,
                    query({ locale, phase, currency, offer, paid: id === 'checkout' }),
                  ),
                ),
              );
            }
            for (const page of allAnswers) {
              blobs.push(
                shareCardVisibleText(
                  paintAnswerCard(page.question, query({ locale, phase, currency, offer })),
                ),
              );
            }
          }
        }
      }
    }
    const hit = blobs.find((blob) => BANNED.test(blob));
    expect(hit?.match(BANNED)?.[0] ?? '').toBe('');
  });

  it('does not write a banned phrase into the generator source', () => {
    const source = [
      readFileSync(fileURLToPath(new URL('./share-cards.ts', import.meta.url)), 'utf8'),
      readFileSync(fileURLToPath(new URL('./share-card.tsx', import.meta.url)), 'utf8'),
    ].join('\n');
    expect(source).not.toMatch(BANNED);
  });
});

describe('pricing metadata image', () => {
  it('follows a preview holiday query into the image URL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-20T15:00:00-05:00'));
    const previous = process.env.VERCEL_ENV;
    process.env.VERCEL_ENV = 'preview';
    try {
      const meta = await pricingMetadata({
        params: Promise.resolve({ locale: 'en' as const }),
        searchParams: Promise.resolve({ promo_phase: 'holiday' }),
      });
      const images = meta.openGraph?.images;
      const first = Array.isArray(images) ? images[0] : images;
      const url = first && typeof first === 'object' && 'url' in first ? String(first.url) : '';
      expect(url).toContain('phase=holiday');
      expect(url).toContain('offer=1');
      expect(url).toContain(`v=${SHARE_CARD_VERSION}`);
      expect(meta.twitter && 'card' in meta.twitter ? meta.twitter.card : '').toBe(
        'summary_large_image',
      );
    } finally {
      process.env.VERCEL_ENV = previous;
      vi.useRealTimers();
    }
  });
});
