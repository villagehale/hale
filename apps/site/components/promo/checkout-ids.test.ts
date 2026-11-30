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

let leave: () => Promise<void>;
let sent: URLSearchParams[];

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
  return Object.fromEntries([...(sent[0] ?? [])].filter(([key]) => key.startsWith('ph_')));
}

beforeEach(() => {
  sent = [];
  posthog.doNotTrack = false;
  vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', 'true');
  window.localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement,
  ) {
    sent.push(new URL(this.action).searchParams);
  });
});

afterEach(async () => {
  window.dispatchEvent(new Event('pagehide'));
  await leave();
  window.localStorage.clear();
  document.cookie = `${ANALYTICS_OPT_OUT_COOKIE}=; path=/; max-age=0`;
  document.body.replaceChildren();
  resetConsentDocumentState();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('the analytics ids a sale tap carries to the checkout', () => {
  it('are the visitor and the session of the tap itself', async () => {
    const anchor = await visit();
    expect(await tap(anchor)).toEqual({ ph_distinct_id: DISTINCT, ph_session_id: LIVE });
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
