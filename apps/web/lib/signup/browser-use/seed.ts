import { parse } from 'tldts';
import { sameSignupHost, signupProviderHost } from '../activenet-host';
import type { ProviderStorageState } from './vault';

/**
 * Loads a captured provider session into a Browser Use browser over CDP, so the
 * profile it belongs to starts the signup run already logged in. Cookies and
 * local storage only. Nothing here types into a page or reads one.
 */
export interface ProviderSessionSeeder {
  seed(cdpUrl: string, state: ProviderStorageState): Promise<void>;
}

interface CdpPage {
  goto(url: string): Promise<unknown>;
  evaluate<A>(fn: (arg: A) => void, arg: A): Promise<void>;
  close(): Promise<void>;
}

interface CdpContext {
  addCookies(cookies: ProviderStorageState['cookies']): Promise<void>;
  newPage(): Promise<CdpPage>;
}

interface CdpBrowser {
  contexts(): CdpContext[];
  close(): Promise<void>;
}

export interface CdpConnector {
  connectOverCDP(endpoint: string): Promise<CdpBrowser>;
}

export function cdpSessionSeeder(connector: CdpConnector): ProviderSessionSeeder {
  return {
    async seed(cdpUrl, state) {
      const browser = await connector.connectOverCDP(cdpUrl);
      try {
        const context = browser.contexts()[0];
        if (!context) throw new Error('browser use browser has no default context');
        if (state.cookies.length > 0) await context.addCookies(state.cookies);
        for (const origin of state.origins) {
          if (origin.localStorage.length === 0) continue;
          const page = await context.newPage();
          try {
            await page.goto(origin.origin);
            await page.evaluate((entries: { name: string; value: string }[]) => {
              for (const entry of entries) window.localStorage.setItem(entry.name, entry.value);
            }, origin.localStorage);
          } finally {
            await page.close();
          }
        }
      } finally {
        await browser.close();
      }
    },
  };
}

/**
 * Whether a browser would send `cookie` to `host` now (RFC 6265 domain match). Only a domain
 * that starts with a dot covers subdomains, and none is wider than one registrable domain.
 */
function sentTo(
  host: string,
  site: string | null,
  cookie: ProviderStorageState['cookies'][number],
  now: Date,
): boolean {
  // Playwright writes -1 for a cookie that ends with its browser.
  if (cookie.expires > 0 && cookie.expires * 1000 <= now.getTime()) return false;
  const domain = cookie.domain.toLowerCase();
  const bare = domain.startsWith('.') ? domain.slice(1) : domain;
  if (domain === host || domain === `.${host}` || sameSignupHost(bare, host)) return true;
  return (
    domain.startsWith('.') && host.endsWith(domain) && site !== null && domain.endsWith(`.${site}`)
  );
}

/**
 * VIL-825 · the part of a capture that signs a parent in to this portal and to no other site:
 * the cookies a browser would send to its exact host, narrowed to that host, and the local
 * storage of its exact origin. Two cookies that become one keep the nearer host's value, so a
 * parent domain, which another tenant can write, never replaces the portal's own.
 */
export function portalSessionOnly(
  state: ProviderStorageState,
  registrationUrl: string,
  now: Date,
): ProviderStorageState {
  const portal = new URL(registrationUrl);
  const host = signupProviderHost(portal.hostname);
  const site = parse(host, { allowPrivateDomains: true }).domain;
  const reach = (domain: string) =>
    domain.startsWith('.') ? domain.length : Number.POSITIVE_INFINITY;
  const nearest = new Map<string, { reach: number; cookie: (typeof state.cookies)[number] }>();
  for (const cookie of state.cookies) {
    if (!sentTo(host, site, cookie, now)) continue;
    const key = JSON.stringify([cookie.name, cookie.path]);
    const kept = nearest.get(key);
    if (kept && kept.reach > reach(cookie.domain)) continue;
    nearest.set(key, { reach: reach(cookie.domain), cookie: { ...cookie, domain: host } });
  }
  return {
    cookies: [...nearest.values()].map((entry) => entry.cookie),
    origins: state.origins
      .filter((entry) => {
        try {
          const origin = new URL(entry.origin);
          return (
            origin.protocol === portal.protocol &&
            origin.port === portal.port &&
            sameSignupHost(origin.hostname, portal.hostname)
          );
        } catch {
          return false;
        }
      })
      .map((entry) => ({ ...entry, origin: `${portal.protocol}//${host}` })),
  };
}

export function holdsNothing(state: ProviderStorageState): boolean {
  return (
    state.cookies.length === 0 && state.origins.every((origin) => origin.localStorage.length === 0)
  );
}

export type CdpConnectorLoader = () => Promise<CdpConnector>;

/**
 * `playwright-core` is a runtime dependency because attaching over CDP needs no
 * browser binary, so it runs inside a Vercel function. apps/web is ESM, so a
 * bare `require` is undefined there; this loads it with a dynamic `import()`,
 * which Next's file tracing follows for a server-external package.
 */
export const loadPlaywrightCore: CdpConnectorLoader = async () => {
  const mod = (await import('playwright-core')) as {
    chromium?: CdpConnector;
    default?: { chromium?: CdpConnector };
  };
  const chromium = mod.chromium ?? mod.default?.chromium;
  if (!chromium) throw new Error('playwright-core has no chromium export');
  return chromium;
};

/**
 * Loads the CDP client on first use. A load failure surfaces from `seed`, which
 * the engine reports as `seed_failed` for that run instead of every new profile
 * silently becoming `seed_unavailable`.
 */
export function playwrightSessionSeeder(
  load: CdpConnectorLoader = loadPlaywrightCore,
): ProviderSessionSeeder {
  let connector: Promise<CdpConnector> | null = null;
  return {
    async seed(cdpUrl, state) {
      connector ??= load().catch((error: unknown) => {
        connector = null;
        throw error;
      });
      await cdpSessionSeeder(await connector).seed(cdpUrl, state);
    },
  };
}
