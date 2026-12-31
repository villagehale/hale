/**
 * ActiveNet account activation is a link in the mail, not a typed code.
 * hard rule #1: this module returns a URL or nothing. It does not log the
 * message, the URL, or the token in the query.
 */

import { isActiveNetHost, sameSignupHost, signupProviderHost } from '../activenet-host';

export const ACTIVATION_LINK_TIMEOUT_MS = 120_000;
export const ACTIVATION_LINK_POLL_MS = 5_000;

/** Vendor mail domains. The link host allowlist is separate and narrower. */
export const ACTIVE_NET_MAIL_DOMAINS = [
  'active.com',
  'activenetwork.com',
  'activecommunities.com',
] as const;

export const ACTIVE_NET_LINK_HOST = 'activenetwork.com';

/** Exact link hosts. Not a suffix and not any other active.com name. */
const ACTIVE_NET_EXACT_LINK_HOSTS = new Set(['anprod.active.com', 'anprodca.active.com']);

export function isActiveNetExactLinkHost(hostname: string): boolean {
  return ACTIVE_NET_EXACT_LINK_HOSTS.has(normalizeHost(hostname));
}

/**
 * True when the raw URL writes a port. The parser drops a default :443 or :80,
 * so `url.port` is empty for those even though the port was written.
 */
export function explicitUrlPort(raw: string): boolean {
  const trimmed = raw.trim();
  const scheme = trimmed.indexOf('://');
  if (scheme < 0) return false;
  let authority = trimmed.slice(scheme + 3);
  let end = authority.length;
  for (const mark of ['/', '?', '#']) {
    const cut = authority.indexOf(mark);
    if (cut >= 0 && cut < end) end = cut;
  }
  authority = authority.slice(0, end);
  const at = authority.lastIndexOf('@');
  const hostport = at >= 0 ? authority.slice(at + 1) : authority;
  if (hostport.startsWith('[')) {
    const bracket = hostport.indexOf(']');
    return bracket >= 0 && hostport.charAt(bracket + 1) === ':';
  }
  const colon = hostport.lastIndexOf(':');
  if (colon < 0) return false;
  const port = hostport.slice(colon + 1);
  if (port.length === 0) return false;
  for (const char of port) {
    if (char < '0' || char > '9') return false;
  }
  return true;
}

export type ActivationLinkRead =
  | { status: 'link'; url: string }
  | { status: 'none' }
  | { status: 'unavailable' }
  /**
   * A staff-approval note, judged by the model. There is no link to open.
   * `atMs` is the note's internal date, so the wait starts then.
   */
  | { status: 'pending_approval'; atMs?: number }
  /**
   * The model read the note as already approved. The run signs in.
   * It does not park, so this note is not skipped as older than the park.
   */
  | { status: 'approved'; atMs?: number };

export type ActivationLinkFailure =
  | 'activation_link_unread'
  | 'activation_link_timeout'
  | 'activation_link_refused'
  | 'activation_link_unopened'
  | 'pending_approval'
  | 'account_approved';

export function normalizeHost(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
}

export function isActiveNetProviderHost(hostname: string): boolean {
  return isActiveNetHost(normalizeHost(hostname));
}

function hostUnder(hostname: string, root: string): boolean {
  const host = normalizeHost(hostname);
  return host === root || host.endsWith(`.${root}`);
}

function senderHost(from: string): string | null {
  const match = from.toLowerCase().match(/[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/);
  if (!match?.[1]) return null;
  return normalizeHost(match[1]);
}

/** The city's ActiveNet host, or a vendor mailbox when the provider is ActiveNet. */
export function activationSenderTrusted(from: string, providerHost: string): boolean {
  const city = signupProviderHost(normalizeHost(providerHost));
  const sender = senderHost(from);
  if (!city || !sender) return false;
  if (sameSignupHost(sender, city) || hostUnder(sender, city)) return true;
  if (!isActiveNetProviderHost(city)) return false;
  return ACTIVE_NET_MAIL_DOMAINS.some((domain) => hostUnder(sender, domain));
}

/**
 * https only, no userinfo, and no explicit port (including :443). On the
 * provider host. When that provider is ActiveNet, also on activenetwork.com
 * and its subdomains, and on the exact hosts anprod.active.com and
 * anprodca.active.com. Any other host is refused, including every other
 * active.com name.
 */
export function canonicalActivationLink(raw: string, providerHost: string): string | null {
  const city = signupProviderHost(normalizeHost(providerHost));
  if (!city) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port !== '' || explicitUrlPort(raw)) return null;
  const host = signupProviderHost(normalizeHost(url.hostname));
  const onCity = sameSignupHost(host, city);
  const onVendor =
    isActiveNetProviderHost(city) &&
    (hostUnder(host, ACTIVE_NET_LINK_HOST) || ACTIVE_NET_EXACT_LINK_HOSTS.has(host));
  if (!onCity && !onVendor) return null;
  return url.toString();
}

function cleanUrl(raw: string): string {
  return raw.replace(/&amp;/gi, '&').replace(/[),.;:]+$/g, '');
}

function urlsIn(body: string): string[] {
  const found: string[] = [];
  const href = /href\s*=\s*(?:"(https:\/\/[^"]+)"|'(https:\/\/[^']+)')/gi;
  for (const match of body.matchAll(href)) {
    const value = match[1] ?? match[2];
    if (value) found.push(cleanUrl(value));
  }
  const bare = /https:\/\/[^\s<>"'()]+/gi;
  for (const match of body.matchAll(bare)) {
    if (match[0]) found.push(cleanUrl(match[0]));
  }
  return found;
}

/**
 * The first allowed activation link. A link with a query wins over a bare
 * homepage on the same host. Other links are ignored.
 */
export function extractActivationLink(body: string, providerHost: string): string | null {
  const allowed: string[] = [];
  for (const raw of urlsIn(body)) {
    const link = canonicalActivationLink(raw, providerHost);
    if (link && !allowed.includes(link)) allowed.push(link);
  }
  const withQuery = allowed.find((link) => {
    try {
      return new URL(link).search.length > 1;
    } catch {
      return false;
    }
  });
  return withQuery ?? allowed[0] ?? null;
}

export function addressedTo(header: string, accountEmail: string): boolean {
  const want = accountEmail.trim().toLowerCase();
  if (!want) return false;
  const found = header.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+/g) ?? [];
  return found.some((item) => item === want);
}

/** Drops the activation URL if a later field repeats it. The token is not kept. */
export function withoutActivationLink(value: string | null, link: string): string | null {
  if (!value || !link) return value;
  if (value.includes(link)) return null;
  try {
    const token = new URL(link).search.slice(1);
    if (token.length > 0 && value.includes(token)) return null;
  } catch {
    // The link was already checked. A field that is not that link stays.
  }
  return value;
}

/**
 * One recent read, polled until a link, a hard stop, or the timeout.
 * `unavailable` and a refused link fail closed without waiting the rest of the window.
 */
export async function takeActivationLink(input: {
  read?: () => Promise<ActivationLinkRead>;
  providerHost: string;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<
  { ok: true; url: string } | { ok: false; detail: ActivationLinkFailure; atMs?: number }
> {
  if (!input.read) return { ok: false, detail: 'activation_link_unread' };
  const timeout = input.timeoutMs ?? ACTIVATION_LINK_TIMEOUT_MS;
  const poll = input.pollMs ?? ACTIVATION_LINK_POLL_MS;
  const deadline = input.now().getTime() + timeout;
  for (;;) {
    let read: ActivationLinkRead;
    try {
      read = await input.read();
    } catch {
      return { ok: false, detail: 'activation_link_unread' };
    }
    if (read.status === 'unavailable') return { ok: false, detail: 'activation_link_unread' };
    if (read.status === 'pending_approval' || read.status === 'approved') {
      const detail = read.status === 'approved' ? 'account_approved' : 'pending_approval';
      return read.atMs ? { ok: false, detail, atMs: read.atMs } : { ok: false, detail };
    }
    if (read.status === 'link') {
      const url = canonicalActivationLink(read.url, input.providerHost);
      if (!url) return { ok: false, detail: 'activation_link_refused' };
      return { ok: true, url };
    }
    if (input.now().getTime() >= deadline) return { ok: false, detail: 'activation_link_timeout' };
    await input.sleep(poll);
  }
}
