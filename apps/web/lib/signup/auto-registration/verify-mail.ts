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
  return providerHost
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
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
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === domain || host.endsWith(`.${domain}`);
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
  if (!domain || !message.from.toLowerCase().includes(domain)) return null;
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
