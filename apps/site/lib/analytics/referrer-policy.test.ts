import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import middleware from '../../middleware';

const ORIGIN = 'https://www.villagehale.com';
const TAG = `join-${'0a'.repeat(16)}`;
const policy = (path: string) =>
  middleware(new NextRequest(`${ORIGIN}${path}`)).headers.get('referrer-policy');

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
  ])('keeps the address of %s from the next page', (path) => {
    expect(policy(path)).toBe('strict-origin');
  });

  it.each([
    '/',
    '/pricing',
    '/fr/pricing?utm_source=chatgpt&gclid=Cj0KCQ',
    '/text?s=earlyon-aurora',
    '/checkout/success',
  ])('leaves %s alone, so the checkout and the funnel can read it', (path) => {
    expect(policy(path)).toBeNull();
  });
});
