// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONSENT_STORAGE_KEY } from '~/lib/site/consent';

/**
 * The checkout success URL carries the Stripe Checkout Session id (`session_id`). A first
 * load stores the URL as the person's initial URL, which the flags request sends past
 * `before_send`, so PostHog does not load on a page whose query holds a secret, and
 * `before_send` rewrites any secret a later event still names. Boots the REAL posthog-js
 * through the real provider against a stubbed server, after cookie consent.
 */

const KEY_ENV = 'NEXT_PUBLIC_POSTHOG_KEY';
const HOST_ENV = 'NEXT_PUBLIC_POSTHOG_HOST';
const WEB_ENV = 'NEXT_PUBLIC_POSTHOG_WEB_ENABLED';
const SESSION = 'cs_live_SeSsIoN123';

const requests: string[] = [];
// A loaded client keeps its own timers after unmount. The next case must not count
// that later flags call as this page loading PostHog.
let recording = false;
const pendingTimers: Array<() => void> = [];
let timersArmed = false;
const nativeSetTimeout = window.setTimeout.bind(window);
const nativeSetInterval = window.setInterval.bind(window);
const nativeClearTimeout = window.clearTimeout.bind(window);
const nativeClearInterval = window.clearInterval.bind(window);

function stopStrayClient(): void {
  recording = false;
  timersArmed = false;
  for (const clear of pendingTimers) clear();
  pendingTimers.length = 0;
}

async function bootAt(path: string): Promise<void> {
  stopStrayClient();
  await new Promise((resolve) => nativeSetTimeout(resolve, 0));
  window.history.replaceState(null, '', path);
  requests.length = 0;
  recording = true;
  timersArmed = true;
  vi.stubEnv(KEY_ENV, 'phc_test_key');
  vi.stubEnv(HOST_ENV, 'https://ph.test');
  vi.stubEnv(WEB_ENV, 'true');
  const { PostHogProvider } = await import('./posthog-provider');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const props = { locale: 'en' } as Parameters<typeof PostHogProvider>[0];
  await act(async () => {
    root.render(createElement(PostHogProvider, props, createElement('main', null, 'page')));
  });
  await new Promise((resolve) => nativeSetTimeout(resolve, 400));
  await act(async () => root.unmount());
  stopStrayClient();
  const { default: posthog } = await import('posthog-js');
  if (posthog.__loaded) posthog.opt_out_capturing();
}

beforeAll(() => {
  const setTimeoutTracked = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const id = nativeSetTimeout(handler, timeout, ...(args as []));
    if (timersArmed) pendingTimers.push(() => nativeClearTimeout(id));
    return id;
  }) as typeof window.setTimeout;
  const setIntervalTracked = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    const id = nativeSetInterval(handler, timeout, ...(args as []));
    if (timersArmed) pendingTimers.push(() => nativeClearInterval(id));
    return id;
  }) as typeof window.setInterval;
  window.setTimeout = setTimeoutTracked;
  window.setInterval = setIntervalTracked;
  vi.stubGlobal('setTimeout', setTimeoutTracked);
  vi.stubGlobal('setInterval', setIntervalTracked);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (recording) {
        requests.push(`${String(input)}\n${typeof init?.body === 'string' ? init.body : ''}`);
      }
      const url = String(input);
      const body =
        url.includes('/flags') || url.includes('/config')
          ? { featureFlags: {}, supportedCompression: [] }
          : { status: 1 };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.resetModules();
  vi.doMock('posthog-js', async () => {
    const actual = await vi.importActual<typeof import('posthog-js')>('posthog-js');
    return { ...actual, default: new actual.PostHog() };
  });
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  window.localStorage.clear();
  window.sessionStorage.clear();
  const w = window as unknown as Record<string, unknown>;
  for (const name of ['__PosthogExtensions__', '_POSTHOG_REMOTE_CONFIG', 'posthog']) {
    delete w[name];
  }
  window.localStorage.setItem(CONSENT_STORAGE_KEY, 'granted');
});

afterEach(() => {
  stopStrayClient();
  vi.unstubAllEnvs();
});

describe.sequential('a secret in the URL never reaches PostHog on the marketing site', () => {
  it('PostHog does not load on the checkout success page with its session id', async () => {
    await bootAt(`/checkout/success?session_id=${SESSION}`);
    expect(requests).toEqual([]);

    // Positive control: the same provider, after the same consent, loads on the landing page.
    await bootAt('/en');
    expect(requests.some((r) => r.includes('/flags') || r.includes('/config'))).toBe(true);
  });

  it.each(['checkout_ref', 'checkout_proof'])(
    'PostHog does not load on a page whose address carries %s',
    async (param) => {
      await bootAt(`/checkout/success?${param}=${'0'.repeat(32)}`);
      expect(requests).toEqual([]);
    },
  );

  it('redacts the clean address everywhere, and only a proof or an id stops the ad tags', async () => {
    const { hasSecretQuery, redactSecretEvent } = await import('./url-secrets');
    const referrer = (param: string) =>
      redactSecretEvent({
        uuid: 'u',
        event: '$pageview',
        properties: { $referrer: `https://villagehale.com/checkout/success?${param}=value` },
      })?.properties.$referrer;
    for (const param of ['checkout_ref', 'checkout_proof', 'session_id']) {
      expect(referrer(param)).toBe(`https://villagehale.com/checkout/success?${param}=[redacted]`);
    }
    expect(hasSecretQuery('?checkout_ref=0')).toBe(false);
    expect(hasSecretQuery('?checkout_proof=0')).toBe(true);
    expect(hasSecretQuery('?session_id=0')).toBe(true);
  });

  it.each(['/?s=CR02', '/?code=eemf', '/?code=nicole', '/?code=familyfun', '/?code=CR02'])(
    'loads PostHog on %s',
    async (path) => {
      await bootAt(path);
      expect(requests.some((r) => r.includes('/flags') || r.includes('/config'))).toBe(true);
    },
  );

  it.each([
    [20, 'a1b2c3d4e5f6g7h8i9j0'],
    [36, 'a1b2c3d4e5f6'.repeat(3)],
  ] as const)('does not load PostHog on a %s-character ?code=', async (length, code) => {
    expect(code).toHaveLength(length);
    await bootAt(`/?code=${code}`);
    expect(requests).toEqual([]);
  });

  it.each(['constructor', '__proto__'])('does not load PostHog on ?code=%s', async (code) => {
    await bootAt(`/?code=${code}`);
    expect(requests).toEqual([]);
  });

  it('does not load PostHog on an OAuth-style ?code=', async () => {
    const oauth = '4/0AeaYSHauthorizationcodevalue-longer-than-a-partner-code';
    await bootAt(`/?code=${encodeURIComponent(oauth)}`);
    expect(requests).toEqual([]);
  });

  it('PostHog does not load on a co-parent join link, nor on the page reached from a key', async () => {
    const join = `/text?s=join-${'0a'.repeat(16)}`;
    await bootAt(join);
    expect(requests).toEqual([]);
    sessionStorage.clear();

    const from = vi.spyOn(document, 'referrer', 'get');
    for (const key of [join, `/checkout/success?session_id=${SESSION}`]) {
      from.mockReturnValue(`${location.origin}${key}`);
      await bootAt('/pricing');
      expect(requests).toEqual([]);
    }

    from.mockReturnValue(`${location.origin}/text?s=earlyon-aurora`);
    await bootAt('/pricing');
    from.mockRestore();
    expect(requests.some((r) => r.includes('/flags') || r.includes('/config'))).toBe(true);
  });

  it('rewrites a secret in every string and key of a later event', async () => {
    const { redactSecretEvent } = await import('./url-secrets');
    const out = redactSecretEvent({
      uuid: 'u',
      event: '$pageview',
      properties: {
        $current_url: `https://villagehale.com/checkout/success?session_id=${SESSION}&x=1`,
        $referrer: `https://app.villagehale.com/connect?t=${SESSION}`,
        encoded: `%3Fsession_id%3D${SESSION}`,
        source: 'https://villagehale.com/?source_code=ig1&type=card',
      },
      $set_once: { $initial_current_url: `/checkout/success?session_id=${SESSION}` },
    });
    expect(JSON.stringify(out)).not.toContain(SESSION);
    expect(out?.properties).toEqual({
      $current_url: 'https://villagehale.com/checkout/success?session_id=[redacted]&x=1',
      $referrer: 'https://app.villagehale.com/connect?t=[redacted]',
      encoded: '%3Fsession_id%3D[redacted]',
      source: 'https://villagehale.com/?source_code=ig1&type=card',
    });
    expect(out?.$set_once).toEqual({
      $initial_current_url: '/checkout/success?session_id=[redacted]',
    });
    expect(redactSecretEvent(null)).toBeNull();
  });
});
