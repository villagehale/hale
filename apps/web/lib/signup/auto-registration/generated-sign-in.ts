import { ownRegistrableDomain } from '../../official-host';
import { sameSignupHost, signupProviderHostAliases } from '../activenet-host';
import type { BrowserUseSecretBinding } from '../browser-use/client';
import {
  PAGE_WITNESS_DEADLINE_MS,
  type PageWitnessPorts,
  activeNetTownPath,
  isActiveNetHost,
  isPristineBlank,
  readBrowser,
} from '../browser-use/page-witness';
import {
  PROVIDER_PASSWORD_ALIAS,
  PROVIDER_TOTP_ALIAS,
  PROVIDER_USERNAME_ALIAS,
} from '../credentials/bindings';
import {
  explicitUrlPort,
  isActiveNetExactLinkHost,
  isActiveNetProviderHost,
} from './activation-link';

/**
 * After ActiveNet activation the site shows a sign-in page. Hale's password rule
 * must not stop a run whose password Hale just generated and stored for that
 * account. This signs in with that credential only, then the caller stops at
 * payment. A parent's own password, an unknown password, and any other site
 * stay out. The password is never logged.
 */
export type GeneratedSignInDecision =
  | { signIn: true; hosts: string[] }
  | { signIn: false; reason: 'no_credential' | 'other_origin' };

export function storedGeneratedAccount(input: {
  generatedAccount?: boolean;
  username?: string | null;
  password?: string | null;
}): boolean {
  return (
    input.generatedAccount === true &&
    typeof input.username === 'string' &&
    input.username.length > 0 &&
    typeof input.password === 'string' &&
    input.password.length > 0
  );
}

/** True when this page is the account-creation site, and not another ActiveNet town. */
export function decideGeneratedSignIn(input: {
  accountPageUrl: string;
  signInPageUrl: string | null;
  storedGeneratedAccount: boolean;
}): GeneratedSignInDecision {
  if (!input.storedGeneratedAccount) return { signIn: false, reason: 'no_credential' };
  const account = httpsPage(input.accountPageUrl);
  const signIn = input.signInPageUrl ? httpsPage(input.signInPageUrl) : null;
  if (!account || !signIn || !sameAccount(account, signIn)) {
    return { signIn: false, reason: 'other_origin' };
  }
  const hosts = [
    ...new Set(
      [account.hostname, signIn.hostname].flatMap((host) => signupProviderHostAliases(host)),
    ),
  ];
  if (hosts.length === 0) return { signIn: false, reason: 'other_origin' };
  return { signIn: true, hosts };
}

/**
 * Username and password only, and only on the hosts the decision named.
 * Callers must not log the result.
 */
export function generatedSignInBindings(input: {
  username: string;
  password: string;
  hosts: readonly string[];
}): BrowserUseSecretBinding[] {
  const allowedDomains = [...new Set(input.hosts)];
  return [
    {
      alias: PROVIDER_USERNAME_ALIAS,
      source: { type: 'inline', value: input.username },
      allowedDomains,
    },
    {
      alias: PROVIDER_PASSWORD_ALIAS,
      source: { type: 'inline', value: input.password },
      allowedDomains,
    },
  ];
}

/**
 * The activation follow-up must not carry the password. The origin is checked
 * before any sign-in binding is sent.
 */
export function activationFollowBindings(
  bindings: BrowserUseSecretBinding[] | undefined,
): BrowserUseSecretBinding[] | undefined {
  if (!bindings) return undefined;
  const kept = bindings.filter(
    (binding) => binding.alias !== PROVIDER_PASSWORD_ALIAS && binding.alias !== PROVIDER_TOTP_ALIAS,
  );
  return kept.length > 0 ? kept : undefined;
}

/**
 * The open https tab, or null. More than one tab, a non-https page, or a page
 * that cannot be read fails closed. The address is not logged.
 */
export async function readOpenHttpsPage(
  ports: PageWitnessPorts,
  browserId: string,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = readBrowser(ports, browserId, async (browser) => {
    try {
      const addresses = browser
        .contexts()
        .flatMap((context) => context.pages())
        .map((page) => page.url());
      return oneHttpsAddress(addresses);
    } finally {
      await browser.close().catch(() => undefined);
    }
  });
  try {
    return await Promise.race([
      read.then((value) => (value === 'no_cdp' || value === 'attach_failed' ? null : value)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PAGE_WITNESS_DEADLINE_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function oneHttpsAddress(addresses: readonly string[]): string | null {
  const counted: string[] = [];
  for (const address of addresses) {
    if (isPristineBlank(address)) continue;
    counted.push(address);
  }
  const [only, ...rest] = counted;
  if (!only || rest.length > 0) return null;
  const url = httpsPage(only);
  return url ? url.href : null;
}

function httpsPage(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port !== '' || explicitUrlPort(raw)) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.length === 0) return null;
  url.hostname = host;
  return url;
}

/**
 * The registration host, or the exact ActiveNet activation host for that town.
 * anprod.active.com and anprodca.active.com are where the mail link signs in.
 * Another town on either host is another site. An explicit port is already refused.
 */
function sameAccount(account: URL, signIn: URL): boolean {
  if (sameSite(account, signIn)) return true;
  if (!isActiveNetProviderHost(account.hostname)) return false;
  if (!isActiveNetExactLinkHost(signIn.hostname)) return false;
  const wanted = activeNetTownPath(account);
  const seen = activeNetTownPath(signIn);
  return !(wanted && seen && wanted !== seen);
}

function sameSite(account: URL, signIn: URL): boolean {
  const sameOrigin = account.origin === signIn.origin;
  const sameHost = sameSignupHost(account.hostname, signIn.hostname);
  const accountDomain = ownRegistrableDomain(account.hostname);
  const signInDomain = ownRegistrableDomain(signIn.hostname);
  const sameDomain =
    accountDomain !== null && signInDomain !== null && accountDomain === signInDomain;
  if (!sameOrigin && !sameHost && !sameDomain) return false;
  return !differentActiveNetTown(account, signIn);
}

/**
 * Two towns on one ActiveNet host are different sites. A sign-in under another
 * town is another site. A host-root login has no town path and stays on this site.
 */
function differentActiveNetTown(account: URL, signIn: URL): boolean {
  const wanted = townOf(account);
  const seen = townOf(signIn);
  return wanted !== null && seen !== null && wanted !== seen;
}

function townOf(url: URL): string | null {
  if (!isActiveNetHost(url.hostname)) return null;
  const parts = url.pathname.split('/').filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  return activeNetTownPath(url);
}
