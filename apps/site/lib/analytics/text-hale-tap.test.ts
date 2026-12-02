// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChooserLink } from '~/components/chooser-link';
import { TEXT_HALE_COPY_CONFIRM_MS, androidSmsIntentHref } from '~/lib/in-app-text';
import { CONSENT_STORAGE_KEY } from '~/lib/site/consent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * VIL-904. A Text Hale tap inside Instagram sends one cta_text_click through the
 * real posthog-js client, so the event carries that browser's distinct id and
 * session. ?s=internal is the VIL-903 internal tag. The number is never a property.
 */
vi.hoisted(() => {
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

const captured: { event: string; properties: Record<string, unknown> }[] = [];
vi.stubGlobal('fetch', async () => Response.json({}));
vi.stubGlobal('XMLHttpRequest', undefined);
navigator.sendBeacon = () => true;
const { PostHog } = await vi.importActual<typeof import('posthog-js')>('posthog-js');
const { PostHogProvider } = await import('./posthog-provider');

const NUMBER = '+16475551234';
const PREFILL = "Hey Hale, what's going on?";
const ANDROID_IG =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36 Instagram 330.0.0.0';
const IPHONE_IG =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1 Instagram 330.0.0.0';

let leave: () => Promise<void> = async () => {};
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  captured.length = 0;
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
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  vi.spyOn(navigator, 'webdriver', 'get').mockReturnValue(false);
});

afterEach(async () => {
  window.dispatchEvent(new Event('pagehide'));
  await leave();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

async function renderDoor(ua: string, search: string) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => ua });
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
    `https://villagehale.com/${search}`,
  );
  const client = new PostHog();
  page.client = client;
  client.on('eventCaptured', (event) => captured.push(event));
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  leave = () => act(async () => root.unmount());
  const door = createElement(
    ChooserLink,
    {
      locale: 'en',
      placement: 'hero',
      smsNumber: NUMBER,
      prefill: PREFILL,
      source: null,
      copiedLabel: 'Copied',
    } as never,
    'Text Hale',
  );
  await act(async () =>
    root.render(createElement(PostHogProvider, { locale: 'en' } as never, door)),
  );
  await act(async () => {
    await vi.waitFor(() => expect(client.__loaded).toBe(true), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const link = container.querySelector('a');
  if (!link) throw new Error('missing door');
  return { client, link };
}

describe('a Text Hale tap in an in-app browser', () => {
  it('sends one event with the browser distinct id, and opens the Android SMS intent', async () => {
    const { client, link } = await renderDoor(ANDROID_IG, '?s=internal');
    const before = captured.length;
    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, TEXT_HALE_COPY_CONFIRM_MS + 50));
    });

    const added = captured.slice(before);
    const taps = added.filter(({ event }) => event === 'cta_text_click');
    expect(added.filter(({ event }) => event === 'copy_number_click')).toHaveLength(0);
    expect(taps).toHaveLength(1);
    expect(added.filter(({ event }) => event !== '$pageleave')).toEqual(taps);
    const properties = taps[0]?.properties;
    expect(properties?.distinct_id).toBe(client.get_distinct_id());
    expect(properties?.$session_id).toBe(client.get_session_id());
    expect(properties?.distinct_id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(properties?.$session_id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(properties?.is_internal).toBe(true);
    expect(properties).toMatchObject({ cta_placement: 'hero', channel: 'sms' });
    expect(JSON.stringify(taps[0])).not.toContain(NUMBER);
    expect(link.getAttribute('href')).toBe(
      androidSmsIntentHref(NUMBER, `${PREFILL} (via internal)`),
    );
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(NUMBER);
    expect(link.textContent).toBe('Copied');
    expect(link.textContent).not.toContain(NUMBER);
  }, 30_000);

  it('keeps the iOS sms: link, copies the number, and still sends one event', async () => {
    const { client, link } = await renderDoor(IPHONE_IG, '?s=internal');
    const before = captured.length;
    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, TEXT_HALE_COPY_CONFIRM_MS + 50));
    });

    const taps = captured.slice(before).filter(({ event }) => event === 'cta_text_click');
    expect(taps).toHaveLength(1);
    expect(taps[0]?.properties.distinct_id).toBe(client.get_distinct_id());
    expect(taps[0]?.properties.$session_id).toBe(client.get_session_id());
    expect(taps[0]?.properties.is_internal).toBe(true);
    expect(link.getAttribute('href')).toBe(
      `sms:${NUMBER}&body=Hey%20Hale%2C%20what%27s%20going%20on%3F%20(via%20internal)`,
    );
    expect(writeText).toHaveBeenCalledWith(NUMBER);
    expect(link.textContent).toBe('Copied');
  }, 30_000);
});
