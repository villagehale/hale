import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FakeStripe,
  createFakeStripe,
  stripeError,
} from '../../../web/lib/testing/fake-stripe';
import * as route from '../../app/api/checkout/route';

/**
 * VIL-729 · the /pricing door, against the repo's fake Stripe: the real route, one browser
 * with a cookie jar, with and without CHECKOUT_NEEDS_TAP_ENABLED.
 */

const NOW = new Date('2026-12-02T18:00:00.000Z');
const ORIGIN = 'https://preview.villagehale.com';
const PLUS = '/api/checkout?tier=plus';
const MAX = '/api/checkout?tier=max';
const COOKIE = 'hale_checkout_open';

const ENV = {
  HOLIDAY_PROMO_ENABLED: 'true',
  CHECKOUT_SERVER_CURRENCY_ENABLED: 'true',
  STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: 'price_plus_cad',
  STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: 'price_max_cad',
  STRIPE_SECRET_KEY: 'sk_test_example',
  FUNNEL_ATTRIBUTION_ENABLED: 'true',
  NEXT_PUBLIC_POSTHOG_KEY: 'ph_test_key',
};

let fake: FakeStripe;
let started: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fake = createFakeStripe();
  started = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/capture/')) {
      if (JSON.parse(String(init?.body)).event === 'checkout_started') started += 1;
      return new Response('{}', { status: 200 });
    }
    return fake.fetch(input, init);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('BLACK_FRIDAY_NOW_OVERRIDE', undefined);
  vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', 'true');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

let taps = 0;
function newTap(): string {
  taps += 1;
  return `${NOW.getTime()}${taps.toString(16).padStart(32, '0')}`;
}

type Door = 'link' | 'tap';
const DOORS: Door[] = ['link', 'tap'];

function useDoor(door: Door): void {
  vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', door === 'tap' ? 'true' : undefined);
}

/** One visitor. A response's cookie is in the jar for the requests that start after it. */
function browser(door: Door) {
  const jar = new Map<string, string>();
  return {
    jar,
    async open(path: string, tap = newTap(), headers: Record<string, string> = {}) {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const init = {
        headers: {
          'x-vercel-ip-country': 'CA',
          'sec-fetch-site': 'same-origin',
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
      };
      const url = `${ORIGIN}${path}`;
      const res =
        door === 'tap'
          ? await route.POST(
              new Request(url, { ...init, method: 'POST', body: new URLSearchParams({ tap }) }),
            )
          : await route.GET(new Request(url, init));
      const set = res.headers.get('set-cookie')?.match(/^([^=]+)=([^;]+)/);
      if (set?.[1] && set[2]) jar.set(set[1], set[2]);
      return res;
    },
  };
}

function payable() {
  return [...fake.checkoutSessions.values()].filter((session) => session.status === 'open');
}

function creates(): number {
  return fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/checkout/sessions').length;
}

describe.each(DOORS)('ONE_OPEN_CHECKOUT_ENABLED on, opened by a %s', (door) => {
  beforeEach(() => useDoor(door));

  it('a tap while the session is open gets that session back, and nothing is counted twice', async () => {
    const visitor = browser(door);
    const first = await visitor.open(PLUS);
    const again = await visitor.open(PLUS);

    const [session] = payable();
    expect(first.headers.get('location')).toBe(session?.url);
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe(session?.url);
    expect(payable()).toHaveLength(1);
    expect(creates()).toBe(1);
    expect(started).toBe(1);
  });

  it('the consented fetch gets the open session back as JSON, with nothing to fire a pixel on', async () => {
    const visitor = browser(door);
    await visitor.open(PLUS);
    const again = await visitor.open(PLUS, newTap(), { 'x-hale-checkout': 'json' });
    expect(await again.json()).toEqual({ url: payable()[0]?.url });
    expect(creates()).toBe(1);
  });

  it('a tap for the other plan expires the open session before it creates one', async () => {
    const visitor = browser(door);
    await visitor.open(PLUS);
    const plusId = payable()[0]?.id;

    const max = await visitor.open(MAX);

    expect(fake.checkoutSessions.get(plusId ?? '')?.status).toBe('expired');
    expect(payable().map((session) => session.metadata.tier)).toEqual(['family']);
    expect(max.headers.get('location')).toBe(payable()[0]?.url);
    expect(started).toBe(2);
  });

  it('two taps at once on the open session’s plan get the same session', async () => {
    const visitor = browser(door);
    await visitor.open(PLUS);
    const both = await Promise.all([visitor.open(PLUS), visitor.open(PLUS)]);
    expect(both.map((res) => res.headers.get('location'))).toEqual([
      payable()[0]?.url,
      payable()[0]?.url,
    ]);
    expect(creates()).toBe(1);
  });

  it('an expired session is replaced by a new one', async () => {
    const visitor = browser(door);
    await visitor.open(PLUS);
    const [first] = payable();
    if (!first) throw new Error('expected a session');
    first.status = 'expired';
    first.url = null;

    const res = await visitor.open(PLUS);

    expect(payable().map((session) => session.id)).toEqual(['cs_test_2']);
    expect(res.headers.get('location')).toBe(payable()[0]?.url);
  });

  it('a paid session sends the buyer to its success page, webhook or not, until its plan ends', async () => {
    const visitor = browser(door);
    await visitor.open(PLUS);
    const id = payable()[0]?.id ?? '';
    fake.completeCheckout(id, 'sub_paid', '+14165550150');

    for (const path of [PLUS, MAX]) {
      const res = await visitor.open(path);
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(`${ORIGIN}/checkout/success?session_id=${id}`);
    }
    expect(creates()).toBe(1);

    const subscription = fake.subscriptions.get('sub_paid');
    if (!subscription) throw new Error('expected the subscription');
    subscription.status = 'canceled';
    await visitor.open(PLUS);
    expect(creates()).toBe(2);
  });

  it('a paid session whose plan Stripe will not read still counts as paid', async () => {
    const visitor = browser(door);
    await visitor.open(PLUS);
    fake.completeCheckout(payable()[0]?.id ?? '', 'sub_unread', '+14165550151');
    fake.intercept(
      (c) => c.path === '/v1/subscriptions/sub_unread',
      () => new Response('upstream error', { status: 502 }),
    );
    const res = await visitor.open(MAX);
    expect(res.headers.get('location')).toContain('/checkout/success?session_id=');
    expect(creates()).toBe(1);
  });

  it.each([
    ['read', (c: { method: string; path: string }) => c.method === 'GET'],
    ['expire', (c: { path: string }) => c.path.endsWith('/expire')],
  ])('creates nothing when Stripe will not %s the open session', async (_step, match) => {
    const visitor = browser(door);
    await visitor.open(PLUS);
    fake.intercept(match, () => stripeError(500));

    const res = await visitor.open(MAX);

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'stripe_unavailable' });
    expect(payable().map((session) => session.metadata.tier)).toEqual(['plus']);
    expect(creates()).toBe(1);
  });

  it('a cookie naming a family’s session neither shows nor expires it', async () => {
    await fake.fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      body: 'metadata[familyId]=family-1&line_items[0][price]=price_plus_cad',
    });
    const visitor = browser(door);
    visitor.jar.set(COOKIE, 'cs_test_1');

    const res = await visitor.open(MAX);

    expect(fake.checkoutSessions.get('cs_test_1')?.status).toBe('open');
    expect(res.headers.get('location')).toBe(fake.checkoutSessions.get('cs_test_2')?.url);
  });

  it('a cookie that names no session of this account does not stop a checkout', async () => {
    const visitor = browser(door);
    for (const value of ['cs_gone', '../subscriptions/sub_1']) {
      visitor.jar.set(COOKIE, value);
      expect((await visitor.open(PLUS)).status).toBe(303);
    }
    expect(creates()).toBe(2);
    expect(fake.calls.some((c) => c.path.includes('subscriptions'))).toBe(false);
  });

  it('holds the session in a cookie only this door receives, and puts it nowhere else', async () => {
    const res = await browser(door).open(PLUS);
    expect(res.headers.get('set-cookie')).toBe(
      `${COOKIE}=cs_test_1; Path=/api/checkout; Max-Age=86400; HttpOnly; Secure; SameSite=Lax`,
    );
  });

  // The recorded limit: nothing tells two browsers, or two tabs before the first answer,
  // apart from two families. The confirmation after payment refuses the second plan.
  it('two visitors get a session each', async () => {
    await Promise.all([browser(door).open(PLUS), browser(door).open(PLUS)]);
    expect(payable()).toHaveLength(2);
  });
});

describe('ONE_OPEN_CHECKOUT_ENABLED with CHECKOUT_NEEDS_TAP_ENABLED', () => {
  it('the first tap sent twice at once makes one session', async () => {
    useDoor('tap');
    const visitor = browser('tap');
    const tap = newTap();
    const both = await Promise.all([visitor.open(PLUS, tap), visitor.open(PLUS, tap)]);
    expect(both.map((res) => res.headers.get('location'))).toEqual([
      payable()[0]?.url,
      payable()[0]?.url,
    ]);
    expect(payable()).toHaveLength(1);
    expect(started).toBe(1);
  });
});

describe.each(DOORS)('ONE_OPEN_CHECKOUT_ENABLED off, opened by a %s', (door) => {
  beforeEach(() => useDoor(door));

  it.each([undefined, '', 'false', 'TRUE', 'true\n', ' true', '1'])(
    'is main for the value %j: no cookie, no read, one session per tap',
    async (value) => {
      vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', value);
      const visitor = browser(door);
      visitor.jar.set(COOKIE, 'cs_test_1');
      const first = await visitor.open(PLUS);
      const second = await visitor.open(PLUS);
      expect(first.headers.get('set-cookie')).toBeNull();
      expect(second.headers.get('set-cookie')).toBeNull();
      expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'POST /v1/checkout/sessions',
        'POST /v1/checkout/sessions',
      ]);
      expect(payable()).toHaveLength(2);
    },
  );
});
