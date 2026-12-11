import { SPOT_PORTAL_HOSTS } from '~/lib/channel/spots/url';
import { DEFAULT_TIMEZONE, formatRegistrationOpen } from '~/lib/format/datetime';
import { REGISTRATION_TIME_ZONE } from '~/lib/registration/verify-window';
import { signupProviderHost } from '../consent';
import { ACTIVE_NET_FIXTURES } from '../journey/activenet/fixtures';

/**
 * The clock on a registration notice. A stored `UTC` is the column default,
 * not a place the parent lives, so it is not what a parent is told. The
 * family's zone, else the provider's, else America/Toronto.
 */

function pathSegment(url: string | null): string {
  if (!url) return '';
  try {
    return (new URL(url).pathname.split('/')[1] ?? '').toLowerCase();
  } catch {
    return '';
  }
}

function activeNetSite(registrationUrl: string | null, host: string) {
  const normalized = signupProviderHost(host);
  const segment = pathSegment(registrationUrl);
  return (
    ACTIVE_NET_FIXTURES.find(
      (item) => item.segment === segment && signupProviderHost(item.host) === normalized,
    ) ?? null
  );
}

/** The provider's own zone: a known portal, else the ActiveNet site, else Toronto. */
export function providerNoticeZone(registrationUrl: string | null, host: string): string {
  const portal = SPOT_PORTAL_HOSTS[signupProviderHost(host)];
  if (portal) return portal.timeZone;
  return activeNetSite(registrationUrl, host)?.timeZone ?? REGISTRATION_TIME_ZONE;
}

function zoneOk(zone: string | null | undefined): zone is string {
  if (!zone || zone === 'UTC') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** The zone the notice clock is rendered in. Never UTC. */
export function familyNoticeZone(stored: string | null | undefined, providerZone: string): string {
  if (zoneOk(stored)) return stored;
  if (zoneOk(providerZone)) return providerZone;
  return DEFAULT_TIMEZONE;
}

/** Wall time the notice writer restates. `local` is the parent-facing clock. */
export function noticeOpensAt(
  opensAt: Date,
  storedParentZone: string | null | undefined,
  registrationUrl: string | null,
  host: string,
): { local: string; timeZone: string } {
  const providerZone = providerNoticeZone(registrationUrl, host);
  const timeZone = familyNoticeZone(storedParentZone, providerZone);
  return {
    local: formatRegistrationOpen(opensAt, timeZone, providerZone),
    timeZone,
  };
}

/**
 * The organization an ActiveNet login page names, from the site config. Null
 * when the host is not a known ActiveNet organization: the page then uses the
 * host, and that heading wraps.
 */
export function loginOrgName(registrationUrl: string | null, host: string): string | null {
  return activeNetSite(registrationUrl, host)?.orgName ?? null;
}
