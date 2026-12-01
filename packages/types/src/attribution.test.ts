import { describe, expect, it } from 'vitest';
import {
  analyticsDistinctId,
  attributionIsEmpty,
  checkoutJoin,
  checkoutEventId,
  checkoutPersonId,
  mergeFirstTouch,
  parseAttribution,
  serializeAttribution,
} from './attribution.js';

describe('parseAttribution', () => {
  it('reads utm_* plus gclid and fbclid from a query string', () => {
    expect(
      parseAttribution(
        '?utm_source=google&utm_medium=cpc&utm_campaign=holiday&utm_term=hale&utm_content=hero&gclid=Gw&fbclid=Fb&msclkid=Ms',
      ),
    ).toEqual({
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'holiday',
      utm_term: 'hale',
      utm_content: 'hero',
      gclid: 'Gw',
      fbclid: 'Fb',
      msclkid: 'Ms',
    });
  });

  it('ignores unrelated keys and empty values', () => {
    expect(parseAttribution('s=poster-oakville&utm_source=&gclid=')).toEqual({});
  });

  it('returns empty for null/undefined', () => {
    expect(parseAttribution(null)).toEqual({});
    expect(parseAttribution(undefined)).toEqual({});
  });
});

describe('mergeFirstTouch', () => {
  it('keeps the first source and fills later click ids', () => {
    const first = parseAttribution('utm_source=poster&utm_medium=qr');
    const later = parseAttribution('utm_source=google&gclid=Abc');
    expect(mergeFirstTouch(first, later)).toEqual({
      utm_source: 'poster',
      utm_medium: 'qr',
      gclid: 'Abc',
    });
  });
});

describe('serializeAttribution', () => {
  it('round-trips the known keys', () => {
    const original = parseAttribution('utm_source=google&gclid=X&msclkid=Ms');
    expect(parseAttribution(serializeAttribution(original))).toEqual(original);
    expect(attributionIsEmpty(original)).toBe(false);
    expect(attributionIsEmpty({})).toBe(true);
  });
});

describe('analyticsDistinctId', () => {
  it('keeps a consented browser id and drops emails, session ids, and short tokens', () => {
    expect(analyticsDistinctId('0123456789abcdef')).toBe('0123456789abcdef');
    expect(analyticsDistinctId('  0123456789abcdef  ')).toBe('0123456789abcdef');
    expect(analyticsDistinctId('parent@example.com')).toBeNull();
    expect(analyticsDistinctId('cs_test_session')).toBeNull();
    expect(analyticsDistinctId('cs:cs_test_session')).toBeNull();
    expect(analyticsDistinctId('short')).toBeNull();
    expect(analyticsDistinctId(null)).toBeNull();
  });
});

describe('checkoutJoin', () => {
  const ids = {
    ph_distinct_id: '0123456789abcdef',
    ph_session_id: '019a22b6-0000-7000-8000-0000000000e2',
    checkout_ref: '0123456789abcdef0123456789abcdef',
  };

  it('names the visit and the checkout of a session that carries a consented id', () => {
    expect(checkoutJoin({ ...ids, tier: 'plus', email: 'parent@example.com' })).toEqual({
      $session_id: ids.ph_session_id,
      checkout_ref: ids.checkout_ref,
    });
    expect(checkoutJoin({ ...ids, ph_session_id: 'cs_test_1', checkout_ref: 'cs_test_1' })).toEqual(
      {},
    );
  });

  it.each(['control', 'mental_load'])(
    'names the pricing headline %s as PostHog reads it',
    (shown) => {
      expect(checkoutJoin({ ...ids, pricing_headline: shown })).toEqual({
        $session_id: ids.ph_session_id,
        checkout_ref: ids.checkout_ref,
        '$feature/exp-pricing-headline-holiday-2026': shown,
      });
    },
  );

  it.each(['test', 'constructor', '', null, 1])('names no pricing headline %j', (value) => {
    expect(Object.keys(checkoutJoin({ ...ids, pricing_headline: value }))).toEqual([
      '$session_id',
      'checkout_ref',
    ]);
  });

  it('names nothing without one', () => {
    expect(checkoutJoin(null)).toEqual({});
    expect(checkoutJoin({ pricing_headline: 'mental_load' })).toEqual({});
    expect(checkoutJoin({ ...ids, ph_distinct_id: undefined })).toEqual({});
    expect(checkoutJoin({ ...ids, ph_distinct_id: 'parent@example.com' })).toEqual({});
  });
});

describe('checkoutEventId', () => {
  it('is the hash inside the PostHog person, and fits Google', () => {
    const id = checkoutEventId('cs_test_abc');
    expect(id).toBe('5de34a3d92b2fa97543cd2d091ea4b39502ec92253d8659be67e67cadb1e9b67');
    expect(checkoutPersonId('cs_test_abc')).toBe(`cs:${id}`);
  });
});

describe('checkoutPersonId', () => {
  it('hashes a Checkout Session id and refuses anything else', () => {
    const person = checkoutPersonId('cs_test_abc');
    expect(person).toBe('cs:5de34a3d92b2fa97543cd2d091ea4b39502ec92253d8659be67e67cadb1e9b67');
    expect(person).not.toContain('cs_test_abc');
    expect(checkoutPersonId('evt_1')).toBeNull();
    expect(checkoutPersonId('cs_test_abc parent@example.com')).toBeNull();
  });
});
