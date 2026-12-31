import { sameSignupHost, signupProviderHost, signupProviderHostAliases } from '../activenet-host';
import {
  activationSenderTrusted,
  extractActivationLink,
  isActiveNetProviderHost,
  normalizeHost,
} from './activation-link';

/** Gmail read scope already granted by the Gmail connector. No new scope. */
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

export function gmailReadAllowed(scopes: readonly string[]): boolean {
  return scopes.includes(GMAIL_READONLY_SCOPE);
}

/** Email when the site offers it, including when SMS is also offered. */
export function chooseVerifyChannel(offered: { email: boolean; sms: boolean }):
  | 'email'
  | 'sms'
  | null {
  if (offered.email) return 'email';
  if (offered.sms) return 'sms';
  return null;
}

export function providerMailDomain(providerHost: string): string {
  return signupProviderHost(normalizeHost(providerHost));
}

/**
 * One recent message from the provider's domain. `maxResults` is 1.
 * Nothing here sends mail.
 */
export function verificationSearch(input: { providerHost: string; since: Date }): {
  q: string;
  maxResults: 1;
} {
  const domain = providerMailDomain(input.providerHost);
  const unix = Math.floor(input.since.getTime() / 1000);
  return { q: `from:${domain} after:${unix}`, maxResults: 1 };
}

export type VerificationHit = { kind: 'code'; value: string } | { kind: 'link'; value: string };

function hostMatches(hostname: string, domain: string): boolean {
  if (sameSignupHost(hostname, domain)) return true;
  const host = signupProviderHost(hostname);
  const root = signupProviderHost(domain);
  return host === root || host.endsWith(`.${root}`);
}

/**
 * Vendor mail for an ActiveNet city, searched in the whole mailbox. The typed-code
 * search stays {@link verificationSearch}. Nothing here sends mail.
 */
export function activationMailSearch(input: {
  providerHost: string;
  since: Date;
  accountEmail?: string | null;
}): { q: string; maxResults: number } | null {
  const city = providerMailDomain(input.providerHost);
  if (!city || !isActiveNetProviderHost(city)) return null;
  const from = ['active.com', 'activenetwork.com', 'activecommunities.com', city]
    .map((domain) => `from:${domain}`)
    .join(' OR ');
  const unix = Math.floor(input.since.getTime() / 1000);
  const account = input.accountEmail?.trim().toLowerCase().replaceAll('"', '') ?? '';
  const to = account.length > 0 ? ` to:"${account}"` : '';
  return { q: `in:anywhere (${from}) after:${unix}${to}`, maxResults: 5 };
}

/**
 * A code or a link from that provider's message. A message from anywhere else
 * is ignored. The body is not returned.
 */
export function readVerification(
  message: { from: string; body: string },
  providerHost: string,
): VerificationHit | null {
  const domain = providerMailDomain(providerHost);
  if (!domain) return null;
  if (isActiveNetProviderHost(domain)) return readActiveNetVerification(message, domain);
  return readHostVerification(message, domain);
}

/** The typed-code path. A link is returned only when it is already on this host. */
function readHostVerification(
  message: { from: string; body: string },
  domain: string,
): VerificationHit | null {
  const from = message.from.toLowerCase();
  if (!signupProviderHostAliases(domain).some((alias) => from.includes(alias))) return null;
  const link = message.body.match(/https:\/\/[^\s<>"']+/i);
  if (link) {
    try {
      const url = new URL(link[0]);
      if (url.protocol === 'https:' && hostMatches(url.hostname, domain)) {
        return { kind: 'link', value: url.toString() };
      }
    } catch {
      // not a url
    }
  }
  const code = message.body.match(/\b(\d{4,8})\b/);
  if (code?.[1]) return { kind: 'code', value: code[1] };
  return null;
}

/**
 * ActiveNet mail from the city host keeps the typed-code path. Mail from the
 * vendor is an activation link or nothing: a staff-approval note has no link
 * to open, and its digits are not a code.
 */
function readActiveNetVerification(
  message: { from: string; body: string },
  domain: string,
): VerificationHit | null {
  const fromCity = signupProviderHostAliases(domain).some((alias) =>
    message.from.toLowerCase().includes(alias),
  );
  const fromVendor = activationSenderTrusted(message.from, domain);
  if (!fromCity && !fromVendor) return null;
  if (fromCity) {
    const hostHit = readHostVerification(message, domain);
    if (hostHit) return hostHit;
  }
  const link = extractActivationLink(message.body, domain);
  return link ? { kind: 'link', value: link } : null;
}
