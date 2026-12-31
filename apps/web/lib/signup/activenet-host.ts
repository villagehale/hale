/**
 * Toronto's public catalog is `ca.apm.activecommunities.com`. The registration
 * site, REST API, and saved sign-ins live on `anc.ca.apm.activecommunities.com`.
 * The two hosts are the same ActiveNet site. Signup compares and keys a host
 * only through this identity: the canonical host, plus the org path on ActiveNet.
 */

export const ACTIVE_NET_CATALOG_HOST = 'ca.apm.activecommunities.com';
export const ACTIVE_NET_REGISTRATION_HOST = 'anc.ca.apm.activecommunities.com';

/** The host signup and saved sign-ins key on. Catalog `ca.apm` becomes `anc`. */
export function activeNetRegistrationHost(host: string): string {
  return host === ACTIVE_NET_CATALOG_HOST ? ACTIVE_NET_REGISTRATION_HOST : host;
}

/** Lowercase, strip brackets and a trailing dot, then the catalog alias. */
export function signupProviderHost(hostname: string): string {
  return activeNetRegistrationHost(
    hostname
      .replace(/^\[|\]$/g, '')
      .toLowerCase()
      .replace(/\.$/, ''),
  );
}

/**
 * Hosts that name the same saved sign-in. A lookup on either Toronto host
 * finds a row stored on the other, including a row written before the hosts
 * were treated as one site.
 */
export function signupProviderHostAliases(hostname: string): string[] {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!host) return [];
  const canonical = activeNetRegistrationHost(host);
  if (canonical === ACTIVE_NET_REGISTRATION_HOST) {
    return [ACTIVE_NET_REGISTRATION_HOST, ACTIVE_NET_CATALOG_HOST];
  }
  return [canonical];
}

/** The platform host, not a town. `evilactivecommunities.com` is not this host. */
export function isActiveNetHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'activecommunities.com' || host.endsWith('.activecommunities.com');
}

export interface SignupSite {
  /** Canonical host. Catalog `ca.apm` is stored and compared as `anc`. */
  host: string;
  /** ActiveNet org, the first path segment. Null when the URL is not ActiveNet or has no org. */
  org: string | null;
}

function asUrl(raw: string | URL): URL | null {
  if (raw instanceof URL) return raw;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** The town: the first path segment, decoded and lowercased. Empty when the link has none. */
export function activeNetTownPath(url: URL): string | null {
  const raw = url.pathname.split('/').find((part) => part.length > 0);
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw).trim().toLowerCase();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/** Canonical host and, on ActiveNet, the org path. Null when the address is not a URL. */
export function signupSite(raw: string | URL): SignupSite | null {
  const url = asUrl(raw);
  if (!url) return null;
  const host = signupProviderHost(url.hostname);
  if (!host) return null;
  const org = isActiveNetHost(url.hostname) ? activeNetTownPath(url) : null;
  return { host, org };
}

/** Same canonical host. A stored catalog-host row matches the registration host. */
export function sameSignupHost(left: string, right: string): boolean {
  const a = signupProviderHost(left);
  const b = signupProviderHost(right);
  return a.length > 0 && a === b;
}

/**
 * The payee: same canonical host, and on ActiveNet the same org.
 * A missing org, another org, or a lookalike domain is a different site.
 * A trailing-dot hostname is a different host string. Host keys still strip
 * that dot so a stored row matches; the payee check stays fail-closed.
 */
export function sameSignupPayee(left: string | URL, right: string | URL): boolean {
  const leftUrl = asUrl(left);
  const rightUrl = asUrl(right);
  if (!leftUrl || !rightUrl) return false;
  if (leftUrl.hostname.endsWith('.') !== rightUrl.hostname.endsWith('.')) return false;
  const a = signupSite(leftUrl);
  const b = signupSite(rightUrl);
  if (!a || !b || a.host !== b.host) return false;
  if (!isActiveNetHost(leftUrl.hostname) && !isActiveNetHost(rightUrl.hostname)) return true;
  return a.org !== null && b.org !== null && a.org === b.org;
}
