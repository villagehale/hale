import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageMiddleware as middleware } from '~/middleware';
import PricingPage from './page';

let received: Headers;
vi.mock('next/headers', () => ({
  headers: async () => received,
  cookies: async () => ({ get: () => undefined }),
}));

const FLAG = 'exp-pricing-headline-holiday-2026';
const ORIGIN = 'https://www.villagehale.com';
const SALE = '2026-12-01T08:00:00.000Z';

let variant: string | null;
let asked: string[];

/** What Next hands the page: the request's headers as the middleware left them. */
async function throughMiddleware(path: string, sent: Record<string, string>): Promise<Headers> {
  const response = await middleware(new NextRequest(`${ORIGIN}${path}`, { headers: sent }));
  const names = response.headers.get('x-middleware-override-headers')?.split(',') ?? [];
  const handed = new Headers();
  for (const name of names) {
    handed.set(name, response.headers.get(`x-middleware-request-${name}`) ?? '');
  }
  return handed;
}

async function heading(
  now: string,
  { path = '/pricing', country = 'CA', sent = {} as Record<string, string> } = {},
): Promise<string | undefined> {
  vi.setSystemTime(new Date(now));
  received = await throughMiddleware(path, { 'x-vercel-ip-country': country, ...sent });
  const element = await PricingPage({
    params: Promise.resolve({
      locale: path.startsWith('/fr') ? 'fr' : path.startsWith('/zh') ? 'zh' : 'en',
    }),
    searchParams: Promise.resolve({}),
  });
  return /<h1[^>]*>(.*?)<\/h1>/.exec(renderToStaticMarkup(element))?.[1];
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  variant = 'mental_load';
  asked = [];
  vi.stubGlobal('fetch', async (url: string | URL) => {
    asked.push(String(url));
    return Response.json({
      flags: variant ? { [FLAG]: { enabled: true, variant } } : {},
    });
  });
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test_key');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
  for (const tier of ['PLUS', 'MAX']) {
    for (const currency of ['CAD', 'USD']) {
      vi.stubEnv(`STRIPE_PRICE_BF_${tier}_ANNUAL_${currency}`, `price_bf_${tier}_${currency}`);
    }
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('a visit of the pricing page', () => {
  it.each([
    ['/pricing', 'CA', 'You say yes, Hale signs up. Max is $99/yr.'],
    ['/pricing', 'US', 'You say yes, Hale signs up. Max is $79/yr.'],
    ['/pricing/', 'CA', 'You say yes, Hale signs up. Max is $99/yr.'],
    ['/fr/pricing', 'CA', 'Tu dis oui, Hale inscrit. Max à 99 $/an.'],
  ])('%s from %s reads the headline PostHog drew, asked once', async (path, country, line) => {
    expect(await heading(SALE, { path, country })).toBe(line);
    expect(asked).toEqual(['https://us.i.posthog.com/flags/?v=2']);
  });

  it('reads the sale line while the flag is off', async () => {
    variant = null;
    expect(await heading(SALE)).toBe('Holiday Sale: Max for $99/yr.');
    expect(asked).toHaveLength(1);
  });

  it('never reads a headline that the request brought', async () => {
    variant = null;
    const sent = { 'x-hale-pricing-headline': 'mental_load' };
    expect(await heading(SALE, { sent })).toBe('Holiday Sale: Max for $99/yr.');
  });

  it('keeps the Cyber Monday line', async () => {
    expect(await heading('2026-12-01T07:59:59.000Z')).toMatch(/^Cyber Monday/);
  });

  it('keeps the page as it is while the sale is switched off', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', '');
    expect(await heading(SALE)).toBe('What you pay.');
  });

  it.each([
    ['before it', '2026-11-15T17:00:00.000Z', 'What you pay.'],
    ['after it', '2027-01-01T05:00:01.000Z', 'Plus, by the year.'],
  ])('asks nothing outside the sale, %s', async (_when, now, line) => {
    expect(await heading(now)).toBe(line);
    expect(asked).toEqual([]);
  });

  it.each([
    '/',
    '/fr',
    '/faq',
    '/pricing-terms',
    '/text',
    '/checkout/success?session_id=cs_test_1',
  ])('is the only one that asks: not %s', async (path) => {
    vi.setSystemTime(new Date(SALE));
    const handed = await throughMiddleware(path, {});
    expect(asked).toEqual([]);
    expect(handed.has('x-hale-pricing-headline')).toBe(false);
  });
});


describe('a Preview review link', () => {
  beforeEach(() => {
    vi.stubEnv('VERCEL_ENV', 'preview');
  });

  it.each([
    ['/pricing?pricing_headline=mental_load', 'CA', 'You say yes, Hale signs up. Max is $99/yr.'],
    ['/pricing?pricing_headline=mental_load', 'US', 'You say yes, Hale signs up. Max is $79/yr.'],
    ['/fr/pricing?pricing_headline=mental_load', 'CA', 'Tu dis oui, Hale inscrit. Max à 99 $/an.'],
    ['/zh/pricing?pricing_headline=mental_load', 'CA', '你说可以，Hale 帮你报名。Max 每年 $99。'],
    ['/pricing?pricing_headline=control', 'CA', 'Holiday Sale: Max for $99/yr.'],
    ['/zh/pricing?pricing_headline=control', 'CA', '节日特惠：Max 每年 $99。'],
  ])('%s from %s shows that headline and does not ask PostHog', async (path, country, line) => {
    variant = null;
    expect(await heading(SALE, { path, country })).toBe(line);
    expect(asked).toEqual([]);
  });

  it('lets the named headline win over the flag', async () => {
    variant = 'mental_load';
    expect(await heading(SALE, { path: '/pricing?pricing_headline=control' })).toBe(
      'Holiday Sale: Max for $99/yr.',
    );
    expect(asked).toEqual([]);
  });

  it.each(['test', 'CONTROL', ''])('ignores a bad %j and asks as usual', async (value) => {
    variant = null;
    const path = value === '' ? '/pricing?pricing_headline=' : `/pricing?pricing_headline=${value}`;
    expect(await heading(SALE, { path })).toBe('Holiday Sale: Max for $99/yr.');
    expect(asked).toHaveLength(1);
  });
});

describe('the same query in production', () => {
  it('ignores it, even when the flag is off', async () => {
    variant = null;
    expect(await heading(SALE, { path: '/pricing?pricing_headline=mental_load' })).toBe(
      'Holiday Sale: Max for $99/yr.',
    );
    expect(asked).toHaveLength(1);
  });
});
