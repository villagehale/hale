import { lookup } from 'node:dns/promises';
import { type RequestOptions, request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { REGISTRATION_COURSE_URL_MAX_CHARS } from '@hale/db';
import { MAX_PAGE_BYTES, PAGE_FETCH_TIMEOUT_MS } from './fetch';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
] as const) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

/** Byte-equal to the user-agent Node 22's built-in fetch sends, which the sweep fetcher
 * (`createFetchBody`) uses, so a city site sees one Hale client identity. */
export const REGISTRATION_PAGE_USER_AGENT = 'node';
/** Hale's own choice to protect the instance and the city site; not a parent send rule.
 * Per instance, not fleet-wide. */
export const MAX_FETCHES_IN_FLIGHT_PER_HOST = 2;

export type RegistrationUrlRefusal =
  | 'malformed_url'
  | 'credential_link'
  | 'not_https'
  | 'nonstandard_port'
  | 'non_public_host'
  | 'url_too_long'
  /** An ordinary-looking link we still refuse: never call it unsafe to a parent. */
  | 'ambiguous_query_key'
  /** A redirect left the host, and the new host is not an ActiveNet host. */
  | 'disallowed_redirect_host';
export type RegistrationUrlCheck =
  | { outcome: 'allowed'; url: string }
  | { outcome: 'refused'; reason: RegistrationUrlRefusal };
export type RegistrationPageFetch =
  | { outcome: 'fetched'; body: Buffer }
  /** The validated target. This fetch does not follow it. */
  | { outcome: 'redirected'; location: string }
  | { outcome: 'refused'; reason: RegistrationUrlRefusal | 'non_public_address' | 'too_large' }
  /** Transient and Hale-side: retry later; says nothing about the page. */
  | { outcome: 'busy'; reason: 'host_busy' }
  | { outcome: 'refused'; reason: 'redirect_refused'; target: RegistrationUrlRefusal }
  | { outcome: 'refused'; reason: 'http_status'; status: number }
  | { outcome: 'failed'; reason: 'timeout' | 'network_error' };

// URL keys are URL structure, not parent text. Both sets are written separator-free.
const CREDENTIAL_KEYS = new Set([
  'password',
  'passwd',
  'pwd',
  'accesstoken',
  'authorization',
  'auth',
  'token',
  'jwt',
  'sessionid',
  'jsessionid',
  'phpsessid',
  'apikey',
  'accesskey',
  'awsaccesskeyid',
  'secret',
  'clientsecret',
  'signature',
  'sig',
  'xamzcredential',
  'xamzsignature',
  'xamzsecuritytoken',
  'xgoogcredential',
  'xgoogsignature',
  'otp',
  'magic',
]);
const CREDENTIAL_KEY_SUFFIXES = ['token', 'password'];
const AMBIGUOUS_QUERY_KEYS = new Set(['session', 'code', 'key', 'ticket', 'sid']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** A locale hop, then one more, then one more. The next redirect is reported, not followed. */
const MAX_REGISTRATION_REDIRECTS = 3;

/** The base key, then every bracket segment: `user[password]` → `user`, `password`. */
function urlKeySegments(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/[-_.]/g, '')
    .split(/[[\]]+/)
    .filter(Boolean);
}

function isCredentialKey(raw: string): boolean {
  return urlKeySegments(raw).some(
    (key) =>
      CREDENTIAL_KEYS.has(key) || CREDENTIAL_KEY_SUFFIXES.some((suffix) => key.endsWith(suffix)),
  );
}

function isAmbiguousKey(raw: string): boolean {
  return AMBIGUOUS_QUERY_KEYS.has(urlKeySegments(raw)[0] ?? '');
}

/** Run by run, so one malformed `%zz` or stray byte cannot leave the rest of the text encoded. */
function decoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
  });
}

/** Keys of `k=v` parts only: a bare `;b` path part has no key. */
function assignedKeys(parts: string[]): string[] {
  return parts
    .filter((part) => part.includes('='))
    .map((part) => decoded(part.slice(0, part.indexOf('='))));
}

/**
 * Every key assigned anywhere in the fragment: the run of key characters right before each
 * `=`, whatever delimits it (`&`, `;`, `/`, a hash route's own `?`). A bare `#auth` anchor
 * assigns nothing, so it has no key.
 */
function fragmentKeys(hash: string): string[] {
  return [...decoded(hash.slice(1)).matchAll(/([^&;?#/=,\s]+)=/g)].map((match) => match[1]!);
}

function carriesCredential(url: URL): boolean {
  return (
    Boolean(url.username || url.password) ||
    [...url.searchParams.keys()].some(isCredentialKey) ||
    fragmentKeys(url.hash).some(isCredentialKey) ||
    // Servlet path parameters (`/reg;jsessionid=…`) never reach searchParams.
    url.pathname
      .split('/')
      .some((segment) => assignedKeys(segment.split(';').slice(1)).some(isCredentialKey))
  );
}

/** The parser already lowercases; `example.org.` and `example.org` are one host. */
function normalisedHost(url: URL): string {
  return url.hostname.replace(/\.+$/, '');
}

function isNonPublicHost(url: URL): boolean {
  const host = normalisedHost(url).replace(/^\[|\]$/g, '');
  return (
    /(^|\.)(localhost|local|internal|test|invalid)$/.test(host) ||
    (!isIP(host) && !host.includes('.')) ||
    (isIP(host) > 0 && !isPublicAddress(host))
  );
}

/** Pure and never throws. `base` resolves a redirect `Location` inside this same check. */
export function registrationPageUrl(raw: string, base?: string): RegistrationUrlCheck {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return { outcome: 'refused', reason: 'malformed_url' };
  }
  const href = url.toString();
  const refuse = (reason: RegistrationUrlRefusal): RegistrationUrlCheck => ({
    outcome: 'refused',
    reason,
  });
  if (carriesCredential(url)) return refuse('credential_link');
  if (url.protocol !== 'https:') return refuse('not_https');
  if (url.port) return refuse('nonstandard_port');
  if (isNonPublicHost(url)) return refuse('non_public_host');
  if (href.length > REGISTRATION_COURSE_URL_MAX_CHARS) return refuse('url_too_long');
  // Last on purpose: only a link that would otherwise be fetched lands here.
  // Fragment and hash-route keys too: an OAuth callback can put its `code` there.
  if ([...url.searchParams.keys(), ...fragmentKeys(url.hash)].some(isAmbiguousKey)) {
    return refuse('ambiguous_query_key');
  }
  return { outcome: 'allowed', url: href };
}

/**
 * A redirect the registration fetch may follow. The target has already passed
 * {@link registrationPageUrl}. Same host, or another `*.activecommunities.com` host:
 * ActiveNet's public pages answer 302 to the same URL with `?locale=` added, and their
 * assets live on a sibling host. Any other host is refused.
 */
export function registrationRedirectAllowed(fromUrl: string, targetUrl: string): boolean {
  let fromHost: string;
  let targetHost: string;
  try {
    const target = new URL(targetUrl);
    if (target.protocol !== 'https:' || target.port) return false;
    fromHost = normalisedHost(new URL(fromUrl));
    targetHost = normalisedHost(target);
  } catch {
    return false;
  }
  if (targetHost === fromHost) return true;
  return targetHost.endsWith('.activecommunities.com');
}

/**
 * Follow a few redirects through the same public-https check. A hop onto another host is
 * followed only when that host is `*.activecommunities.com`. The fetch that reports each hop
 * still does not follow on its own.
 */
export async function followRegistrationPageRedirects(
  startUrl: string,
  fetchPage: (url: string) => Promise<RegistrationPageFetch>,
): Promise<RegistrationPageFetch> {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_REGISTRATION_REDIRECTS; hop += 1) {
    const result = await fetchPage(url);
    if (result.outcome !== 'redirected') return result;
    if (hop === MAX_REGISTRATION_REDIRECTS) return result;
    const target = registrationPageUrl(result.location, url);
    if (target.outcome !== 'allowed') {
      return { outcome: 'refused', reason: 'redirect_refused', target: target.reason };
    }
    if (!registrationRedirectAllowed(url, target.url)) {
      return {
        outcome: 'refused',
        reason: 'redirect_refused',
        target: 'disallowed_redirect_host',
      };
    }
    url = target.url;
  }
  return { outcome: 'refused', reason: 'redirect_refused', target: 'disallowed_redirect_host' };
}

const inFlightByHost = new Map<string, number>();

function hostOf(raw: string): string | null {
  try {
    return normalisedHost(new URL(raw));
  } catch {
    return null;
  }
}

/** Outcome names and the host only: never the path, query, fragment or redirect target. */
function logged<T extends RegistrationPageFetch | PublicHttpsFetch>(
  result: T,
  host: string | null,
  log = true,
): T {
  if (!log || result.outcome === 'fetched') return result;
  const fields: Record<string, unknown> = { outcome: result.outcome, host };
  if ('reason' in result) fields.reason = result.reason;
  if ('status' in result) fields.status = result.status;
  if ('target' in result) fields.target = result.target;
  console.info(fields, 'registration page: not fetched');
  return result;
}

/** What one hardened request asks for. A `QUERY` (RFC 10008) carries its plain-text
 * `body`; a `GET` has none. */
export interface PublicHttpsRequest {
  method: 'GET' | 'QUERY';
  accept: string;
  body: string | null;
  maxBytes: number;
  timeoutMs: number;
}
export type PublicHttpsFetch =
  | Exclude<RegistrationPageFetch, { outcome: 'fetched' }>
  | { outcome: 'fetched'; body: Buffer; contentType: string | null };

const PAGE_ACCEPT = 'text/html,application/xhtml+xml';

/**
 * A page body, bounded by the same host rules. Following is off unless asked. A followed
 * hop is quiet; only the result we stop on is logged, and the host in that log is the URL
 * we were asked to fetch.
 */
export function createRegistrationPageBytesFetch(
  timeoutMs = PAGE_FETCH_TIMEOUT_MS,
  options?: { followRedirects?: boolean; accept?: string },
): (url: string) => Promise<RegistrationPageFetch> {
  const page: PublicHttpsRequest = {
    method: 'GET',
    accept: options?.accept ?? PAGE_ACCEPT,
    body: null,
    maxBytes: MAX_PAGE_BYTES,
    timeoutMs,
  };
  const follow = options?.followRedirects === true;
  const fetchPage = createPublicHttpsFetch(page, { log: !follow });
  const one = async (raw: string): Promise<RegistrationPageFetch> => {
    const fetched = await fetchPage(raw);
    return fetched.outcome === 'fetched' ? { outcome: 'fetched', body: fetched.body } : fetched;
  };
  if (!follow) return one;
  return async (raw) => logged(await followRegistrationPageRedirects(raw, one), hostOf(raw));
}

/** Validate inside socket lookup, not before an unpinned fetch (DNS rebinding).
 * No credentials, cookies or unbounded response buffering. This fetch never follows a
 * redirect itself. Never rejects: every outcome is a named value. */
export function createPublicHttpsFetch(
  spec: PublicHttpsRequest,
  options?: { log?: boolean },
): (url: string) => Promise<PublicHttpsFetch> {
  const log = options?.log !== false;
  return async (raw) => {
    const check = registrationPageUrl(raw);
    if (check.outcome === 'refused') {
      return logged({ outcome: 'refused', reason: check.reason }, hostOf(raw), log);
    }
    const url = check.url;
    const host = normalisedHost(new URL(url));
    const inFlight = inFlightByHost.get(host) ?? 0;
    if (inFlight >= MAX_FETCHES_IN_FLIGHT_PER_HOST) {
      return logged({ outcome: 'busy', reason: 'host_busy' }, host, log);
    }
    inFlightByHost.set(host, inFlight + 1);
    return new Promise<PublicHttpsFetch>((resolve) => {
      let settled = false;
      const settle = (result: PublicHttpsFetch) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const remaining = inFlightByHost.get(host)! - 1;
        if (remaining > 0) inFlightByHost.set(host, remaining);
        else inFlightByHost.delete(host);
        resolve(logged(result, host, log));
      };
      const options: RequestOptions & { autoSelectFamily: boolean } = {
        method: spec.method,
        agent: false,
        autoSelectFamily: false,
        headers: {
          Accept: spec.accept,
          'User-Agent': REGISTRATION_PAGE_USER_AGENT,
          ...(spec.body === null
            ? {}
            : {
                'Content-Type': 'text/plain; charset=utf-8',
                'Content-Length': Buffer.byteLength(spec.body),
              }),
        },
        lookup: (hostname, _options, callback) => {
          lookup(hostname, { all: true }).then(
            (addresses) => {
              if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
                settle({ outcome: 'refused', reason: 'non_public_address' });
                callback(new Error('registration page: non-public DNS answer'), '', 4);
              } else {
                const chosen = addresses.find(({ family }) => family === 4) ?? addresses[0]!;
                callback(null, chosen.address, chosen.family);
              }
            },
            (error: Error) => callback(error, '', 4),
          );
        },
      };
      let req: ReturnType<typeof request> | undefined;
      const timer = setTimeout(() => {
        settle({ outcome: 'failed', reason: 'timeout' });
        req?.destroy();
      }, spec.timeoutMs);
      try {
        req = request(url, options, (response) => {
          const status = response.statusCode ?? 0;
          const location = response.headers.location;
          if (REDIRECT_STATUSES.has(status) && location) {
            response.destroy();
            const target = registrationPageUrl(location, url);
            settle(
              target.outcome === 'allowed'
                ? { outcome: 'redirected', location: target.url }
                : { outcome: 'refused', reason: 'redirect_refused', target: target.reason },
            );
            return;
          }
          if (status !== 200) {
            response.destroy();
            settle({ outcome: 'refused', reason: 'http_status', status });
            return;
          }
          if (Number(response.headers['content-length']) > spec.maxBytes) {
            response.destroy();
            settle({ outcome: 'refused', reason: 'too_large' });
            return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > spec.maxBytes) {
              settle({ outcome: 'refused', reason: 'too_large' });
              response.destroy();
            } else chunks.push(chunk);
          });
          response.on('end', () =>
            settle({
              outcome: 'fetched',
              body: Buffer.concat(chunks),
              contentType: response.headers['content-type'] ?? null,
            }),
          );
          response.on('error', () => settle({ outcome: 'failed', reason: 'network_error' }));
        });
      } catch {
        settle({ outcome: 'failed', reason: 'network_error' });
        return;
      }
      req.on('error', () => settle({ outcome: 'failed', reason: 'network_error' }));
      if (spec.body === null) req.end();
      else req.end(spec.body);
    });
  };
}
