import { QUERY_TIMEOUT_MS, schema } from '@hale/db';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeFunnelSender } from '~/lib/analytics/funnel.testkit';
import { FakeOtpSender } from '~/lib/channels/otp-sender';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { pageOps } from '~/lib/monitoring/failure-page';
import {
  type FakeStripe,
  createFakeStripe,
  neverAnswers,
  stripeError,
} from '~/lib/testing/fake-stripe';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { POST as planRoute } from '../../app/api/billing/checkout/route';
import { POST as verifyRoute } from '../../app/api/billing/pricing-checkout/verify/route';
import { POST as joinRoute } from '../../app/api/promo/join/checkout/route';
import { createBillingCheckout } from './create-checkout';
import { requestPromoJoinCode, smsExternalAuthId, verifyPromoJoinCode } from './new-visitor-join';
import { type PurchaseGuard, createOneOpenCheckout, purchaseGuard } from './one-open-checkout';
import {
  recordPricingDirectCheckout,
  sendPricingCheckoutCode,
  verifyPricingCheckoutCode,
} from './pricing-checkout';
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
  fake = createFakeStripe();
  const built = stripeCheckoutClientFromEnv({ STRIPE_SECRET_KEY: 'sk_test_fake' }, fake.fetch);
  if (!built) throw new Error('expected a configured Stripe client');
  client = built;
  post = vi.fn().mockResolvedValue('sent');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
    expect(inserts.map((s) => s.includes('clock_timestamp()'))).toEqual([true, true, true, true]);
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
    expect(post).not.toHaveBeenCalled();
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
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe(
      `Hale: ops page. site checkout_session_unexpired. ref ${parent.familyId}.`,
    );
    expect(await auditVerbs(parent.familyId, 'billing_checkout_expired')).toBe(0);
  });

  it.each([
    ['read', isRead],
    ['expire', isExpire],
    ['create', isCreate],
  ] as const)(
    'a Stripe that never answers the %s makes nothing, and the next tap works',
    async (_step, match) => {
      const parent = await signedInParent();
      await checkout(parent, PLUS);
      const limits = shortLimits();
      fake.intercept(match, neverAnswers);

      await expect(checkout(parent, MAX)).rejects.toThrow();

      expect(limits).toHaveLength(1);
      expect(limits[0]).toBeLessThanOrEqual(LONGEST_STRIPE_LIMIT_MS);
      expect(await recordedSessions(parent.familyId)).toHaveLength(1);
      fake.clearIntercepts();
      expect((await checkout(parent, MAX)).status).toBe('created');
      expect(fake.payableCheckoutSessions(parent.familyId).map((s) => s.metadata.priceId)).toEqual([
        MAX,
      ]);
    },
  );
});

// The Plan and Settings pages, the sign-in link a thread sends to them, and /settings/founding
// post to the first route. The /join page, where /founding redirects, posts to the second.
describe.each(['/api/billing/checkout', '/api/promo/join/checkout'])('the real %s', (path) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-02T18:00:00.000Z') });
    vi.stubGlobal('fetch', fake.fetch);
    for (const [name, value] of Object.entries({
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
    const sent = await sendPricingCheckoutCode(test.database, {
      sessionId,
      sender,
      retrieve: (id) => retrievePricingCheckoutSnapshot(id, 'sk_test_fake', fake.fetch),
    });
    expect(sent.status).toBe('sent');
    return sender.sent[0]?.code ?? '';
  },
  async confirm(sessionId: string, guard: PurchaseGuard | null = directGuard()) {
    const code = await direct.code(sessionId);
    return verifyPricingCheckoutCode(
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
async function textingParent(planTier: 'free' | 'plus' = 'free') {
  const parent = await signedInParent(planTier);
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

async function planOf(familyId: string) {
  const [family] = await test.database
    .select({ planTier: schema.families.planTier })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return family?.planTier;
}

function pages(): string[] {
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
    expect(pages()).toEqual([]);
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
    expect(pages()).toEqual([
      `Hale: ops page. site checkout_duplicate_payment. transition other_plan. ref ${parent.familyId}.`,
    ]);
  });

  it.each<['plus' | 'family', string]>([
    ['plus', 'same_plan'],
    ['family', 'other_plan'],
  ])(
    'a second purchase (%s) is a duplicate before the first one’s Stripe ids are stored',
    async (tier, transition) => {
      const parent = await textingParent();
      const first = await direct.pay(`sub_first_${tier}`, parent.phone);
      const second = await direct.pay(`sub_second_${tier}`, parent.phone, tier);

      expect(await direct.confirm(first)).toMatchObject({ status: 'verified' });
      await test.database
        .update(schema.pricingCheckoutCodes)
        .set({ createdAt: new Date(Date.now() - 120_000) })
        .where(eq(schema.pricingCheckoutCodes.stripeSessionId, first));
      expect(await direct.confirm(second)).toMatchObject({ status: 'already_subscribed' });

      expect(await planOf(parent.familyId)).toBe('plus');
      expect(pages()).toEqual([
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
        body: JSON.stringify({ sessionId: bought, code }),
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
        body: JSON.stringify({ sessionId: bought, code }),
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

      const verified = await verifyPricingCheckoutCode(
        test.database,
        { sessionId: bought, code },
        { guard, onBound: async () => undefined },
      );

      expect(verified.status).toBe('verified');
      expect(limits).toHaveLength(step === 'no Stripe key' ? 0 : 1);
      expect(Math.max(0, ...limits)).toBeLessThanOrEqual(LONGEST_STRIPE_LIMIT_MS);
      expect(await planOf(parent.familyId)).toBe('plus');
      expect(pages()).toEqual([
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
    expect(pages()).toEqual([
      `Hale: ops page. site checkout_unconfirmed_purchase. ref ${parent.familyId}.`,
    ]);

    await test.database
      .update(schema.pricingCheckoutPayments)
      .set({ endedAt: new Date() })
      .where(eq(schema.pricingCheckoutPayments.stripeSessionId, bought));
    expect((await checkout(parent, MAX)).status).toBe('created');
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
      await verifyPricingCheckoutCode(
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
      const verified = await verifyPricingCheckoutCode(
        test.database,
        { sessionId: bought, code },
        { guard, onBound: async () => undefined },
      );
      expect(verified.status).toBe('verified');
    });

    expect(fake.calls).toHaveLength(before);
    expect(statements.some((s) => / for (no key )?update$/i.test(s))).toBe(false);
    expect(fake.payableCheckoutSessions(parent.familyId)).toHaveLength(1);
    expect(pages()).toEqual([]);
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
