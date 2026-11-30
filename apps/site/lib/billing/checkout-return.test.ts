import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import middleware, { config } from '../../middleware';
import { posthogProxyRewrites } from '../analytics/posthog-proxy';
import { CHECKOUT_COOKIE_PATHS } from './checkout-cookie';

const ID = 'cs_test_return';
const REF = createHash('sha256').update(ID).digest('hex').slice(0, 32);
const COOKIE = `hale_co_${REF}`;
const A = 'a'.repeat(43);
const B = 'b'.repeat(43);
const ORIGIN = 'https://www.villagehale.com';
const PATHS = [
  '/checkout/success',
  '/en/checkout/success',
  '/fr/checkout/success',
  '/zh/checkout/success',
];

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
  Response.json({ direct: true, bound: false, phone: null, tier: 'plus', status: 'needs_phone' }),
);

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function visit(path: string, cookie?: string, method = 'GET'): Promise<Response> {
  return middleware(
    new NextRequest(new URL(path, ORIGIN), { method, headers: cookie ? { cookie } : {} }),
  );
}

/** The one value every Set-Cookie carries, as the browser would send it back. */
function held(res: Response): string {
  const values = new Set(res.headers.getSetCookie().map((line) => line.split(';')[0]));
  expect(values.size).toBe(1);
  return [...values][0] ?? '';
}

describe('Stripe’s return to the success page', () => {
  it.each(PATHS)('%s moves the id into the cookie and leaves only the ref', async (path) => {
    const res = await visit(`${path}?session_id=${ID}&checkout_proof=${A}&promo_phase=holiday`);

    expect(res.status).toBe(307);
    const location = res.headers.get('location') ?? '';
    expect(location).toBe(`${ORIGIN}${path}?promo_phase=holiday&checkout_ref=${REF}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).not.toContain('cs_');
    expect(held(res)).toBe(`${COOKIE}=${ID}..${A}`);
  });

  it('sets HttpOnly, Secure, Lax, host-only cookies that live a day', async () => {
    const res = await visit(`/checkout/success?session_id=${ID}`, `${COOKIE}=${ID}.${A}.`);
    for (const line of res.headers.getSetCookie()) {
      const attributes = line.split('; ').slice(1);
      expect(attributes).toEqual(
        expect.arrayContaining(['HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=86400']),
      );
      expect(attributes.some((attribute) => attribute.startsWith('Domain'))).toBe(false);
    }
    const paths = res.headers.getSetCookie().map((line) => /; Path=([^;]+)/.exec(line)?.[1]);
    expect(paths).toEqual([
      '/checkout/success',
      '/en/checkout/success',
      '/fr/checkout/success',
      '/zh/checkout/success',
      '/api/checkout',
      '/api/checkout-status',
    ]);
  });

  it('keeps the cookie off every path but the page and its own routes, PostHog’s proxy first', () => {
    const sentTo = (path: string) =>
      CHECKOUT_COOKIE_PATHS.some((scope) => path === scope || path.startsWith(`${scope}/`));
    for (const path of [
      ...PATHS,
      '/api/checkout',
      '/api/checkout/code',
      '/api/checkout/verify',
      '/api/checkout-status',
    ]) {
      expect(sentTo(path), path).toBe(true);
    }
    const proxied = posthogProxyRewrites().map(({ source }) => source.replace('/:path*', '/e/'));
    expect(proxied).toContain('/ingest/e/');
    for (const path of [
      ...proxied,
      '/',
      '/pricing',
      '/api/analytics/consent',
      '/_vercel/insights',
    ]) {
      expect(sentTo(path), path).toBe(false);
    }
  });

  it('lets a return-URL proof and the browser’s own sit side by side, neither displacing the other', async () => {
    const own = `${COOKIE}=${ID}.${A}.`;
    expect(held(await visit(`/checkout/success?session_id=${ID}`, own))).toBe(
      `${COOKIE}=${ID}.${A}.`,
    );

    const junk = await visit(`/checkout/success?session_id=${ID}&checkout_proof=${B}`, own);
    expect(held(junk)).toBe(`${COOKIE}=${ID}.${A}.${B}`);

    const afterJunk = `${COOKIE}=${ID}..${B}`;
    const real = await visit(`/checkout/success?session_id=${ID}&checkout_proof=${A}`, afterJunk);
    expect(held(real)).toBe(`${COOKIE}=${ID}..${A}`);

    const bare = await visit(`/checkout/success?session_id=${ID}`, `${COOKIE}=${ID}..${A}`);
    expect(held(bare)).toBe(`${COOKIE}=${ID}..${A}`);
    const malformed = await visit(`/checkout/success?session_id=${ID}&checkout_proof=x`, own);
    expect(held(malformed)).toBe(`${COOKIE}=${ID}.${A}.`);
  });

  it('keeps two purchases in one browser apart', async () => {
    const other = 'cs_test_return_2';
    const otherRef = createHash('sha256').update(other).digest('hex').slice(0, 32);
    const res = await visit(`/checkout/success?session_id=${other}`, `${COOKIE}=${ID}.${A}.`);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/checkout/success?checkout_ref=${otherRef}`);
    expect(held(res)).toBe(`hale_co_${otherRef}=${other}..`);
  });

  it('leaves no cs_ behind when the parameter is repeated', async () => {
    const res = await visit(`/checkout/success?session_id=junk&session_id=${ID}&session_id=${ID}`);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/checkout/success?checkout_ref=${REF}`);
  });

  it.each([
    ['a malformed id', '/checkout/success?session_id=cs_test_x%22'],
    ['an id too long for a cookie', `/checkout/success?session_id=cs_${'x'.repeat(251)}`],
    ['no id', `/checkout/success?checkout_ref=${REF}`],
    ['another page', `/pricing?session_id=${ID}`],
    ['a longer path', `/checkout/success/more?session_id=${ID}`],
  ])('passes %s to the page routing untouched', async (_name, path) => {
    const res = await visit(path);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().join()).not.toContain('hale_co_');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redirects a HEAD too, and never answers a POST', async () => {
    expect((await visit(`/checkout/success?session_id=${ID}`, undefined, 'HEAD')).status).toBe(307);
    const posted = await visit(`/checkout/success?session_id=${ID}`, undefined, 'POST');
    expect(posted.headers.get('location')).toBeNull();
  });

  it('runs on the success page in every language', () => {
    const matcher = new RegExp(`^${config.matcher}$`);
    for (const path of PATHS) expect(matcher.test(path)).toBe(true);
  });
});

describe('a return with no proof', () => {
  it('only has the payment stored, with no proof to send a code on', async () => {
    const res = await visit(`/checkout/success?session_id=${ID}`);
    expect(res.status).toBe(307);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toMatch(/\/api\/billing\/pricing-checkout\/open$/);
    expect(JSON.parse(String(init?.body))).toEqual({ sessionId: ID, proof: null });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('still reaches the clean page when hale-web is down', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network'));
    const res = await visit(`/checkout/success?session_id=${ID}`);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/checkout/success?checkout_ref=${REF}`);
  });

  it.each([
    ['the browser holds one', `/checkout/success?session_id=${ID}`, `${COOKIE}=${ID}.${A}.`],
    ['the URL carries one', `/checkout/success?session_id=${ID}&checkout_proof=${A}`, undefined],
  ])('does nothing but redirect when %s', async (_name, path, cookie) => {
    await visit(path, cookie);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
