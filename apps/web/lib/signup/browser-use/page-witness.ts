import type { Browser } from 'playwright-core';
import { staysOnRegistrationPath } from '../platform/path-scope';
import { signupPathScopeEnabled } from './flag';
import { loadPlaywrightCore } from './seed';

/**
 * VIL-825 · which site a run's browser is really on, read by code before Hale's checkout review
 * and again before the card, so a page's words or a redirect cannot change who is paid. The
 * payee is the exact host of the stored registration link. Only the tabs' addresses are read,
 * never a page, and only a code leaves this file: no address and no CDP URL.
 */
export type PageWitness =
  /** The one http(s) tab is https on the registration link's own host: the only pass. */
  | 'payee_host'
  /** The run's answer gave a checkout address that is not https on that host. */
  | 'reported_elsewhere'
  | 'no_browser'
  | 'no_cdp'
  | 'attach_failed'
  /** No http(s) tab is open. */
  | 'no_page'
  /** More than one http(s) tab is open. */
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

function webAddress(address: string): URL | null {
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function payeeSeen(url: URL, registrationUrl: string): 'payee_host' | 'not_https' | 'other_host' {
  if (url.protocol !== 'https:') return 'not_https';
  if (url.hostname !== new URL(registrationUrl).hostname) return 'other_host';
  if (signupPathScopeEnabled() && !staysOnRegistrationPath(registrationUrl, url.href)) {
    return 'other_host';
  }
  return 'payee_host';
}

/**
 * Attaches to the run's browser and reads its tabs, within {@link PAGE_WITNESS_DEADLINE_MS}.
 * Anything but one https tab on the payee's host is no pass, and so is a browser, CDP address
 * or connection that is missing or hangs. Disconnecting does not stop the browser.
 */
export async function witnessPage(
  ports: PageWitnessPorts,
  input: { browserId: string | null; registrationUrl: string; reported: string | null },
): Promise<PageWitness> {
  if (input.reported !== null) {
    const reported = webAddress(input.reported);
    if (!reported || payeeSeen(reported, input.registrationUrl) !== 'payee_host') {
      return 'reported_elsewhere';
    }
  }
  if (input.browserId === null) return 'no_browser';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<PageWitness>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), PAGE_WITNESS_DEADLINE_MS);
  });
  const seen = attachAndRead(ports, { ...input, browserId: input.browserId }).catch(
    (): PageWitness => 'attach_failed',
  );
  try {
    return await Promise.race([seen, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function attachAndRead(
  ports: PageWitnessPorts,
  input: { browserId: string; registrationUrl: string },
): Promise<PageWitness> {
  let cdpUrl: string | null;
  try {
    cdpUrl = await ports.getCdpUrl(input.browserId);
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
  // Reading the tabs never waits, so a connection is let go here even when it came late.
  try {
    const tabs = browser
      .contexts()
      .flatMap((context) => context.pages())
      .map((page) => webAddress(page.url()))
      .filter((url): url is URL => url !== null);
    const [only, ...others] = tabs;
    if (!only) return 'no_page';
    if (others.length > 0) return 'many_pages';
    return payeeSeen(only, input.registrationUrl);
  } finally {
    await browser.close().catch(() => undefined);
  }
}
