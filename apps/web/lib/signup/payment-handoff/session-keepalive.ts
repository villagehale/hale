/**
 * Keep the provider login session alive on an open payment handoff.
 *
 * ActiveNet idle time resets on an API response (`sessionRefreshedOn`), not on
 * watching the live view and not on mouse movement. This attaches over CDP,
 * answers only the stay-signed-in dialog's Yes button when that dialog is
 * present, and otherwise issues a same-origin credentialed GET that refreshes
 * the session. It never clicks Pay, never types, and never reads card fields.
 */
import {
  PAGE_WITNESS_DEADLINE_MS,
  type PageWitnessPorts,
  readBrowser,
} from '../browser-use/page-witness';
import { sameProviderSite } from './page-read';

export type SessionKeepAliveResult =
  | 'extended'
  | 'refreshed'
  | 'no_browser'
  | 'no_cdp'
  | 'attach_failed'
  | 'no_page'
  | 'other_host'
  | 'dialog_unanswered'
  | 'timeout'
  | 'failed';

const STAY_SIGNED_IN = '.extend-session-confirm';
const STAY_YES = /^(Yes|Oui|Sí)$/i;

interface KeepAliveButton {
  count(): Promise<number>;
  click(): Promise<void>;
}

interface KeepAliveDialog {
  count(): Promise<number>;
  getByRole(role: 'button', options: { name: RegExp }): KeepAliveButton;
}

export interface KeepAlivePage {
  url(): string;
  locator(selector: string): KeepAliveDialog;
  evaluate<T>(fn: () => Promise<T> | T): Promise<T>;
}

function hostOf(address: string): string | null {
  try {
    const url = new URL(address);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.hostname;
  } catch {
    return null;
  }
}

function countedPages(browser: { contexts(): Array<{ pages(): Array<{ url(): string }> }> }) {
  return browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((page) => {
      try {
        return new URL(page.url()).protocol !== 'about:';
      } catch {
        return true;
      }
    });
}

async function refreshProviderSession(page: KeepAlivePage): Promise<boolean> {
  return page.evaluate(async () => {
    const host = location.hostname.toLowerCase().replace(/\.$/, '');
    const activeNet = host === 'activecommunities.com' || host.endsWith('.activecommunities.com');
    const town = location.pathname.split('/').filter(Boolean)[0] ?? '';
    const headers: Record<string, string> = {};
    const token = (window as unknown as { __csrfToken?: unknown }).__csrfToken;
    if (typeof token === 'string' && token.length > 0) headers['x-csrf-token'] = token;
    const target = activeNet && town ? `/${town}/rest/common/logincheck` : location.href;
    try {
      const response = await fetch(target, {
        method: 'GET',
        credentials: 'include',
        headers,
        redirect: 'manual',
      });
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  });
}

/**
 * One pass on the live checkout page. A missing browser, CDP address, or
 * connection is named. Disconnecting does not stop the browser.
 */
export async function keepPaymentSessionAlive(
  ports: PageWitnessPorts,
  input: { browserId: string | null; providerHost: string },
): Promise<SessionKeepAliveResult> {
  if (!input.browserId) return 'no_browser';
  const work = readBrowser(ports, input.browserId, async (browser) => {
    try {
      const pages = countedPages(browser);
      const page = pages[0] as KeepAlivePage | undefined;
      if (!page) return 'no_page' as const;
      const host = hostOf(page.url());
      if (!host || !sameProviderSite(host, input.providerHost)) return 'other_host' as const;
      const dialog = page.locator(STAY_SIGNED_IN);
      if ((await dialog.count()) > 0) {
        const yes = dialog.getByRole('button', { name: STAY_YES });
        if ((await yes.count()) !== 1) return 'dialog_unanswered' as const;
        await yes.click();
        return 'extended' as const;
      }
      const refreshed = await refreshProviderSession(page);
      return refreshed ? ('refreshed' as const) : ('failed' as const);
    } finally {
      await browser.close().catch(() => undefined);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<SessionKeepAliveResult>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), PAGE_WITNESS_DEADLINE_MS);
  });
  const raced = work
    .then((item): SessionKeepAliveResult => {
      if (item === 'no_cdp' || item === 'attach_failed') return item;
      return item;
    })
    .catch((): SessionKeepAliveResult => 'attach_failed');
  try {
    return await Promise.race([raced, expired]);
  } finally {
    clearTimeout(timer);
  }
}
