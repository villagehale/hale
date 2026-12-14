import { createHmac } from 'node:crypto';
import { schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { BUYER_PROOF, BUYER_PROOF_HASH } from '~/lib/testing/checkout-buyer';
import {
  type FakeStripe,
  type FakeStripeCall,
  createFakeStripe,
  neverAnswers,
  stripeError,
} from '~/lib/testing/fake-stripe';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { POST as openRoute } from '../../app/api/billing/pricing-checkout/open/route';
import { POST as verifyRoute } from '../../app/api/billing/pricing-checkout/verify/route';
import { GET as deleteSweep } from '../../app/api/cron/delete-sweep/route';
import { GET as failurePage } from '../../app/api/cron/failure-page/route';
import { POST as webhookRoute } from '../../app/api/webhooks/[provider]/route';

vi.mock('~/lib/db', () => ({ db: () => test.database }));

/** What was handed to the platform to finish after the answer. */
const background = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('@vercel/functions', () => ({
  waitUntil: (task: Promise<unknown>) => {
    background.push(task);
  },
}));

/**
 * VIL-835 · a family on a paid plan buys again on /pricing, and the cancel of the second
 * subscription does not land. The real open, verify, webhook, failure-page and delete-sweep
 * routes, every migration on pglite, and only `fetch` stubbed.
 */

const PLUS = 'price_plus_annual_test';
const MAX = 'price_max_annual_test';
const WEBHOOK_SECRET = 'whsec_fixture';
vi.setConfig({ testTimeout: 30_000 });

const NOW = new Date('2026-11-30T14:00:00.000Z');
const MINUTE = 60;
const HOUR = 3_600;
const DAY = 86_400;
const RECANCEL_ENV = 'DUPLICATE_PURCHASE_RECANCEL_ENABLED';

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
  [RECANCEL_ENV]: 'false',
};
const FLAG_SETS: Array<[string, Record<string, string>]> = [
  ['all off', {}],
  ['REVOKE only', REVOKE],
  ['CLEAR only', CLEAR],
  ['all on', ALL_ON],
];

let test: TestDb;
let fake: FakeStripe;
let texts: string[];
let pages: Array<{ at: number; text: string }>;
/** Every cancel that reached Stripe, a repeat included. */
let asks: string[];
let slackUp: boolean;
let serial = 0;

beforeAll(async () => {
  test = await createTestDb();
});

afterAll(async () => {
  await test.close();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  await test.exec('truncate table families, users, rate_limits, stripe_billing_events cascade');
  await test.database.delete(schema.pricingCheckoutPayments);
  fake = createFakeStripe();
  texts = [];
  pages = [];
  asks = [];
  slackUp = true;
  background.length = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { host, pathname } = new URL(String(input));
    if (host === 'api.stripe.com') {
      init?.signal?.throwIfAborted();
      if (init?.method !== 'DELETE') return fake.fetch(input, init);
      const id = pathname.replace('/v1/subscriptions/', '');
      asks.push(id);
      // Stripe answers 404 to the cancel of a subscription that is already canceled.
      if (fake.subscriptions.get(id)?.status === 'canceled') {
        return stripeError(404, 'resource_missing');
      }
      return fake.fetch(input, init);
    }
    if (host === 'slack.example.test') {
      if (!slackUp) return new Response('no', { status: 500 });
      pages.push({ at: Date.now(), text: JSON.parse(String(init?.body)).text });
      return new Response('ok');
    }
    const code = String(init?.body).match(/Your Hale verification code is (\d+)\./)?.[1];
    if (!code) throw new Error(`a test reached ${host}`);
    texts.push(code);
    return Response.json({ chat: { id: 'chat-1', message: { id: 'msg-1' } } }, { status: 201 });
  });
  setEnv({
    ...ALL_OFF,
    APP_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
    CRON_SECRET: 'cron_fixture',
    VERCEL_ENV: 'production',
    // The failure-page cron pages a production email lane that is not exactly
    // `true`. This suite asserts its own pages, so the lane stays on.
    EMAIL_ALERT_ENABLED: 'true',
    OPS_SLACK_WEBHOOK_URL: 'https://slack.example.test/hook',
    STRIPE_SECRET_KEY: 'sk_test_fake',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: PLUS,
    STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: MAX,
    LINQ_API_KEY: 'linq_fixture',
    LINQ_FROM_E164: '+14165550199',
    NEXT_PUBLIC_POSTHOG_KEY: '',
    POSTHOG_PROJECT_API_KEY: '',
  });
  for (const level of ['warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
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
  phone: string;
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
  const subscriptionId = `sub_dup${serial}`;
  const session = fake.checkoutSessions.get(sessionId);
  if (!session) throw new Error(`no ${sessionId}`);
  session.customer = `cus_dup${serial}`;
  fake.completeCheckout(sessionId, subscriptionId, phone);
  fake.addPaidInvoice({
    subscriptionId,
    invoiceId: `in_dup${serial}`,
    chargeId: `ch_dup${serial}`,
    paymentIntentId: `pi_dup${serial}`,
    periodStart: nowSeconds(),
    periodEnd: nowSeconds() + 365 * DAY,
  });
  return { sessionId, subscriptionId, phone };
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

/** The verify request, and what ends with it when the process does. */
async function verifyUntilDeath(
  purchase: Purchase,
  arm: (die: () => Promise<never>) => void,
): Promise<void> {
  const code = await codeFor(purchase);
  let ended = () => {};
  const death = new Promise<'dead'>((resolve) => {
    ended = () => resolve('dead');
  });
  arm(() => {
    ended();
    return new Promise<never>(() => {});
  });
  expect(await Promise.race([verify(purchase, code), death])).toBe('dead');
  fake.clearIntercepts();
  expect(await verify(purchase, code)).toMatchObject({ status: 'already_bound' });
}

function subscription(id: string) {
  const row = fake.subscriptions.get(id);
  if (!row) throw new Error(`no ${id}`);
  return row;
}

const statusOf = ({ subscriptionId }: Purchase) => subscription(subscriptionId).status;

/** A cancel that Stripe carries out with no word to Hale. */
function endAtStripe(purchase: Purchase, status = 'canceled'): void {
  subscription(purchase.subscriptionId).status = status;
}

async function deliverDeleted(subscriptionId: string) {
  serial += 1;
  const body = JSON.stringify({
    id: `evt_dup${serial}`,
    type: 'customer.subscription.deleted',
    created: nowSeconds(),
    livemode: true,
    data: { object: structuredClone(subscription(subscriptionId)) },
  });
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
  return res.json();
}

const asCron = () =>
  new Request('https://app.example.test/api/cron', {
    headers: { authorization: 'Bearer cron_fixture' },
  });

async function cron() {
  const res = await failurePage(asCron());
  return { http: res.status, ...((await res.json()) as { duplicatePurchases?: unknown }) };
}

async function cronAfter(seconds: number) {
  later(seconds);
  return cron();
}

const counts = (over: Record<string, number> = {}) => ({
  ended: 0,
  open: 0,
  busy: 0,
  failed: 0,
  ...over,
});

async function familyOf({ sessionId }: Purchase) {
  const [row] = await test.database
    .select({ family: schema.families, boundAt: schema.pricingCheckoutPayments.boundAt })
    .from(schema.pricingCheckoutPayments)
    .innerJoin(
      schema.families,
      eq(schema.families.id, schema.pricingCheckoutPayments.boundFamilyId),
    )
    .where(eq(schema.pricingCheckoutPayments.stripeSessionId, sessionId));
  if (!row) throw new Error('the purchase is bound to no family');
  return row.family;
}

async function setFamily(
  purchase: Purchase,
  values: Partial<typeof schema.families.$inferInsert>,
): Promise<void> {
  const { id } = await familyOf(purchase);
  await test.database.update(schema.families).set(values).where(eq(schema.families.id, id));
}

/** What the failure-page cron has on record of a subscription having ended. */
async function endedRows() {
  return test.database
    .select({
      familyId: schema.auditLog.familyId,
      actor: schema.auditLog.actor,
      targetTable: schema.auditLog.targetTable,
      targetId: schema.auditLog.targetId,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.actionTaken, 'billing_subscription_ended'));
}

async function expectOnRecord(duplicate: Purchase): Promise<void> {
  const { id } = await familyOf(duplicate);
  expect(await endedRows()).toEqual([
    {
      familyId: id,
      actor: 'system',
      targetTable: 'families',
      targetId: id,
      after: { subscriptionId: duplicate.subscriptionId, reason: 'duplicate_purchase' },
    },
  ]);
}

async function leases() {
  return test.database
    .select({ identifier: schema.rateLimits.identifier })
    .from(schema.rateLimits)
    .where(eq(schema.rateLimits.route, 'billing:duplicate-purchase'));
}

const pageText = (familyId: string, transition = 'same_plan') =>
  `Hale: ops page. site checkout_duplicate_payment. transition ${transition}. ref ${familyId}.`;

const pageTexts = () => pages.map((page) => page.text);

const isCancel = ({ method }: FakeStripeCall) => method === 'DELETE';

const isRead =
  ({ subscriptionId }: Purchase) =>
  ({ method, path }: FakeStripeCall) =>
    method === 'GET' && path === `/v1/subscriptions/${subscriptionId}`;

/** A family on Plus, and its second purchase, paid and waiting for its code. */
async function paidTwice(tier: 'plus' | 'family' = 'plus') {
  const first = await buy();
  expect(await confirm(first)).toEqual({ http: 200, status: 'verified' });
  later(120);
  const duplicate = await buy(tier, first.phone);
  return { first, duplicate };
}

/** Each way the one cancel of the confirmation is lost. */
const LOSSES: Array<[string, (duplicate: Purchase) => Promise<void>]> = [
  [
    'the process ends before the cancel leaves',
    (duplicate) => verifyUntilDeath(duplicate, (die) => fake.intercept(isCancel, die)),
  ],
  ['Stripe answers 503', (duplicate) => refusedWhile(duplicate, () => stripeError(503))],
  ['Stripe answers 429', (duplicate) => refusedWhile(duplicate, () => stripeError(429))],
  [
    'the network throws',
    (duplicate) =>
      refusedWhile(duplicate, () => {
        throw new TypeError('fetch failed');
      }),
  ],
  [
    'Stripe has no key',
    async (duplicate) => {
      const code = await codeFor(duplicate);
      setEnv({ STRIPE_SECRET_KEY: '' });
      expect(await verify(duplicate, code)).toEqual({ http: 200, status: 'already_subscribed' });
      setEnv({ STRIPE_SECRET_KEY: 'sk_test_fake' });
    },
  ],
];

async function refusedWhile(duplicate: Purchase, respond: () => Response): Promise<void> {
  fake.intercept(isCancel, respond);
  expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });
  fake.clearIntercepts();
}

const lost503 = (duplicate: Purchase) => refusedWhile(duplicate, () => stripeError(503));

/** A family whose duplicate is confirmed and still live at Stripe. */
async function openDuplicate(tier: 'plus' | 'family' = 'plus') {
  const made = await paidTwice(tier);
  await lost503(made.duplicate);
  asks.length = 0;
  return { ...made, familyId: (await familyOf(made.duplicate)).id };
}

describe.each(FLAG_SETS)('refund flags: %s', (_set, flags) => {
  beforeEach(() => setEnv(flags));

  describe.each([
    ['on', 'true'],
    ['off', 'false'],
  ])('recancel %s', (_state, recancel) => {
    const on = recancel === 'true';
    beforeEach(() => setEnv({ [RECANCEL_ENV]: recancel }));

    it('the healthy pass: one cancel, on record, and thirty hours of crons add nothing', async () => {
      const { first, duplicate } = await paidTwice();

      expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });

      expect(asks).toEqual([duplicate.subscriptionId]);
      await expectOnRecord(duplicate);
      for (let run = 0; run < 10; run += 1) {
        expect(await cronAfter(3 * HOUR)).toMatchObject({ duplicatePurchases: counts() });
      }
      expect(asks).toEqual([duplicate.subscriptionId]);
      await expectOnRecord(duplicate);
      expect(pages).toEqual([]);
      expect(statusOf(first)).toBe('active');
      expect(statusOf(duplicate)).toBe('canceled');
    });

    it.each(LOSSES)('%s: the next run hears of it', async (_loss, lose) => {
      const { first, duplicate } = await paidTwice();
      await lose(duplicate);
      asks.length = 0;
      expect(statusOf(duplicate)).toBe('active');

      await cronAfter(5 * MINUTE);

      expect(statusOf(first)).toBe('active');
      if (on) {
        expect(asks).toEqual([duplicate.subscriptionId]);
        expect(statusOf(duplicate)).toBe('canceled');
        await expectOnRecord(duplicate);
        expect(pages).toEqual([]);
      } else {
        expect(asks).toEqual([]);
        expect(statusOf(duplicate)).toBe('active');
        expect(await endedRows()).toEqual([]);
        expect(pageTexts()).toEqual([pageText((await familyOf(duplicate)).id)]);
      }
    });

    it('the co-parent’s own number', async () => {
      const first = await buy();
      await confirm(first);
      const { id: familyId } = await familyOf(first);
      const [user] = await test.database
        .insert(schema.users)
        .values({ externalAuthId: `co-parent-${serial}`, email: null, name: null })
        .returning();
      if (!user) throw new Error('no co-parent');
      const phone = nextPhone();
      await test.database
        .insert(schema.familyMembers)
        .values({ familyId, userId: user.id, role: 'co_parent' });
      await test.database.insert(schema.parentChannels).values({
        userId: user.id,
        familyId,
        kind: 'sms',
        phoneE164Encrypted: encryptString(phone),
        phoneE164Hash: phoneBlindIndex(phone),
        verifiedAt: new Date(),
      });
      const duplicate = await buy('plus', phone);
      await verifyUntilDeath(duplicate, (die) => fake.intercept(isCancel, die));

      await cronAfter(5 * MINUTE);

      expect(statusOf(first)).toBe('active');
      expect(statusOf(duplicate)).toBe(on ? 'canceled' : 'active');
      if (on) await expectOnRecord(duplicate);
      expect(pageTexts()).toEqual(on ? [] : [pageText(familyId)]);
    });

    it('the process ends after Stripe’s yes: settled by a read, with no second cancel', async () => {
      const { duplicate } = await paidTwice();
      await verifyUntilDeath(duplicate, (die) =>
        fake.intercept(isCancel, () => {
          endAtStripe(duplicate);
          return die();
        }),
      );
      expect(await endedRows()).toEqual([]);

      expect(await cronAfter(5 * MINUTE)).toMatchObject({
        duplicatePurchases: counts({ ended: 1 }),
      });

      expect(asks).toEqual([duplicate.subscriptionId]);
      await expectOnRecord(duplicate);
      expect(pages).toEqual([]);
    });

    it('the answer to a cancel that landed is lost: the confirmation’s own read settles it', async () => {
      const { duplicate } = await paidTwice();
      fake.intercept(isCancel, () => {
        endAtStripe(duplicate);
        return stripeError(404, 'resource_missing');
      });

      expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });

      await expectOnRecord(duplicate);
    });

    it('the audit row cannot be written: the parent’s answer stands, and the next run writes it', async () => {
      const { duplicate } = await paidTwice();
      const code = await codeFor(duplicate);
      const query = test.client.query.bind(test.client);
      const spy = vi.spyOn(test.client, 'query').mockImplementation(((
        ...args: Parameters<typeof query>
      ) => {
        if (/insert into audit_log/.test(args[0])) throw new Error('connection lost');
        return query(...args);
      }) as typeof test.client.query);
      expect(await verify(duplicate, code)).toEqual({ http: 200, status: 'already_subscribed' });
      spy.mockRestore();
      expect(await endedRows()).toEqual([]);

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([duplicate.subscriptionId]);
      await expectOnRecord(duplicate);
      expect(pages).toEqual([]);
    });

    it('a `deleted` that lands before the cancel answers changes nothing', async () => {
      const { first, duplicate } = await paidTwice();
      fake.duringDelete(async (id) => {
        expect(await deliverDeleted(id)).toEqual({ status: 'unbound' });
      });

      expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });

      const [row] = await test.database
        .select()
        .from(schema.pricingCheckoutPayments)
        .where(eq(schema.pricingCheckoutPayments.stripeSessionId, duplicate.sessionId));
      expect(row).toMatchObject({ endedAt: null, boundFamilyId: (await familyOf(first)).id });
      expect(row?.boundAt).not.toBeNull();
      await expectOnRecord(duplicate);
      expect(await familyOf(first)).toMatchObject({
        planTier: 'plus',
        stripeSubscriptionId: first.subscriptionId,
      });
    });

    it('Stripe refuses for hours: one page an hour at most, until it shows the end', async () => {
      const { duplicate, familyId } = await openDuplicate();
      fake.intercept(isCancel, () => stripeError(503));

      for (let run = 0; run < 24; run += 1) {
        expect(await cronAfter(10 * MINUTE)).toMatchObject({
          duplicatePurchases: counts({ open: 1 }),
        });
      }

      expect(asks).toHaveLength(on ? 24 : 0);
      expect(await endedRows()).toEqual([]);
      expect(pages.length).toBeGreaterThanOrEqual(2);
      expect(new Set(pageTexts())).toEqual(new Set([pageText(familyId)]));
      pages.slice(1).forEach((page, i) => {
        expect(page.at - (pages[i]?.at ?? 0)).toBeGreaterThanOrEqual(HOUR * 1000);
      });

      // Stripe is back. With the flag off, the person who was paged cancels it by hand.
      fake.clearIntercepts();
      if (!on) endAtStripe(duplicate);
      const before = pages.length;
      expect(await cronAfter(5 * MINUTE)).toMatchObject({
        duplicatePurchases: counts({ ended: 1 }),
      });
      for (let run = 0; run < 3; run += 1) await cronAfter(HOUR);
      expect(statusOf(duplicate)).toBe('canceled');
      await expectOnRecord(duplicate);
      expect(pages).toHaveLength(before);
    });

    it('two families in one hour are two pages', async () => {
      const one = await openDuplicate();
      const two = await openDuplicate();
      fake.intercept(isCancel, () => stripeError(503));
      // Neither another site's page of the family, nor another route's row, is this page.
      await test.database.insert(schema.rateLimits).values(
        [
          ['ops:page', `checkout_session_unexpired:${one.familyId}`],
          ['ops:another', `checkout_duplicate_payment:${one.familyId}`],
        ].map(([route = '', identifier = '']) => ({
          route,
          identifier,
          windowStart: NOW,
          count: 1,
        })),
      );

      await cronAfter(5 * MINUTE);

      expect(new Set(pageTexts())).toEqual(
        new Set([pageText(one.familyId), pageText(two.familyId)]),
      );
      expect(pages).toHaveLength(2);
    });

    it('a page Slack refused is tried again by the next run', async () => {
      const { familyId } = await openDuplicate();
      fake.intercept(isCancel, () => stripeError(503));
      slackUp = false;
      await cronAfter(5 * MINUTE);
      expect(pages).toEqual([]);
      slackUp = true;

      await cronAfter(5 * MINUTE);

      expect(pageTexts()).toEqual([pageText(familyId)]);
    });

    it('a Stripe that cannot be read has shown nothing: no cancel, one page', async () => {
      const { duplicate, familyId } = await openDuplicate();
      fake.intercept(isRead(duplicate), () => stripeError(404, 'resource_missing'));

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([]);
      expect(statusOf(duplicate)).toBe('active');
      expect(await endedRows()).toEqual([]);
      expect(pageTexts()).toEqual([pageText(familyId)]);
    });

    it.each(['active', 'incomplete', 'unpaid', 'paused'])(
      'Stripe takes the cancel and still shows the duplicate `%s`: not done, and paged',
      async (status) => {
        const { duplicate, familyId } = await openDuplicate();
        fake.intercept(isCancel, () => {
          endAtStripe(duplicate, status);
          return Response.json({ ...subscription(duplicate.subscriptionId), status: 'canceled' });
        });

        for (let run = 0; run < 3; run += 1) await cronAfter(2 * HOUR);

        expect(asks).toHaveLength(on ? 3 : 0);
        expect(await endedRows()).toEqual([]);
        expect(pageTexts()).toEqual(Array(3).fill(pageText(familyId)));
      },
    );

    it('Stripe takes the cancel and then shows no status: not done, and no row', async () => {
      const { duplicate } = await paidTwice();
      fake.intercept(isCancel, () => Response.json({ id: duplicate.subscriptionId }));
      fake.intercept(isRead(duplicate), () => Response.json({ id: duplicate.subscriptionId }));

      expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });

      expect(await endedRows()).toEqual([]);
    });

    it('the same at the confirmation: no row says it ended', async () => {
      const { duplicate } = await paidTwice();
      fake.intercept(isCancel, () =>
        Response.json({ ...subscription(duplicate.subscriptionId), cancel_at_period_end: true }),
      );

      expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });

      expect(asks).toEqual([duplicate.subscriptionId]);
      expect(await endedRows()).toEqual([]);
    });

    it.each(['canceled', 'incomplete_expired', 'unpaid', 'incomplete', 'paused', 'past_due'])(
      'the plan on the family’s row is `%s` at Stripe while the row says paid: no cancel, one page',
      async (status) => {
        const { first, duplicate, familyId } = await openDuplicate();
        endAtStripe(first, status);

        for (let run = 0; run < 3; run += 1) await cronAfter(15 * MINUTE);

        expect(asks).toEqual([]);
        expect(statusOf(duplicate)).toBe('active');
        expect(pageTexts()).toEqual([pageText(familyId)]);
      },
    );

    it.each([
      ['is gone from Stripe', () => stripeError(404, 'resource_missing')],
      ['cannot be read', () => stripeError(503)],
      ['comes with no status', () => Response.json({ id: 'sub_x' })],
    ])('the plan on the family’s row %s: no cancel, one page', async (_why, respond) => {
      const { first, duplicate, familyId } = await openDuplicate();
      fake.intercept(isRead(first), respond);

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([]);
      expect(statusOf(duplicate)).toBe('active');
      expect(pageTexts()).toEqual([pageText(familyId)]);
    });

    it.each([
      ['at the end of its period', { cancel_at_period_end: true }],
      ['on a day', { cancel_at: 1_900_000_000 }],
    ])('the plan on the family’s row is set to end %s: no cancel, one page', async (_when, end) => {
      const { first, duplicate, familyId } = await openDuplicate();
      Object.assign(subscription(first.subscriptionId), end);

      for (let run = 0; run < 3; run += 1) await cronAfter(15 * MINUTE);

      expect(asks).toEqual([]);
      expect(statusOf(duplicate)).toBe('active');
      expect(pageTexts()).toEqual([pageText(familyId)]);
    });

    it('a plan that is `trialing` at Stripe is live', async () => {
      const { first, duplicate } = await openDuplicate();
      endAtStripe(first, 'trialing');

      await cronAfter(5 * MINUTE);

      expect(statusOf(duplicate)).toBe(on ? 'canceled' : 'active');
    });

    it('the family is on Free by the next run: no cancel, one page', async () => {
      const { duplicate, familyId } = await openDuplicate();
      await setFamily(duplicate, { planTier: 'free' });

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([]);
      expect(statusOf(duplicate)).toBe('active');
      expect(pageTexts()).toEqual([pageText(familyId, 'other_plan')]);
    });

    it('the family moved to another plan between two runs: it is that plan that counts', async () => {
      const { first, duplicate, familyId } = await openDuplicate();
      const moved = await buy('family');
      await setFamily(duplicate, {
        planTier: 'family',
        stripeSubscriptionId: moved.subscriptionId,
      });
      endAtStripe(first);

      await cronAfter(5 * MINUTE);

      expect(statusOf(moved)).toBe('active');
      expect(statusOf(duplicate)).toBe(on ? 'canceled' : 'active');
      expect(pageTexts()).toEqual(on ? [] : [pageText(familyId, 'other_plan')]);
    });

    it('the family now holds the duplicate itself: no cancel, one page', async () => {
      const { duplicate, familyId } = await openDuplicate();
      await setFamily(duplicate, { stripeSubscriptionId: duplicate.subscriptionId });

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([]);
      expect(statusOf(duplicate)).toBe('active');
      expect(pageTexts()).toEqual([pageText(familyId)]);
    });

    it('the family’s row holds no subscription: no cancel, one page', async () => {
      const { duplicate, familyId } = await openDuplicate();
      await setFamily(duplicate, { stripeSubscriptionId: null });

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([]);
      expect(pageTexts()).toEqual([pageText(familyId)]);
      expect(fake.calls.map(({ path }) => path)).not.toContain('/v1/subscriptions/null');
    });

    it('a Plus family that bought Max is told as another plan', async () => {
      const { duplicate, familyId } = await openDuplicate('family');
      fake.intercept(isCancel, () => stripeError(503));

      await cronAfter(5 * MINUTE);

      expect(statusOf(duplicate)).toBe('active');
      expect(pageTexts()).toEqual([pageText(familyId, 'other_plan')]);
    });

    it('there is no key for hours: paged, and nothing is asked', async () => {
      const { familyId } = await openDuplicate();
      setEnv({ STRIPE_SECRET_KEY: '' });

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([]);
      expect(pageTexts()).toEqual([pageText(familyId)]);
    });

    it.each([
      ['under two minutes ago', 2 * MINUTE],
      ['three days ago', 72 * HOUR],
    ])('confirmed %s: never touched and never paged', async (_when, seconds) => {
      const { duplicate } = await openDuplicate();
      const since = fake.calls.length;

      expect(await cronAfter(seconds)).toMatchObject({ duplicatePurchases: counts() });

      expect(asks).toEqual([]);
      expect(fake.calls).toHaveLength(since);
      expect(statusOf(duplicate)).toBe('active');
      expect(pages).toEqual([]);
    });

    it.each([
      ['two minutes', 2 * MINUTE + 1],
      ['three days less a second', 72 * HOUR - 1],
    ])('confirmed %s ago: heard', async (_when, seconds) => {
      await openDuplicate();

      expect(await cronAfter(seconds)).toMatchObject({
        duplicatePurchases: counts(on ? { ended: 1 } : { open: 1 }),
      });
    });

    it('a duplicate that names no subscription has nothing to ask about', async () => {
      const { duplicate } = await openDuplicate();
      await test.database
        .update(schema.pricingCheckoutPayments)
        .set({ stripeSubscriptionId: null })
        .where(eq(schema.pricingCheckoutPayments.stripeSessionId, duplicate.sessionId));

      expect(await cronAfter(5 * MINUTE)).toMatchObject({ duplicatePurchases: counts() });
    });

    it('a purchase that is no duplicate, or has no family yet, is never touched', async () => {
      const first = await buy();
      await confirm(first);
      await codeFor(await buy());
      // On the row of a family that has since moved, it is a different id that is live.
      const other = await buy();
      await setFamily(first, { stripeSubscriptionId: other.subscriptionId });

      expect(await cronAfter(5 * MINUTE)).toMatchObject({ duplicatePurchases: counts() });

      expect(asks).toEqual([]);
      expect(pages).toEqual([]);
    });

    it('another family’s duplicate and another subscription’s end are not this purchase’s', async () => {
      const { duplicate } = await openDuplicate();
      const { id: familyId } = await familyOf(duplicate);
      const other = await seedFamily(test.database);
      const ended = (id: string, subscriptionId: string) => ({
        familyId: id,
        actor: 'system',
        actionTaken: 'billing_subscription_ended' as const,
        targetTable: 'families',
        targetId: id,
        after: { subscriptionId, reason: 'family_erasure' },
      });
      await test.database
        .insert(schema.auditLog)
        .values([ended(other.familyId, duplicate.subscriptionId), ended(familyId, 'sub_another')]);
      const bought = await buy();
      await confirm(bought);
      await test.database.insert(schema.auditLog).values({
        familyId: other.familyId,
        actor: other.parentUserId,
        actionTaken: 'pricing_checkout_duplicate',
        targetTable: 'families',
        targetId: other.familyId,
        after: { sessionId: bought.sessionId },
      });

      expect(await cronAfter(5 * MINUTE)).toMatchObject({
        duplicatePurchases: counts(on ? { ended: 1 } : { open: 1 }),
      });

      expect(asks).toEqual(on ? [duplicate.subscriptionId] : []);
      const own = { subscriptionId: duplicate.subscriptionId, reason: 'duplicate_purchase' };
      const rows = await endedRows();
      expect(rows.filter((row) => row.familyId === familyId).map((row) => row.after)).toEqual(
        on
          ? [{ subscriptionId: 'sub_another', reason: 'family_erasure' }, own]
          : [{ subscriptionId: 'sub_another', reason: 'family_erasure' }],
      );
    });

    it('two crons at once: one cancel, one row, one page', async () => {
      const { duplicate, familyId } = await openDuplicate();
      later(5 * MINUTE);
      let second: unknown;
      fake.beforeRead(isRead(duplicate), async () => {
        second = await cron();
      });

      const first = await cron();

      expect(second).toMatchObject({ duplicatePurchases: counts({ busy: 1 }) });
      expect(first).toMatchObject({
        duplicatePurchases: counts(on ? { ended: 1 } : { open: 1 }),
      });
      expect(asks).toEqual(on ? [duplicate.subscriptionId] : []);
      if (on) await expectOnRecord(duplicate);
      expect(pageTexts()).toEqual(on ? [] : [pageText(familyId)]);
      expect(await leases()).toEqual([]);
    });

    it('two crons at once, the second while the cancel is at Stripe: one cancel, one row', async () => {
      const { duplicate } = await openDuplicate();
      later(5 * MINUTE);
      fake.intercept(
        isCancel,
        async () => {
          await cron();
          endAtStripe(duplicate);
          return Response.json(subscription(duplicate.subscriptionId));
        },
        1,
      );

      await cron();

      expect(asks).toEqual(on ? [duplicate.subscriptionId] : []);
      if (on) await expectOnRecord(duplicate);
    });

    it('a run that listed the purchase before another settled it adds no cancel and no row', async () => {
      const { duplicate } = await openDuplicate();
      endAtStripe(duplicate);
      later(5 * MINUTE);
      const query = test.client.query.bind(test.client);
      let listed = false;
      const spy = vi.spyOn(test.client, 'query').mockImplementation((async (
        ...args: Parameters<typeof query>
      ) => {
        const result = await query(...args);
        if (!listed && /from "pricing_checkout_payments".*audit_log confirmed/s.test(args[0])) {
          listed = true;
          await cron();
        }
        return result;
      }) as typeof test.client.query);

      await cron();
      spy.mockRestore();

      expect(listed).toBe(true);
      expect(asks).toEqual([]);
      await expectOnRecord(duplicate);
    });

    it('a run that died with the purchase in hand holds it for two minutes and no longer', async () => {
      const { duplicate } = await openDuplicate();
      later(5 * MINUTE);
      const [row] = await test.database
        .select({ id: schema.pricingCheckoutPayments.id })
        .from(schema.pricingCheckoutPayments)
        .where(eq(schema.pricingCheckoutPayments.stripeSessionId, duplicate.sessionId));
      let died = () => {};
      const death = new Promise<void>((resolve) => {
        died = resolve;
      });
      fake.intercept(isRead(duplicate), () => {
        died();
        return new Promise<never>(() => {});
      });
      void cron();
      await death;
      fake.clearIntercepts();
      expect(await leases()).toEqual([{ identifier: row?.id }]);

      expect(await cronAfter(2 * MINUTE)).toMatchObject({
        duplicatePurchases: counts({ busy: 1 }),
      });
      expect(asks).toEqual([]);
      expect(await cronAfter(1)).toMatchObject({
        duplicatePurchases: counts(on ? { ended: 1 } : { open: 1 }),
      });
      expect(asks).toEqual(on ? [duplicate.subscriptionId] : []);
      expect(await leases()).toEqual([]);
    });

    it('a run that was overtaken does not let go of what another now holds', async () => {
      const { duplicate } = await openDuplicate();
      endAtStripe(duplicate);
      const held: Array<() => void> = [];
      let reached = () => {};
      fake.intercept(isRead(duplicate), () => {
        reached();
        return new Promise<Response>((resolve) => {
          held.push(() => resolve(Response.json(subscription(duplicate.subscriptionId))));
        });
      });
      const runUntilRead = async (seconds: number) => {
        const read = new Promise<void>((resolve) => {
          reached = resolve;
        });
        const run = cronAfter(seconds);
        await read;
        return run.then.bind(run);
      };

      const first = await runUntilRead(5 * MINUTE);
      const second = await runUntilRead(2 * MINUTE + 1);
      held[0]?.();
      await first(() => undefined);
      expect(await leases()).toHaveLength(1);
      held[1]?.();
      await second(() => undefined);

      expect(await leases()).toEqual([]);
      await expectOnRecord(duplicate);
    });

    it('one read that never answers costs its own five seconds, not the run', async () => {
      const one = await openDuplicate();
      const two = await openDuplicate();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === 5_000 ? 50 : ms));
      fake.intercept(isRead(one.duplicate), neverAnswers);
      if (!on) endAtStripe(two.duplicate);

      expect(await cronAfter(5 * MINUTE)).toMatchObject({
        duplicatePurchases: counts({ open: 1, ended: 1 }),
      });

      expect(statusOf(two.duplicate)).toBe('canceled');
    });

    it('one purchase that cannot be settled does not hide the next', async () => {
      const one = await openDuplicate();
      const two = await openDuplicate();
      const query = test.client.query.bind(test.client);
      let thrown = false;
      const spy = vi.spyOn(test.client, 'query').mockImplementation(((
        ...args: Parameters<typeof query>
      ) => {
        if (!thrown && /insert into "rate_limits".*do update/s.test(args[0])) {
          thrown = true;
          throw new Error('connection lost');
        }
        return query(...args);
      }) as typeof test.client.query);

      expect(await cronAfter(5 * MINUTE)).toMatchObject({
        http: 200,
        duplicatePurchases: counts(on ? { failed: 1, ended: 1 } : { failed: 1, open: 1 }),
      });
      spy.mockRestore();

      expect(statusOf(one.duplicate)).toBe('active');
      expect(statusOf(two.duplicate)).toBe(on ? 'canceled' : 'active');
    });

    it('the purchases that cannot be read fail nothing the cron has already done', async () => {
      await openDuplicate();
      const query = test.client.query.bind(test.client);
      const spy = vi.spyOn(test.client, 'query').mockImplementation(((
        ...args: Parameters<typeof query>
      ) => {
        if (/audit_log confirmed/.test(args[0])) throw new TypeError('names a parent');
        return query(...args);
      }) as typeof test.client.query);

      expect(await cronAfter(5 * MINUTE)).toMatchObject({
        http: 200,
        ok: true,
        droppedNotices: 0,
        duplicatePurchases: 'failed',
      });
      spy.mockRestore();
    });

    it('a Stripe that never answers is given up on, and every duplicate is still paged', async () => {
      const made = [];
      for (let i = 0; i < 6; i += 1) made.push(await openDuplicate());
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms / 50));
      const since = fake.calls.length;
      fake.intercept(() => true, neverAnswers);

      expect(await cronAfter(5 * MINUTE)).toMatchObject({
        http: 200,
        duplicatePurchases: counts({ open: 6 }),
      });

      // Twelve seconds for all of them, five for each call.
      expect(fake.calls.length - since).toBeLessThanOrEqual(3);
      expect(new Set(pageTexts())).toEqual(new Set(made.map(({ familyId }) => pageText(familyId))));
    });

    it('asks for this subscription alone, at the pinned version, with no money moved', async () => {
      const { duplicate } = await paidTwice();

      await confirm(duplicate);

      const [ask, ...more] = fake.calls.filter(isCancel);
      expect(more).toEqual([]);
      expect(ask?.path).toBe(`/v1/subscriptions/${duplicate.subscriptionId}`);
      expect(Object.fromEntries(new URLSearchParams(ask?.body ?? ''))).toEqual({
        prorate: 'false',
        invoice_now: 'false',
      });
      expect(ask?.headers.get('stripe-version')).toBe('2026-11-18.endive');
      expect(ask?.signal).not.toBeNull();
      expect(fake.refundPosts()).toEqual([]);
    });

    describe('with ONE_OPEN_CHECKOUT on', () => {
      beforeEach(() => setEnv({ ONE_OPEN_CHECKOUT_ENABLED: 'true' }));

      it('the confirmation’s page and the cron’s are never in one hour', async () => {
        vi.setSystemTime(new Date('2026-11-30T14:56:00.000Z'));
        const { duplicate } = await paidTwice();
        fake.intercept(isCancel, () => stripeError(503));
        expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });
        for (const task of background.splice(0)) await task;
        const { id: familyId } = await familyOf(duplicate);
        expect(pageTexts()).toEqual([pageText(familyId)]);

        for (let run = 0; run < 12; run += 1) await cronAfter(5 * MINUTE - 1);
        expect(pageTexts()).toEqual([pageText(familyId)]);

        for (let run = 0; run < 8; run += 1) await cronAfter(15 * MINUTE);
        expect(pages.length).toBeGreaterThanOrEqual(2);
        expect((pages[1]?.at ?? 0) - (pages[0]?.at ?? 0)).toBeGreaterThanOrEqual(HOUR * 1000);
      });

      it('a healthy duplicate is paged once, by the confirmation', async () => {
        const { duplicate } = await paidTwice();

        expect(await confirm(duplicate)).toEqual({ http: 200, status: 'already_subscribed' });
        for (const task of background.splice(0)) await task;
        for (let hour = 0; hour < 4; hour += 1) await cronAfter(HOUR);

        expect(pages).toHaveLength(1);
        await expectOnRecord(duplicate);
      });
    });
  });

  describe('the family is erased', () => {
    const endsBilling = 'STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED' in flags;

    async function erase(purchase: Purchase) {
      await setFamily(purchase, { scheduledDeletionAt: new Date(Date.now() - 1000) });
      const res = await deleteSweep(asCron());
      return (await res.json()) as { ok: boolean; erased: number };
    }

    const erasedPage = (familyId: string, subscriptionId: string) =>
      `Hale: a family was erased while Stripe may still bill it. Cancel its subscriptions by hand. reason duplicate_purchase_open. metadata.familyId ${familyId}. on file ${subscriptionId}.`;

    it('with its duplicate open: the duplicate is ended, or #ops hears its id once', async () => {
      const { duplicate, familyId } = await openDuplicate();

      expect(await erase(duplicate)).toMatchObject({ ok: true, erased: 1 });

      for (let run = 0; run < 3; run += 1) {
        expect(await cronAfter(5 * MINUTE)).toMatchObject({ duplicatePurchases: counts() });
      }
      expect(statusOf(duplicate)).toBe(endsBilling ? 'canceled' : 'active');
      expect(pageTexts()).toEqual(
        endsBilling ? [] : [erasedPage(familyId, duplicate.subscriptionId)],
      );
      const left = await test.database
        .select({ id: schema.rateLimits.id })
        .from(schema.rateLimits)
        .where(sql`${schema.rateLimits.identifier} like ${`%${familyId}%`}`);
      expect(left).toEqual([]);
    });

    it('with its duplicate open past the sweep’s three days: the same', async () => {
      const { duplicate, familyId } = await openDuplicate();
      later(30 * DAY);

      await erase(duplicate);
      await cronAfter(5 * MINUTE);

      expect(statusOf(duplicate)).toBe(endsBilling ? 'canceled' : 'active');
      expect(pageTexts()).toEqual(
        endsBilling ? [] : [erasedPage(familyId, duplicate.subscriptionId)],
      );
    });

    it('with its duplicate open, and a Stripe that will not end it', async () => {
      const { duplicate, familyId } = await openDuplicate();
      fake.intercept(isCancel, () => stripeError(503));

      // A family Stripe still bills is kept while its erasure can wait, and the run hears of it.
      expect(await erase(duplicate)).toMatchObject({ erased: endsBilling ? 0 : 1 });
      if (endsBilling) {
        expect(await cronAfter(5 * MINUTE)).toMatchObject({
          duplicatePurchases: counts({ open: 1 }),
        });
        expect(pageTexts()).toContain(pageText(familyId));
        later(8 * DAY);
        pages.length = 0;
        expect(await (await deleteSweep(asCron())).json()).toMatchObject({ erased: 1 });
      }
      await cronAfter(5 * MINUTE);

      expect(statusOf(duplicate)).toBe('active');
      const named = pageTexts().filter((text) => text.includes(duplicate.subscriptionId));
      expect(named).toHaveLength(1);
      expect(named[0]).toContain('a family was erased while Stripe may still bill it');
    });

    it('with its duplicate on record as ended: nothing is owed', async () => {
      const { duplicate } = await paidTwice();
      await confirm(duplicate);

      expect(await erase(duplicate)).toMatchObject({ ok: true, erased: 1 });
      await cronAfter(5 * MINUTE);

      expect(pages).toEqual([]);
    });

    it('with a duplicate that names no subscription: there is nothing to name', async () => {
      const { duplicate } = await openDuplicate();
      await test.database
        .update(schema.pricingCheckoutPayments)
        .set({ stripeSubscriptionId: null })
        .where(eq(schema.pricingCheckoutPayments.stripeSessionId, duplicate.sessionId));

      await erase(duplicate);
      await cronAfter(5 * MINUTE);

      expect(pages).toEqual([]);
    });

    it('with one purchase and no duplicate: nothing is owed', async () => {
      const first = await buy();
      await confirm(first);

      expect(await erase(first)).toMatchObject({ ok: true, erased: 1 });
      await cronAfter(5 * MINUTE);

      expect(pages).toEqual([]);
    });

    it('its owed page is recorded with the delete of the row that names the subscription', async () => {
      if (endsBilling) return;
      const { duplicate } = await openDuplicate();
      const transaction = test.client.transaction.bind(test.client);
      const spy = vi.spyOn(test.client, 'transaction').mockImplementation((callback) =>
        transaction((tx) => {
          const query = tx.query.bind(tx);
          vi.spyOn(tx, 'query').mockImplementation(((...args: Parameters<typeof query>) => {
            if (/insert into "rate_limits"/.test(args[0])) throw new Error('connection lost');
            return query(...args);
          }) as typeof tx.query);
          return callback(tx);
        }),
      );

      expect(await erase(duplicate)).toMatchObject({ ok: false });
      spy.mockRestore();

      const kept = await test.database
        .select({ id: schema.pricingCheckoutPayments.id })
        .from(schema.pricingCheckoutPayments)
        .where(
          and(
            eq(schema.pricingCheckoutPayments.stripeSessionId, duplicate.sessionId),
            eq(schema.pricingCheckoutPayments.boundFamilyId, (await familyOf(duplicate)).id),
          ),
        );
      expect(kept).toHaveLength(1);
    });

    it('a family is erased between the list and its turn: nothing is asked and nothing is paged here', async () => {
      const { duplicate } = await openDuplicate();
      later(5 * MINUTE);
      fake.beforeRead(isRead(duplicate), async () => {
        await test.database.delete(schema.pricingCheckoutPayments);
        await test.database.delete(schema.families);
      });
      setEnv({ [RECANCEL_ENV]: 'true' });

      expect(await cron()).toMatchObject({ duplicatePurchases: counts({ open: 1 }) });

      expect(asks).toEqual([]);
      expect(pages).toEqual([]);
    });
  });
});

describe('the flag', () => {
  it.each(['true\n', 'TRUE', '1', 'on', ' true', ''])(
    'asks for nothing at the value %j',
    async (value) => {
      const { duplicate, familyId } = await openDuplicate();
      setEnv({ [RECANCEL_ENV]: value });

      await cronAfter(5 * MINUTE);

      expect(asks).toEqual([]);
      expect(statusOf(duplicate)).toBe('active');
      expect(pageTexts()).toEqual([pageText(familyId)]);
    },
  );
});
