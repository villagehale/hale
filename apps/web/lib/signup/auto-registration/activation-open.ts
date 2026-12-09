import { loadPlaywrightCore } from '../browser-use/seed';
import {
  type ActivationLinkFailure,
  type ActivationLinkRead,
  canonicalActivationLink,
  takeActivationLink,
} from './activation-link';

/**
 * Opens one already-allowed activation link in the run's browser.
 * hard rule #1: the URL and the CDP address are not logged.
 */
export type ActivationOpen = 'opened' | 'refused' | 'no_cdp' | 'attach_failed';

interface OpenPage {
  goto(url: string): Promise<unknown>;
}

interface OpenContext {
  pages(): OpenPage[];
  newPage(): Promise<OpenPage>;
}

interface OpenBrowser {
  contexts(): OpenContext[];
  close(): Promise<void>;
}

export async function openActivationLinkInBrowser(input: {
  url: string;
  providerHost: string;
  getCdpUrl: () => Promise<string | null>;
  connect?: (cdpUrl: string) => Promise<OpenBrowser>;
}): Promise<ActivationOpen> {
  if (!canonicalActivationLink(input.url, input.providerHost)) return 'refused';
  let cdpUrl: string | null;
  try {
    cdpUrl = await input.getCdpUrl();
  } catch {
    return 'no_cdp';
  }
  if (!cdpUrl) return 'no_cdp';
  let browser: OpenBrowser;
  try {
    browser = input.connect
      ? await input.connect(cdpUrl)
      : ((await (await loadPlaywrightCore()).connectOverCDP(cdpUrl)) as unknown as OpenBrowser);
  } catch {
    return 'attach_failed';
  }
  try {
    const context = browser.contexts()[0];
    if (!context) return 'attach_failed';
    const pages = context.pages();
    const page = pages[pages.length - 1] ?? (await context.newPage());
    await page.goto(input.url);
    return 'opened';
  } catch {
    return 'attach_failed';
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * Reads one allowed link and opens it in the run's browser. A miss, a refused
 * host, or a browser that cannot be attached fails closed. The URL is not logged.
 */
export async function openResolvedActivationLink(input: {
  read?: () => Promise<ActivationLinkRead>;
  providerHost: string;
  browserId: string | null;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  open?: (args: {
    url: string;
    providerHost: string;
    browserId: string;
  }) => Promise<ActivationOpen>;
  getCdpUrl?: (browserId: string) => Promise<string | null>;
}): Promise<
  { ok: true; url: string } | { ok: false; detail: ActivationLinkFailure; atMs?: number }
> {
  const taken = await takeActivationLink({
    ...(input.read ? { read: input.read } : {}),
    providerHost: input.providerHost,
    sleep: input.sleep,
    now: input.now,
  });
  if (!taken.ok) return taken;
  if (!input.browserId) return { ok: false, detail: 'activation_link_unopened' };
  const browserId = input.browserId;
  const opened = input.open
    ? await input.open({ url: taken.url, providerHost: input.providerHost, browserId })
    : await openActivationLinkInBrowser({
        url: taken.url,
        providerHost: input.providerHost,
        getCdpUrl: async () => (await input.getCdpUrl?.(browserId)) ?? null,
      });
  if (opened === 'opened') return { ok: true, url: taken.url };
  if (opened === 'refused') return { ok: false, detail: 'activation_link_refused' };
  return { ok: false, detail: 'activation_link_unopened' };
}
