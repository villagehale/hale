import { describe, expect, it } from 'vitest';
import {
  ANALYTICS_FALLBACK_ID_KEY,
  analyticsFallbackId,
  analyticsFallbackIdFromSeed,
  analyticsRequestSkipped,
  analyticsTransport,
  checkoutAnalyticsIdentity,
  isBotOrCrawler,
  isDatacenterCity,
  isInternalTraffic,
  splitAnalyticsTransport,
} from './analytics-traffic.js';

const CHROME =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const INSTAGRAM = `${CHROME} Instagram 330.0.0.0`;

describe('isBotOrCrawler', () => {
  it.each([
    'Mozilla/5.0 (compatible; bingbot/2.0)',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'ClaudeBot',
    'Amazonbot',
    'GPTBot/1.2',
    'facebookexternalhit/1.1',
    'meta-externalagent/1.1',
    'HeadlessChrome',
    'Slackbot-LinkExpanding 1.0',
    'AdsBot-Google',
  ])('matches %s', (ua) => {
    expect(isBotOrCrawler(ua, null)).toBe(true);
  });

  it.each([CHROME, INSTAGRAM, 'curl/8.7.1', 'HaleCapiCheck/1', ''])(
    'does not treat %s as a bot',
    (ua) => {
      expect(isBotOrCrawler(ua, '203.0.113.9')).toBe(false);
    },
  );

  it('matches the Meta ranges and ignores the addresses beside them', () => {
    expect(isBotOrCrawler(CHROME, '31.13.1.1')).toBe(true);
    expect(isBotOrCrawler(CHROME, '31.12.255.255')).toBe(false);
    expect(isBotOrCrawler(CHROME, '66.220.144.0')).toBe(true);
    expect(isBotOrCrawler(CHROME, '66.220.159.255')).toBe(true);
    expect(isBotOrCrawler(CHROME, '66.220.143.255')).toBe(false);
    expect(isBotOrCrawler(CHROME, '66.220.160.0')).toBe(false);
    expect(isBotOrCrawler(CHROME, '69.171.224.0')).toBe(true);
    expect(isBotOrCrawler(CHROME, '69.171.255.255')).toBe(true);
    expect(isBotOrCrawler(CHROME, '69.171.223.255')).toBe(false);
    expect(isBotOrCrawler(CHROME, '31.13.1.1, 203.0.113.9')).toBe(true);
    expect(isBotOrCrawler(CHROME, '::ffff:31.13.0.1')).toBe(true);
    expect(isBotOrCrawler(null, null)).toBe(false);
    expect(isBotOrCrawler(undefined, '2001:db8::1')).toBe(false);
  });
});

describe('isDatacenterCity', () => {
  it.each([
    'Prineville',
    'prineville',
    'Luleå',
    'Lulea',
    'Lule%C3%A5',
    'Clonee',
    'Forest City',
    'Council Bluffs',
    'Ashburn',
    'Boardman',
    'Santa Clara',
    'Cheyenne',
    '  Ashburn  ',
  ])('matches %s', (city) => {
    expect(isDatacenterCity(city)).toBe(true);
  });

  it('leaves a real city and an empty header alone', () => {
    expect(isDatacenterCity('Toronto')).toBe(false);
    expect(isDatacenterCity('San Francisco')).toBe(false);
    expect(isDatacenterCity('')).toBe(false);
    expect(isDatacenterCity(null)).toBe(false);
  });
});

describe('analyticsRequestSkipped', () => {
  it('names a bot before a datacenter, and records a normal visit', () => {
    expect(
      analyticsRequestSkipped({ userAgent: 'Googlebot', ip: '203.0.113.9', city: 'Toronto' }),
    ).toBe('bot');
    expect(analyticsRequestSkipped({ userAgent: CHROME, ip: '31.13.8.8', city: 'Toronto' })).toBe(
      'bot',
    );
    expect(analyticsRequestSkipped({ userAgent: CHROME, ip: '203.0.113.9', city: 'Ashburn' })).toBe(
      'datacenter',
    );
    expect(analyticsRequestSkipped({ userAgent: CHROME, ip: '203.0.113.9', city: 'Toronto' })).toBe(
      null,
    );
    expect(analyticsRequestSkipped({})).toBe(null);
  });
});

describe('isInternalTraffic', () => {
  it('reads the internal marks, the check client, curl, and the founder family', () => {
    expect(isInternalTraffic({ attribution: { source_code: 'internal' } })).toBe(true);
    expect(isInternalTraffic({ attribution: { utm_source: 'internal' } })).toBe(true);
    expect(isInternalTraffic({ attribution: { utm_source: 'test_noah' } })).toBe(true);
    expect(isInternalTraffic({ sourceCode: 'test_noah' })).toBe(true);
    expect(isInternalTraffic({ userAgent: 'HaleCapiCheck/1.0' })).toBe(true);
    expect(isInternalTraffic({ userAgent: 'curl/8.7.1' })).toBe(true);
    expect(isInternalTraffic({ userAgent: `libcurl ${CHROME}` })).toBe(false);
    expect(isInternalTraffic({ founderFamily: true })).toBe(true);
    expect(isInternalTraffic({ attribution: { utm_source: 'meta' }, userAgent: CHROME })).toBe(
      false,
    );
    expect(isInternalTraffic({})).toBe(false);
  });
});

describe('analytics identity', () => {
  it('builds a stable fallback id and refuses anything else', () => {
    const id = analyticsFallbackIdFromSeed('pricing_checkout_1');
    expect(id).toMatch(/^fb_[0-9a-f]{32}$/);
    expect(analyticsFallbackIdFromSeed('pricing_checkout_1')).toBe(id);
    expect(id.startsWith('cs:')).toBe(false);
    expect(analyticsFallbackId(id)).toBe(id);
    expect(analyticsFallbackId('0123456789abcdef')).toBeNull();
    expect(analyticsFallbackId(`cs:${'a'.repeat(64)}`)).toBeNull();
  });

  it('prefers the browser id, then a stored fallback, then the session', () => {
    const browser = checkoutAnalyticsIdentity({ ph_distinct_id: '0123456789abcdef' }, 'cs_test_1');
    expect(browser).toEqual({ distinctId: '0123456789abcdef', identityFallback: false });
    const stored = analyticsFallbackIdFromSeed('tap');
    expect(checkoutAnalyticsIdentity({ [ANALYTICS_FALLBACK_ID_KEY]: stored }, 'cs_test_1')).toEqual(
      { distinctId: stored, identityFallback: true },
    );
    const seeded = checkoutAnalyticsIdentity({}, 'cs_test_1');
    expect(seeded?.identityFallback).toBe(true);
    expect(seeded?.distinctId).toBe(analyticsFallbackIdFromSeed('cs_test_1'));
    expect(checkoutAnalyticsIdentity({}, 'not-a-session')).toBeNull();
  });

  it('keeps the visitor IP and UA off the gated property bag', () => {
    expect(analyticsTransport({ ip: '203.0.113.9, 10.0.0.1', userAgent: '  Hale  ' })).toEqual({
      $ip: '203.0.113.9',
      $raw_user_agent: 'Hale',
    });
    expect(analyticsTransport({ ip: '999.1.1.1', userAgent: '   ' })).toEqual({});
    const split = splitAnalyticsTransport({
      plan: 'plus',
      $ip: '203.0.113.9',
      $raw_user_agent: CHROME,
    });
    expect(split.properties).toEqual({ plan: 'plus' });
    expect(split.transport).toEqual({ $ip: '203.0.113.9', $raw_user_agent: CHROME });
  });
});
