import createMiddleware from 'next-intl/middleware';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, describe, expect, it } from 'vitest';
import { routing } from '~/i18n/routing';
import { pageMiddleware as middleware, stampShareSearch } from '../../middleware';
import { CONSENT_GEO_HEADER } from './consent-region';
import { SHARE_SEARCH_HEADER } from './share-search-header';

const intl = createMiddleware(routing);

function page(path: string): NextRequest {
  return new NextRequest(new URL(path, 'https://www.villagehale.com'), {
    headers: {
      'accept-language': 'fr,en;q=0.8',
      cookie: 'session=1',
      'x-vercel-ip-country': 'CA',
    },
  });
}

function headerBag(response: Response): Map<string, string> {
  const headers = new Map<string, string>();
  response.headers.forEach((value, key) => {
    headers.set(key.toLowerCase(), value);
  });
  return headers;
}

describe('share-search header', () => {
  it('appends the query without replacing the headers next-intl already forwards', () => {
    const response = NextResponse.next({
      request: { headers: new Headers({ cookie: 'session=1', 'x-vercel-ip-country': 'US' }) },
    });
    stampShareSearch(response, '?promo_phase=holiday');
    const listed = response.headers.get('x-middleware-override-headers') ?? '';
    expect(listed.split(',')).toEqual(
      expect.arrayContaining(['cookie', 'x-vercel-ip-country', SHARE_SEARCH_HEADER]),
    );
    expect(response.headers.get(`x-middleware-request-${SHARE_SEARCH_HEADER}`)).toBe(
      '?promo_phase=holiday',
    );
    expect(response.headers.get('x-middleware-request-cookie')).toBe('session=1');
  });

  it('leaves a response alone when it is not forwarding request headers', () => {
    const response = new Response(null, { status: 307, headers: { location: '/fr' } });
    stampShareSearch(response, '?promo_phase=holiday');
    expect(response.headers.get('x-middleware-override-headers')).toBeNull();
    expect(response.headers.get(`x-middleware-request-${SHARE_SEARCH_HEADER}`)).toBeNull();
  });
});

const PAGE_PATHS = ['/', '/fr', '/zh', '/pricing'] as const;

describe('middleware promo_phase regression', () => {
  it('without promo_phase, locale redirects and next-intl headers are unchanged', async () => {
    for (const path of PAGE_PATHS) {
      const before = intl(page(path));
      const after = await middleware(page(path));
      expect(after.status, path).toBe(before.status);
      expect(headerBag(after), path).toEqual(headerBag(before));
      expect(after.headers.get(`x-middleware-request-${SHARE_SEARCH_HEADER}`), path).toBeNull();
    }
  });

  it('with promo_phase, stamps the share search header', async () => {
    const search = '?promo_phase=holiday';
    for (const path of PAGE_PATHS) {
      const before = intl(page(`${path}${search}`));
      const after = await middleware(page(`${path}${search}`));
      expect(after.status, path).toBe(before.status);
      expect(after.headers.get('location'), path).toBe(before.headers.get('location'));
      expect(after.headers.get('x-middleware-rewrite'), path).toBe(
        before.headers.get('x-middleware-rewrite'),
      );
      expect(after.headers.get('x-middleware-request-x-next-intl-locale'), path).toBe(
        before.headers.get('x-middleware-request-x-next-intl-locale'),
      );
      expect(after.headers.get(`x-middleware-request-${SHARE_SEARCH_HEADER}`), path).toBe(search);
      expect(after.headers.get('x-middleware-override-headers') ?? '', path).toContain(
        SHARE_SEARCH_HEADER,
      );
    }
  });
});

describe('consent geo override', () => {
  const original = process.env.VERCEL_ENV;

  afterEach(() => {
    if (original === undefined) Reflect.deleteProperty(process.env, 'VERCEL_ENV');
    else process.env.VERCEL_ENV = original;
  });

  it('stamps the override outside production and ignores it in production', async () => {
    process.env.VERCEL_ENV = 'preview';
    const preview = await middleware(page('/?consent_geo=US'));
    expect(preview.headers.get(`x-middleware-request-${CONSENT_GEO_HEADER}`)).toBe('US');

    process.env.VERCEL_ENV = 'production';
    const production = await middleware(page('/?consent_geo=US'));
    const untouched = intl(page('/?consent_geo=US'));
    expect(production.headers.get(`x-middleware-request-${CONSENT_GEO_HEADER}`)).toBeNull();
    expect(headerBag(production)).toEqual(headerBag(untouched));
  });

  it('does not stamp an invalid override', async () => {
    process.env.VERCEL_ENV = 'preview';
    const response = await middleware(page('/?consent_geo=not-a-region'));
    expect(response.headers.get(`x-middleware-request-${CONSENT_GEO_HEADER}`)).toBeNull();
  });
});
