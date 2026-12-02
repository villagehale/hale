import type { Attribution } from './attribution.js';
import { ANALYTICS_DISTINCT_ID_KEY, analyticsDistinctId, checkoutEventId } from './attribution.js';

/**
 * Who a product-analytics event is allowed to count (VIL-903).
 *
 * Pages still render for every visitor. This module only decides whether an
 * event is a real person, an internal run, or something analytics should skip.
 * It is safe to import from a browser: no `node:crypto`, no network.
 */

/** Meta crawler ranges that review ads. A hit is a bot even with a browser UA. */
const META_RANGES: readonly (readonly [string, number])[] = [
  ['31.13.0.0', 16],
  ['66.220.144.0', 20],
  ['69.171.224.0', 19],
];

/**
 * Named crawlers plus the generic bot/crawler/spider/headless token.
 * facebookexternalhit and meta-externalagent do not contain "bot".
 */
const BOT_UA = /bot|crawler|spider|headless|facebookexternalhit|meta-externalagent/i;

/** curl at the start of the UA, and the Hale check client. A browser UA is neither. */
const INTERNAL_UA = /HaleCapiCheck|(?:^|\s)curl\//i;

const INTERNAL_SOURCES = new Set(['internal', 'test_noah']);

/**
 * Cities of Meta, AWS, Google and Azure datacenters. A pageview from one of
 * these is a machine, even when the UA looks like a phone.
 */
export const DATACENTER_CITIES = [
  'Prineville',
  'Luleå',
  'Lulea',
  'Clonee',
  'Forest City',
  'Council Bluffs',
  'Ashburn',
  'Boardman',
  'Santa Clara',
  'Cheyenne',
] as const;

const DATACENTER_CITY_KEYS = new Set(DATACENTER_CITIES.map(foldCity));

/** Stripe metadata key for a checkout that had no browser distinct id. */
export const ANALYTICS_FALLBACK_ID_KEY = 'ph_fallback_id';

const FALLBACK_ID = /^fb_[0-9a-f]{32}$/;

export type AnalyticsSkipReason = 'bot' | 'datacenter';

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8) + octet;
  }
  return value;
}

function inCidr(ip: string, base: string, bits: number): boolean {
  const address = ipv4ToInt(ip);
  const network = ipv4ToInt(base);
  if (address === null || network === null || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (address & mask) === (network & mask);
}

/** The first hop of a forwarded list, with an IPv4-mapped IPv6 prefix removed. */
export function firstClientIp(value: string | null | undefined): string | null {
  const first = value?.split(',')[0]?.trim() ?? '';
  if (!first) return null;
  const mapped = first.startsWith('::ffff:') ? first.slice('::ffff:'.length) : first;
  return mapped || null;
}

function ipIsMetaCrawler(ip: string | null): boolean {
  if (!ip) return false;
  return META_RANGES.some(([base, bits]) => inCidr(ip, base, bits));
}

/** True for a crawler UA or a Meta crawler address. A missing UA and IP is not a bot. */
export function isBotOrCrawler(
  userAgent: string | null | undefined,
  ip: string | null | undefined,
): boolean {
  if (typeof userAgent === 'string' && BOT_UA.test(userAgent)) return true;
  return ipIsMetaCrawler(firstClientIp(ip));
}

function foldCity(value: string): string {
  return value.trim().toLowerCase().replaceAll('å', 'a').replaceAll('ä', 'a').replaceAll('ö', 'o');
}

/** Vercel sends the city in `x-vercel-ip-city`, sometimes percent-encoded. */
export function cityFromHeader(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return decodeURIComponent(trimmed.replaceAll('+', ' '));
  } catch {
    return trimmed;
  }
}

export function isDatacenterCity(city: string | null | undefined): boolean {
  const decoded = cityFromHeader(city);
  if (!decoded) return false;
  return DATACENTER_CITY_KEYS.has(foldCity(decoded));
}

/**
 * Why this request's analytics should not be recorded. Null means record it.
 * Pages and checkout creation are not this function's concern.
 */
export function analyticsRequestSkipped(input: {
  userAgent?: string | null;
  ip?: string | null;
  city?: string | null;
}): AnalyticsSkipReason | null {
  if (isBotOrCrawler(input.userAgent, input.ip)) return 'bot';
  if (isDatacenterCity(input.city)) return 'datacenter';
  return null;
}

/**
 * An internal or test run: the VIL-806 `internal` / `test_noah` marks, the
 * Hale check client, curl, or the founder's own family. A Playwright phone
 * UA is none of these; that run marks itself with the query.
 */
export function isInternalTraffic(input: {
  attribution?: Attribution | null;
  sourceCode?: string | null;
  userAgent?: string | null;
  founderFamily?: boolean;
}): boolean {
  if (input.founderFamily) return true;
  const source = input.attribution?.source_code ?? input.sourceCode ?? '';
  const utm = input.attribution?.utm_source ?? '';
  if (INTERNAL_SOURCES.has(source) || INTERNAL_SOURCES.has(utm)) return true;
  const ua = input.userAgent?.trim() ?? '';
  return ua.length > 0 && INTERNAL_UA.test(ua);
}

/**
 * PostHog's `$ip` and `$raw_user_agent`. The privacy gate drops any key that
 * contains `ip`, so callers lift these out, run the gate, and stamp them after.
 */
export function analyticsTransport(input: {
  ip?: string | null;
  userAgent?: string | null;
}): { $ip?: string; $raw_user_agent?: string } {
  const out: { $ip?: string; $raw_user_agent?: string } = {};
  const ip = firstClientIp(input.ip);
  if (ip && (ip.includes(':') ? /^[0-9a-fA-F:]+$/.test(ip) : ipv4ToInt(ip) !== null)) {
    out.$ip = ip.slice(0, 45);
  }
  const ua = input.userAgent?.replace(/\s+/g, ' ').trim();
  if (ua) out.$raw_user_agent = ua.slice(0, 300);
  return out;
}

/** Splits transport keys off a property bag so the privacy gate can see the rest. */
export function splitAnalyticsTransport(properties: Record<string, unknown>): {
  properties: Record<string, unknown>;
  transport: { $ip?: string; $raw_user_agent?: string };
} {
  const { $ip: ip, $raw_user_agent: userAgent, ...rest } = properties;
  return {
    properties: rest,
    transport: analyticsTransport({
      ip: typeof ip === 'string' ? ip : null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
    }),
  };
}

/**
 * Person key for a checkout that had no browser distinct id. Stable for one
 * seed, so a retried tap builds the same Stripe form. Not a `cs:` hash.
 */
export function analyticsFallbackIdFromSeed(seed: string): string {
  return `fb_${checkoutEventId(seed).slice(0, 32)}`;
}

export function analyticsFallbackId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return FALLBACK_ID.test(trimmed) ? trimmed : null;
}

/**
 * Who a paid checkout's PostHog events belong to. A stored browser id wins.
 * A stored fallback is next. An old session with neither gets a fallback
 * derived from the session id, marked as a fallback.
 */
export function checkoutAnalyticsIdentity(
  metadata: Record<string, unknown> | null | undefined,
  sessionId?: string | null,
): { distinctId: string; identityFallback: boolean } | null {
  const record = metadata ?? {};
  const browser = analyticsDistinctId(record[ANALYTICS_DISTINCT_ID_KEY]);
  if (browser) return { distinctId: browser, identityFallback: false };
  const stored = analyticsFallbackId(record[ANALYTICS_FALLBACK_ID_KEY]);
  if (stored) return { distinctId: stored, identityFallback: true };
  if (sessionId && /^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
    return { distinctId: analyticsFallbackIdFromSeed(sessionId), identityFallback: true };
  }
  return null;
}
