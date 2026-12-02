import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { pageMiddleware as middleware } from '../../middleware';

const ORIGIN = 'https://www.villagehale.com';
const TAG = `join-${'0a'.repeat(16)}`;
const policy = async (path: string) =>
  (await middleware(new NextRequest(`${ORIGIN}${path}`))).headers.get('referrer-policy');

/** VIL-857. The next page reads this header's choice as its `document.referrer`. */
describe('the referrer policy', () => {
  it.each([
    '/checkout/success?session_id=cs_test_1',
    '/fr/checkout/success?session_id=cs_test_1',
    '/zh/checkout/success/?session_id=cs_test_1&utm_source=meta',
    '/en/checkout/success?session_id=cs_test_1',
    `/text?s=${TAG}`,
    `/fr/text?s=${TAG}`,
    `/?src=${TAG.toUpperCase()}`,
  ])('keeps the address of %s from the next page', async (path) => {
    expect(await policy(path)).toBe('origin');
  });

  it.each([
    '/',
    '/pricing',
    '/fr/pricing?utm_source=chatgpt&gclid=Cj0KCQ',
    '/text?s=earlyon-aurora',
    '/checkout/success',
  ])('leaves %s alone, so the checkout and the funnel can read it', async (path) => {
    expect(await policy(path)).toBeNull();
  });
});
