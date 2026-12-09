import { createHmac } from 'node:crypto';
import { type Database, schema } from '@hale/db';
import { checkoutEventId } from '@hale/types';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { BUYER_PROOF, BUYER_PROOF_HASH } from '~/lib/testing/checkout-buyer';
import { type FakeStripe, createFakeStripe, stripeError } from '~/lib/testing/fake-stripe';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { POST as openRoute } from '../../app/api/billing/pricing-checkout/open/route';
import { POST as verifyRoute } from '../../app/api/billing/pricing-checkout/verify/route';
import { POST as webhookRoute } from '../../app/api/webhooks/[provider]/route';
import { withBoundFamily } from './pricing-checkout';

vi.mock('~/lib/db', () => ({ db: () => test.database }));

/** What was handed to the platform to finish after the answer. */
const background = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('@vercel/functions', () => ({
  waitUntil: (task: Promise<unknown>) => {
    background.push(task);
  },
}));

/**
 * VIL-834 · a /pricing purchase a code has confirmed is its family's whatever happens next:
 * a process that ends, a read that fails, a Stripe that refuses the one call that writes the
 * family into the subscription. The real open, verify and webhook routes, every migration on
 * pglite, signed events, and only `fetch` stubbed.
 */

const PLUS = 'price_plus_annual_test';
const MAX = 'price_max_annual_test';
const WEBHOOK_SECRET = 'whsec_fixture';
const NOW = new Date('2026-11-30T14:00:00.000Z');
const DAY = 86_400;

const REVOKE = { STRIPE_BILLING_REVOKE_ENABLED: 'true' };
const CLEAR = { STRIPE_CLEAR_DELETED_SUBSCRIPTION_ENABLED: 'true' };
const ALL_ON = { ...REVOKE, ...CLEAR, STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED: 'true' };
const ALL_OFF = {
  PLAN_V2_ENABLED: 'false',
  PRICING_V2_ENABLED: 'false',
  GLOBAL_CONFIG: '',
  EDGE_CONFIG: '',
  STRIPE_BILLING_REVOKE_ENABLED: 'false',
  STRIPE_CLEAR_DELETED_SUBSCRIPTION_ENABLED: 'false',
  STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED: 'false',
  ONE_OPEN_CHECKOUT_ENABLED: 'false',
  PLAN_CHANGE_PAYER_ENABLED: 'false',
  FUNNEL_ATTRIBUTION_ENABLED: 'false',
  META_CAPI_ENABLED: 'false',
};
const FLAG_SETS: Array<[string, Record<string, string>]> = [
  ['all off', {}],
  ['REVOKE only', REVOKE],
  ['CLEAR only', CLEAR],
  ['all on', ALL_ON],
  ['all on, with ONE_OPEN_CHECKOUT', { ...ALL_ON, ONE_OPEN_CHECKOUT_ENABLED: 'true' }],
];

let test: TestDb;
let fake: FakeStripe;
let texts: string[];
let metaPosts: Array<{ event_id?: string }>;
let serial = 0;

beforeAll(async () => {
  test = await createTestDb();
});

afterAll(async () => {
  await test.close();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  // Every fake starts at cs_test_1, and a purchase row is unique by session.
  await test.database.delete(schema.pricingCheckoutPayments);
  await test.database.delete(schema.stripeBillingEvents);
  fake = createFakeStripe();
  texts = [];
  metaPosts = [];
  background.length = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { host } = new URL(String(input));
    if (host === 'api.stripe.com') return fake.fetch(input, init);
    if (host === 'graph.facebook.com') {
      metaPosts.push(...JSON.parse(String(init?.body)).data);
      return Response.json({ events_received: 1 });
    }
    const code = String(init?.body).match(/Your Hale verification code is (\d+)\./)?.[1];
    if (!code) throw new Error(`a test reached ${host}`);
    texts.push(code);
    return Response.json({ chat: { id: 'chat-1', message: { id: 'msg-1' } } }, { status: 201 });
  });
  setEnv({
    ...ALL_OFF,
    APP_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
    STRIPE_SECRET_KEY: 'sk_test_fake',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: PLUS,
    STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: MAX,
    LINQ_API_KEY: 'linq_fixture',
    LINQ_FROM_E164: '+14165550199',
    BILLING_THREAD_NOTICES_ENABLED: 'true',
    BILLING_THREAD_NOTICES_SINCE: '2026-11-29T00:00:00.000Z',
    NEXT_PUBLIC_META_PIXEL_ID: '1460101092968766',
    META_CAPI_ACCESS_TOKEN: 'token',
    NEXT_PUBLIC_POSTHOG_KEY: '',
    POSTHOG_PROJECT_API_KEY: '',
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const task of background.splice(0)) await task;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function setEnv(env: Record<string, string>): void {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

function later(seconds: number): void {
  vi.setSystemTime(Date.now() + seconds * 1000);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

interface Purchase {
  sessionId: string;
  subscriptionId: string;
  customerId: string;
  phone: string;
}

function checkoutSession({ sessionId }: Pick<Purchase, 'sessionId'>) {
  const session = fake.checkoutSessions.get(sessionId);
  if (!session) throw new Error(`no ${sessionId}`);
  return session;
}

let phones = 0;

function nextPhone(): string {
  const n = phones++;
  return `+1${416 + Math.floor(n / 100)}555${String(100 + (n % 100)).padStart(4, '0')}`;
}

/** Paid at Stripe on /pricing, where no family and no family id exist yet. */
async function buy(tier: 'plus' | 'family' = 'plus', phone = nextPhone()): Promise<Purchase> {
  const created = await fake.fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    body: new URLSearchParams({
      'line_items[0][price]': tier === 'plus' ? PLUS : MAX,
      'metadata[source]': 'pricing_direct',
      'metadata[tier]': tier,
      'metadata[currency]': 'CAD',
      'metadata[checkout_proof_sha256]': BUYER_PROOF_HASH,
    }).toString(),
  });
  const { id: sessionId } = (await created.json()) as { id: string };
  serial += 1;
  const subscriptionId = `sub_bind${serial}`;
  const session = checkoutSession({ sessionId });
  session.customer = `cus_bind${serial}`;
  fake.completeCheckout(sessionId, subscriptionId, phone);
  fake.addPaidInvoice({
    subscriptionId,
    invoiceId: `in_bind${serial}`,
    chargeId: `ch_bind${serial}`,
    paymentIntentId: `pi_bind${serial}`,
    periodStart: nowSeconds(),
    periodEnd: nowSeconds() + 365 * DAY,
  });
  return { sessionId, subscriptionId, customerId: session.customer, phone };
}

async function post(route: (request: Request) => Promise<Response>, body: unknown) {
  const res = await route(
    new Request('https://app.example.test/api/billing/pricing-checkout', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  );
  return { http: res.status, ...((await res.json()) as { status: string }) };
}

const open = ({ sessionId }: Purchase) => post(openRoute, { sessionId, proof: BUYER_PROOF });

async function codeFor(purchase: Purchase): Promise<string> {
  expect(await open(purchase)).toMatchObject({ status: 'sent' });
  return texts.at(-1) ?? '';
}

const verify = ({ sessionId }: Purchase, code: string) =>
  post(verifyRoute, { sessionId, code, proof: BUYER_PROOF });

async function confirm(purchase: Purchase) {
  return verify(purchase, await codeFor(purchase));
}

async function deliver(type: string, object: unknown, created = nowSeconds()) {
  serial += 1;
  return redeliver({ id: `evt_bind${serial}`, type, created, livemode: true, data: { object } });
}

async function redeliver(event: unknown) {
  const body = JSON.stringify(event);
  const t = nowSeconds();
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  const res = await webhookRoute(
    new Request('https://app.example.test/api/webhooks/stripe', {
      method: 'POST',
      body,
      headers: { 'stripe-signature': `t=${t},v1=${v1}` },
    }) as never,
    { params: Promise.resolve({ provider: 'stripe' }) },
  );
  return (await res.json()) as { status: string };
}

/** The subscription as Stripe holds it now, with the family only if Hale wrote it there. */
function subscription(id: string) {
  const row = fake.subscriptions.get(id);
  if (!row) throw new Error(`no ${id}`);
  return row;
}

function snapshot(id: string) {
  return structuredClone(subscription(id));
}

/** Stripe's own event after a metadata write. It names the family. */
const annotateEcho = (id: string) => deliver('customer.subscription.updated', snapshot(id));

function cancel(id: string) {
  subscription(id).status = 'canceled';
  return deliver('customer.subscription.deleted', {
    ...snapshot(id),
    cancellation_details: { reason: 'cancellation_requested' },
  });
}

/** A price change in the Stripe Dashboard. */
function moveToMax(id: string) {
  const [item] = subscription(id).items.data;
  if (item) item.price = { id: MAX };
  return deliver('customer.subscription.updated', snapshot(id));
}

async function familyOf({ sessionId }: Purchase) {
  const [row] = await test.database
    .select({ family: schema.families })
    .from(schema.pricingCheckoutPayments)
    .innerJoin(
      schema.families,
      eq(schema.families.id, schema.pricingCheckoutPayments.boundFamilyId),
    )
    .where(eq(schema.pricingCheckoutPayments.stripeSessionId, sessionId));
  if (!row) throw new Error('the purchase is bound to no family');
  return row.family;
}

const planOf = async (purchase: Purchase) => (await familyOf(purchase)).planTier;

/** The cancel notices owed, by the subscription each is about. */
async function cancelNotices(purchase: Purchase) {
  const { id } = await familyOf(purchase);
  const rows = await test.database
    .select({ facts: schema.billingNotices.facts })
    .from(schema.billingNotices)
    .where(
      and(eq(schema.billingNotices.familyId, id), eq(schema.billingNotices.lane, 'plan_change')),
    );
  return rows.map((row) => row.facts.ended?.subscriptionId);
}

async function expectCancelReaches(purchase: Purchase) {
  expect(await cancel(purchase.subscriptionId)).toEqual({ status: 'applied' });
  expect(await planOf(purchase)).toBe('free');
  expect(await cancelNotices(purchase)).toEqual([purchase.subscriptionId]);
}

const isAnnotate = (call: { method: string; path: string }) =>
  call.method === 'POST' && call.path.startsWith('/v1/subscriptions/');

/** The route's first statement once the bind has committed. */
const IDS_READ = /^select "stripe_customer_id", "stripe_subscription_id" from "families"/;

const IDS_WRITE = /^update "families" set .*"stripe_subscription_id"/;

/** withBoundFamily's one statement. */
const BOUND_READ = /from "families" inner join "pricing_checkout_payments"/;

/** Runs `act` in place of that statement. */
function onceBound(act: () => Promise<never>): () => void {
  let bound = false;
  const transaction = test.client.transaction.bind(test.client);
  const query = test.client.query.bind(test.client);
  const spies = [
    vi.spyOn(test.client, 'transaction').mockImplementation(async (callback) => {
      const result = await transaction(callback);
      bound = true;
      return result;
    }),
    vi
      .spyOn(test.client, 'query')
      .mockImplementation(((...args: Parameters<typeof query>) =>
        bound && IDS_READ.test(args[0]) ? act() : query(...args)) as typeof test.client.query),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

/** The verify request, and what ends with it when the process does. */
async function verifyUntilDeath(
  purchase: Purchase,
  arm: (die: () => Promise<never>) => () => void,
): Promise<void> {
  const code = await codeFor(purchase);
  let ended = () => {};
  const death = new Promise<'dead'>((resolve) => {
    ended = () => resolve('dead');
  });
  const disarm = arm(() => {
    ended();
    return new Promise<never>(() => {});
  });
  const first = await Promise.race([verify(purchase, code), death]);
  disarm();
  expect(first).toBe('dead');
  expect(await verify(purchase, code)).toMatchObject({ status: 'already_bound' });
  expect(await open(purchase)).toMatchObject({ status: 'already_bound' });
}

/** Each way the one Stripe call, or what stands before it, is lost. */
const LOSSES: Array<[string, (purchase: Purchase) => Promise<void>]> = [
  [
    'the process ends after the bind and before the ids',
    (purchase) => verifyUntilDeath(purchase, onceBound),
  ],
  [
    'the process ends just before the Stripe call',
    (purchase) =>
      verifyUntilDeath(purchase, (die) => {
        fake.intercept(isAnnotate, die);
        return () => fake.clearIntercepts();
      }),
  ],
  [
    'Stripe answers 503',
    async (purchase) => {
      fake.intercept(isAnnotate, () => stripeError(503));
      expect(await confirm(purchase)).toEqual({ http: 200, status: 'verified' });
      fake.clearIntercepts();
    },
  ],
  [
    'the fetch throws',
    async (purchase) => {
      fake.intercept(isAnnotate, () => {
        throw new TypeError('fetch failed');
      });
      expect(await confirm(purchase)).toEqual({ http: 200, status: 'verified' });
      fake.clearIntercepts();
    },
  ],
  [
    'the read after the bind fails',
    async (purchase) => {
      const code = await codeFor(purchase);
      const disarm = onceBound(async () => {
        throw new Error('connection lost');
      });
      expect(await verify(purchase, code)).toEqual({ http: 500, status: 'no_pending' });
      disarm();
    },
  ],
];

describe('withBoundFamily', () => {
  const object = { id: 'sub_named', metadata: {} };

  it.each([
    ['names a family', 'customer.subscription.updated', { familyId: 'family-1' }],
    ['names a family', 'customer.subscription.deleted', { familyId: 'family-1' }],
    ['is a new subscription', 'customer.subscription.created', {}],
    ['is a paid invoice', 'invoice.paid', {}],
    ['is a checkout', 'checkout.session.completed', {}],
  ])('hands on an event that %s (%s) as it came, with no query', async (_why, type, metadata) => {
    const database = new Proxy({} as Database, {
      get() {
        throw new Error('queried');
      },
    });
    const event = { type, data: { object: { ...object, metadata } } };

    expect(await withBoundFamily(database, event)).toBe(event);
  });

  it('asks for one that names none', async () => {
    const event = { type: 'customer.subscription.updated', data: { object } };
    const query = vi.spyOn(test.client, 'query');

    expect(await withBoundFamily(test.database, event)).toBe(event);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe.each(FLAG_SETS)('flags: %s', (_name, flags) => {
  beforeEach(() => setEnv(flags));

  describe.each(LOSSES)('%s', (_loss, lose) => {
    it('a cancel ends the plan, and one notice is owed', async () => {
      const purchase = await buy();
      await lose(purchase);
      expect(subscription(purchase.subscriptionId).metadata).toEqual({});
      expect(await familyOf(purchase)).toMatchObject({
        planTier: 'plus',
        stripeSubscriptionId: purchase.subscriptionId,
        stripeCustomerId: purchase.customerId,
      });

      later(60);
      await expectCancelReaches(purchase);
    });

    it('a move to Max arrives', async () => {
      const purchase = await buy();
      await lose(purchase);
      later(60);

      expect(await moveToMax(purchase.subscriptionId)).toEqual({ status: 'applied' });

      expect(await planOf(purchase)).toBe('family');
    });

    it('a second purchase is refused and canceled, and its own cancel ends nothing', async () => {
      const first = await buy();
      await lose(first);
      later(120);
      const second = await buy('plus', first.phone);

      expect(await confirm(second)).toEqual({ http: 200, status: 'already_subscribed' });

      expect(subscription(second.subscriptionId).status).toBe('canceled');
      expect(subscription(first.subscriptionId).status).toBe('active');
      expect((await familyOf(first)).stripeSubscriptionId).toBe(first.subscriptionId);
      expect(await cancel(second.subscriptionId)).toEqual({ status: 'unbound' });
      expect(await planOf(first)).toBe('plus');
      expect(await cancelNotices(first)).toEqual([]);
    });

    it('a family on Free with the ids of an old plan holds the new ones', async () => {
      const old = await seedFamily(test.database);
      const purchase = await buy();
      await test.database.insert(schema.parentChannels).values({
        userId: old.parentUserId,
        familyId: old.familyId,
        kind: 'sms',
        phoneE164Encrypted: encryptString(purchase.phone),
        phoneE164Hash: phoneBlindIndex(purchase.phone),
        verifiedAt: new Date('2026-11-01T00:00:00Z'),
      });
      await test.database
        .update(schema.families)
        .set({
          stripeSubscriptionId: `sub_old${serial}`,
          stripeCustomerId: `cus_old${serial}`,
        })
        .where(eq(schema.families.id, old.familyId));
      await lose(purchase);

      expect(await familyOf(purchase)).toMatchObject({
        id: old.familyId,
        planTier: 'plus',
        stripeSubscriptionId: purchase.subscriptionId,
        stripeCustomerId: purchase.customerId,
      });
      later(60);
      await expectCancelReaches(purchase);
    });
  });

  describe('guards', () => {
    async function healthy(): Promise<Purchase> {
      const purchase = await buy();
      expect(await confirm(purchase)).toEqual({ http: 200, status: 'verified' });
      expect(subscription(purchase.subscriptionId).metadata.familyId).toBe(
        (await familyOf(purchase)).id,
      );
      expect(await annotateEcho(purchase.subscriptionId)).toEqual({ status: 'applied' });
      return purchase;
    }

    /** The subscription in a message Stripe made before Hale wrote the family into it. */
    const unnamed = ({ subscriptionId }: Purchase) => ({
      ...snapshot(subscriptionId),
      metadata: {},
    });

    it('with every call answered, a cancel ends the plan, and one notice is owed', async () => {
      const purchase = await healthy();
      later(60);
      await expectCancelReaches(purchase);
    });

    it.each([
      ['off', 0],
      ['on', 1],
    ])(
      'a checkout.session.completed after a move to Max changes nothing (FUNNEL_ATTRIBUTION %s)',
      async (funnel, sent) => {
        setEnv({
          FUNNEL_ATTRIBUTION_ENABLED: String(funnel === 'on'),
          META_CAPI_ENABLED: 'true',
        });
        const purchase = await healthy();
        later(60);
        expect(await moveToMax(purchase.subscriptionId)).toEqual({ status: 'applied' });
        // Stripe sends line_items only on a read that expands them.
        const { line_items, ...session } = checkoutSession(purchase);
        const late = {
          id: `evt_late_${purchase.subscriptionId}`,
          type: 'checkout.session.completed',
          created: nowSeconds() - 60,
          livemode: true,
          data: {
            object: { ...session, amount_total: 5900, currency: 'cad' },
          },
        };

        expect(await redeliver(late)).toEqual({ status: 'unbound' });
        expect(await redeliver(late)).toEqual({ status: 'unbound' });

        expect(await planOf(purchase)).toBe('family');
        expect(metaPosts.map((purchaseEvent) => purchaseEvent.event_id)).toEqual(
          Array(sent).fill(checkoutEventId(purchase.sessionId)),
        );
      },
    );

    it('an `updated` from before the bind, after a move to Max, changes nothing', async () => {
      const purchase = await buy();
      const before = { object: unnamed(purchase), created: nowSeconds() };
      later(60);
      expect(await confirm(purchase)).toMatchObject({ status: 'verified' });
      later(60);
      expect(await moveToMax(purchase.subscriptionId)).toEqual({ status: 'applied' });

      expect(await deliver('customer.subscription.updated', before.object, before.created)).toEqual(
        { status: 'unbound' },
      );

      expect(await planOf(purchase)).toBe('family');
    });

    it.each(['updated', 'created'])('a late `%s` after the cancel grants nothing', async (kind) => {
      const purchase = await healthy();
      later(60);
      await expectCancelReaches(purchase);

      expect(await deliver(`customer.subscription.${kind}`, unnamed(purchase))).toEqual({
        status: 'unbound',
      });

      expect(await planOf(purchase)).toBe('free');
    });

    it('a `created` that names no family grants nothing while the plan is paid', async () => {
      const purchase = await healthy();

      expect(await deliver('customer.subscription.created', unnamed(purchase))).toEqual({
        status: 'unbound',
      });

      expect(await planOf(purchase)).toBe('plus');
    });

    it('the cancel of a duplicate’s subscription leaves the family on its plan', async () => {
      const first = await healthy();
      later(120);
      const second = await buy('plus', first.phone);
      expect(await confirm(second)).toMatchObject({ status: 'already_subscribed' });

      expect(await cancel(second.subscriptionId)).toEqual({ status: 'unbound' });

      expect(await planOf(first)).toBe('plus');
      expect((await familyOf(first)).stripeSubscriptionId).toBe(first.subscriptionId);
    });

    it('ids that cannot be written for any other reason leave no bind, and the same code binds', async () => {
      const purchase = await buy();
      const code = await codeFor(purchase);
      const transaction = test.client.transaction.bind(test.client);
      const spy = vi.spyOn(test.client, 'transaction').mockImplementation((callback) =>
        transaction((tx) => {
          const query = tx.query.bind(tx);
          return callback(
            Object.assign(Object.create(tx), {
              query: (...args: Parameters<typeof query>) => {
                if (IDS_WRITE.test(args[0])) throw new Error('connection lost');
                return query(...args);
              },
            }),
          );
        }),
      );
      expect(await verify(purchase, code)).toEqual({ http: 500, status: 'no_pending' });
      await expect(familyOf(purchase)).rejects.toThrow('bound to no family');
      spy.mockRestore();

      expect(await verify(purchase, code)).toEqual({ http: 200, status: 'verified' });

      expect((await familyOf(purchase)).stripeSubscriptionId).toBe(purchase.subscriptionId);
    });

    it('a customer id already on another family does not undo the bind', async () => {
      const other = await seedFamily(test.database);
      const purchase = await buy();
      await test.database
        .update(schema.families)
        .set({ stripeCustomerId: purchase.customerId })
        .where(eq(schema.families.id, other.familyId));

      expect(await confirm(purchase)).toEqual({ http: 200, status: 'verified' });

      expect(await familyOf(purchase)).toMatchObject({ planTier: 'plus', stripeCustomerId: null });
      expect(vi.mocked(console.warn).mock.calls.map(([line]) => line)).toContainEqual({
        event: 'pricing_checkout_stripe_ids_unrecorded',
        name: 'error',
      });
    });

    it('a customer id already on another family does not cost the family its subscription id', async () => {
      const other = await seedFamily(test.database);
      const purchase = await buy();
      await test.database
        .update(schema.families)
        .set({ stripeCustomerId: purchase.customerId })
        .where(eq(schema.families.id, other.familyId));

      await confirm(purchase);

      expect((await familyOf(purchase)).stripeSubscriptionId).toBe(purchase.subscriptionId);
    });

    /** The code binds `purchase` between the webhook's lookup of its family and its last write. */
    async function readWhileTheCodeBinds(purchase: Purchase, event: unknown) {
      const code = await codeFor(purchase);
      const query = test.client.query.bind(test.client);
      let binding = false;
      const spy = vi.spyOn(test.client, 'query').mockImplementation((async (
        ...args: Parameters<typeof query>
      ) => {
        const result = await query(...args);
        if (BOUND_READ.test(args[0]) && !binding) {
          binding = true;
          expect(await verify(purchase, code)).toEqual({ http: 200, status: 'verified' });
        }
        return result;
      }) as typeof test.client.query);
      const answer = await redeliver(event);
      spy.mockRestore();
      return answer;
    }

    /** Stripe's event about `purchase` from before Hale wrote the family into it. */
    const unnamedEvent = (purchase: Purchase, kind: 'deleted' | 'updated', change: object) => ({
      id: `evt_race_${purchase.subscriptionId}`,
      type: `customer.subscription.${kind}`,
      created: nowSeconds() + 1,
      livemode: true,
      data: { object: { ...snapshot(purchase.subscriptionId), ...change } },
    });

    it('a cancel read while the code binds is asked for again, and ends the plan', async () => {
      const purchase = await buy();
      const canceled = unnamedEvent(purchase, 'deleted', {
        status: 'canceled',
        cancellation_details: { reason: 'cancellation_requested' },
      });

      expect(await readWhileTheCodeBinds(purchase, canceled)).toEqual({
        status: 'retry',
        reason: 'purchase_bound',
      });
      expect(await planOf(purchase)).toBe('plus');

      subscription(purchase.subscriptionId).status = 'canceled';
      later(60);
      expect(await redeliver(canceled)).toEqual({ status: 'applied' });
      expect(await planOf(purchase)).toBe('free');
      expect(await cancelNotices(purchase)).toEqual([purchase.subscriptionId]);
    });

    it('a change read while the code binds is not asked for again: later it could undo a newer one', async () => {
      const purchase = await buy();
      const [item] = subscription(purchase.subscriptionId).items.data;
      const changed = unnamedEvent(purchase, 'updated', {
        items: { data: [{ ...item, price: { id: MAX } }] },
      });

      expect(await readWhileTheCodeBinds(purchase, changed)).toEqual({ status: 'unbound' });

      expect(await planOf(purchase)).toBe('plus');
    });

    it('a subscription no /pricing purchase was bound from is not looked up', async () => {
      const other = await seedFamily(test.database);
      const purchase = await buy();
      await test.database
        .update(schema.families)
        .set({ planTier: 'family', stripeSubscriptionId: purchase.subscriptionId })
        .where(eq(schema.families.id, other.familyId));

      expect(await deliver('customer.subscription.updated', unnamed(purchase))).toEqual({
        status: 'unbound',
      });

      const [kept] = await test.database
        .select({ planTier: schema.families.planTier })
        .from(schema.families)
        .where(eq(schema.families.id, other.familyId));
      expect(kept?.planTier).toBe('family');
    });

    it('a subscription id already on another family: the bind stands, and that family keeps its plan', async () => {
      const other = await seedFamily(test.database);
      const purchase = await buy();
      await test.database
        .update(schema.families)
        .set({ planTier: 'family', stripeSubscriptionId: purchase.subscriptionId })
        .where(eq(schema.families.id, other.familyId));
      fake.intercept(isAnnotate, () => stripeError(503));

      expect(await confirm(purchase)).toEqual({ http: 200, status: 'verified' });
      later(60);
      expect(await cancel(purchase.subscriptionId)).toEqual({ status: 'unbound' });

      expect(await planOf(purchase)).toBe('plus');
      const [kept] = await test.database
        .select({ planTier: schema.families.planTier })
        .from(schema.families)
        .where(eq(schema.families.id, other.familyId));
      expect(kept?.planTier).toBe('family');
    });
  });
});
