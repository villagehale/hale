import { sameSignupPayee } from '../activenet-host';

/**
 * VIL-877 · a registration stays on the host and the tenant path it was opened on.
 *
 * The prefix is read from the registration URL. A leading all-digit segment is that
 * tenant (`/23453`, `/25216`). With no digit, a platform root (`/Clients`, `/Contacts`,
 * `/SocialSite`, `/MemberRegistration`) is the prefix. Nothing here names a town.
 */

const PLATFORM_ROOTS = new Set(['clients', 'contacts', 'socialsite', 'memberregistration']);

function firstSegment(pathname: string): string | null {
  const segment = pathname.split('/').filter((part) => part.length > 0)[0];
  return segment ?? null;
}

/** The tenant path the registration URL already carries, or null when it has none. */
export function registrationPathPrefix(pathname: string): string | null {
  const segment = firstSegment(pathname);
  if (!segment) return null;
  if (/^\d+$/.test(segment)) return `/${segment}`;
  if (PLATFORM_ROOTS.has(segment.toLowerCase())) return `/${segment}`;
  return null;
}

/**
 * Same https host, and under that prefix when the registration URL has one.
 * A checkout at the host root is not the tenant's checkout.
 */
export function staysOnRegistrationPath(registrationUrl: string, candidate: string): boolean {
  let home: URL;
  let url: URL;
  try {
    home = new URL(registrationUrl);
    url = new URL(candidate);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (!sameSignupPayee(url, home)) return false;
  const prefix = registrationPathPrefix(home.pathname);
  if (prefix === null) return true;
  const path = url.pathname.toLowerCase();
  const root = prefix.toLowerCase();
  return path === root || path.startsWith(`${root}/`);
}
