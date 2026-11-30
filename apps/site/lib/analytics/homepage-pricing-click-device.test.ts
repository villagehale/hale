// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomepagePricingClick } from '~/components/homepage-pricing-click';
import { CONSENT_STORAGE_KEY } from '~/lib/site/consent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The tap from the homepage to pricing, with the real posthog-js: it writes nothing to the
 * device and puts no id in an address (the same promise as nothing-on-the-device.test.ts).
 */
vi.hoisted(() => {
  // Read when the provider is first imported.
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';
  process.env.NEXT_PUBLIC_POSTHOG_WEB_ENABLED = 'true';
});
vi.mock('next/navigation', () => ({ usePathname: () => window.location.pathname }));
const page = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('posthog-js', () => ({
  get default() {
    return page.client;
  },
}));

const written: string[] = [];
const addresses: string[] = [];
const captured: { event: string; properties: Record<string, unknown> }[] = [];
const gtag = vi.fn();
const fbq = vi.fn();

// The client keeps the fetch it finds when it is read in.
vi.stubGlobal('fetch', async (url: string | URL) => {
  addresses.push(String(url));
  return Response.json({});
});
vi.stubGlobal('XMLHttpRequest', undefined);
navigator.sendBeacon = (url) => {
  addresses.push(String(url));
  return true;
};
const { PostHog } = await vi.importActual<typeof import('posthog-js')>('posthog-js');
const { PostHogProvider } = await import('./posthog-provider');

const SEND_TO = 'AW-18412881223/Test_label-1';
const onTheDevice = () => ({
  local: { ...localStorage },
  session: { ...sessionStorage },
  cookie: document.cookie,
});

let leave: () => Promise<void>;

beforeEach(() => {
  const { settings } = (window as unknown as { happyDOM: { settings: object } }).happyDOM;
  Object.assign(settings, {
    disableJavaScriptFileLoading: true,
    handleDisabledFileLoadingAsSuccess: true,
  });
  Object.assign((settings as { navigation: object }).navigation, {
    disableMainFrameNavigation: true,
    disableFallbackToSetURL: true,
  });
  localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
  Object.assign(window, { gtag, fbq });
  // The client sends nothing for a browser that says it is driven by a script.
  vi.spyOn(navigator, 'webdriver', 'get').mockReturnValue(false);
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    written.push(`${key}=${value}`);
    write.call(this, key, value);
  });
  vi.spyOn(document, 'cookie', 'set').mockImplementation((value) => {
    written.push(value);
  });
  for (const name of ['pushState', 'replaceState'] as const) {
    vi.spyOn(window.history, name).mockImplementation((state: unknown, _title, url?) => {
      written.push(JSON.stringify(state));
      addresses.push(String(url));
    });
  }
});

afterEach(async () => {
  window.dispatchEvent(new Event('pagehide'));
  await leave();
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('a tap from the homepage to pricing', () => {
  it('writes nothing to the device and puts no id in an address, a link or another company’s call', async () => {
    const client = new PostHog();
    page.client = client;
    client.on('eventCaptured', (event) => captured.push(event));
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    leave = () => act(async () => root.unmount());
    const door = createElement(
      'a',
      { key: 'a', href: '/pricing', 'data-cta-placement': 'hero_prices' },
      'See the prices',
    );
    const tap = createElement(HomepagePricingClick, { key: 'b', sendTo: SEND_TO });
    const main = createElement('main', null, door, tap);
    const before = onTheDevice();
    await act(async () =>
      root.render(createElement(PostHogProvider, { locale: 'en' } as never, main)),
    );
    await act(async () => {
      await vi.waitFor(() => expect(client.__loaded).toBe(true), { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const ids = [client.get_distinct_id(), client.get_session_id()];
    expect(ids).toEqual(Array(2).fill(expect.stringMatching(/^[0-9a-f-]{36}$/)));
    const writtenOnArrival = written.length;
    const link = container.querySelector('a');
    const hrefBefore = link?.href;
    await act(async () => {
      link?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    const taps = captured.filter(({ event }) => event === 'homepage_pricing_click');
    expect(taps).toHaveLength(1);
    expect(taps[0]?.properties).toMatchObject({ locale: 'en', cta_placement: 'hero_prices' });
    expect(JSON.stringify(taps[0]?.properties)).not.toContain('See the prices');
    expect(gtag.mock.calls).toEqual([['event', 'conversion', { send_to: SEND_TO }]]);
    expect(fbq.mock.calls).toEqual([['trackCustom', 'HomepagePricingClick']]);

    expect(written.slice(writtenOnArrival)).toEqual([]);
    expect(onTheDevice()).toEqual(before);
    expect(before).toEqual({
      local: { [CONSENT_STORAGE_KEY]: 'granted' },
      session: {},
      cookie: '',
    });
    expect(link?.href).toBe(hrefBefore);
    // Control: the client did ask the network for something.
    expect(addresses.some((address) => address.includes('/ingest/'))).toBe(true);
    const kept = [...addresses, link?.href, window.location.href, ...written].join('\n');
    for (const id of ids) expect(kept).not.toContain(id);
  }, 30_000);
});
