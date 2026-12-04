import type { Browser } from 'playwright-core';
import { staysOnRegistrationPath } from '../platform/path-scope';
import { signupPathScopeEnabled } from './flag';
import { loadPlaywrightCore } from './seed';

/**
 * VIL-825 · which site a run's browser is really on, read by code before Hale's checkout review
 * and again before the card, so a page's words or a redirect cannot change who is paid. The
 * payee is the registration link's own host. On ActiveNet (`activecommunities.com`) the town is
 * the first path segment of that link, so another town on the same host is not the payee.
 * When `SIGNUP_PATH_SCOPE_ENABLED` is exactly true, a tab also has to stay under the
 * registration link's tenant path. Every tab counts except a pristine `about:blank`. Only a
 * code leaves this file: no address and no CDP URL.
 */
export type PageWitness =
  /** The one counted tab is https on the registration link's own payee: the only pass. */
  | 'payee_host'
  /** The run's answer gave a checkout address that is not https on that payee. */
  | 'reported_elsewhere'
  | 'no_browser'
  | 'no_cdp'
  | 'attach_failed'
  /** No counted tab is open. */
  | 'no_page'
  /** More than one counted tab is open. */
  | 'many_pages'
  | 'not_https'
  | 'other_host'
  | 'timeout';

/** At most twice a run: with the sweep budget and the review's window, inside the route's 800 s. */
export const PAGE_WITNESS_DEADLINE_MS = 10_000;

type Attached = Pick<Browser, 'contexts' | 'close'>;

export interface PageWitnessPorts {
  /** The browser's CDP address. A credential: never logged, never stored. */
  getCdpUrl: (browserId: string) => Promise<string | null>;
  /** Undefined connects with playwright-core. */
  connect?: (cdpUrl: string) => Promise<Attached>;
}

/** `about:blank` with nothing in the query or the hash. Any other address counts. */
export function isPristineBlank(address: string): boolean {
  try {
    const url = new URL(address);
    return (
      url.protocol === 'about:' && url.pathname === 'blank' && url.search === '' && url.hash === ''
    );
  } catch {
    return false;
  }
}

function webAddress(address: string): URL | null {
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** The platform host, not a town. `evilactivecommunities.com` is not this host. */
export function isActiveNetHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'activecommunities.com' || host.endsWith('.activecommunities.com');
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

function samePayee(open: URL, registrationUrl: string): boolean {
  let registration: URL;
  try {
    registration = new URL(registrationUrl);
  } catch {
    return false;
  }
  if (open.hostname !== registration.hostname) return false;
  if (isActiveNetHost(open.hostname)) {
    const wanted = activeNetTownPath(registration);
    const seen = activeNetTownPath(open);
    if (wanted === null || seen === null || wanted !== seen) return false;
  }
  return !signupPathScopeEnabled() || staysOnRegistrationPath(registrationUrl, open.href);
}

/**
 * What these tab addresses are. A pristine blank is ignored. Every other address counts,
 * including `data:` and `blob:`.
 */
export function classifyAddresses(
  addresses: readonly string[],
  registrationUrl: string,
): PageWitness {
  const counted: Array<URL | 'not_https'> = [];
  for (const address of addresses) {
    if (isPristineBlank(address)) continue;
    counted.push(webAddress(address) ?? 'not_https');
  }
  const [only, ...others] = counted;
  if (!only) return 'no_page';
  if (others.length > 0) return 'many_pages';
  if (only === 'not_https' || only.protocol !== 'https:') return 'not_https';
  return samePayee(only, registrationUrl) ? 'payee_host' : 'other_host';
}

/** A checkout address the run reported that is not https on the payee. */
export function reportedElsewhere(reported: string | null, registrationUrl: string): boolean {
  if (reported === null) return false;
  const url = webAddress(reported);
  return !url || !samePayee(url, registrationUrl) || url.protocol !== 'https:';
}

/**
 * Attaches, reads, and lets the connection go even when the read throws. `no_cdp` and
 * `attach_failed` are this function's. The callback closes the browser.
 */
export async function readBrowser<T>(
  ports: PageWitnessPorts,
  browserId: string,
  read: (browser: Attached) => Promise<T>,
): Promise<T | 'no_cdp' | 'attach_failed'> {
  let cdpUrl: string | null;
  try {
    cdpUrl = await ports.getCdpUrl(browserId);
  } catch {
    return 'no_cdp';
  }
  if (!cdpUrl) return 'no_cdp';
  let browser: Attached;
  try {
    browser = ports.connect
      ? await ports.connect(cdpUrl)
      : ((await (await loadPlaywrightCore()).connectOverCDP(cdpUrl)) as unknown as Attached);
  } catch {
    return 'attach_failed';
  }
  return read(browser);
}

/**
 * Attaches to the run's browser and reads its tabs, within {@link PAGE_WITNESS_DEADLINE_MS}.
 * Anything but one https tab on the payee is no pass, and so is a browser, CDP address or
 * connection that is missing or hangs. Disconnecting does not stop the browser.
 */
export async function witnessPage(
  ports: PageWitnessPorts,
  input: { browserId: string | null; registrationUrl: string; reported: string | null },
): Promise<PageWitness> {
  if (reportedElsewhere(input.reported, input.registrationUrl)) return 'reported_elsewhere';
  if (input.browserId === null) return 'no_browser';
  return raceWitness(attachAndRead(ports, { ...input, browserId: input.browserId }));
}

async function attachAndRead(
  ports: PageWitnessPorts,
  input: { browserId: string; registrationUrl: string },
): Promise<PageWitness> {
  const seen = await readBrowser(ports, input.browserId, async (browser) => {
    try {
      const addresses = browser
        .contexts()
        .flatMap((context) => context.pages())
        .map((page) => page.url());
      return classifyAddresses(addresses, input.registrationUrl);
    } finally {
      await browser.close().catch(() => undefined);
    }
  });
  return seen;
}

/** The read, or `timeout` when it has not answered. A late connection is still closed by the read. */
export async function raceWitness(seen: Promise<PageWitness>): Promise<PageWitness> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<PageWitness>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), PAGE_WITNESS_DEADLINE_MS);
  });
  try {
    return await Promise.race([seen.catch((): PageWitness => 'attach_failed'), expired]);
  } finally {
    clearTimeout(timer);
  }
}
