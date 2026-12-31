/**
 * Toronto's public catalog is `ca.apm.activecommunities.com`. The registration
 * site, REST API, and saved sign-ins live on `anc.ca.apm.activecommunities.com`.
 * The two hosts are the same ActiveNet site.
 */

export const ACTIVE_NET_CATALOG_HOST = 'ca.apm.activecommunities.com';
export const ACTIVE_NET_REGISTRATION_HOST = 'anc.ca.apm.activecommunities.com';

/** The host signup and saved sign-ins key on. Catalog `ca.apm` becomes `anc`. */
export function activeNetRegistrationHost(host: string): string {
  return host === ACTIVE_NET_CATALOG_HOST ? ACTIVE_NET_REGISTRATION_HOST : host;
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
