import { QUERY_TIMEOUT_MS, schema } from '@hale/db';
import { type SQL, and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeFunnelSender } from '~/lib/analytics/funnel.testkit';
import { FakeOtpSender } from '~/lib/channels/otp-sender';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { pageOps } from '~/lib/monitoring/failure-page';
import {
  type FakeStripe,
  type FakeStripeCall,
  createFakeStripe,
  neverAnswers,
  stripeError,
} from '~/lib/testing/fake-stripe';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  BUYER_PROOF,
  BUYER_PROOF_HASH,
  sendAsBuyer,
  verifyAsBuyer,
} from '~/lib/testing/checkout-buyer';
import { POST as planRoute } from '../../app/api/billing/checkout/route';
import { POST as verifyRoute } from '../../app/api/billing/pricing-checkout/verify/route';
import { POST as joinRoute } from '../../app/api/promo/join/checkout/route';
import { createBillingCheckout } from './create-checkout';
import { requestPromoJoinCode, smsExternalAuthId, verifyPromoJoinCode } from './new-visitor-join';
import { type PurchaseGuard, createOneOpenCheckout, purchaseGuard } from './one-open-checkout';
import { recordPricingDirectCheckout } from './pricing-checkout';
import { retrievePricingCheckoutSnapshot } from './pricing-checkout-stripe';
import { PROMO_JOIN_COOKIE, signPromoJoinBinding } from './promo-join-cookie';
import {
  type CheckoutSessionParams,
  type StripeCheckoutClient,
  stripeCheckoutClientFromEnv,
} from './stripe-client';

// Who is signed in, for the one route that asks. Everything else takes its caller as input.
const signedIn = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('~/auth', () => ({
  auth: async () => (signedIn.userId ? { user: { id: signedIn.userId, email: null } } : null),
}));
vi.mock('~/lib/db', () => ({ db: () => test.database }));

/** What was handed to the platform to finish after the answer. */
const background = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('@vercel/functions', () => ({
  waitUntil: (task: Promise<unknown>) => {
    background.push(task);
  },
}));

/**
 * VIL-729 · at most one payable Checkout Session per family. Real checkout functions, real
 * Postgres (pglite, every migration), the real Stripe client over the in-memory Stripe, and
 * the real #ops pager with only its Slack post captured.
 */

const ENV_ON: Record<string, string | undefined> = { ONE_OPEN_CHECKOUT_ENABLED: 'true' };
const ENV_OFF: Record<string, string | undefined> = {};
const PLUS = 'price_plus_annual_test';
const MAX = 'price_max_annual_test';
const ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
const JOIN_PHONE = '+14165550142';
const JOIN_CODE = '731904';

let test: TestDb;
let fake: FakeStripe;
let client: StripeCheckoutClient;
let post: ReturnType<typeof vi.fn>;
let nextAuth = 0;

beforeAll(async () => {
  test = await createTestDb();
});

afterAll(async () => {
  await test.close();
});

beforeEach(async () => {
  // Every fake starts at cs_test_1, and a purchase row is unique by session.
  await test.database.delete(schema.pricingCheckoutPayments);
  vi.stubEnv('APP_ENCRYPTION_KEY', ENCRYPTION_KEY);
  background.length = 0;
  fake = createFakeStripe();
  const built = stripeCheckoutClientFromEnv({ STRIPE_SECRET_KEY: 'sk_test_fake' }, fake.fetch);
  if (!built) throw new Error('expected a configured Stripe client');
  client = built;
  post = vi.fn().mockResolvedValue('sent');
});

afterEach(async () => {
  await afterTheAnswer();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function afterTheAnswer(): Promise<void> {
  for (const task of background.splice(0)) await task;
}

interface Parent {
  familyId: string;
  userId: string;
  externalAuthId: string;
}

async function signedInParent(planTier: 'free' | 'plus' = 'free'): Promise<Parent> {
  const seeded = await seedFamily(test.database);
  nextAuth += 1;
  const externalAuthId = `google-sub-${nextAuth}`;
  await test.database
    .update(schema.users)
    .set({ externalAuthId })
    .where(eq(schema.users.id, seeded.parentUserId));
  if (planTier !== 'free') {
    await test.database
      .update(schema.families)
      .set({ planTier })
      .where(eq(schema.families.id, seeded.familyId));
  }
  return { familyId: seeded.familyId, userId: seeded.parentUserId, externalAuthId };
}

async function secondParent(familyId: string): Promise<Parent> {
  nextAuth += 1;
  const externalAuthId = `google-sub-${nextAuth}`;
  const [user] = await test.database
    .insert(schema.users)
    .values({ externalAuthId, email: null, name: null })
    .returning({ id: schema.users.id });
  if (!user) throw new Error('no users row');
  await test.database
    .insert(schema.familyMembers)
    .values({ familyId, userId: user.id, role: 'co_parent' });
  return { familyId, userId: user.id, externalAuthId };
}

function checkout(
  parent: Parent,
  priceId: string,
  env: Record<string, string | undefined> = ENV_ON,
  extra: Partial<Parameters<typeof createBillingCheckout>[0]> = {},
) {
  return createBillingCheckout({
    tier: priceId === MAX ? 'family' : 'plus',
    period: 'annual',
    priceId,
    externalAuthId: parent.externalAuthId,
    customerEmail: null,
    database: test.database,
    client,
    origin: 'https://app.example.test',
    marketingOrigin: 'https://www.example.test',
    env,
    page: (database, ops) => pageOps(database, ops, { post }),
    ...extra,
  });
}

/** The sessions a verb's rows name, and who each row says did it. */
async function closes(familyId: string, verb = 'billing_checkout_expired') {
  const rows = await test.database
    .select({ actor: schema.auditLog.actor, before: schema.auditLog.before })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, verb)))
    .orderBy(asc(schema.auditLog.occurredAt));
  return rows.map((row) => ({
    sessionId: (row.before as { sessionId?: string } | null)?.sessionId,
    actor: row.actor,
  }));
}

/** Stripe closes the session, and its answer is lost. */
function closedAndNeverAnswered(call: FakeStripeCall) {
  closeInStripe(call);
  return neverAnswers(call);
}

/** Stripe closes the session, and answers with an error. */
function closedAndAnswered500(call: FakeStripeCall) {
  closeInStripe(call);
  return stripeError(500);
}

function closeInStripe(call: FakeStripeCall): void {
  const session = fake.checkoutSessions.get(call.path.split('/')[4] ?? '');
  if (!session) throw new Error('expected a session to close');
  session.status = 'expired';
  session.url = null;
}

/** The first such statement after Stripe closed a session fails, which rolls everything back. */
function rollsBackOnceAfterTheClose(statement: RegExp): { done: () => boolean } {
  const from = fake.calls.length;
  let done = false;
  const original = test.client.transaction.bind(test.client);
  vi.spyOn(test.client, 'transaction').mockImplementation((callback) =>
    original((tx) => {
      const query = tx.query.bind(tx);
      return callback(
        Object.assign(Object.create(tx), {
          query: (text: string, ...rest: unknown[]) => {
            if (!done && fake.calls.slice(from).some(isExpire) && statement.test(text)) {
              done = true;
              throw new Error('connection lost');
            }
            return (query as (...args: unknown[]) => unknown)(text, ...rest);
          },
        }),
      );
    }),
  );
  return { done: () => done };
}

function creates(): number {
  return fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/checkout/sessions').length;
}

async function auditVerbs(familyId: string, verb: string): Promise<number> {
  const rows = await test.database
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, verb)));
  return rows.length;
}

/** The webhook's own row for a plan change. */
async function planUpdated(familyId: string, planTier: 'plus' | 'free') {
  await test.database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'family_plan_updated',
    targetTable: 'families',
    targetId: familyId,
    after: { planTier },
  });
}

/** Every statement `run` sends inside a transaction, as the driver sees it. */
async function statementsOf(run: () => Promise<void>): Promise<string[]> {
  const statements: string[] = [];
  const original = test.client.transaction.bind(test.client);
  const spy = vi.spyOn(test.client, 'transaction').mockImplementation((callback) =>
    original((tx) => {
      const query = tx.query.bind(tx);
      return callback(
        Object.assign(Object.create(tx), {
          query: (text: string, ...rest: unknown[]) => {
            statements.push(text);
            return (query as (...args: unknown[]) => unknown)(text, ...rest);
          },
        }),
      );
    }),
  );
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return statements;
}

const isRead = (c: { method: string; path: string }) =>
  c.method === 'GET' && c.path.startsWith('/v1/checkout/sessions/');
const isExpire = (c: { path: string }) => c.path.endsWith('/expire');
const isCreate = (c: { method: string; path: string }) =>
  c.method === 'POST' && c.path === '/v1/checkout/sessions';

/**
 * A statement that waits for the family row is canceled at QUERY_TIMEOUT_MS. The longest
 * line is a webhook behind a confirmation behind a checkout, so two limits and a second
 * for the queries have to fit in it.
 */
const LONGEST_STRIPE_LIMIT_MS = (QUERY_TIMEOUT_MS - 1_000) / 2;

/** Every time limit a request set, each cut short so a test need not wait it out. */
function shortLimits(): number[] {
  const limits: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    limits.push(ms);
    return timeout(250);
  });
  return limits;
}

/**
 * pglite has one connection, so no row is ever locked by another. Answers the checkout's
 * lock the way Postgres does while another transaction holds the row, `times` times.
 */
function familyRowHeldElsewhere(times: number): { asked: () => number } {
  let asked = 0;
  const original = test.client.transaction.bind(test.client);
  vi.spyOn(test.client, 'transaction').mockImplementation((callback) =>
    original((tx) => {
      const query = tx.query.bind(tx);
      return callback(
        Object.assign(Object.create(tx), {
          query: async (text: string, ...rest: unknown[]) => {
            const result = await (query as (...args: unknown[]) => Promise<{ rows: unknown[] }>)(
              text,
              ...rest,
            );
            if (!CHECKOUT_LOCK.test(text)) return result;
            asked += 1;
            return asked <= times ? { ...result, rows: [] } : result;
          },
        }),
      );
    }),
  );
  return { asked: () => asked };
}

const CHECKOUT_LOCK = /from "families".* for no key update skip locked$/is;
const CONFIRMATION_LOCK = /from "families".* for no key update$/is;

/** The sessions this path recorded on its audit rows, oldest first, with who opened each. */
async function recordedSessions(familyId: string) {
  const rows = await test.database
    .select({ actor: schema.auditLog.actor, after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, 'billing_checkout_started'),
      ),
    )
    .orderBy(asc(schema.auditLog.occurredAt));
  return rows
    .map((r) => ({ sessionId: (r.after as { sessionId?: string }).sessionId, actor: r.actor }))
    .filter((r) => r.sessionId !== undefined);
}

describe('ONE_OPEN_CHECKOUT_ENABLED on', () => {
  it('two requests at the same moment for the same price leave one payable session', async () => {
    const parent = await signedInParent();

    const [first, second] = await Promise.all([checkout(parent, PLUS), checkout(parent, PLUS)]);

    expect(first.status).toBe('created');
    expect(second.status).toBe('created');
    const payable = fake.payableCheckoutSessions(parent.familyId);
    expect(payable).toHaveLength(1);
    expect(creates()).toBe(1);
    const url = payable[0]?.url;
    expect(first).toEqual({ status: 'created', url });
    expect(second).toEqual({ status: 'created', url });
    const opened = { sessionId: payable[0]?.id, actor: parent.userId };
    expect(await recordedSessions(parent.familyId)).toEqual([opened, opened]);
  });

  it('a create Stripe fails is not replayed: asking again makes the checkout', async () => {
    const parent = await signedInParent();
    // Stripe saves a keyed POST's first response, a 500 included, and returns it to every
    // request that sends that key again, for at least 24 hours.
    const failedKeys = new Set<string>();
    fake.intercept(
      isCreate,
      (c) => {
        const key = c.headers.get('idempotency-key');
        if (key) failedKeys.add(key);
        return stripeError(500);
      },
      1,
    );
    fake.intercept(
      (c) => isCreate(c) && failedKeys.has(c.headers.get('idempotency-key') ?? ''),
      () => stripeError(500),
    );

    await expect(checkout(parent, PLUS)).rejects.toThrow(/create failed: 500/);
    const again = await checkout(parent, PLUS);

    expect(again.status).toBe('created');
    expect(fake.payableCheckoutSessions(parent.familyId)).toHaveLength(1);
  });

  it('decides under a row lock on the family, which is what makes Postgres take turns', async () => {
    // pglite runs one transaction at a time on its own, so the Promise.all above passes
    // with or without the lock. Real Postgres does not: the lock is the guarantee, so the
    // statement itself is observed, at the driver, inside the transaction.
    const parent = await signedInParent();
    const statements = await statementsOf(async () => {
      expect((await checkout(parent, PLUS)).status).toBe('created');
    });

    const lockedRead = statements.findIndex((s) => CHECKOUT_LOCK.test(s));
    expect(lockedRead).toBeGreaterThan(-1);
    const write = statements.findIndex((s) => /^insert into "audit_log"/i.test(s));
    expect(write).toBeGreaterThan(lockedRead);
  });

  it('a checkout that finds the family row held tries again, and gets its session', async () => {
    const parent = await signedInParent();
    const held = familyRowHeldElsewhere(2);

    expect((await checkout(parent, PLUS)).status).toBe('created');

    expect(held.asked()).toBe(3);
    expect(creates()).toBe(1);
    expect(await auditVerbs(parent.familyId, 'billing_checkout_started')).toBe(1);
  });

  it('a checkout whose family row stays held gives up before Stripe is asked anything', async () => {
    const parent = await signedInParent();
    familyRowHeldElsewhere(Number.POSITIVE_INFINITY);
    const waits: number[] = [];
    const later = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      return later(run, 0);
    }) as typeof setTimeout);

    await expect(checkout(parent, PLUS)).rejects.toThrow(/family is busy/);

    expect(fake.calls).toEqual([]);
    expect(await auditVerbs(parent.familyId, 'billing_checkout_started')).toBe(0);
    const waited = waits.reduce((sum, ms) => sum + ms, 0);
    expect(waited).toBeGreaterThanOrEqual(2 * 2_900);
    expect(waited).toBeLessThan(QUERY_TIMEOUT_MS);
  });

  it('a family erased since the request began is not_found, not busy', async () => {
    const parent = await signedInParent();

    const gone = createOneOpenCheckout({
      database: test.database,
      client,
      familyId: crypto.randomUUID(),
      userId: parent.userId,
      params: {} as CheckoutSessionParams,
      audit: {},
      page: (database, ops) => pageOps(database, ops, { post }),
    });

    expect(await gone).toEqual({ status: 'not_found' });
    expect(fake.calls).toEqual([]);
  });

  it('stamps its rows with the clock at the write, so the newest row is the last session made', async () => {
    // now() is when the transaction began, which is before it waited for the lock.
    const parent = await signedInParent();
    const statements = await statementsOf(async () => {
      await checkout(parent, PLUS);
      await checkout(parent, PLUS);
      await checkout(parent, MAX);
    });

    const inserts = statements.filter((s) => /^insert into "audit_log"/i.test(s));
    expect(inserts.map((s) => s.includes('clock_timestamp()'))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it('a request for another price expires the open session before it creates the new one', async () => {
    const parent = await signedInParent();
    const plus = await checkout(parent, PLUS);
    expect(plus.status).toBe('created');
    const [plusSession] = fake.payableCheckoutSessions(parent.familyId);
    if (!plusSession) throw new Error('expected the Plus session');

    const max = await checkout(parent, MAX);

    expect(max.status).toBe('created');
    expect(fake.checkoutSessions.get(plusSession.id)?.status).toBe('expired');
    const payable = fake.payableCheckoutSessions(parent.familyId);
    expect(payable.map((s) => s.metadata.priceId)).toEqual([MAX]);
    expect(max).toEqual({ status: 'created', url: payable[0]?.url });
    const expireAt = fake.calls.findIndex(
      (c) => c.method === 'POST' && c.path === `/v1/checkout/sessions/${plusSession.id}/expire`,
    );
    const secondCreateAt = fake.calls.findLastIndex(
      (c) => c.method === 'POST' && c.path === '/v1/checkout/sessions',
    );
    expect(expireAt).toBeGreaterThan(-1);
    expect(expireAt).toBeLessThan(secondCreateAt);
    expect(() => fake.completeCheckout(plusSession.id, 'sub_plus')).toThrow(/is not open/);
    expect(await auditVerbs(parent.familyId, 'billing_checkout_expired')).toBe(1);
    expect(await auditVerbs(parent.familyId, 'billing_checkout_started')).toBe(2);
  });

  it('Plus, then Max, then Plus leaves one payable session, at the Plus price', async () => {
    const parent = await signedInParent();

    await checkout(parent, PLUS);
    await checkout(parent, MAX);
    const last = await checkout(parent, PLUS);

    const payable = fake.payableCheckoutSessions(parent.familyId);
    expect(payable.map((s) => s.metadata.priceId)).toEqual([PLUS]);
    expect(last).toEqual({ status: 'created', url: payable[0]?.url });
    expect(creates()).toBe(3);
  });

  // A refusal clears the Meta cookies and the hale_attr cookie, which is where each of
  // these comes from.
  describe.each<
    [string, Pick<CheckoutSessionParams, 'adsContext' | 'attribution'>, Record<string, string>]
  >([
    ['the Meta browser id', { adsContext: { fbp: 'fb.1.1.2' } }, { fbp: 'fb.1.1.2' }],
    ['the Meta click id', { adsContext: { fbc: 'fb.1.1.click' } }, { fbc: 'fb.1.1.click' }],
    ['an ad click', { attribution: { fbclid: 'click' } }, { fbclid: 'click' }],
    ['a campaign', { attribution: { utm_source: 'poster' } }, { utm_source: 'poster' }],
  ])('a session that carries %s', (_what, measured, carried) => {
    it('is expired and replaced by one that carries none, once the parent refuses', async () => {
      const parent = await signedInParent();
      await checkout(parent, PLUS, ENV_ON, measured);
      const [consented] = fake.payableCheckoutSessions(parent.familyId);
      expect(consented?.metadata).toMatchObject(carried);

      const refused = await checkout(parent, PLUS);

      expect(consented?.status).toBe('expired');
      const payable = fake.payableCheckoutSessions(parent.familyId);
      expect(payable).toHaveLength(1);
      expect(refused).toEqual({ status: 'created', url: payable[0]?.url });
      for (const key of Object.keys(carried)) {
        expect(payable[0]?.metadata).not.toHaveProperty(key);
      }
      expect(await auditVerbs(parent.familyId, 'billing_checkout_expired')).toBe(1);
    });

    it('is the session the parent gets back while the consent stands, or before it was given', async () => {
      const consented = await signedInParent();
      await checkout(consented, PLUS, ENV_ON, measured);
      await checkout(consented, PLUS, ENV_ON, measured);
      expect(creates()).toBe(1);

      const later = await signedInParent();
      await checkout(later, PLUS);
      await checkout(later, PLUS, ENV_ON, measured);
      expect(creates()).toBe(2);
    });
  });

  it("a co-parent's request for the same price gets its own session, so the payer is theirs", async () => {
    const parent = await signedInParent();
    const coParent = await secondParent(parent.familyId);
    const mine = await checkout(parent, PLUS);
    const [mineSession] = fake.payableCheckoutSessions(parent.familyId);

    const theirs = await checkout(coParent, PLUS);

    expect(mine.status).toBe('created');
    expect(theirs.status).toBe('created');
    expect(fake.checkoutSessions.get(mineSession?.id ?? '')?.status).toBe('expired');
    const payable = fake.payableCheckoutSessions(parent.familyId);
    expect(payable).toHaveLength(1);
    expect(theirs).toEqual({ status: 'created', url: payable[0]?.url });
    const close = { sessionId: mineSession?.id, actor: coParent.userId };
    expect(await closes(parent.familyId, 'billing_checkout_expire_started')).toEqual([close]);
    expect(await closes(parent.familyId)).toEqual([close]);
  });

  it('a session paid before its webhook landed refuses a second checkout until that plan ends', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const [paid] = fake.payableCheckoutSessions(parent.familyId);
    if (!paid) throw new Error('expected the Plus session');
    fake.completeCheckout(paid.id, 'sub_paid_before_webhook');

    expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });
    expect(creates()).toBe(1);

    const subscription = fake.subscriptions.get('sub_paid_before_webhook');
    if (!subscription) throw new Error('expected the subscription');
    subscription.status = 'canceled';
    const again = await checkout(parent, MAX);
    expect(again.status).toBe('created');
    expect(creates()).toBe(2);
  });

  // The webhook keeps a family on a paid plan only while its subscription is active,
  // trialing or past_due; any other status puts it on Free, where it may buy again.
  // `incomplete` still blocks: its first payment may yet go through.
  it.each([
    ['unpaid', 'created'],
    ['paused', 'created'],
    ['past_due', 'already_paid'],
    ['incomplete', 'already_paid'],
  ])(
    'a paid session whose subscription is %s: the next checkout is %s',
    async (status, expected) => {
      const parent = await signedInParent();
      await checkout(parent, PLUS);
      const [paid] = fake.payableCheckoutSessions(parent.familyId);
      if (!paid) throw new Error('expected the Plus session');
      fake.completeCheckout(paid.id, `sub_${status}`);
      const subscription = fake.subscriptions.get(`sub_${status}`);
      if (!subscription) throw new Error('expected the subscription');
      subscription.status = status;

      expect((await checkout(parent, MAX)).status).toBe(expected);
    },
  );

  // A refund takes the plan away and can leave the subscription live in Stripe. The grant
  // landed, so the tier is the answer and this family is not locked out of buying again.
  it('a family whose plan was granted and then refunded can check out again', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const [paid] = fake.payableCheckoutSessions(parent.familyId);
    if (!paid) throw new Error('expected the Plus session');
    fake.completeCheckout(paid.id, 'sub_granted_then_refunded');
    expect(await checkout(parent, PLUS)).toEqual({ status: 'already_paid' });

    await planUpdated(parent.familyId, 'plus');
    await planUpdated(parent.familyId, 'free');

    expect((await checkout(parent, PLUS)).status).toBe('created');
  });

  it('an earlier plan, and its end, do not count as the grant of a session paid since', async () => {
    const parent = await signedInParent();
    await planUpdated(parent.familyId, 'plus');
    await planUpdated(parent.familyId, 'free');
    await checkout(parent, PLUS);
    const [paid] = fake.payableCheckoutSessions(parent.familyId);
    fake.completeCheckout(paid?.id ?? '', 'sub_bought_again');
    expect(await checkout(parent, PLUS)).toEqual({ status: 'already_paid' });

    await planUpdated(parent.familyId, 'free');
    expect(await checkout(parent, PLUS)).toEqual({ status: 'already_paid' });
  });

  it('counts a reused session once: one checkout_started for one session', async () => {
    const parent = await signedInParent();
    const { sender, sent } = createFakeFunnelSender();
    const env = { ...ENV_ON, FUNNEL_ATTRIBUTION_ENABLED: 'true' };
    await checkout(parent, PLUS, env, { funnel: sender });
    await checkout(parent, PLUS, env, { funnel: sender });
    expect(creates()).toBe(1);
    expect(sent.map((capture) => capture.event)).toEqual(['checkout_started']);
  });

  it('an expired session is replaced by a new one', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const [first] = fake.payableCheckoutSessions(parent.familyId);
    if (!first) throw new Error('expected the Plus session');
    first.status = 'expired';
    first.url = null;

    const again = await checkout(parent, PLUS);

    const payable = fake.payableCheckoutSessions(parent.familyId);
    expect(payable).toHaveLength(1);
    expect(again).toEqual({ status: 'created', url: payable[0]?.url });
    expect(await auditVerbs(parent.familyId, 'billing_checkout_expired')).toBe(0);
  });

  it('a checkout started while the flag was off does not hide the session opened with it on', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const [plusSession] = fake.payableCheckoutSessions(parent.familyId);
    await checkout(parent, PLUS, ENV_OFF);

    const max = await checkout(parent, MAX);

    expect(max.status).toBe('created');
    expect(fake.checkoutSessions.get(plusSession?.id ?? '')?.status).toBe('expired');
  });

  it('a family already on a paid plan is refused as on main, and Stripe is never called', async () => {
    const parent = await signedInParent('plus');

    expect(await checkout(parent, PLUS)).toEqual({ status: 'already_paid' });
    expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });
    expect(fake.calls).toHaveLength(0);
  });

  it('the new-visitor promo join holds the same rule for its pending family', async () => {
    const sender = new FakeOtpSender();
    expect(
      await requestPromoJoinCode(
        test.database,
        { phoneRaw: JOIN_PHONE },
        { sender, generateCode: () => JOIN_CODE },
      ),
    ).toEqual({ status: 'sent' });
    const verified = await verifyPromoJoinCode(test.database, {
      phoneRaw: JOIN_PHONE,
      code: JOIN_CODE,
    });
    if (verified.status !== 'ok') throw new Error(`join refused: ${verified.reason}`);
    const joiner: Parent = {
      familyId: verified.familyId,
      userId: verified.userId,
      externalAuthId: verified.externalAuthId,
    };
    const join = { familyId: joiner.familyId, cancelUrl: 'https://app.example.test/founding' };

    const [first, second] = await Promise.all([
      checkout(joiner, PLUS, ENV_ON, join),
      checkout(joiner, PLUS, ENV_ON, join),
    ]);
    expect(first).toEqual(second);
    expect(fake.payableCheckoutSessions(joiner.familyId)).toHaveLength(1);

    const max = await checkout(joiner, MAX, ENV_ON, join);
    const payable = fake.payableCheckoutSessions(joiner.familyId);
    expect(payable.map((s) => s.metadata.priceId)).toEqual([MAX]);
    expect(max).toEqual({ status: 'created', url: payable[0]?.url });
  });

  it('a session paid between the read and the expire answers already_paid, and pages nobody', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const [open] = fake.payableCheckoutSessions(parent.familyId);
    fake.intercept(
      (c) => c.path.endsWith('/expire'),
      () => {
        fake.completeCheckout(open?.id ?? '', 'sub_paid_meanwhile');
        return stripeError(400);
      },
      1,
    );

    expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });

    expect(creates()).toBe(1);
    expect(await pages()).toEqual([]);
  });

  it('an expire Stripe refuses leaves the first session the only one, and pages #ops', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    fake.intercept(
      (c) => c.method === 'POST' && c.path.endsWith('/expire'),
      () => stripeError(500),
    );

    await expect(checkout(parent, MAX)).rejects.toThrow(/open checkout session was not expired/);

    const payable = fake.payableCheckoutSessions(parent.familyId);
    expect(payable.map((s) => s.metadata.priceId)).toEqual([PLUS]);
    expect(creates()).toBe(1);
    expect(await pages()).toEqual([
      `Hale: ops page. site checkout_session_unexpired. ref ${parent.familyId}.`,
    ]);
    expect(await auditVerbs(parent.familyId, 'billing_checkout_expired')).toBe(0);
  });

  // A transaction that asks Stripe anything sets one limit for all of it. The first one
  // commits the close, the second does it, and an unanswered one is looked at once more.
  it.each([
    ['read', isRead, 1],
    ['expire', isExpire, 3],
    ['create', isCreate, 2],
  ] as const)(
    'a Stripe that never answers the %s makes nothing, and the next tap works',
    async (_step, match, transactions) => {
      const parent = await signedInParent();
      await checkout(parent, PLUS);
      const limits = shortLimits();
      fake.intercept(match, neverAnswers);

      const asked = fake.calls.length;
      await expect(checkout(parent, MAX)).rejects.toThrow();
      await afterTheAnswer();

      expect(limits).toHaveLength(transactions);
      expect(new Set(fake.calls.slice(asked).map((c) => c.signal)).size).toBe(transactions);
      expect(Math.max(...limits)).toBeLessThanOrEqual(LONGEST_STRIPE_LIMIT_MS);
      expect(await recordedSessions(parent.familyId)).toHaveLength(1);
      fake.clearIntercepts();
      expect((await checkout(parent, MAX)).status).toBe('created');
      expect(fake.payableCheckoutSessions(parent.familyId).map((s) => s.metadata.priceId)).toEqual([
        MAX,
      ]);
    },
  );
});

describe('ONE_OPEN_CHECKOUT_ENABLED on, every session Hale closed is named by one row', () => {
  const openSession = (familyId: string) => {
    const [open] = fake.payableCheckoutSessions(familyId);
    if (!open) throw new Error('expected an open session');
    return open;
  };

  const closeAsks = (familyId: string) => closes(familyId, 'billing_checkout_expire_started');

  /** A close that Stripe made, whose answer and whose later reads never came. */
  function losesTheCloseAndGoesDown(): void {
    shortLimits();
    fake.intercept(isExpire, (call) => {
      fake.intercept(isRead, neverAnswers);
      return closedAndNeverAnswered(call);
    });
  }

  it('a close Stripe made and answered with an error: the tap goes on, with one row', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    fake.intercept(isExpire, closedAndAnswered500, 1);

    expect((await checkout(parent, MAX)).status).toBe('created');

    expect(await closes(parent.familyId)).toEqual([{ sessionId: id, actor: parent.userId }]);
    expect(await pages()).toEqual([]);
  });

  it('a close whose answer is lost: one row once the answer is out, and no page', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    shortLimits();
    fake.intercept(isExpire, closedAndNeverAnswered, 1);

    await expect(checkout(parent, MAX)).rejects.toThrow(/was not expired/);

    expect(await pages()).toEqual([]);
    expect(await closes(parent.familyId)).toEqual([{ sessionId: id, actor: parent.userId }]);
    expect((await checkout(parent, MAX)).status).toBe('created');
    expect(await closes(parent.familyId)).toHaveLength(1);
  });

  it('a close whose answer is lost while Stripe stays down: the next tap, even another adult’s, writes the row', async () => {
    const parent = await signedInParent();
    const coParent = await secondParent(parent.familyId);
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    shortLimits();
    fake.intercept(isExpire, (call) => {
      fake.intercept(isRead, neverAnswers);
      return closedAndNeverAnswered(call);
    });

    await expect(checkout(parent, MAX)).rejects.toThrow(/was not expired/);
    expect(await pages()).toEqual([
      `Hale: ops page. site checkout_session_unexpired. ref ${parent.familyId}.`,
    ]);
    expect(await closes(parent.familyId)).toEqual([]);

    fake.clearIntercepts();
    expect((await checkout(coParent, MAX)).status).toBe('created');
    expect(await closes(parent.familyId)).toEqual([{ sessionId: id, actor: parent.userId }]);
  });

  it('a close whose transaction rolls back: what was asked is on record, and the next tap writes the row', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    const row = { sessionId: id, actor: parent.userId };
    const rolledBack = rollsBackOnceAfterTheClose(/^insert into "audit_log"/i);

    await expect(checkout(parent, MAX)).rejects.toThrow();

    expect(rolledBack.done()).toBe(true);
    expect(fake.checkoutSessions.get(id)?.status).toBe('expired');
    expect(await closes(parent.familyId)).toEqual([]);
    expect(await closes(parent.familyId, 'billing_checkout_expire_started')).toEqual([row]);
    expect((await checkout(parent, MAX)).status).toBe('created');
    await checkout(parent, MAX);
    expect(await closes(parent.familyId)).toEqual([row]);
  });

  async function askedToClose(
    parent: Parent,
    sessionId: string,
    occurredAt: Date | SQL = sql`clock_timestamp()`,
  ) {
    await test.database.insert(schema.auditLog).values({
      familyId: parent.familyId,
      actor: parent.userId,
      actionTaken: 'billing_checkout_expire_started',
      targetTable: 'families',
      targetId: parent.familyId,
      before: { sessionId },
      occurredAt,
    });
  }

  it('a close two adults asked for has one row, and it names the one who asked last', async () => {
    const parent = await signedInParent();
    const coParent = await secondParent(parent.familyId);
    await checkout(parent, PLUS);
    const open = openSession(parent.familyId);
    await askedToClose(parent, open.id, new Date(Date.now() - 2_000));
    await askedToClose(coParent, open.id, new Date(Date.now() - 1_000));
    await askedToClose(parent, open.id, new Date(Date.now() - 3_000));
    open.status = 'expired';

    await checkout(parent, PLUS);

    expect(await closes(parent.familyId)).toEqual([{ sessionId: open.id, actor: coParent.userId }]);
  });

  it('a close another adult had asked for names the adult whose request made it', async () => {
    const parent = await signedInParent();
    const coParent = await secondParent(parent.familyId);
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    fake.intercept(isExpire, () => stripeError(500), 1);
    await expect(checkout(coParent, PLUS)).rejects.toThrow(/was not expired/);
    await afterTheAnswer();
    expect(await closeAsks(parent.familyId)).toEqual([{ sessionId: id, actor: coParent.userId }]);
    expect(await checkout(parent, PLUS)).toEqual({
      status: 'created',
      url: openSession(parent.familyId).url,
    });
    shortLimits();
    fake.intercept(isExpire, closedAndNeverAnswered, 1);

    await expect(checkout(parent, MAX)).rejects.toThrow(/was not expired/);
    await afterTheAnswer();

    expect(await closeAsks(parent.familyId)).toEqual([
      { sessionId: id, actor: coParent.userId },
      { sessionId: id, actor: parent.userId },
    ]);
    expect(await closes(parent.familyId)).toEqual([{ sessionId: id, actor: parent.userId }]);
  });

  it('two adults who ask for the same close at once both get an answer, and one row says who made it', async () => {
    const parent = await signedInParent();
    const coParent = await secondParent(parent.familyId);
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    const expired = () => fake.calls.filter((c) => isExpire(c) && c.path.includes(id)).length;

    const both = await Promise.all([checkout(parent, MAX), checkout(coParent, MAX)]);

    expect(both.map((answer) => answer.status)).toEqual(['created', 'created']);
    expect(fake.payableCheckoutSessions(parent.familyId)).toHaveLength(1);
    const asks = (await closeAsks(parent.familyId)).filter((ask) => ask.sessionId === id);
    expect(asks).toHaveLength(2);
    expect(expired()).toBe(1);
    const rows = (await closes(parent.familyId)).filter((row) => row.sessionId === id);
    expect(rows).toEqual([asks[1]]);
  });

  it('an adult whose ask was overtaken by one that did nothing asks again, and is answered', async () => {
    const parent = await signedInParent();
    const coParent = await secondParent(parent.familyId);
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    // The other adult's request ends after its first row, as a process that dies does.
    const original = test.client.transaction.bind(test.client);
    const spy = vi.spyOn(test.client, 'transaction').mockImplementation(async (callback) => {
      spy.mockRestore();
      const answer = await original(callback);
      await askedToClose(coParent, id);
      return answer;
    });

    expect((await checkout(parent, MAX)).status).toBe('created');

    const mine = { sessionId: id, actor: parent.userId };
    const theirs = { sessionId: id, actor: coParent.userId };
    expect(await closeAsks(parent.familyId)).toEqual([mine, theirs, mine]);
    expect(await closes(parent.familyId)).toEqual([mine]);
  });

  it('an adult who asks again for a close Stripe refused them puts it on record once', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    fake.intercept(isExpire, () => stripeError(500), 1);
    await expect(checkout(parent, MAX)).rejects.toThrow(/was not expired/);

    expect((await checkout(parent, MAX)).status).toBe('created');

    expect(await closeAsks(parent.familyId)).toHaveLength(1);
    expect(await closes(parent.familyId)).toHaveLength(1);
  });

  it('a session another tap has closed and replaced since is not paged, and gets no second row', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    losesTheCloseAndGoesDown();
    const row = {
      familyId: parent.familyId,
      actor: parent.userId,
      targetTable: 'families',
      targetId: parent.familyId,
    };
    const original = test.client.transaction.bind(test.client);
    const spy = vi.spyOn(test.client, 'transaction').mockImplementation(async (callback) => {
      try {
        return await original(callback);
      } finally {
        if (fake.calls.some(isExpire)) {
          spy.mockRestore();
          await test.database.insert(schema.auditLog).values([
            { ...row, actionTaken: 'billing_checkout_expired', before: { sessionId: id } },
            {
              ...row,
              actionTaken: 'billing_checkout_started',
              after: { sessionId: 'cs_test_next' },
              occurredAt: new Date(Date.now() + 1_000),
            },
          ]);
        }
      }
    });

    await expect(checkout(parent, MAX)).rejects.toThrow(/was not expired/);

    expect(await pages()).toEqual([]);
    expect(await closes(parent.familyId)).toHaveLength(1);
  });

  // The answers of a tap that never reads the family's last session.
  it.each<[string, 'already_paid' | 'founding_only', (parent: Texting) => Promise<() => unknown>]>([
    [
      'an unconfirmed purchase refuses',
      'already_paid',
      async (parent) => {
        phones += 1;
        await direct.webhook(await direct.pay(`sub_refuses_${phones}`, parent.phone));
        return () => checkout(parent, MAX);
      },
    ],
    [
      'the holiday prices refuse',
      'founding_only',
      async (parent) => () =>
        checkout(
          parent,
          MAX,
          { ...ENV_ON, HOLIDAY_PROMO_ENABLED: 'true' },
          { now: new Date('2026-12-02T18:00:00.000Z') },
        ),
    ],
    [
      'a plan that landed after the first look refuses',
      'already_paid',
      async (parent) => () => {
        const original = test.client.transaction.bind(test.client);
        const spy = vi.spyOn(test.client, 'transaction').mockImplementation(async (callback) => {
          spy.mockRestore();
          await planIs(parent.familyId, 'plus');
          return original(callback);
        });
        return checkout(parent, MAX);
      },
    ],
  ])('the next tap writes the row when %s it', async (_who, status, refusedTap) => {
    const parent = await textingParent();
    await checkout(parent, PLUS);
    const { id } = openSession(parent.familyId);
    losesTheCloseAndGoesDown();
    await expect(checkout(parent, MAX)).rejects.toThrow(/was not expired/);
    await afterTheAnswer();
    expect(await closes(parent.familyId)).toEqual([]);
    fake.clearIntercepts();

    const tap = await refusedTap(parent);
    expect(await tap()).toEqual({ status });
    await afterTheAnswer();

    expect(await closes(parent.familyId)).toEqual([{ sessionId: id, actor: parent.userId }]);
  });

  it('what Stripe said of one session is never written of the next one', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const first = openSession(parent.familyId);
    await askedToClose(parent, first.id);
    await planIs(parent.familyId, 'plus');
    first.status = 'expired';
    // The family's next session is opened, and asked to close, after the read of this one.
    fake.beforeRead(isRead, async () => {
      await test.database.insert(schema.auditLog).values({
        familyId: parent.familyId,
        actor: parent.userId,
        actionTaken: 'billing_checkout_started',
        targetTable: 'families',
        targetId: parent.familyId,
        after: { sessionId: 'cs_test_next' },
      });
      await askedToClose(parent, 'cs_test_next');
    });

    expect(await checkout(parent, PLUS)).toEqual({ status: 'already_paid' });
    await afterTheAnswer();

    expect(fake.calls.filter(isRead)).toHaveLength(1);
    expect(await closes(parent.familyId)).toEqual([{ sessionId: first.id, actor: parent.userId }]);
  });

  it('a row another request writes while this one reads Stripe is not written twice', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    const open = openSession(parent.familyId);
    await askedToClose(parent, open.id);
    await planIs(parent.familyId, 'plus');
    open.status = 'expired';
    fake.beforeRead(isRead, async () => {
      await test.database.insert(schema.auditLog).values({
        familyId: parent.familyId,
        actor: parent.userId,
        actionTaken: 'billing_checkout_expired',
        targetTable: 'families',
        targetId: parent.familyId,
        before: { sessionId: open.id },
      });
    });

    expect(await checkout(parent, PLUS)).toEqual({ status: 'already_paid' });
    await afterTheAnswer();

    expect(fake.calls.filter(isRead)).toHaveLength(1);
    expect(await closes(parent.familyId)).toEqual([{ sessionId: open.id, actor: parent.userId }]);
  });

  it('a tap that asks for nothing to be closed puts nothing on record', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    await checkout(parent, PLUS);
    expect(await closes(parent.familyId, 'billing_checkout_expire_started')).toEqual([]);
    await checkout(parent, MAX);
    expect(await closes(parent.familyId, 'billing_checkout_expire_started')).toHaveLength(1);
  });

  // The session was asked to close, Stripe refused, and nobody asked again.
  it.each([
    ['one second before its 24 hours are up is Hale’s close', -1, 1],
    ['at its 24 hours is its own end', 0, 0],
  ])('a session found expired %s', async (_when, seconds, rows) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-02T18:00:00.000Z') });
    try {
      const parent = await signedInParent();
      await checkout(parent, PLUS);
      const open = openSession(parent.familyId);
      fake.intercept(isExpire, () => stripeError(500), 1);
      await expect(checkout(parent, MAX)).rejects.toThrow(/was not expired/);
      await afterTheAnswer();

      open.status = 'expired';
      vi.setSystemTime((open.expires_at + seconds) * 1000);

      expect((await checkout(parent, MAX)).status).toBe('created');
      expect(await closes(parent.familyId)).toHaveLength(rows);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session that ends between the read and the expire was not closed by Hale', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-02T18:00:00.000Z') });
    try {
      const parent = await signedInParent();
      await checkout(parent, PLUS);
      const open = openSession(parent.familyId);
      fake.intercept(
        isExpire,
        (call) => {
          closeInStripe(call);
          vi.setSystemTime(open.expires_at * 1000);
          return stripeError(400);
        },
        1,
      );
      expect((await checkout(parent, MAX)).status).toBe('created');
      expect(await closes(parent.familyId)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session a person closed in Stripe, that Hale never asked to close, gets no row', async () => {
    const parent = await signedInParent();
    await checkout(parent, PLUS);
    openSession(parent.familyId).status = 'expired';
    expect((await checkout(parent, PLUS)).status).toBe('created');
    expect(await closes(parent.familyId)).toEqual([]);
  });

  describe('where a /pricing purchase is confirmed', () => {
    async function bought() {
      const parent = await textingParent();
      await checkout(parent, MAX);
      const { id } = openSession(parent.familyId);
      phones += 1;
      const sessionId = await direct.pay(`sub_close_${phones}`, parent.phone);
      return { parent, id, sessionId, row: { sessionId: id, actor: parent.userId } };
    }

    it('a close Stripe made and answered with an error: one row, no page', async () => {
      const { parent, sessionId, row } = await bought();
      fake.intercept(isExpire, closedAndAnswered500, 1);

      expect((await direct.confirm(sessionId)).status).toBe('verified');

      expect(await pages()).toEqual([]);
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('a close whose answer is lost: one row once the answer is out, and no page', async () => {
      const { parent, sessionId, row } = await bought();
      shortLimits();
      fake.intercept(isExpire, closedAndNeverAnswered, 1);

      expect((await direct.confirm(sessionId)).status).toBe('verified');

      expect(await pages()).toEqual([]);
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('a close whose answer is lost while Stripe stays down: the next tap writes the row', async () => {
      const { parent, sessionId, row } = await bought();
      shortLimits();
      fake.intercept(isExpire, (call) => {
        fake.intercept(isRead, neverAnswers);
        return closedAndNeverAnswered(call);
      });

      expect((await direct.confirm(sessionId)).status).toBe('verified');
      expect(await pages()).toEqual([
        `Hale: ops page. site checkout_session_unexpired. ref ${parent.familyId}.`,
      ]);
      expect(await closes(parent.familyId)).toEqual([]);

      fake.clearIntercepts();
      expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });
      await afterTheAnswer();
      expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });
      await afterTheAnswer();
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('a close whose answer is lost while Stripe stays down: the next confirmation writes the row', async () => {
      const { parent, sessionId, row } = await bought();
      shortLimits();
      fake.intercept(isExpire, (call) => {
        fake.intercept(isRead, neverAnswers);
        return closedAndNeverAnswered(call);
      });
      expect((await direct.confirm(sessionId)).status).toBe('verified');
      await afterTheAnswer();
      expect(await closes(parent.familyId)).toEqual([]);

      fake.clearIntercepts();
      const second = await direct.pay('sub_close_second', parent.phone);
      await test.database
        .update(schema.pricingCheckoutCodes)
        .set({ createdAt: new Date(Date.now() - 120_000) })
        .where(eq(schema.pricingCheckoutCodes.stripeSessionId, sessionId));
      expect((await direct.confirm(second)).status).toBe('already_subscribed');
      await afterTheAnswer();
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('a close whose transaction rolls back: what was asked is on record, and the code confirms with one row', async () => {
      const { parent, sessionId, row } = await bought();
      const code = await direct.code(sessionId);
      const verify = () =>
        verifyAsBuyer(
          test.database,
          { sessionId, code },
          { guard: directGuard(), onBound: async () => undefined },
        );
      const rolledBack = rollsBackOnceAfterTheClose(/^update "families"/i);

      await expect(verify()).rejects.toThrow();

      expect(rolledBack.done()).toBe(true);
      expect(await planOf(parent.familyId)).toBe('free');
      expect(fake.checkoutSessions.get(row.sessionId)?.status).toBe('expired');
      expect(await closes(parent.familyId)).toEqual([]);
      expect(await closes(parent.familyId, 'billing_checkout_expire_started')).toEqual([row]);
      expect((await verify()).status).toBe('verified');
      expect(await pages()).toEqual([]);
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('a close of a checkout another adult opened names the adult who confirms', async () => {
      const parent = await textingParent();
      const coParent = await withPhone(await secondParent(parent.familyId));
      await checkout(parent, MAX);
      const { id } = openSession(parent.familyId);
      const bought = await direct.pay('sub_close_co_parent', coParent.phone);

      expect((await direct.confirm(bought)).status).toBe('verified');

      const row = { sessionId: id, actor: coParent.userId };
      expect(await closeAsks(parent.familyId)).toEqual([row]);
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('a close another adult had asked for names the adult whose confirmation made it', async () => {
      const { parent, id, sessionId, row } = await bought();
      const coParent = await secondParent(parent.familyId);
      fake.intercept(isExpire, () => stripeError(500), 1);
      await expect(checkout(coParent, MAX)).rejects.toThrow(/was not expired/);
      await afterTheAnswer();
      expect(await closeAsks(parent.familyId)).toEqual([{ sessionId: id, actor: coParent.userId }]);
      post.mockClear();
      shortLimits();
      fake.intercept(isExpire, closedAndNeverAnswered, 1);

      expect((await direct.confirm(sessionId)).status).toBe('verified');

      expect(await pages()).toEqual([]);
      expect(await closeAsks(parent.familyId)).toEqual([
        { sessionId: id, actor: coParent.userId },
        row,
      ]);
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('asks for nothing when another adult’s close lands between its look and its row', async () => {
      const { parent, id, sessionId } = await bought();
      const coParent = await secondParent(parent.familyId);
      await askedToClose(coParent, id);
      const code = await direct.code(sessionId);
      const original = test.client.transaction.bind(test.client);
      const spy = vi.spyOn(test.client, 'transaction').mockImplementation(async (callback) => {
        spy.mockRestore();
        try {
          return await original(callback);
        } finally {
          const session = fake.checkoutSessions.get(id);
          if (session) session.status = 'expired';
        }
      });

      const verified = await verifyAsBuyer(
        test.database,
        { sessionId, code },
        { guard: directGuard(), onBound: async () => undefined },
      );

      expect(verified.status).toBe('verified');
      expect(await pages()).toEqual([]);
      const theirs = { sessionId: id, actor: coParent.userId };
      expect(await closeAsks(parent.familyId)).toEqual([theirs]);
      expect(await closes(parent.familyId)).toEqual([theirs]);
    });

    it('puts the close on record under the family lock', async () => {
      const { sessionId } = await bought();
      const statements = await statementsOf(async () => {
        expect((await direct.confirm(sessionId)).status).toBe('verified');
      });

      const asked = statements.findIndex((s) => /^insert into "audit_log"/i.test(s));
      const looks = statements.slice(0, asked).filter((s) => CONFIRMATION_LOCK.test(s));
      expect(looks).toHaveLength(2);
    });

    it('is confirmed, with a page, when Stripe goes down before the close is on record', async () => {
      const { parent, sessionId } = await bought();
      const code = await direct.code(sessionId);
      const asked = fake.calls.length;
      fake.intercept(
        (c) => isRead(c) && fake.calls.slice(asked).filter(isRead).length > 1,
        () => stripeError(500),
      );

      const verified = await verifyAsBuyer(
        test.database,
        { sessionId, code },
        { guard: directGuard(), onBound: async () => undefined },
      );

      expect(verified.status).toBe('verified');
      expect(await pages()).toEqual([
        `Hale: ops page. site checkout_session_unexpired. ref ${parent.familyId}.`,
      ]);
      expect(await closeAsks(parent.familyId)).toEqual([]);
      expect(fake.calls.filter(isExpire)).toEqual([]);
    });

    it('the row is written with the confirmation, not left to a Stripe that is down after it', async () => {
      const { parent, sessionId, row } = await bought();
      await askedToClose(parent, row.sessionId);
      const session = fake.checkoutSessions.get(row.sessionId);
      if (session) session.status = 'expired';
      const code = await direct.code(sessionId);
      const read = fake.calls.length;
      fake.intercept(
        (c) => isRead(c) && fake.calls.slice(read).filter(isRead).length > 1,
        () => stripeError(500),
      );

      const verified = await verifyAsBuyer(
        test.database,
        { sessionId, code },
        { guard: directGuard(), onBound: async () => undefined },
      );

      expect(verified.status).toBe('verified');
      expect(await pages()).toEqual([]);
      expect(await closes(parent.familyId)).toEqual([row]);
    });

    it('a row written after the answer is written under the family lock', async () => {
      const { parent, sessionId, row } = await bought();
      shortLimits();
      fake.intercept(isExpire, closedAndNeverAnswered, 1);
      await direct.confirm(sessionId);

      const statements = await statementsOf(afterTheAnswer);

      expect(await closes(parent.familyId)).toEqual([row]);
      const lock = statements.findIndex((s) => CONFIRMATION_LOCK.test(s));
      const insert = statements.findIndex((s) => /^insert into "audit_log"/i.test(s));
      expect(lock).toBeGreaterThan(-1);
      expect(insert).toBeGreaterThan(lock);
    });

    it('a checkout paid between the read and the expire makes the purchase a duplicate', async () => {
      const { parent, id, sessionId } = await bought();
      fake.intercept(
        isExpire,
        () => {
          fake.completeCheckout(id, 'sub_paid_under_the_confirmation');
          return stripeError(400);
        },
        1,
      );

      expect((await direct.confirm(sessionId)).status).toBe('already_subscribed');

      expect(await pages()).toEqual([
        `Hale: ops page. site checkout_duplicate_payment. transition other_plan. ref ${parent.familyId}.`,
      ]);
      expect(await closes(parent.familyId)).toEqual([]);
    });

    it('is confirmed, with a page, when every look finds another open session', async () => {
      const { parent, sessionId } = await bought();
      const code = await direct.code(sessionId);
      // A tap lands between each look and the confirmation that follows it.
      let taps = 0;
      const original = test.client.transaction.bind(test.client);
      vi.spyOn(test.client, 'transaction').mockImplementation(async (callback) => {
        const session = {
          familyId: parent.familyId,
          actor: parent.userId,
          actionTaken: 'billing_checkout_started',
          targetTable: 'families',
          targetId: parent.familyId,
        };
        const opened = await client.createCheckoutSession({
          priceId: MAX,
          familyId: parent.familyId,
          tier: 'family',
          period: 'annual',
          customerEmail: null,
          successUrl: 'https://app.example.test/ok',
          cancelUrl: 'https://app.example.test/no',
        } as unknown as CheckoutSessionParams);
        taps += 1;
        await test.database
          .insert(schema.auditLog)
          .values({ ...session, after: { sessionId: opened.id }, occurredAt: new Date() });
        return original(callback);
      });

      const verified = await verifyAsBuyer(
        test.database,
        { sessionId, code },
        { guard: directGuard(), onBound: async () => undefined },
      );

      expect(verified.status).toBe('verified');
      expect(taps).toBeLessThan(6);
      expect(await pages()).toContain(
        `Hale: ops page. site checkout_session_unexpired. ref ${parent.familyId}.`,
      );
    });
  });
});

// The Plan and Settings pages, the sign-in link a thread sends to them, and /settings/founding
// post to the first route. The /join page, where /founding redirects, posts to the second.
describe.each(['/api/billing/checkout', '/api/promo/join/checkout'])('the real %s', (path) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-02T18:00:00.000Z') });
    vi.stubGlobal('fetch', fake.fetch);
    for (const [name, value] of Object.entries({
      PLAN_V2_ENABLED: undefined,
      PRICING_V2_ENABLED: undefined,
      GLOBAL_CONFIG: undefined,
      EDGE_CONFIG: undefined,
      HOLIDAY_PROMO_ENABLED: 'true',
      PROMO_NEW_VISITOR_CHECKOUT_ENABLED: 'true',
      STRIPE_BILLING_REVOKE_ENABLED: undefined,
      STRIPE_SECRET_KEY: 'sk_test_fake',
      STRIPE_PRICE_PROMO_PLUS_ANNUAL_CAD: PLUS,
      STRIPE_PRICE_PROMO_MAX_ANNUAL_CAD: MAX,
      APP_URL: 'https://app.example.test',
      AUTH_SECRET: 'test-secret',
      PROMO_FOUNDING_ENDS_AT: undefined,
      BLACK_FRIDAY_NOW_OVERRIDE: undefined,
    })) {
      vi.stubEnv(name, value);
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    signedIn.userId = null;
  });

  async function post(parent: Parent, tier: 'plus' | 'max') {
    signedIn.userId = parent.externalAuthId;
    const join = signPromoJoinBinding(parent);
    const route = path === '/api/billing/checkout' ? planRoute : joinRoute;
    const res = await route(
      new Request(`https://app.example.test${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-vercel-ip-country': 'CA',
          cookie: `${PROMO_JOIN_COOKIE}=${join}`,
        },
        body: JSON.stringify({ tier }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it('flag on: two taps at once share one session, and the other plan replaces it', async () => {
    vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', 'true');
    const parent = await signedInParent();
    const [first, second] = await Promise.all([post(parent, 'plus'), post(parent, 'plus')]);
    const url = fake.payableCheckoutSessions(parent.familyId)[0]?.url;
    expect(first).toEqual({ status: 200, body: { url } });
    expect(second).toEqual({ status: 200, body: { url } });

    expect((await post(parent, 'max')).status).toBe(200);
    const payable = fake.payableCheckoutSessions(parent.familyId);
    expect(payable.map((s) => s.metadata.priceId)).toEqual([MAX]);
  });

  it('flag on: paid with no webhook yet, or already on a plan, is the 409 main answers', async () => {
    vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', 'true');
    const parent = await signedInParent();
    await post(parent, 'plus');
    const [open] = fake.payableCheckoutSessions(parent.familyId);
    fake.completeCheckout(open?.id ?? '', 'sub_route');
    const pending = await post(parent, 'max');
    expect(pending).toMatchObject({ status: 409, body: { error: 'already_paid' } });

    await test.database
      .update(schema.families)
      .set({ planTier: 'plus' })
      .where(eq(schema.families.id, parent.familyId));
    expect(await post(parent, 'max')).toEqual(pending);
    expect(creates()).toBe(1);
  });

  it('flag off: main, one session per tap', async () => {
    vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', undefined);
    const parent = await signedInParent();
    await Promise.all([post(parent, 'plus'), post(parent, 'plus')]);
    expect(fake.payableCheckoutSessions(parent.familyId)).toHaveLength(2);
    expect(creates()).toBe(2);
    expect(fake.calls).toHaveLength(2);
  });
});

/** The /pricing door: a session with no family, paid with a phone, confirmed with a code. */
const direct = {
  async pay(subscriptionId: string, phone: string, tier: 'plus' | 'family' = 'plus') {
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
    const { id } = (await created.json()) as { id: string };
    fake.completeCheckout(id, subscriptionId, phone);
    return id;
  },
  async webhook(sessionId: string) {
    const object = fake.checkoutSessions.get(sessionId);
    return recordPricingDirectCheckout(test.database, {
      type: 'checkout.session.completed',
      data: { object },
    });
  },
  async code(sessionId: string) {
    const sender = new FakeOtpSender();
    const sent = await sendAsBuyer(test.database, {
      sessionId,
      sender,
      retrieve: (id) => retrievePricingCheckoutSnapshot(id, 'sk_test_fake', fake.fetch),
    });
    expect(sent.status).toBe('sent');
    return sender.sent[0]?.code ?? '';
  },
  async confirm(sessionId: string, guard: PurchaseGuard | null = directGuard()) {
    const code = await direct.code(sessionId);
    return verifyAsBuyer(
      test.database,
      { sessionId, code },
      { guard, onBound: async () => undefined },
    );
  },
};

function directGuard(
  env: Record<string, string | undefined> = ENV_ON,
  stripe: StripeCheckoutClient | null = client,
) {
  return purchaseGuard({
    env,
    client: stripe,
    page: (database, ops) => pageOps(database, ops, { post }),
  });
}

let phones = 0;
type Texting = Parent & { phone: string };

async function textingParent(planTier: 'free' | 'plus' = 'free'): Promise<Texting> {
  return withPhone(await signedInParent(planTier));
}

async function withPhone(parent: Parent): Promise<Texting> {
  phones += 1;
  const phone = `+1647555${String(100 + phones).padStart(4, '0')}`;
  await test.database.insert(schema.parentChannels).values({
    userId: parent.userId,
    familyId: parent.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date('2026-11-01T00:00:00Z'),
  });
  return { ...parent, phone };
}

async function planIs(familyId: string, planTier: 'free' | 'plus') {
  await test.database
    .update(schema.families)
    .set({ planTier })
    .where(eq(schema.families.id, familyId));
}

/** What the guard reads is then the purchase, not the subscription id on the family row. */
async function lacksStripeIds(familyId: string) {
  await test.database
    .update(schema.families)
    .set({ stripeSubscriptionId: null })
    .where(eq(schema.families.id, familyId));
}

async function planOf(familyId: string) {
  const [family] = await test.database
    .select({ planTier: schema.families.planTier })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return family?.planTier;
}

async function pages(): Promise<string[]> {
  await afterTheAnswer();
  return post.mock.calls.map((call) => String(call[0]));
}

describe('ONE_OPEN_CHECKOUT_ENABLED on, a direct /pricing purchase', () => {
  it('confirming one expires the family’s open checkout, so only the purchase is ever paid', async () => {
    const parent = await textingParent();
    await checkout(parent, MAX);
    const [open] = fake.payableCheckoutSessions(parent.familyId);
    const bought = await direct.pay('sub_direct_1', parent.phone);

    expect(await direct.confirm(bought)).toMatchObject({ status: 'verified' });

    expect(fake.checkoutSessions.get(open?.id ?? '')?.status).toBe('expired');
    expect(await auditVerbs(parent.familyId, 'billing_checkout_expired')).toBe(1);
    expect(await planOf(parent.familyId)).toBe('plus');
    expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });
    expect(await pages()).toEqual([]);
  });

  it('is a duplicate beside a family checkout that is paid and whose webhook has not arrived', async () => {
    const parent = await textingParent();
    await checkout(parent, MAX);
    const [open] = fake.payableCheckoutSessions(parent.familyId);
    fake.completeCheckout(open?.id ?? '', 'sub_family_paid');
    const bought = await direct.pay('sub_direct_2', parent.phone);

    expect(await direct.confirm(bought)).toMatchObject({
      status: 'already_subscribed',
      subscriptionId: 'sub_direct_2',
    });

    expect(await planOf(parent.familyId)).toBe('free');
    expect(await auditVerbs(parent.familyId, 'pricing_checkout_duplicate')).toBe(1);
    expect(await pages()).toEqual([
      `Hale: ops page. site checkout_duplicate_payment. transition other_plan. ref ${parent.familyId}.`,
    ]);
  });

  it.each<['plus' | 'family', string]>([
    ['plus', 'same_plan'],
    ['family', 'other_plan'],
  ])(
    'a second purchase (%s) is a duplicate when the family row lacks the first one’s Stripe ids',
    async (tier, transition) => {
      const parent = await textingParent();
      const first = await direct.pay(`sub_first_${tier}`, parent.phone);
      const second = await direct.pay(`sub_second_${tier}`, parent.phone, tier);

      expect(await direct.confirm(first)).toMatchObject({ status: 'verified' });
      await lacksStripeIds(parent.familyId);
      await test.database
        .update(schema.pricingCheckoutCodes)
        .set({ createdAt: new Date(Date.now() - 120_000) })
        .where(eq(schema.pricingCheckoutCodes.stripeSessionId, first));
      expect(await direct.confirm(second)).toMatchObject({ status: 'already_subscribed' });

      expect(await planOf(parent.familyId)).toBe('plus');
      expect(await pages()).toEqual([
        `Hale: ops page. site checkout_duplicate_payment. transition ${transition}. ref ${parent.familyId}.`,
      ]);
    },
  );

  it('is a duplicate for a family whose plan is already paid, and its subscription is canceled in Stripe', async () => {
    const parent = await textingParent('plus');
    await test.database
      .update(schema.families)
      .set({ stripeSubscriptionId: 'sub_live_already' })
      .where(eq(schema.families.id, parent.familyId));
    const bought = await direct.pay('sub_direct_3', parent.phone);
    const code = await direct.code(bought);
    vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', 'true');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake');
    vi.stubGlobal('fetch', fake.fetch);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await verifyRoute(
      new Request('https://app.example.test/api/billing/pricing-checkout/verify', {
        method: 'POST',
        body: JSON.stringify({ sessionId: bought, code, proof: BUYER_PROOF }),
      }),
    );

    expect(await res.json()).toEqual({ status: 'already_subscribed' });
    expect(fake.subscriptions.get('sub_direct_3')?.status).toBe('canceled');
    expect(errors.mock.calls.map((call) => call[1])).toContain(
      'URGENT: checkout_duplicate_payment - paging #ops',
    );
    errors.mockRestore();
  });

  it('the route expires the family’s open checkout through the default Stripe client', async () => {
    const parent = await textingParent();
    await checkout(parent, MAX);
    const [open] = fake.payableCheckoutSessions(parent.familyId);
    const bought = await direct.pay('sub_direct_4', parent.phone);
    const code = await direct.code(bought);
    vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', 'true');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake');
    vi.stubGlobal('fetch', fake.fetch);

    const res = await verifyRoute(
      new Request('https://app.example.test/api/billing/pricing-checkout/verify', {
        method: 'POST',
        body: JSON.stringify({ sessionId: bought, code, proof: BUYER_PROOF }),
      }),
    );

    expect(await res.json()).toEqual({ status: 'verified' });
    expect(fake.checkoutSessions.get(open?.id ?? '')?.status).toBe('expired');
    expect(fake.subscriptions.get('sub_direct_4')?.metadata.familyId).toBe(parent.familyId);
  });

  it.each([
    'read',
    'expire',
    'no Stripe key',
    'a read that never answers',
    'an expire that never answers',
  ])(
    'is still confirmed when the open checkout cannot be closed (%s), and #ops is paged',
    async (step) => {
      const parent = await textingParent();
      await checkout(parent, MAX);
      const bought = await direct.pay(`sub_direct_${step}`, parent.phone);
      if (step === 'expire') {
        fake.intercept(isExpire, () => stripeError(500));
      }
      const code = await direct.code(bought);
      if (step === 'read') {
        fake.intercept(isRead, () => stripeError(500));
      }
      if (step === 'a read that never answers') fake.intercept(isRead, neverAnswers);
      if (step === 'an expire that never answers') fake.intercept(isExpire, neverAnswers);
      const limits = shortLimits();
      const guard = directGuard(ENV_ON, step === 'no Stripe key' ? null : client);

      const verified = await verifyAsBuyer(
        test.database,
        { sessionId: bought, code },
        { guard, onBound: async () => undefined },
      );

      expect(verified.status).toBe('verified');
      await afterTheAnswer();
      const transactions = { 'no Stripe key': 0, read: 1, 'a read that never answers': 1 }[step];
      expect(limits).toHaveLength(transactions ?? 4);
      expect(Math.max(0, ...limits)).toBeLessThanOrEqual(LONGEST_STRIPE_LIMIT_MS);
      expect(await planOf(parent.familyId)).toBe('plus');
      expect(await pages()).toEqual([
        `Hale: ops page. site checkout_session_unexpired. ref ${parent.familyId}.`,
      ]);
      expect(await auditVerbs(parent.familyId, 'billing_checkout_expired')).toBe(0);
    },
  );

  it('one paid and not yet confirmed refuses a family checkout until it is confirmed or ends', async () => {
    const parent = await textingParent();
    const bought = await direct.pay('sub_direct_5', parent.phone);
    expect(await direct.webhook(bought)).toBe('stored');

    expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });
    expect(creates()).toBe(1);
    expect(await pages()).toEqual([
      `Hale: ops page. site checkout_unconfirmed_purchase. ref ${parent.familyId}.`,
    ]);

    await test.database
      .update(schema.pricingCheckoutPayments)
      .set({ endedAt: new Date() })
      .where(eq(schema.pricingCheckoutPayments.stripeSessionId, bought));
    expect((await checkout(parent, MAX)).status).toBe('created');
  });

  it.each([
    ['a millisecond less than 24 hours ago refuses a family checkout', -1, 'already_paid'],
    ['24 hours ago refuses nothing', 0, 'created'],
  ])('one paid and not yet confirmed, stored %s', async (_when, ms, expected) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-02T18:00:00.000Z') });
    try {
      const parent = await textingParent();
      const bought = await direct.pay(`sub_direct_age_${ms}`, parent.phone);
      await direct.webhook(bought);
      await test.database
        .update(schema.pricingCheckoutPayments)
        .set({ createdAt: new Date(Date.now() - 24 * 3600 * 1000 - ms) })
        .where(eq(schema.pricingCheckoutPayments.stripeSessionId, bought));

      expect((await checkout(parent, MAX)).status).toBe(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it('one confirmed after that still closes the checkout, and is refused beside one that was paid', async () => {
    const parent = await textingParent();
    const bought = await direct.pay('sub_direct_old', parent.phone);
    await direct.webhook(bought);
    await test.database
      .update(schema.pricingCheckoutPayments)
      .set({ createdAt: new Date(Date.now() - 25 * 3600 * 1000) })
      .where(eq(schema.pricingCheckoutPayments.stripeSessionId, bought));
    expect((await checkout(parent, MAX)).status).toBe('created');
    const [open] = fake.payableCheckoutSessions(parent.familyId);
    fake.completeCheckout(open?.id ?? '', 'sub_family_beside_the_old_one');

    expect((await direct.confirm(bought)).status).toBe('already_subscribed');
    expect(await pages()).toEqual([
      `Hale: ops page. site checkout_duplicate_payment. transition other_plan. ref ${parent.familyId}.`,
    ]);
  });

  it('is bound for a family whose paid plan came by hand, as on main', async () => {
    const parent = await textingParent('plus');
    const bought = await direct.pay('sub_direct_by_hand', parent.phone);

    expect(await direct.confirm(bought)).toMatchObject({ status: 'verified' });

    const [row] = await test.database
      .select({ familyId: schema.pricingCheckoutPayments.boundFamilyId })
      .from(schema.pricingCheckoutPayments)
      .where(eq(schema.pricingCheckoutPayments.stripeSessionId, bought));
    expect(row?.familyId).toBe(parent.familyId);
    expect(await pages()).toEqual([]);
  });

  it.each([
    ['is bound for a family that is Free now', 'free', 'verified'],
    ['is a duplicate for a family still on its plan', 'plus', 'already_subscribed'],
  ] as const)(
    'beside an earlier purchase whose end no row records, %s',
    async (_what, planTier, status) => {
      const parent = await textingParent();
      const first = await direct.pay(`sub_direct_first_${planTier}`, parent.phone);
      expect((await direct.confirm(first)).status).toBe('verified');
      await test.database
        .update(schema.pricingCheckoutCodes)
        .set({ createdAt: new Date(Date.now() - 120_000) })
        .where(eq(schema.pricingCheckoutCodes.stripeSessionId, first));
      await lacksStripeIds(parent.familyId);
      await planIs(parent.familyId, planTier);

      const second = await direct.pay(`sub_direct_second_${planTier}`, parent.phone);
      expect((await direct.confirm(second)).status).toBe(status);
      expect(await planOf(parent.familyId)).toBe('plus');
    },
  );

  it('is bound for a family given a plan by hand after the plan of an earlier purchase ended', async () => {
    const parent = await textingParent();
    const first = await direct.pay('sub_direct_ended', parent.phone);
    expect((await direct.confirm(first)).status).toBe('verified');
    await test.database
      .update(schema.pricingCheckoutCodes)
      .set({ createdAt: new Date(Date.now() - 120_000) })
      .where(eq(schema.pricingCheckoutCodes.stripeSessionId, first));
    await lacksStripeIds(parent.familyId);
    await planUpdated(parent.familyId, 'free');

    const second = await direct.pay('sub_direct_after', parent.phone);
    expect((await direct.confirm(second)).status).toBe('verified');
    expect(await pages()).toEqual([]);
  });

  it.each<[string, (familyId: string) => Promise<unknown>]>([
    ['a plan change to a paid plan', (familyId) => planUpdated(familyId, 'plus')],
    [
      'the end of a plan before it',
      async (familyId) => {
        await planUpdated(familyId, 'free');
        await test.database
          .update(schema.pricingCheckoutPayments)
          .set({ boundAt: new Date(Date.now() + 1_000) })
          .where(eq(schema.pricingCheckoutPayments.boundFamilyId, familyId));
      },
    ],
    [
      'the end of another family’s plan',
      async () => planUpdated((await signedInParent()).familyId, 'free'),
    ],
    [
      'another row that says free',
      (familyId) =>
        test.database.insert(schema.auditLog).values({
          familyId,
          actor: 'system',
          actionTaken: 'family_plan_change_refused',
          targetTable: 'families',
          targetId: familyId,
          after: { planTier: 'free' },
        }),
    ],
  ])('a second purchase is still a duplicate after %s', async (_what, happens) => {
    const parent = await textingParent();
    const first = await direct.pay('sub_direct_kept', parent.phone);
    expect((await direct.confirm(first)).status).toBe('verified');
    await test.database
      .update(schema.pricingCheckoutCodes)
      .set({ createdAt: new Date(Date.now() - 120_000) })
      .where(eq(schema.pricingCheckoutCodes.stripeSessionId, first));
    await lacksStripeIds(parent.familyId);
    await happens(parent.familyId);

    const second = await direct.pay('sub_direct_kept_2', parent.phone);
    expect((await direct.confirm(second)).status).toBe('already_subscribed');
  });

  it.each(['checkout_duplicate_payment', 'checkout_session_unexpired'] as const)(
    'the buyer’s answer does not wait for a Slack that never answers (%s)',
    async (site) => {
      const duplicate = site === 'checkout_duplicate_payment';
      const parent = await textingParent(duplicate ? 'plus' : 'free');
      if (duplicate) {
        await test.database
          .update(schema.families)
          .set({ stripeSubscriptionId: `sub_live_${parent.familyId}` })
          .where(eq(schema.families.id, parent.familyId));
      } else {
        await checkout(parent, MAX);
        fake.intercept(isExpire, () => stripeError(500));
      }
      const bought = await direct.pay(`sub_slow_slack_${site}`, parent.phone);
      const code = await direct.code(bought);
      vi.stubEnv('ONE_OPEN_CHECKOUT_ENABLED', 'true');
      vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake');
      vi.stubEnv('VERCEL_ENV', 'production');
      vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://slack.example.test/hook');
      let answerSlack: (response: Response) => void = () => undefined;
      const slack = new Promise<Response>((resolve) => {
        answerSlack = resolve;
      });
      const posted: string[] = [];
      vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).startsWith('https://slack.example.test')) return fake.fetch(input, init);
        posted.push(String(init?.body));
        return slack;
      }) as typeof fetch);

      const res = await verifyRoute(
        new Request('https://app.example.test/api/billing/pricing-checkout/verify', {
          method: 'POST',
          body: JSON.stringify({ sessionId: bought, code, proof: BUYER_PROOF }),
        }),
      );

      expect(await res.json()).toEqual({ status: duplicate ? 'already_subscribed' : 'verified' });
      answerSlack(new Response('ok'));
      await afterTheAnswer();
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain(site);
    },
  );

  it('a parent’s refused tap does not wait for a Slack that never answers', async () => {
    const parent = await textingParent();
    await direct.webhook(await direct.pay('sub_direct_slow_tap', parent.phone));
    let answerSlack: (outcome: 'sent') => void = () => undefined;
    post.mockReturnValue(
      new Promise((resolve) => {
        answerSlack = resolve;
      }),
    );

    expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });

    answerSlack('sent');
    expect(await pages()).toEqual([
      `Hale: ops page. site checkout_unconfirmed_purchase. ref ${parent.familyId}.`,
    ]);
  });

  it('a page that cannot be sent costs the buyer nothing, and is logged', async () => {
    const parent = await textingParent('plus');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const guard = purchaseGuard({
      env: ENV_ON,
      client,
      page: () => Promise.reject(new TypeError('slack')),
    });
    await test.database
      .update(schema.families)
      .set({ stripeSubscriptionId: `sub_live_${parent.familyId}` })
      .where(eq(schema.families.id, parent.familyId));
    const bought = await direct.pay('sub_direct_unsent_page', parent.phone);

    expect((await direct.confirm(bought, guard)).status).toBe('already_subscribed');
    await afterTheAnswer();

    expect(logged.mock.calls.map((call) => call[0])).toContainEqual({
      event: 'one_open_checkout_after_answer_failed',
      name: 'TypeError',
    });
  });

  it('one paid and not yet confirmed refuses the /founding join with that number', async () => {
    const parent = await signedInParent();
    const phone = '+14375550144';
    await test.database
      .update(schema.users)
      .set({ externalAuthId: smsExternalAuthId(phoneBlindIndex(phone)) })
      .where(eq(schema.users.id, parent.userId));
    const joiner = { ...parent, externalAuthId: smsExternalAuthId(phoneBlindIndex(phone)) };
    await direct.webhook(await direct.pay('sub_direct_6', phone));

    expect(await checkout(joiner, PLUS, ENV_ON, { familyId: parent.familyId })).toEqual({
      status: 'already_paid',
    });
  });

  it('one confirmed for another family, paid with another number, or with one given up or never verified, refuses nothing', async () => {
    const corrected = await textingParent();
    await direct.webhook(await direct.pay('sub_direct_10', corrected.phone));
    await test.database
      .update(schema.pricingCheckoutPayments)
      .set({ boundAt: new Date() })
      .where(eq(schema.pricingCheckoutPayments.stripeSubscriptionId, 'sub_direct_10'));
    expect((await checkout(corrected, PLUS)).status).toBe('created');

    const parent = await textingParent();
    await direct.webhook(await direct.pay('sub_direct_7', '+14375550145'));
    expect((await checkout(parent, PLUS)).status).toBe('created');

    const left = await textingParent();
    await test.database
      .update(schema.parentChannels)
      .set({ revokedAt: new Date() })
      .where(eq(schema.parentChannels.familyId, left.familyId));
    await direct.webhook(await direct.pay('sub_direct_8', left.phone));
    expect((await checkout(left, PLUS)).status).toBe('created');

    const unverified = await textingParent();
    await test.database
      .update(schema.parentChannels)
      .set({ verifiedAt: null })
      .where(eq(schema.parentChannels.familyId, unverified.familyId));
    await direct.webhook(await direct.pay('sub_direct_11', unverified.phone));
    expect((await checkout(unverified, PLUS)).status).toBe('created');
  });

  it('locks the family row before it decides', async () => {
    const parent = await textingParent();
    const bought = await direct.pay('sub_direct_9', parent.phone);
    const code = await direct.code(bought);
    const statements = await statementsOf(async () => {
      await verifyAsBuyer(
        test.database,
        { sessionId: bought, code },
        { guard: directGuard(), onBound: async () => undefined },
      );
    });
    const lock = statements.findIndex((s) => CONFIRMATION_LOCK.test(s));
    const raise = statements.findIndex((s) => /^update "families"/i.test(s));
    expect(lock).toBeGreaterThan(-1);
    expect(raise).toBeGreaterThan(lock);
  });
});

describe('ONE_OPEN_CHECKOUT_ENABLED off, a direct /pricing purchase', () => {
  it('is main: confirming one reads no session, takes no lock and pages nobody', async () => {
    const parent = await textingParent();
    await checkout(parent, MAX);
    const bought = await direct.pay('sub_direct_off', parent.phone);
    const code = await direct.code(bought);
    const before = fake.calls.length;
    const guard = directGuard(ENV_OFF);
    expect(guard).toBeNull();

    const statements = await statementsOf(async () => {
      const verified = await verifyAsBuyer(
        test.database,
        { sessionId: bought, code },
        { guard, onBound: async () => undefined },
      );
      expect(verified.status).toBe('verified');
    });

    expect(fake.calls).toHaveLength(before);
    expect(statements.some((s) => / for (no key )?update$/i.test(s))).toBe(false);
    expect(fake.payableCheckoutSessions(parent.familyId)).toHaveLength(1);
    expect(await pages()).toEqual([]);
  });

  it('is main: a paid family is refused with nothing left to do after the answer', async () => {
    const parent = await textingParent('plus');
    expect(await checkout(parent, MAX)).toEqual({ status: 'already_paid' });
    expect(background).toHaveLength(1);
    await afterTheAnswer();
    expect(await checkout(parent, MAX, ENV_OFF)).toEqual({ status: 'already_paid' });
    const promo = { HOLIDAY_PROMO_ENABLED: 'true' };
    const now = new Date('2026-12-02T18:00:00.000Z');
    expect(await checkout(await textingParent(), MAX, promo, { now })).toEqual({
      status: 'founding_only',
    });
    expect(background).toEqual([]);
  });

  it('is main: one not yet confirmed does not refuse a family checkout', async () => {
    const parent = await textingParent();
    await direct.webhook(await direct.pay('sub_direct_off_2', parent.phone));
    expect((await checkout(parent, MAX, ENV_OFF)).status).toBe('created');
  });
});

describe('ONE_OPEN_CHECKOUT_ENABLED off', () => {
  it('is main: two requests make two payable sessions, with no Idempotency-Key', async () => {
    const parent = await signedInParent();

    await Promise.all([checkout(parent, PLUS, ENV_OFF), checkout(parent, MAX, ENV_OFF)]);

    expect(fake.payableCheckoutSessions(parent.familyId)).toHaveLength(2);
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /v1/checkout/sessions',
      'POST /v1/checkout/sessions',
    ]);
    expect(fake.calls.every((c) => c.headers.get('idempotency-key') === null)).toBe(true);
    expect(fake.calls.map((c) => c.signal)).toEqual([null, null]);
    expect(await recordedSessions(parent.familyId)).toEqual([]);
    expect(await auditVerbs(parent.familyId, 'billing_checkout_started')).toBe(2);
  });
});
