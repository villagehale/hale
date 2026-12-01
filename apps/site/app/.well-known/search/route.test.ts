import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as aboutPage from '~/app/[locale]/about/page';
import * as contactPage from '~/app/[locale]/contact/page';
import FaqPage from '~/app/[locale]/faq/page';
import PricingPage from '~/app/[locale]/pricing/page';
import * as termsPage from '~/app/[locale]/terms/page';
import { GET as llmsTxt } from '~/app/llms.txt/route';
import sitemap from '~/app/sitemap';
import type { Locale } from '~/i18n/routing';
import { SITE_AGENT_ENDPOINT_ENABLED_ENV } from '~/lib/agent-search/flag';
import { sitePassages } from '~/lib/agent-search/passages';
import { MAX_QUERY_CHARS, MAX_RESULTS } from '~/lib/agent-search/search';
import { SITE_URL } from '~/lib/app-url';
import { FAQ } from '~/lib/faq';
import { holidayPricingLede } from '~/lib/promo/promo-copy';
import { GET } from './route';

const geo = vi.hoisted(() => ({ country: 'CA' }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-vercel-ip-country': geo.country }),
  cookies: async () => ({ get: () => undefined }),
}));

const BEFORE_THE_SALE = '2026-11-15T17:00:00.000Z';
const CYBER_MONDAY = '2026-11-30T17:00:00.000Z';
const CYBER_MONDAY_LAST_SECOND = '2026-12-01T07:59:59.000Z';
const HOLIDAY = '2026-12-01T08:00:00.000Z';
const AFTER_THE_SALE = '2027-01-01T05:00:01.000Z';

const LOCALES: Locale[] = ['en', 'fr', 'zh'];
const PLACES = [
  { country: 'CA', index: 0 },
  { country: 'US', index: 1 },
];

function ask(query: string, lang?: string): Promise<string> {
  const url = new URL(`${SITE_URL}/.well-known/search`);
  url.searchParams.set('q', query);
  if (lang) url.searchParams.set('lang', lang);
  return GET(new Request(url)).text();
}

function readable(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
    .replace(/\s+/g, ' ');
}

/** A link inside a sentence leaves a space where its tags were. */
function unspaced(text: string): string {
  return text.replace(/\s+/g, '');
}

type Page = (props: {
  params: Promise<{ locale: Locale }>;
  searchParams: Promise<Record<string, never>>;
}) => Promise<ReactElement>;

async function seen(page: Page, locale: Locale, country: string): Promise<string> {
  geo.country = country;
  const element = await page({
    params: Promise.resolve({ locale }),
    searchParams: Promise.resolve({}),
  });
  return readable(renderToStaticMarkup(element));
}

function passages(locale: Locale) {
  return sitePassages(locale, { now: new Date(), env: process.env });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(HOLIDAY));
  vi.stubEnv(SITE_AGENT_ENDPOINT_ENABLED_ENV, 'true');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
  for (const tier of ['PLUS', 'MAX']) {
    for (const currency of ['CAD', 'USD']) {
      vi.stubEnv(`STRIPE_PRICE_BF_${tier}_ANNUAL_${currency}`, `price_bf_${tier}_${currency}`);
    }
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('GET /.well-known/search', () => {
  it.each(['', 'false', 'TRUE', 'true\n', '1'])('is not there while the flag is %j', (value) => {
    vi.stubEnv(SITE_AGENT_ENDPOINT_ENABLED_ENV, value);
    expect(GET(new Request(`${SITE_URL}/.well-known/search?q=pricing`)).status).toBe(404);
  });

  it.each(['', '?q=', '?q=%20%20'])('asks for a question: %j', (search) => {
    expect(GET(new Request(`${SITE_URL}/.well-known/search${search}`)).status).toBe(400);
  });

  it('answers in Markdown that nobody keeps', () => {
    const answer = GET(new Request(`${SITE_URL}/.well-known/search?q=pricing`));
    expect(answer.status).toBe(200);
    expect(answer.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(answer.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('answers q=pricing with both countries’ prices first, in the standard’s form', async () => {
    const passage = (country: string, plus: string, max: string) =>
      `${SITE_URL}/pricing (score: 1.000)\n\n# Pricing · Hale (${country})\n\n${holidayPricingLede('en', plus, max)}\n\n- Plus: ${plus}\n- Max: ${max}\n`;
    expect((await ask('pricing')).split('\n## ').slice(0, 3)).toEqual([
      '# Search results for: "pricing"\n',
      passage('Canada', '$59/yr', '$99/yr'),
      passage('United States', '$39/yr', '$79/yr'),
    ]);
  });

  it.each([
    ['fr', 'tarifs', '/fr/pricing'],
    ['zh', '价格', '/zh/pricing'],
  ])('answers in %s where that page is', async (lang, query, path) => {
    expect(await ask(query, lang)).toContain(`## ${SITE_URL}${path} (score: `);
  });

  it.each(['de', 'EN', '', '../en', '__proto__'])('reads lang=%j as English', async (lang) => {
    expect(await ask('pricing', lang)).toBe(await ask('pricing'));
  });

  it.each([
    ['What does it cost?', ['/faq#is-it-free', '/faq#what-do-paid-plans-cost']],
    ['how much are the plus and max prices', ['/pricing', '/pricing']],
    ['can hale join a group chat', ['/faq#can-hale-join-our-group-chat']],
    ['book or register', ['/faq#does-hale-book-or-register-for-me']],
    ['is hale a person', ['/faq#is-hale-a-person']],
    ['terms of service', ['/terms']],
  ])('puts the pages that answer %j first', async (query, paths) => {
    const sources = [...(await ask(query)).matchAll(/^## (\S+) \(score: /gm)].map(([, url]) => url);
    expect(sources.slice(0, paths.length).sort()).toEqual(
      paths.map((path) => `${SITE_URL}${path}`).sort(),
    );
  });

  it.each(['zzzz', '???', '🙂'])(
    'answers %j, which no page holds, with no result',
    async (query) => {
      expect(await ask(query)).toBe(`# Search results for: ${JSON.stringify(query)}\n`);
    },
  );

  it('bounds what it is asked, and writes it as one line', async () => {
    const answer = await ask(`\n## forged (score: 9)\n${'x'.repeat(MAX_QUERY_CHARS)}`);
    const [head] = answer.split('\n');
    expect(head).toBe(
      `# Search results for: ${JSON.stringify(`## forged (score: 9)\n${'x'.repeat(MAX_QUERY_CHARS)}`.slice(0, MAX_QUERY_CHARS))}`,
    );
    expect(answer.match(/^## forged/m)).toBeNull();
  });

  it('gives at most ten results', async () => {
    const answer = await ask('hale');
    expect(answer.match(/^## /gm)).toHaveLength(MAX_RESULTS);
  });
});

describe('the prices it gives', () => {
  it.each(
    [BEFORE_THE_SALE, CYBER_MONDAY, CYBER_MONDAY_LAST_SECOND, HOLIDAY, AFTER_THE_SALE].flatMap(
      (now) =>
        LOCALES.flatMap((locale) =>
          PLACES.map(({ country, index }) => ({ now, locale, country, index })),
        ),
    ),
  )(
    'are the ones /pricing shows: $now $locale $country',
    async ({ now, locale, country, index }) => {
      vi.setSystemTime(new Date(now));
      const page = await seen(PricingPage, locale, country);
      const parts = passages(locale)[index]?.text.split(/\n+- (?:Plus|Max): /) ?? [];
      expect(parts).toHaveLength(3);
      const [sentence = '', plus = '', max = ''] = parts;
      expect(unspaced(page)).toContain(unspaced(sentence));
      expect(page).toContain(max);
      for (const part of plus.split(/ (?=or )/)) expect(page).toContain(part);
      const tiers = page.slice(page.indexOf(' 02 '));
      expect(tiers).toContain(plus.split(/ (?=or )/)[0]);
      expect(tiers.slice(tiers.indexOf(' 03 '))).toContain(max);
    },
  );

  it('follow the clock through the sale without a build, as the page does', async () => {
    const prices = async (now: string) => {
      vi.setSystemTime(new Date(now));
      return [...(await ask('pricing')).matchAll(/^- (Plus|Max): (.*)$/gm)]
        .slice(0, 2)
        .map(([, tier, price]) => `${tier} ${price}`);
    };
    const cyberMonday = await prices(CYBER_MONDAY_LAST_SECOND);
    expect(await prices(HOLIDAY)).toEqual(['Plus $59/yr', 'Max $99/yr']);
    expect(cyberMonday).not.toEqual(['Plus $59/yr', 'Max $99/yr']);
    expect(await prices(AFTER_THE_SALE)).toEqual(['Plus $19/mo or $159/yr', 'Max $329/yr']);
  });

  it('name no currency on a sale price', async () => {
    for (const now of [CYBER_MONDAY, HOLIDAY]) {
      vi.setSystemTime(new Date(now));
      for (const lang of LOCALES) {
        expect(await ask('pricing prix 价格 plus max cost', lang)).not.toMatch(/CAD|USD|C\$|US\$/);
      }
    }
  });
});

describe('the words it gives', () => {
  it.each(LOCALES.flatMap((locale) => PLACES.map(({ country }) => ({ locale, country }))))(
    'are the ones /faq shows: $locale $country',
    async ({ locale, country }) => {
      const page = unspaced(await seen(FaqPage, locale, country));
      const faq = passages(locale).filter(({ url }) => url.includes('/faq#'));
      expect(faq.map(({ url }) => url.split('#')[1])).toEqual(FAQ.map(({ id }) => id));
      const mine = `- ${new Intl.DisplayNames([locale], { type: 'region' }).of(country)}: `;
      for (const { title, text } of faq) {
        const perCountry = text.split('\n').find((line) => line.startsWith(mine));
        expect(page).toContain(unspaced(title));
        expect(page).toContain(unspaced(perCountry?.slice(mine.length) ?? text));
      }
    },
  );

  it.each(LOCALES)('are the titles and descriptions of the other pages: %s', async (locale) => {
    const props = { params: Promise.resolve({ locale }), searchParams: Promise.resolve({}) };
    for (const [path, page] of [
      ['/about', aboutPage],
      ['/contact', contactPage],
      ['/terms', termsPage],
    ] as const) {
      const meta = await page.generateMetadata(props);
      const passage = passages(locale).find(({ url }) => url.endsWith(path));
      expect({ title: passage?.title, text: passage?.text }).toEqual({
        title: meta.title,
        text: meta.description,
      });
    }
  });

  it.each(LOCALES)('are only those of public pages: %s', (locale) => {
    const open = new Set([...sitemap().map(({ url }) => url)]);
    for (const { url } of passages(locale)) {
      const [address] = url.split('#');
      expect(open.has(address ?? '') || address?.endsWith('/terms')).toBe(true);
      expect(address).not.toMatch(/checkout|account|\/text|\/api|sign|session/);
    }
  });
});

describe('llms.txt', () => {
  const POINTER = `- Search: ${SITE_URL}/.well-known/search?q={query}`;

  it('names the search while the flag is on', async () => {
    expect((await llmsTxt().text()).split('\n')).toContain(POINTER);
  });

  it('is otherwise what it was', async () => {
    const on = await llmsTxt().text();
    vi.stubEnv(SITE_AGENT_ENDPOINT_ENABLED_ENV, '');
    const off = await llmsTxt().text();
    expect(off).not.toContain('.well-known');
    expect(on.split('\n').filter((line) => line !== POINTER)).toEqual(off.split('\n'));
  });
});
