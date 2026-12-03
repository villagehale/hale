// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANALYTICS_OPT_OUT_COOKIE } from '~/lib/analytics/opt-out';
import { CONSENT_STORAGE_KEY, resetConsentDocumentState } from '~/lib/site/consent';
import type { FoundingCheckoutLinkProps } from './founding-checkout-button';
import { FoundingCheckoutLink } from './founding-checkout-link';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DISTINCT = '019a22b6-0000-7000-8000-0000000000d1';
const IDLE = '019a22b6-0000-7000-8000-0000000000e1';
const LIVE = '019a22b6-0000-7000-8000-0000000000e2';

const posthog = vi.hoisted(() => {
  // Read when the provider is first imported.
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';
  process.env.NEXT_PUBLIC_POSTHOG_WEB_ENABLED = 'true';
  const client = {
    __loaded: false,
    session: '',
    doNotTrack: false,
    init: vi.fn(),
    register: vi.fn(),
    // The real client starts a new session when a capture finds the old one idle.
    capture: vi.fn(() => {
      client.session = '019a22b6-0000-7000-8000-0000000000e2';
    }),
    get_distinct_id: () => '019a22b6-0000-7000-8000-0000000000d1',
    get_session_id: () => client.session,
    has_opted_out_capturing: () => client.doNotTrack,
    sessionRecordingStarted: () => false,
  };
  return client;
});
vi.mock('posthog-js', () => ({ default: posthog }));
vi.mock('next/navigation', () => ({ usePathname: () => '/pricing' }));

const IDS = { ph_distinct_id: DISTINCT, ph_session_id: LIVE };

let leave: () => Promise<void>;
/** Every request a tap made: its address, and the ids it carried beside it. */
let sent: Array<{ address: string; ids: Record<string, string> }>;

const idsIn = (fields: Iterable<[string, string]>) =>
  Object.fromEntries([...fields].filter(([key]) => key.startsWith('ph_')));

async function visit(): Promise<HTMLAnchorElement> {
  const { PostHogProvider } = await import('~/lib/analytics/posthog-provider');
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  leave = () => act(async () => root.unmount());
  const button = createElement(
    FoundingCheckoutLink,
    { placement: 'pricing_plus', plan: 'plus', currency: 'CAD' } as FoundingCheckoutLinkProps,
    'Get it',
  );
  const props = { locale: 'en' } as Parameters<typeof PostHogProvider>[0];
  await act(async () => root.render(createElement(PostHogProvider, props, button)));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  posthog.session = IDLE;
  return container.querySelector('a') as HTMLAnchorElement;
}

async function tap(anchor: HTMLAnchorElement): Promise<Record<string, string>> {
  window.addEventListener('click', (event) => event.preventDefault(), { once: true });
  await act(async () => {
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  expect(sent).toHaveLength(1);
  for (const { address } of sent) {
    expect(address).toContain('/api/checkout?tier=plus');
    expect(address).not.toMatch(/ph_|checkout_ref|019a22b6/);
  }
  return sent[0]?.ids ?? {};
}

/** The pixel of a visitor who allows measurement: the tap asks for the session as JSON. */
function withPixel(): void {
  (window as Window & { fbq?: unknown }).fbq = () => undefined;
  vi.stubGlobal('fetch', async (address: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({
      address,
      ids: {
        ...idsIn(new URLSearchParams(String(init?.body ?? ''))),
        ...idsIn(new URLSearchParams(headers.get('x-hale-checkout-ids') ?? '')),
      },
    });
    return Response.json({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
  });
}

beforeEach(() => {
  sent = [];
  posthog.doNotTrack = false;
  vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', 'true');
  window.localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement,
  ) {
    const fields = new FormData(this) as unknown as Iterable<[string, string]>;
    sent.push({ address: this.action, ids: idsIn(fields) });
  });
  vi.spyOn(window.location, 'assign').mockImplementation((address) => {
    if (!String(address).startsWith('https://checkout.stripe.com/')) {
      sent.push({ address: String(address), ids: {} });
    }
  });
});

afterEach(async () => {
  window.dispatchEvent(new Event('pagehide'));
  await leave();
  window.localStorage.clear();
  document.cookie = `${ANALYTICS_OPT_OUT_COOKIE}=; path=/; max-age=0`;
  document.body.replaceChildren();
  (window as Window & { fbq?: unknown }).fbq = undefined;
  resetConsentDocumentState();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the analytics ids a sale tap carries to the checkout', () => {
  it('are the visitor and the session of the tap itself', async () => {
    const anchor = await visit();
    expect(await tap(anchor)).toEqual(IDS);
  });

  it.each(['true', ''])(
    'are the same beside the pixel, with CHECKOUT_NEEDS_TAP_ENABLED=%s',
    async (flag) => {
      vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', flag);
      const anchor = await visit();
      withPixel();
      expect(await tap(anchor)).toEqual(IDS);
    },
  );

  it('are in the body, never the address, even when the env flag is unset', async () => {
    vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', '');
    window.history.replaceState(null, '', '/pricing?utm_source=meta');
    const anchor = await visit();
    expect(await tap(anchor)).toEqual(IDS);
    window.history.replaceState(null, '', '/pricing');
  });

  it.each<[string, () => void]>([
    [
      'turned measurement off on this page',
      () => window.localStorage.setItem(CONSENT_STORAGE_KEY, 'denied'),
    ],
    [
      'opted out of analytics',
      () => {
        document.cookie = `${ANALYTICS_OPT_OUT_COOKIE}=1; path=/`;
      },
    ],
    [
      'asks the browser not to be tracked',
      () => {
        posthog.doNotTrack = true;
      },
    ],
  ])('are none for a visitor who %s', async (_who, choose) => {
    const anchor = await visit();
    choose();
    expect(await tap(anchor)).toEqual({});
  });

  it('are none for a visitor who never allowed it', async () => {
    window.localStorage.setItem(CONSENT_STORAGE_KEY, 'denied');
    const anchor = await visit();
    expect(await tap(anchor)).toEqual({});
  });
});
