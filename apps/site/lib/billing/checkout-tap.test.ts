import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkoutEventId } from '@hale/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as route from '../../app/api/checkout/route';
import { openDirectCheckout } from './checkout-client';

const NOW = new Date('2026-11-25T18:00:00.000Z');
const ORIGIN = 'https://preview.villagehale.com';
const TAP = `${NOW.getTime()}${'a'.repeat(32)}`;
const OTHER_TAP = `${NOW.getTime()}${'b'.repeat(32)}`;
const FLAG = 'CHECKOUT_NEEDS_TAP_ENABLED';
const IDS = {
  ph_distinct_id: '0123456789abcdef',
  ph_session_id: '019a22b6-0000-7000-8000-0000000000e2',
};

const ENV = {
  HOLIDAY_PROMO_ENABLED: 'true',
  CHECKOUT_SERVER_CURRENCY_ENABLED: 'true',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_USD: 'price_plus_usd',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: 'price_max_cad',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_USD: 'price_max_usd',
  STRIPE_SECRET_KEY: 'sk_test_example',
  FUNNEL_ATTRIBUTION_ENABLED: 'true',
  NEXT_PUBLIC_POSTHOG_KEY: 'ph_test_key',
  META_CAPI_ENABLED: 'true',
  META_CAPI_ACCESS_TOKEN: 'token',
  NEXT_PUBLIC_META_PIXEL_ID: '1234567890',
};

const BROWSER_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const PREVIEW_UAS = {
  'an unnamed client': '',
  'a phone browser': BROWSER_UA,
  'the Instagram in-app browser': `${BROWSER_UA} Instagram 330.0.0.0`,
  facebookexternalhit: 'facebookexternalhit/1.1',
  'Slack link preview': 'Slackbot-LinkExpanding 1.0',
  Googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  AdsBot: 'AdsBot-Google (+http://www.google.com/adsbot.html)',
  GPTBot: 'Mozilla/5.0 (compatible; GPTBot/1.2)',
};
const PREFETCH_HEADERS: Record<string, string>[] = [
  { purpose: 'prefetch' },
  { purpose: 'preview' },
  { 'x-purpose': 'prefetch' },
  { 'x-purpose': 'preview' },
  { 'x-moz': 'prefetch' },
  { 'sec-purpose': 'prefetch' },
  { 'sec-purpose': 'prefetch;prerender' },
  { 'sec-purpose': 'prefetch;anonymous-client-ip' },
  { 'next-router-prefetch': '1' },
  { 'x-middleware-prefetch': '1' },
  { 'sec-fetch-mode': 'navigate', 'sec-fetch-user': '?1', 'sec-fetch-site': 'same-origin' },
];

/** Stripe's documented idempotency: replay, mismatch (400), and still running (409). */
function fakeProviders() {
  const sessions: URLSearchParams[] = [];
  const captures: Array<{
    event: string;
    distinct_id: string;
    properties: Record<string, unknown>;
  }> = [];
  const capi: Array<Record<string, unknown>> = [];
  const saved = new Map<string, { body: string; json: unknown }>();
  const running = new Set<string>();
  let held: Promise<void> | null = null;
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    if (url.includes('/capture/')) {
      captures.push(JSON.parse(body));
      return new Response('{}', { status: 200 });
    }
    if (url.includes('graph.facebook.com')) {
      capi.push(...JSON.parse(body).data);
      return new Response('{}', { status: 200 });
    }
    if (url !== 'https://api.stripe.com/v1/checkout/sessions') throw new Error(`no fake: ${url}`);
    const key = new Headers(init?.headers).get('idempotency-key');
    if (key && running.has(key)) {
      return Response.json(
        { error: { type: 'idempotency_error', code: 'idempotency_key_in_use' } },
        { status: 409 },
      );
    }
    const previous = key ? saved.get(key) : undefined;
    if (previous) {
      return previous.body === body
        ? Response.json(previous.json, { headers: { 'idempotent-replayed': 'true' } })
        : Response.json({ error: { type: 'idempotency_error' } }, { status: 400 });
    }
    if (key) running.add(key);
    const form = new URLSearchParams(body);
    sessions.push(form);
    const id = `cs_test_${sessions.length}`;
    const json = {
      id,
      url: `https://checkout.stripe.com/c/pay/${id}`,
      amount_total: 5900,
      currency: form.get('metadata[currency]')?.toLowerCase(),
    };
    if (held) await held;
    if (key) {
      running.delete(key);
      saved.set(key, { body, json });
    }
    return Response.json(json);
  });
  vi.stubGlobal('fetch', fetchImpl);
  return {
    sessions,
    capi,
    fetchImpl,
    started: () => captures.filter((capture) => capture.event === 'checkout_started'),
    aliases: () => captures.filter((capture) => capture.event === '$create_alias'),
    hold(until: Promise<void>) {
      held = until;
    },
  };
}

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return route.GET(
    new Request(`${ORIGIN}${path}`, { headers: { 'x-vercel-ip-country': 'CA', ...headers } }),
  );
}

/** What the button sends. The consented fetch adds the JSON header; the form cannot. */
function post(
  path: string,
  input: {
    tap?: string;
    country?: string;
    headers?: Record<string, string>;
    ids?: Record<string, string>;
    early?: boolean;
  } = {},
): Promise<Response> {
  return route.POST(
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: {
        'x-vercel-ip-country': input.country ?? 'CA',
        'sec-fetch-site': 'same-origin',
        ...input.headers,
      },
      body: new URLSearchParams({
        ...input.ids,
        ...(input.tap === undefined ? {} : { tap: input.tap }),
        ...(input.early ? { early: '1' } : {}),
      }),
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('BLACK_FRIDAY_NOW_OVERRIDE', undefined);
  vi.stubEnv(FLAG, 'true');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const LINE = {
  en: "Full refund anytime if it's not for you. Hale texts you here.",
  fr: 'Remboursement complet en tout temps si ce n’est pas pour toi. Hale t’écrit ici.',
  zh: '不合适可随时全额退款。Hale 会在这里给你发消息。',
};

/** A sale price is a first-year price; the line names the regular CAD renewal. */
const FIRST_YEAR = {
  plus: {
    en: 'First-year price. Renews at $159/yr. ',
    fr: 'Prix de la première année. Se renouvelle à 159 $/an. ',
    zh: '首年价格。之后每年按 $159 续订。',
  },
  max: {
    en: 'First-year price. Renews at $329/yr. ',
    fr: 'Prix de la première année. Se renouvelle à 329 $/an. ',
    zh: '首年价格。之后每年按 $329 续订。',
  },
} as const;

describe.each(['plus', 'max'])('the line above the pay button, %s', (tier) => {
  it.each<[string | null, keyof typeof LINE]>([
    [`${ORIGIN}/pricing`, 'en'],
    [`${ORIGIN}/fr/pricing`, 'fr'],
    [`${ORIGIN}/zh/pricing?utm_source=meta`, 'zh'],
    [`${ORIGIN}/fr`, 'fr'],
    [`${ORIGIN}/de/pricing`, 'en'],
    [`${ORIGIN}/frites`, 'en'],
    ['https://example.com/fr/pricing', 'en'],
    ['not a url', 'en'],
    [null, 'en'],
  ])('for a visitor who comes from %s is in %s', async (referer, locale) => {
    const headers: Record<string, string> = referer === null ? {} : { referer };
    const providers = fakeProviders();
    await post(`/api/checkout?tier=${tier}`, { tap: TAP, headers });
    vi.stubEnv(FLAG, '');
    await get(`/api/checkout?tier=${tier}`, headers);
    const lines = providers.sessions.map((form) =>
      [...form].filter(([key]) => key.startsWith('custom_text')),
    );
    const line = [
      [
        'custom_text[submit][message]',
        `${FIRST_YEAR[tier as 'plus' | 'max'][locale]}${LINE[locale]}`,
      ],
    ];
    expect(providers.sessions).toHaveLength(1);
    expect(lines).toEqual([line]);
  });

  it('is the same for a retry of one tap, so Stripe answers it with the same session', async () => {
    const providers = fakeProviders();
    const sent = { tap: TAP, headers: { referer: `${ORIGIN}/fr/pricing` } };
    await post(`/api/checkout?tier=${tier}`, sent);
    const again = await post(`/api/checkout?tier=${tier}`, sent);
    expect(again.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(providers.sessions).toHaveLength(1);
  });
});

describe('GET /api/checkout with the flag on', () => {
  it.each(Object.entries(PREVIEW_UAS))(
    'creates and records nothing for %s following the link, with no purpose header',
    async (_name, userAgent) => {
      const providers = fakeProviders();
      const res = await get(
        '/api/checkout?tier=plus',
        userAgent ? { 'user-agent': userAgent } : {},
      );
      expect(providers.sessions).toHaveLength(0);
      expect(providers.started()).toHaveLength(0);
      expect(providers.fetchImpl).not.toHaveBeenCalled();
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing`);
      expect(res.headers.get('cache-control')).toBe('no-store');
    },
  );

  it.each(PREFETCH_HEADERS)(
    'creates and records nothing for a request with %o',
    async (headers) => {
      const providers = fakeProviders();
      const res = await get('/api/checkout?tier=max', headers);
      expect(providers.fetchImpl).not.toHaveBeenCalled();
      const purpose = `${headers.purpose ?? ''} ${headers['sec-purpose'] ?? ''}`;
      const next = headers['next-router-prefetch'] ?? headers['x-middleware-prefetch'];
      const prefetch = purpose.toLowerCase().includes('prefetch') || next === '1';
      if (prefetch) expect(res.status).toBe(204);
      else expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing`);
    },
  );

  it('creates and records nothing when both plan links are fetched together', async () => {
    const providers = fakeProviders();
    const responses = await Promise.all([
      get('/api/checkout?tier=plus'),
      get('/api/checkout?tier=max'),
    ]);
    expect(providers.sessions).toHaveLength(0);
    expect(providers.started()).toHaveLength(0);
    expect(responses.map((res) => res.status)).toEqual([303, 303]);
  });

  it.each([
    ['/fr/pricing', '/fr/pricing'],
    ['/fr', '/fr/pricing'],
    ['/zh/pricing?utm_source=x', '/zh/pricing'],
    ['/pricing', '/pricing'],
    ['/french-page', '/pricing'],
  ])('a visitor on %s lands on %s', async (from, to) => {
    fakeProviders();
    const res = await get('/api/checkout?tier=plus', { referer: `${ORIGIN}${from}` });
    expect(res.headers.get('location')).toBe(`${ORIGIN}${to}`);
  });

  it.each(['https://example.com/fr/pricing', 'not a url'])(
    'never takes the language, or the host, from %s',
    async (referer) => {
      fakeProviders();
      const res = await get('/api/checkout?tier=plus', { referer });
      expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing`);
    },
  );

  it('keeps the click ids and the Preview overrides, and drops the visitor id and the card code', async () => {
    fakeProviders();
    const res = await get(
      '/api/checkout?tier=plus&utm_source=meta&fbclid=Click&source_code=poster-oakville&ph_distinct_id=0123456789abcdef&bf=1&bf_now=2026-11-27T12:00:00.000Z&country=US&next=https://example.com',
    );
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.origin + location.pathname).toBe(`${ORIGIN}/pricing`);
    expect(Object.fromEntries(location.searchParams)).toEqual({
      utm_source: 'meta',
      fbclid: 'Click',
      bf: '1',
      bf_now: '2026-11-27T12:00:00.000Z',
      country: 'US',
    });
  });

  it('does not carry the Preview overrides in production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    fakeProviders();
    const res = await get('/api/checkout?tier=plus&gclid=Click&bf=1&country=US');
    expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing?gclid=Click`);
  });

  it('opens Stripe, once, for a click fetch that sends both PostHog ids', async () => {
    const providers = fakeProviders();
    const res = await get('/api/checkout?tier=plus', {
      'x-hale-checkout': 'json',
      'sec-fetch-site': 'same-origin',
      'x-hale-checkout-ids': new URLSearchParams(IDS).toString(),
    });
    expect(await res.json()).toMatchObject({
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      sessionId: 'cs_test_1',
    });
    expect(providers.sessions).toHaveLength(1);
    expect(providers.started()[0]?.distinct_id).toBe(IDS.ph_distinct_id);
    expect(providers.aliases()).toEqual([]);
  });

  it('does not open Stripe for a click fetch that has no browser session', async () => {
    const providers = fakeProviders();
    const res = await get('/api/checkout?tier=plus', {
      'x-hale-checkout': 'json',
      'sec-fetch-site': 'same-origin',
    });
    expect(providers.fetchImpl).not.toHaveBeenCalled();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing`);
  });

  it.each<Record<string, string>>([
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-purpose': 'prefetch' },
  ])('does not open Stripe for that fetch with %o', async (headers) => {
    const providers = fakeProviders();
    await get('/api/checkout?tier=plus', { 'x-hale-checkout': 'json', ...headers });
    expect(providers.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('POST /api/checkout with the flag on', () => {
  it('creates one session and one checkout_started, with the CA Plus and US Max prices', async () => {
    const providers = fakeProviders();
    const ca = await post('/api/checkout?tier=plus', { tap: TAP });
    expect(ca.status).toBe(303);
    expect(ca.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(providers.sessions).toHaveLength(1);
    expect(providers.started()).toHaveLength(1);
    expect(providers.sessions[0]?.get('line_items[0][price]')).toBe('price_plus_cad');

    const us = await post('/api/checkout?tier=max', { tap: OTHER_TAP, country: 'US' });
    expect(us.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_2');
    expect(providers.sessions[1]?.get('line_items[0][price]')).toBe('price_max_usd');
    expect(providers.started()).toHaveLength(2);
  });

  it('gives a retried tap the same session and records it once', async () => {
    const providers = fakeProviders();
    const first = await post('/api/checkout?tier=plus', { tap: TAP });
    const retry = await post('/api/checkout?tier=plus', { tap: TAP });
    expect(retry.headers.get('location')).toBe(first.headers.get('location'));
    expect(providers.sessions).toHaveLength(1);
    expect(providers.started()).toHaveLength(1);

    const nextTap = await post('/api/checkout?tier=plus', { tap: OTHER_TAP });
    expect(nextTap.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_2');
  });

  it('gives a retried tap the same proof, which the tap id alone cannot produce', async () => {
    const proofOf = async (tap: string) => {
      const providers = fakeProviders();
      const first = await post('/api/checkout?tier=plus', { tap });
      const retry = await post('/api/checkout?tier=plus', { tap });
      expect(providers.sessions).toHaveLength(1);
      expect(first.headers.getSetCookie().length).toBeGreaterThan(0);
      expect(retry.headers.getSetCookie()).toEqual(first.headers.getSetCookie());
      const [id, nonce = ''] =
        first.headers.getSetCookie()[0]?.split(';')[0]?.split('=')[1]?.split('.') ?? [];
      expect(id).toBe('cs_test_1');
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(providers.sessions[0]?.get('metadata[checkout_proof_sha256]')).toBe(
        createHash('sha256').update(nonce).digest('hex'),
      );
      return nonce;
    };
    const nonce = await proofOf(TAP);
    expect(await proofOf(TAP)).toBe(nonce);
    expect(await proofOf(OTHER_TAP)).not.toBe(nonce);
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_another');
    expect(await proofOf(TAP)).not.toBe(nonce);
  });

  it('gives an ad visitor’s later retry the same session, though no click cookie was set', async () => {
    const providers = fakeProviders();
    const path = '/api/checkout?tier=plus&fbclid=Face';
    await post(path, { tap: TAP });
    vi.setSystemTime(NOW.getTime() + 5_000);
    const retry = await post(path, { tap: TAP });
    expect(retry.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(providers.sessions).toHaveLength(1);
    expect(providers.sessions[0]?.get('metadata[fbc]')).toBe(`fb.1.${NOW.getTime()}.Face`);
  });

  it('gives an early tap the same session when the pixel sets its cookies before the retry', async () => {
    const providers = fakeProviders();
    const path = '/api/checkout?tier=plus&fbclid=Face';
    await post(path, { tap: TAP, early: true });
    vi.setSystemTime(NOW.getTime() + 5_000);
    const retry = await post(path, {
      tap: TAP,
      early: true,
      headers: { cookie: '_fbp=fb.1.1.cookie; _fbc=fb.1.9.fromcookie' },
    });
    expect(retry.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(providers.sessions).toHaveLength(1);
    expect(providers.started()).toHaveLength(1);
    expect(providers.sessions[0]?.has('metadata[fbp]')).toBe(false);
    expect(providers.sessions[0]?.get('metadata[fbc]')).toBe(`fb.1.${NOW.getTime()}.Face`);
  });

  it('gives a retry that arrives while Stripe is still answering the same session', async () => {
    const providers = fakeProviders();
    let release: () => void = () => undefined;
    providers.hold(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const first = post('/api/checkout?tier=plus', { tap: TAP });
    const retry = post('/api/checkout?tier=plus', { tap: TAP });
    await vi.waitFor(() => {
      const answered = providers.fetchImpl.mock.results.length;
      expect(answered).toBeGreaterThanOrEqual(2);
    });
    release();
    const locations = (await Promise.all([first, retry])).map((res) => res.headers.get('location'));
    expect(locations).toEqual([
      'https://checkout.stripe.com/c/pay/cs_test_1',
      'https://checkout.stripe.com/c/pay/cs_test_1',
    ]);
    expect(providers.sessions).toHaveLength(1);
    expect(providers.started()).toHaveLength(1);
  });

  it('sends a retry whose details changed back to pricing instead of making a second session', async () => {
    const providers = fakeProviders();
    await post('/api/checkout?tier=plus', {
      tap: TAP,
      headers: { 'x-forwarded-for': '203.0.113.1' },
    });
    const moved = await post('/api/checkout?tier=plus', {
      tap: TAP,
      headers: { 'x-forwarded-for': '203.0.113.2', referer: `${ORIGIN}/fr/pricing` },
    });
    expect(moved.status).toBe(303);
    expect(moved.headers.get('location')).toBe(`${ORIGIN}/fr/pricing`);
    expect(providers.sessions).toHaveLength(1);
    expect(providers.started()).toHaveLength(1);
  });

  it.each([
    ['no tap id', {}],
    ['a tap id that is not one', { tap: 'plus' }],
    ['another site', { tap: TAP, headers: { 'sec-fetch-site': 'cross-site' } }],
  ])('creates and records nothing for a POST with %s', async (_name, input) => {
    const providers = fakeProviders();
    const res = await post('/api/checkout?tier=plus', input);
    expect(providers.fetchImpl).not.toHaveBeenCalled();
    expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing`);
  });

  it('takes a tap from a browser that sends no sec-fetch headers', async () => {
    const providers = fakeProviders();
    await route.POST(
      new Request(`${ORIGIN}/api/checkout?tier=plus`, {
        method: 'POST',
        headers: { 'x-vercel-ip-country': 'CA' },
        body: new URLSearchParams({ tap: TAP }),
      }),
    );
    expect(providers.sessions).toHaveLength(1);
  });

  it('carries attribution, the card code, the consented id, fbp and fbc to the session', async () => {
    const providers = fakeProviders();
    await post(
      '/api/checkout?tier=plus&utm_source=meta&utm_campaign=bf26&gclid=Click&fbclid=Face&msclkid=Ms&source_code=poster-oakville',
      {
        tap: TAP,
        ids: IDS,
        headers: {
          cookie: '_fbp=fb.1.1.cookie; _fbc=fb.1.9.fromcookie',
          'user-agent': BROWSER_UA,
          'x-forwarded-for': '203.0.113.9',
        },
      },
    );
    const form = providers.sessions[0];
    expect(Object.fromEntries(form ?? [])).toMatchObject({
      'metadata[utm_source]': 'meta',
      'metadata[utm_campaign]': 'bf26',
      'metadata[gclid]': 'Click',
      'metadata[fbclid]': 'Face',
      'metadata[msclkid]': 'Ms',
      'metadata[source_code]': 'poster-oakville',
      'metadata[ph_distinct_id]': IDS.ph_distinct_id,
      'metadata[ph_session_id]': IDS.ph_session_id,
      'metadata[fbp]': 'fb.1.1.cookie',
      'metadata[fbc]': 'fb.1.9.fromcookie',
      'metadata[client_ip]': '203.0.113.9',
      'metadata[client_ua]': BROWSER_UA,
      'subscription_data[metadata][gclid]': 'Click',
      success_url: `${ORIGIN}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    });
    expect(form?.has('metadata[tap]')).toBe(false);
    expect(providers.started()[0]).toMatchObject({
      distinct_id: IDS.ph_distinct_id,
      properties: {
        plan: 'plus',
        utm_source: 'meta',
        source_code: 'poster-oakville',
        amount: 59,
        $session_id: IDS.ph_session_id,
        checkout_ref: form?.get('metadata[checkout_ref]'),
        $ip: '203.0.113.9',
        $raw_user_agent: BROWSER_UA,
      },
    });
    expect(providers.started()[0]?.properties).not.toHaveProperty('identity_fallback');
    expect(JSON.stringify([[...(form ?? [])], providers.started()])).not.toMatch(
      /pricing_headline|exp-pricing-headline/,
    );
    expect(providers.aliases()).toEqual([]);
  });

  it.each(['control', 'mental_load'])(
    'carries the pricing headline %s to the session and to checkout_started',
    async (headline) => {
      const providers = fakeProviders();
      await post('/api/checkout?tier=max', {
        tap: TAP,
        ids: { ...IDS, pricing_headline: headline },
      });
      const form = providers.sessions[0];
      expect(form?.get('metadata[pricing_headline]')).toBe(headline);
      expect(form?.has('subscription_data[metadata][pricing_headline]')).toBe(false);
      expect(providers.started()[0]?.properties).toMatchObject({
        '$feature/exp-pricing-headline-holiday-2026': headline,
      });
    },
  );

  it.each<[string, Record<string, string>, string]>([
    ['no consented id', { pricing_headline: 'mental_load' }, ''],
    ['another headline', { ...IDS, pricing_headline: 'test' }, ''],
    ['a headline in its address', IDS, '&pricing_headline=mental_load'],
  ])('carries no headline for a tap with %s', async (_name, ids, query) => {
    const providers = fakeProviders();
    await post(`/api/checkout?tier=max${query}`, { tap: TAP, ids });
    expect(providers.started()).toHaveLength(1);
    expect(
      JSON.stringify([providers.sessions.map((form) => [...form]), providers.started()]),
    ).not.toMatch(/pricing_headline|exp-pricing-headline/);
  });

  it('names a checkout once per tap, so a retry sends Stripe the same form', async () => {
    const providers = fakeProviders();
    await post('/api/checkout?tier=plus', { tap: TAP, ids: IDS });
    const retry = await post('/api/checkout?tier=plus', { tap: TAP, ids: IDS });
    await post('/api/checkout?tier=plus', { tap: OTHER_TAP, ids: IDS });
    expect(retry.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    const [first, second, ...more] = providers.sessions.map((form) =>
      form.get('metadata[checkout_ref]'),
    );
    expect(more).toEqual([]);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(second).toMatch(/^[0-9a-f]{32}$/);
    expect(second).not.toBe(first);
    expect(TAP).not.toContain(first);
  });

  it.each<[string, Record<string, string>, string]>([
    ['no consented id', {}, ''],
    ['an id in its address', {}, '&ph_distinct_id=0123456789abcdef'],
    ['an email for an id', { ph_distinct_id: 'parent@example.com' }, ''],
    ['a session id alone', { ph_session_id: '019a22b6-0000-7000-8000-0000000000e2' }, ''],
  ])('joins nothing for a tap with %s', async (_name, ids, query) => {
    const providers = fakeProviders();
    await post(`/api/checkout?tier=plus${query}`, { tap: TAP, ids });
    const told = JSON.stringify([
      providers.sessions.map((form) => [...form]),
      providers.started(),
      providers.aliases(),
    ]);
    expect(providers.started()).toHaveLength(1);
    expect(told).not.toMatch(/ph_distinct_id|ph_session_id|checkout_ref|\$session_id|0123456789/);
    expect(providers.aliases()).toEqual([]);
  });

  it('sends InitiateCheckout once with the hash of the session id for a consented tap, and never without consent', async () => {
    const providers = fakeProviders();
    const referer = 'https://www.villagehale.com/pricing';
    const consented = { tap: TAP, headers: { 'x-hale-checkout': 'json', referer } };
    expect(await (await post('/api/checkout?tier=plus', consented)).json()).toEqual({
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      sessionId: 'cs_test_1',
      value: 59,
      currency: 'CAD',
    });
    expect(providers.capi).toMatchObject([
      { event_name: 'InitiateCheckout', event_id: checkoutEventId('cs_test_1') },
    ]);
    expect(JSON.stringify(providers.capi)).not.toContain('cs_');
    await post('/api/checkout?tier=plus', consented);
    await post('/api/checkout?tier=plus', { tap: OTHER_TAP, headers: { referer } });
    expect(providers.sessions).toHaveLength(2);
    expect(providers.capi).toHaveLength(1);
  });

  it('gives the pixel the id the server gave Meta, and gives neither the session id', async () => {
    const providers = fakeProviders();
    const fbq = vi.fn();
    const stored: string[] = [];
    await openDirectCheckout({
      href: '/api/checkout?tier=plus',
      ids: null,
      fbq,
      storage: { getItem: () => null, setItem: (key) => void stored.push(key) },
      fetchImpl: async () =>
        post('/api/checkout?tier=plus', {
          tap: TAP,
          headers: {
            'x-hale-checkout': 'json',
            referer: 'https://www.villagehale.com/pricing',
          },
        }),
      assign: () => undefined,
    });
    const [, , , pixel] = fbq.mock.calls[0] ?? [];
    expect(fbq).toHaveBeenCalledTimes(1);
    expect(providers.capi).toHaveLength(1);
    expect(pixel).toEqual({ eventID: providers.capi[0]?.event_id });
    expect(pixel).toEqual({ eventID: checkoutEventId('cs_test_1') });
    expect(JSON.stringify([fbq.mock.calls, providers.capi, stored])).not.toContain('cs_');
  });

  it('keeps every error status', async () => {
    const providers = fakeProviders();
    const status = async (path: string, country = 'CA') =>
      (await post(path, { tap: TAP, country })).status;
    expect(await status('/api/checkout?tier=gold')).toBe(400);
    expect(await status('/api/checkout?tier=plus', 'MX')).toBe(403);
    vi.stubEnv('STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD', '');
    expect(await status('/api/checkout?tier=plus')).toBe(501);
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    expect(await status('/api/checkout?tier=max')).toBe(501);
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', '');
    expect(await status('/api/checkout?tier=max')).toBe(404);
    expect(providers.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses', async () => Response.json({ error: { type: 'api_error' } }, { status: 500 })],
    ['cannot be reached', async () => Promise.reject(new Error('offline'))],
    ['answers with another host', async () => Response.json({ url: 'https://example.com/pay' })],
  ])('answers 502 when Stripe %s', async (_name, fetchImpl) => {
    vi.stubGlobal('fetch', vi.fn(fetchImpl));
    expect((await post('/api/checkout?tier=plus', { tap: TAP })).status).toBe(502);
  });

  it('keeps the country and bf Preview overrides, and ignores them in production', async () => {
    const providers = fakeProviders();
    vi.stubEnv('STRIPE_PRICE_BF_PLUS_ANNUAL_USD', 'price_bf_plus_usd');
    const path = '/api/checkout?tier=plus&country=US&bf=1';
    const preview = await post(path, { tap: TAP });
    expect(preview.headers.get('x-hale-price-id')).toBe('price_bf_plus_usd');
    vi.stubEnv('VERCEL_ENV', 'production');
    await post(path, { tap: OTHER_TAP });
    expect(providers.sessions[1]?.get('line_items[0][price]')).toBe('price_plus_cad');
  });
});

describe('CHECKOUT_NEEDS_TAP_ENABLED', () => {
  it.each([undefined, '', 'false', 'TRUE', 'true\n', ' true', '1', 'on'])(
    'never opens Stripe for a plain GET when the flag is %j',
    async (value) => {
      vi.stubEnv(FLAG, value);
      const providers = fakeProviders();
      const res = await get('/api/checkout?tier=plus', { 'user-agent': 'Googlebot' });
      expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing`);
      expect((await get('/api/checkout?tier=plus', { purpose: 'prefetch' })).status).toBe(204);
      const posted = await post('/api/checkout?tier=plus', { tap: TAP });
      expect(posted.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
      expect(providers.sessions).toHaveLength(1);
      expect(providers.started()).toHaveLength(1);
      expect(providers.started()[0]?.properties).toMatchObject({
        identity_fallback: true,
        is_internal: true,
      });
    },
  );

  it('skips checkout_started for a bot and a datacenter city, and still creates the session', async () => {
    const bot = fakeProviders();
    await post('/api/checkout?tier=plus', {
      tap: TAP,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
    });
    expect(bot.sessions).toHaveLength(1);
    expect(bot.started()).toHaveLength(0);

    const dc = fakeProviders();
    await post('/api/checkout?tier=plus', {
      tap: OTHER_TAP,
      headers: { 'user-agent': BROWSER_UA, 'x-vercel-ip-city': 'Ashburn' },
    });
    expect(dc.sessions).toHaveLength(1);
    expect(dc.started()).toHaveLength(0);
  });

  it('tags an internal query on the event and the person', async () => {
    const providers = fakeProviders();
    await post('/api/checkout?tier=plus&utm_source=internal&s=internal', {
      tap: TAP,
      ids: IDS,
      headers: { 'user-agent': 'curl/8.7.1' },
    });
    expect(providers.started()[0]?.distinct_id).toBe(IDS.ph_distinct_id);
    expect(providers.started()[0]?.properties).toMatchObject({
      is_internal: true,
      utm_source: 'internal',
    });
    expect(providers.started()[0]?.properties).not.toHaveProperty('identity_fallback');
    expect(providers.started()[0]?.properties.$set).toEqual({ is_internal: true });
  });

  it('is declared in the flag catalog, env-only', () => {
    const catalog = readFileSync(
      fileURLToPath(new URL('../../../../packages/flags/src/catalog.ts', import.meta.url)),
      'utf8',
    );
    expect(catalog).toMatch(/env: 'CHECKOUT_NEEDS_TAP_ENABLED',\s*posthogKey: null,/);
  });
});
