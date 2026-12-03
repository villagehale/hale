import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FakeStripe,
  createFakeStripe,
  stripeError,
} from '../../../web/lib/testing/fake-stripe';
import * as route from '../../app/api/checkout/route';
import { directCheckoutSubmitMessage } from './direct-checkout';
import { heldCheckoutCookie } from './held-checkout';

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
/** A plain link GET no longer opens Checkout. The hold is covered by the tap. */
const DOORS: Door[] = ['tap'];

function useDoor(door: Door): void {
  vi.stubEnv('CHECKOUT_NEEDS_TAP_ENABLED', door === 'tap' ? 'true' : undefined);
}

/** One visitor. A response's cookie is in the jar for the requests that start after it. */
function browser(door: Door) {
  const jar = new Map<string, string>();
  return {
    jar,
    /** `ids` go where the sale button puts them: in a tap's body, or on the consented fetch. */
    async open(
      path: string,
      tap = newTap(),
      headers: Record<string, string> = {},
      ids: Record<string, string> = {},
    ) {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const init = {
        headers: {
          'x-vercel-ip-country': 'CA',
          'sec-fetch-site': 'same-origin',
          ...(cookie ? { cookie } : {}),
          ...headers,
          ...(door === 'link' && Object.keys(ids).length > 0
            ? {
                'x-hale-checkout': 'json',
                'x-hale-checkout-ids': new URLSearchParams(ids).toString(),
              }
            : {}),
        },
      };
      const url = `${ORIGIN}${path}`;
      const res =
        door === 'tap'
          ? await route.POST(
              new Request(url, {
                ...init,
                method: 'POST',
                body: new URLSearchParams({ ...ids, tap }),
              }),
            )
          : await route.GET(new Request(url, init));
      for (const line of res.headers.getSetCookie()) {
        const set = line.match(/^([^=]+)=([^;]+)/);
        if (set?.[1] && set[2]) jar.set(set[1], set[2]);
      }
      return res;
    },
  };
}

/** The page a tap opens: the redirect of a navigation, or the answer of the consented fetch. */
async function opened(res: Response): Promise<unknown> {
  return res.headers.get('location') ?? ((await res.json()) as Record<string, unknown> | null)?.url;
}

/** The held-session cookies of an answer. The checkout proof's own cookies are not these. */
function heldCookies(res: Response): string[] {
  return res.headers.getSetCookie().filter((line) => line.startsWith(`${COOKIE}=`));
}

function payable() {
  return [...fake.checkoutSessions.values()].filter((session) => session.status === 'open');
}

/** The cookie this server would set for a session, as a browser sends it back. */
function signed(sessionId: string, secret = ENV.STRIPE_SECRET_KEY): string {
  return /=([^;]+)/.exec(heldCheckoutCookie(sessionId, secret))?.[1] ?? '';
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

  it.each([
    ['another language', 'fr', 'expired', 2],
    ['the same language', 'en', 'open', 1],
  ] as const)(
    'a tap from a page in %s (%s): the English session is %s',
    async (_what, locale, status, made) => {
      const from = (page: string) => ({ referer: `${ORIGIN}/${page}/pricing` });
      const visitor = browser(door);
      await visitor.open(PLUS, newTap(), from('en'));
      const [english] = payable();

      const res = await visitor.open(PLUS, newTap(), from(locale));

      expect(english?.status).toBe(status);
      expect(creates()).toBe(made);
      const [left, ...more] = payable();
      expect(more).toEqual([]);
      expect(res.headers.get('location')).toBe(left?.url);
      expect(left?.custom_text.submit?.message).toBe(
        directCheckoutSubmitMessage({
          locale,
          tier: 'plus',
          sku: 'promo_plus_annual',
          currency: 'CAD',
        }),
      );
    },
  );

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
    visitor.jar.set(COOKIE, signed('cs_test_1'));

    const res = await visitor.open(MAX);

    expect(fake.checkoutSessions.get('cs_test_1')?.status).toBe('open');
    expect(res.headers.get('location')).toBe(fake.checkoutSessions.get('cs_test_2')?.url);
  });

  it('a cookie that names no session of this account does not stop a checkout', async () => {
    const visitor = browser(door);
    for (const value of [signed('cs_gone'), '../subscriptions/sub_1.AAAA']) {
      visitor.jar.set(COOKIE, value);
      expect((await visitor.open(PLUS)).status).toBe(303);
    }
    expect(creates()).toBe(2);
    expect(fake.calls.some((c) => c.path.includes('cs_gone'))).toBe(true);
    expect(fake.calls.some((c) => c.path.includes('subscriptions'))).toBe(false);
  });

  // A session id is public: Meta receives it as the InitiateCheckout event id.
  describe.each<[string, (id: string) => string]>([
    ['the bare session id', (id) => id],
    ['an empty signature', (id) => `${id}.`],
    ['a signature cut short', (id) => signed(id).slice(0, -8)],
    ['another session’s signature', (id) => `${id}.${signed('cs_test_other').split('.')[1]}`],
    ['a signature made with another key', (id) => signed(id, 'sk_test_another')],
    [
      'a signature made for another use of the key',
      (id) => `${id}.${createHmac('sha256', ENV.STRIPE_SECRET_KEY).update(id).digest('base64url')}`,
    ],
  ])('a visitor who presents %s', (_what, forge) => {
    it.each([PLUS, MAX])('neither reads, receives nor expires that session: %s', async (path) => {
      await browser(door).open(PLUS);
      const [theirs] = payable();
      if (!theirs) throw new Error('expected a session');
      const other = browser(door);
      other.jar.set(COOKIE, forge(theirs.id));

      const res = await other.open(path);

      expect(fake.calls.filter((c) => c.path.includes(theirs.id))).toEqual([]);
      expect(theirs.status).toBe('open');
      expect(res.headers.get('location')).toBe(fake.checkoutSessions.get('cs_test_2')?.url);
    });

    it('is not sent to that session’s success page once it is paid', async () => {
      await browser(door).open(PLUS);
      const id = payable()[0]?.id ?? '';
      fake.completeCheckout(id, 'sub_theirs', '+14165550152');
      const other = browser(door);
      other.jar.set(COOKIE, forge(id));
      const res = await other.open(PLUS);
      expect(res.headers.get('location')).toBe(payable()[0]?.url);
    });
  });

  const FBP = 'fb.1.1764680000000.1234567890';
  const FBC = 'fb.1.1764680000000.click_one';
  const IDS = {
    ph_distinct_id: 'visitor_abcdefghij',
    ph_session_id: '01930000-0000-7000-8000-000000000001',
  };

  describe.each<[string, Record<string, string>, Record<string, string>, object]>([
    ['the Meta browser id', { _fbp: FBP }, {}, { fbp: FBP }],
    ['the Meta click id', { _fbc: FBC }, {}, { fbc: FBC }],
    ['the PostHog ids', {}, IDS, { ...IDS, checkout_ref: expect.stringMatching(/^[0-9a-f]{32}$/) }],
  ])('a session that carries %s', (_what, cookies, ids, carried) => {
    type Visitor = ReturnType<typeof browser>;
    const refuses = ({ jar }: Visitor) => {
      for (const name of Object.keys(cookies)) jar.delete(name);
    };
    const consents = ({ jar }: Visitor) => {
      for (const [name, value] of Object.entries(cookies)) jar.set(name, value);
    };
    const consentedTap = (visitor: Visitor) => visitor.open(PLUS, newTap(), {}, ids);

    it('is expired and replaced by one that carries none, once the visitor refuses', async () => {
      const visitor = browser(door);
      consents(visitor);
      await consentedTap(visitor);
      const [consented] = payable();
      expect(consented?.metadata).toMatchObject(carried);

      refuses(visitor);
      const res = await visitor.open(PLUS);

      expect(consented?.status).toBe('expired');
      const [left, ...more] = payable();
      expect(more).toEqual([]);
      expect(await opened(res)).toBe(left?.url);
      for (const key of ['fbp', 'fbc', 'ph_distinct_id', 'ph_session_id', 'checkout_ref']) {
        expect(left?.metadata).not.toHaveProperty(key);
      }
    });

    it('is the session a visitor gets back while the consent stands', async () => {
      const visitor = browser(door);
      consents(visitor);
      await consentedTap(visitor);
      expect(payable()[0]?.metadata).toMatchObject(carried);
      const res = await consentedTap(visitor);
      expect(await opened(res)).toBe(fake.checkoutSessions.get('cs_test_1')?.url);
      expect(creates()).toBe(1);
    });

    it('is not asked for: one made before the consent is still given back', async () => {
      const visitor = browser(door);
      await visitor.open(PLUS);
      const [before] = payable();
      consents(visitor);
      const res = await consentedTap(visitor);
      expect(await opened(res)).toBe(before?.url);
      expect(creates()).toBe(1);

      const another = browser(door);
      consents(another);
      await consentedTap(another);
      expect(fake.checkoutSessions.get('cs_test_2')?.metadata).toMatchObject(carried);
    });
  });

  it('holds the session in a cookie only this door receives, and puts it nowhere else', async () => {
    const res = await browser(door).open(PLUS);
    expect(heldCookies(res)).toHaveLength(1);
    expect(heldCookies(res)[0]).toMatch(
      new RegExp(
        `^${COOKIE}=cs_test_1\\.[\\w-]{43}; Path=/api/checkout; Max-Age=86400; HttpOnly; Secure; SameSite=Lax$`,
      ),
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

describe('a link GET creates no session', () => {
  it('redirects to pricing and records nothing', async () => {
    useDoor('tap');
    const res = await route.GET(
      new Request(`${ORIGIN}${PLUS}`, {
        headers: {
          'x-vercel-ip-country': 'CA',
          'user-agent': 'facebookexternalhit/1.1',
        },
      }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/pricing`);
    expect(payable()).toHaveLength(0);
    expect(started).toBe(0);
  });
});

describe.each(DOORS)('ONE_OPEN_CHECKOUT_ENABLED off, opened by a %s', (door) => {
  beforeEach(() => useDoor(door));

  it.each([undefined, '', 'false', 'TRUE', 'true\n', ' true', '1'])(
    'is main for the value %j: no cookie, no read, one session per tap',
    async (value) => {
      vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', value);
      const visitor = browser(door);
      visitor.jar.set(COOKIE, signed('cs_test_1'));
      const first = await visitor.open(PLUS);
      const second = await visitor.open(PLUS);
      expect(heldCookies(first)).toEqual([]);
      expect(heldCookies(second)).toEqual([]);
      expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'POST /v1/checkout/sessions',
        'POST /v1/checkout/sessions',
      ]);
      expect(payable()).toHaveLength(2);
    },
  );
});
