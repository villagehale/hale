// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONSENT_STORAGE_KEY } from '~/lib/site/consent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * VIL-811, with the real posthog-js. The privacy page says PostHog writes nothing to a
 * visitor's device on this site, and an address is written to the browser's history. So a
 * visit that ends at the checkout leaves nothing behind, and no id is in any address.
 */
vi.mock('next/navigation', () => ({ usePathname: () => window.location.pathname }));

// The real client. Each page load has a new one, as in a browser.
const page = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('posthog-js', () => ({
  get default() {
    return page.client;
  },
}));

interface Sent {
  url: string;
  body: string;
}

let written: string[] = [];
let addresses: string[] = [];
let sent: Sent[] = [];
let leave: () => Promise<void>;

// The client keeps the fetch it finds when it is read in.
vi.stubGlobal('fetch', async (url: string | URL) => {
  addresses.push(String(url));
  return Response.json({});
});
vi.stubGlobal('XMLHttpRequest', undefined);
const { PostHog } = await vi.importActual<typeof import('posthog-js')>('posthog-js');

/** What is on the device: both storages and the cookies. */
const onTheDevice = () => ({
  local: { ...localStorage },
  session: { ...sessionStorage },
  cookie: document.cookie,
});

async function open(path: string): Promise<HTMLElement> {
  vi.resetModules();
  page.client = new PostHog();
  window.history.replaceState(null, '', path);
  const { PostHogProvider } = await import('./posthog-provider');
  const { FoundingCheckoutLink } = await import('~/components/promo/founding-checkout-link');
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  leave = () => act(async () => root.unmount());
  const button = createElement(
    FoundingCheckoutLink as never,
    { placement: 'pricing_max', plan: 'max', currency: 'CAD', phase: 'holiday' } as never,
    'Get Max',
  );
  const pricing = createElement('a', { href: '/pricing' }, 'See pricing');
  const main = createElement('main', null, pricing, button);
  await act(async () =>
    root.render(createElement(PostHogProvider, { locale: 'en' } as never, main)),
  );
  return container;
}

/** The page's client once it has started, with the ids it gave this visit. */
async function idsOfPage(): Promise<{ distinct: string; session: string }> {
  const client = page.client as InstanceType<typeof PostHog>;
  await act(async () => {
    await vi.waitFor(() => expect(client.__loaded).toBe(true), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return { distinct: client.get_distinct_id(), session: client.get_session_id() };
}

async function tap(container: HTMLElement): Promise<void> {
  window.addEventListener('click', (event) => event.preventDefault(), { once: true });
  await act(async () => {
    container
      .querySelector('[data-cta="promo_cta_click"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  written = [];
  addresses = [];
  sent = [];
  // The client's own extra scripts, which a test must not fetch.
  Object.assign((window as unknown as { happyDOM: { settings: object } }).happyDOM.settings, {
    disableJavaScriptFileLoading: true,
    handleDisabledFileLoadingAsSuccess: true,
  });
  localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test_key');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_WEB_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_REPLAY_ENABLED', '');
  vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', 'true');
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    written.push(`${key}=${value}`);
    write.call(this, key, value);
  });
  vi.spyOn(document, 'cookie', 'set').mockImplementation((value) => {
    written.push(value);
  });
  for (const name of ['pushState', 'replaceState'] as const) {
    const change = window.history[name].bind(window.history);
    vi.spyOn(window.history, name).mockImplementation((state: unknown, title, url?) => {
      written.push(JSON.stringify(state));
      addresses.push(String(url));
      change(state, title, url);
    });
  }
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement,
  ) {
    addresses.push(this.action);
    const fields = new FormData(this) as unknown as Iterable<[string, string]>;
    sent.push({ url: this.action, body: new URLSearchParams([...fields]).toString() });
  });
});

afterEach(async () => {
  window.dispatchEvent(new Event('pagehide'));
  await leave();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('a visit from the landing page to Get Max', () => {
  it('leaves nothing on the device and no id in any address, before or after the tap', async () => {
    const before = onTheDevice();
    const links: string[] = [];
    const collect = (container: HTMLElement) =>
      links.push(...[...container.querySelectorAll('a')].map((anchor) => anchor.href));

    const home = await open('/');
    const first = await idsOfPage();
    collect(home);
    await leave();

    const pricing = await open('/pricing');
    const ids = await idsOfPage();
    collect(pricing);
    await tap(pricing);
    collect(pricing);

    // Control: the client ran on both pages, and the tap sent the ids of the second one in
    // the one place the browser does not keep.
    const all = [...Object.values(first), ...Object.values(ids)];
    expect(all).toEqual(Array(4).fill(expect.stringMatching(/^[0-9a-f-]{36}$/)));
    expect(sent.map(({ body }) => Object.fromEntries(new URLSearchParams(body)))).toEqual([
      {
        ph_distinct_id: ids.distinct,
        ph_session_id: ids.session,
        tap: expect.stringMatching(/^\d{13}[0-9a-f]{32}$/),
      },
    ]);

    expect(links).toHaveLength(6);
    expect(addresses.some((address) => address.includes('/ingest/'))).toBe(true);
    expect(addresses.some((address) => address.includes('/api/checkout'))).toBe(true);
    const kept = [...links, ...addresses, window.location.href, ...written].join('\n');
    for (const id of all) expect(kept).not.toContain(id);
    expect(kept).not.toMatch(/ph_distinct_id|ph_session_id|checkout_ref/);
    expect(onTheDevice()).toEqual(before);
    expect(before).toEqual({
      local: { [CONSENT_STORAGE_KEY]: 'granted' },
      session: {},
      cookie: '',
    });
  }, 30_000);

  it('sends no id, and starts no client, once measurement is turned off', async () => {
    localStorage.setItem(CONSENT_STORAGE_KEY, 'denied');
    const before = onTheDevice();
    await tap(await open('/pricing'));
    expect(sent.map(({ body }) => [...new URLSearchParams(body).keys()])).toEqual([['tap']]);
    expect((page.client as InstanceType<typeof PostHog>).__loaded).toBe(false);
    expect(onTheDevice()).toEqual(before);
  }, 30_000);
});
