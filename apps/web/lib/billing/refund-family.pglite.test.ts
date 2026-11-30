import { type Database, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FakeStripe, createFakeStripe, stripeError } from '~/lib/testing/fake-stripe';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { applyStripeBillingEvent } from '~/lib/webhooks/stripe-billing-apply';
import {
  type RefundFamilyResult,
  refundFamilyLatestPayment,
  refundNeedsOperator,
  refundNextStep,
  stripeRefundApiFromEnv,
} from './refund-family.js';

/**
 * The ops refund script, on real Postgres and the fake Stripe at the live charge shape:
 * `charge.invoice` is null, and the subscription is reached through invoice payments. A run
 * refunds at most the family's latest paid charge, and running it again after any outcome
 * never refunds another one.
 */

const ENV = { STRIPE_SECRET_KEY: 'sk_test_fixture' };
const NOW_S = Math.floor(new Date('2026-11-20T12:00:00.000Z').getTime() / 1000);
const DAY = 86_400;
const YEAR = 365 * DAY;

let db: TestDb;
let serial = 0;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  serial += 1;
  vi.stubGlobal('fetch', () => {
    throw new Error('a test reached the global fetch');
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function family(
  customer: string | null,
  subscription: string | null = null,
): Promise<string> {
  const { familyId } = await seedFamily(db.database, 'Refund script family');
  await db.database
    .update(schema.families)
    .set({ planTier: 'plus', stripeCustomerId: customer, stripeSubscriptionId: subscription })
    .where(eq(schema.families.id, familyId));
  return familyId;
}

/** A yearly purchase `daysAgo`, on its own subscription. */
function buy(
  fake: FakeStripe,
  id: string,
  customer: string,
  familyId: string | null,
  daysAgo: number,
): void {
  const at = NOW_S - daysAgo * DAY;
  fake.addSubscription({
    id: `sub_${id}`,
    customer,
    familyId,
    created: at,
    periodStart: at,
    periodEnd: at + YEAR,
  });
  pay(fake, id, `sub_${id}`, at);
}

function pay(fake: FakeStripe, id: string, subscriptionId: string, at: number): void {
  fake.addPaidInvoice({
    subscriptionId,
    invoiceId: `in_${id}`,
    chargeId: `ch_${id}`,
    paymentIntentId: `pi_${id}`,
    periodStart: at,
    periodEnd: at + YEAR,
  });
  Object.assign(fake.charges.get(`ch_${id}`) ?? {}, { invoice: null });
}

function refuseCancel(fake: FakeStripe, times = 1): void {
  fake.intercept(
    (call) => call.method === 'DELETE',
    () => stripeError(503),
    times,
  );
}

function run(
  fake: FakeStripe,
  familyId: string,
  over: { apply?: boolean; database?: Database } = {},
): Promise<RefundFamilyResult> {
  return refundFamilyLatestPayment({
    familyId,
    apply: over.apply ?? true,
    database: over.database ?? db.database,
    stripe: stripeRefundApiFromEnv(ENV, fake.fetch),
  });
}

/** The refund reaches Stripe and its answer never comes back. */
function runWithLostAnswer(fake: FakeStripe, familyId: string): Promise<RefundFamilyResult> {
  const dropped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = await fake.fetch(input, init);
    if (init?.method === 'POST') throw new Error('socket hang up');
    return answer;
  }) as typeof fetch;
  return refundFamilyLatestPayment({
    familyId,
    apply: true,
    database: db.database,
    stripe: stripeRefundApiFromEnv(ENV, dropped),
  });
}

/** Every write works except one audit verb's. */
function losing(verb: string): Database {
  return new Proxy(db.database, {
    get(target, key) {
      if (key !== 'insert') return Reflect.get(target, key, target);
      return (table: typeof schema.auditLog) => ({
        values: (value: typeof schema.auditLog.$inferInsert) => {
          if (value.actionTaken === verb) return Promise.reject(new Error('database gone'));
          return target.insert(table).values(value);
        },
      });
    },
  });
}

async function rows(familyId: string, verb: string) {
  const found = await db.database
    .select({ actor: schema.auditLog.actor, after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, verb)));
  return found.map((row) => ({ actor: row.actor, ...(row.after as Record<string, unknown>) }));
}

describe('refunding a family', () => {
  it('refunds the latest charge, records it before the cancel, and cancels the subscription it paid for', async () => {
    const fake = createFakeStripe();
    const id = `ok${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    expect(fake.charges.get(`ch_${id}`)).toMatchObject({ invoice: null });
    expect(fake.invoicePayments).toHaveLength(1);
    let recordedAtCancel = -1;
    fake.duringDelete(async () => {
      recordedAtCancel = (await rows(familyId, 'billing_refunded')).length;
    });

    expect(await run(fake, familyId)).toEqual({
      status: 'refunded',
      familyId,
      refundId: 're_1',
      subscriptionId: `sub_${id}`,
    });
    expect(recordedAtCancel).toBe(1);
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(fake.deletes()).toEqual([`sub_${id}`]);
    expect(await rows(familyId, 'billing_refunded')).toEqual([
      {
        actor: 'ops',
        refundId: 're_1',
        chargeId: `ch_${id}`,
        subscriptionId: `sub_${id}`,
        stripeCustomerId: `cus_${id}`,
      },
    ]);
    expect(await rows(familyId, 'billing_subscription_ended')).toEqual([
      { actor: 'ops', refundId: 're_1', chargeId: `ch_${id}`, subscriptionId: `sub_${id}` },
    ]);
  });

  it('run again after a refund, it never refunds the older payment', async () => {
    const fake = createFakeStripe();
    const id = `twice${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, `${id}old`, `cus_${id}`, familyId, 400);
    buy(fake, id, `cus_${id}`, familyId, 30);

    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded' });
    expect(await run(fake, familyId)).toEqual({
      status: 'already_refunded',
      familyId,
      chargeId: `ch_${id}`,
      unrefundedChargeId: null,
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(fake.deletes()).toEqual([`sub_${id}`]);
    expect(await rows(familyId, 'billing_refunded')).toHaveLength(1);
  });

  it('a cancel that fails after the refund leaves the audit row, says so, and a second run only cancels', async () => {
    const fake = createFakeStripe();
    const id = `cf${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, `${id}old`, `cus_${id}`, familyId, 400);
    buy(fake, id, `cus_${id}`, familyId, 30);
    refuseCancel(fake);

    expect(await run(fake, familyId)).toEqual({
      status: 'refunded_cancel_failed',
      familyId,
      refundId: 're_1',
      chargeId: `ch_${id}`,
      subscriptionId: `sub_${id}`,
    });
    expect(fake.subscriptions.get(`sub_${id}`)?.status).toBe('active');
    expect(await rows(familyId, 'billing_refunded')).toMatchObject([
      { refundId: 're_1', chargeId: `ch_${id}`, subscriptionId: `sub_${id}` },
    ]);
    expect(await rows(familyId, 'billing_subscription_ended')).toEqual([]);

    expect(await run(fake, familyId, { apply: false })).toMatchObject({
      status: 'dry_run',
      would: 'cancel_only',
    });
    expect(fake.subscriptions.get(`sub_${id}`)?.status).toBe('active');

    expect(await run(fake, familyId)).toEqual({
      status: 'cancelled',
      familyId,
      refundId: 're_1',
      subscriptionId: `sub_${id}`,
      unrefundedChargeId: null,
    });
    expect(fake.subscriptions.get(`sub_${id}`)?.status).toBe('canceled');
    expect(await rows(familyId, 'billing_subscription_ended')).toHaveLength(1);

    expect(await run(fake, familyId)).toMatchObject({ status: 'already_refunded' });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(await rows(familyId, 'billing_refunded')).toHaveLength(1);
  });

  it('a cancel that keeps failing is its own outcome and still refunds nothing', async () => {
    const fake = createFakeStripe();
    const id = `cf2${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    refuseCancel(fake, 2);

    await run(fake, familyId);
    expect(await run(fake, familyId)).toEqual({
      status: 'cancel_failed',
      familyId,
      refundId: 're_1',
      subscriptionId: `sub_${id}`,
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
  });

  it('a subscription that renewed after the failed cancel is cancelled, and its new charge is left to a person', async () => {
    const fake = createFakeStripe();
    const id = `renew${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 370);
    refuseCancel(fake);
    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded_cancel_failed' });
    pay(fake, `${id}next`, `sub_${id}`, NOW_S - 5 * DAY);

    expect(await run(fake, familyId)).toEqual({
      status: 'cancelled',
      familyId,
      refundId: 're_1',
      subscriptionId: `sub_${id}`,
      unrefundedChargeId: `ch_${id}next`,
    });
    expect(await run(fake, familyId)).toEqual({
      status: 'skipped',
      reason: 'subscription_already_refunded',
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
  });

  it('a renewal someone already refunded is not reported as owed', async () => {
    const fake = createFakeStripe();
    const id = `renewdash${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 370);
    refuseCancel(fake);
    await run(fake, familyId);
    pay(fake, `${id}next`, `sub_${id}`, NOW_S - 5 * DAY);
    fake.refund(`ch_${id}next`);

    expect(await run(fake, familyId)).toMatchObject({
      status: 'cancelled',
      unrefundedChargeId: null,
    });
  });

  it('a refund still waiting on the bank is not reported as a later payment', async () => {
    const fake = createFakeStripe();
    const id = `waiting${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    refuseCancel(fake);
    await run(fake, familyId);
    const refund = fake.refunds[0];
    const charge = fake.charges.get(`ch_${id}`);
    if (!refund || !charge) throw new Error('fixture');
    refund.status = 'requires_action';
    charge.refunded = false;

    expect(await run(fake, familyId)).toMatchObject({
      status: 'cancelled',
      unrefundedChargeId: null,
    });
    expect(await run(fake, familyId)).toMatchObject({ status: 'already_refunded' });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
  });

  it('a refund whose answer was lost, then a renewal: only the first charge is ever refunded', async () => {
    const fake = createFakeStripe();
    const id = `lostrenew${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 370);
    expect(await runWithLostAnswer(fake, familyId)).toMatchObject({
      reason: 'refund_unconfirmed',
    });
    pay(fake, `${id}next`, `sub_${id}`, NOW_S - 5 * DAY);

    expect(await run(fake, familyId)).toEqual({
      status: 'cancelled',
      familyId,
      refundId: 're_1',
      subscriptionId: `sub_${id}`,
      unrefundedChargeId: `ch_${id}next`,
    });
    expect(await run(fake, familyId)).toMatchObject({ reason: 'subscription_already_refunded' });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(await rows(familyId, 'billing_refunded')).toEqual([
      {
        actor: 'ops',
        refundId: 're_1',
        chargeId: `ch_${id}`,
        subscriptionId: `sub_${id}`,
        stripeCustomerId: `cus_${id}`,
      },
    ]);
  });

  it('a refund whose row was lost, then a renewal: only the first charge is ever refunded', async () => {
    const fake = createFakeStripe();
    const id = `unrecrenew${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 370);
    expect(await run(fake, familyId, { database: losing('billing_refunded') })).toMatchObject({
      reason: 'refund_unrecorded',
    });
    pay(fake, `${id}next`, `sub_${id}`, NOW_S - 5 * DAY);

    expect(await run(fake, familyId)).toMatchObject({
      status: 'cancelled',
      refundId: 're_1',
      unrefundedChargeId: `ch_${id}next`,
    });
    expect(await run(fake, familyId)).toMatchObject({ reason: 'subscription_already_refunded' });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(await rows(familyId, 'billing_refunded')).toMatchObject([
      { refundId: 're_1', chargeId: `ch_${id}` },
    ]);
  });

  it('a refund whose answer was lost, then a purchase on another customer: the next run finishes the refund and leaves the purchase', async () => {
    const fake = createFakeStripe();
    const id = `lostbuy${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    await runWithLostAnswer(fake, familyId);
    const ended = fake.subscriptions.get(`sub_${id}`);
    if (!ended) throw new Error('fixture');
    ended.status = 'canceled';
    buy(fake, `${id}b`, `cus_${id}b`, familyId, 5);
    await db.database
      .update(schema.families)
      .set({ stripeCustomerId: `cus_${id}b`, stripeSubscriptionId: `sub_${id}b` })
      .where(eq(schema.families.id, familyId));

    expect(await run(fake, familyId)).toEqual({
      status: 'already_refunded',
      familyId,
      chargeId: `ch_${id}`,
      unrefundedChargeId: null,
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(fake.subscriptions.get(`sub_${id}b`)?.status).toBe('active');
    expect(await rows(familyId, 'billing_refunded')).toMatchObject([{ refundId: 're_1' }]);
    expect(await rows(familyId, 'billing_subscription_ended')).toMatchObject([
      { refundId: 're_1', subscriptionId: `sub_${id}` },
    ]);
  });

  it('a refund whose cancel failed and was ended elsewhere: the next run refunds nothing, and a new purchase can be refunded after it', async () => {
    const fake = createFakeStripe();
    const id = `endedelse${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    refuseCancel(fake);
    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded_cancel_failed' });
    const ended = fake.subscriptions.get(`sub_${id}`);
    if (!ended) throw new Error('fixture');
    ended.status = 'canceled';
    buy(fake, `${id}b`, `cus_${id}`, familyId, 5);

    expect(await run(fake, familyId)).toMatchObject({
      status: 'already_refunded',
      chargeId: `ch_${id}`,
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(await run(fake, familyId)).toMatchObject({
      status: 'refunded',
      subscriptionId: `sub_${id}b`,
    });
  });

  it('a cancel whose own row was lost is recorded by the next run, which refunds nothing', async () => {
    const fake = createFakeStripe();
    const id = `lostend${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    await expect(
      run(fake, familyId, { database: losing('billing_subscription_ended') }),
    ).rejects.toThrow('database gone');

    expect(await run(fake, familyId)).toMatchObject({ status: 'already_refunded' });
    expect(await rows(familyId, 'billing_subscription_ended')).toHaveLength(1);
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
  });

  it('names the charge on record before any money moves, and moves none if that write fails', async () => {
    const fake = createFakeStripe();
    const id = `intent${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    await expect(
      run(fake, familyId, { database: losing('billing_refund_started') }),
    ).rejects.toThrow('database gone');
    expect(fake.refundPosts()).toEqual([]);

    let startedAtPost: unknown[] = [];
    fake.beforeRead(
      (call) => call.method === 'POST',
      async () => {
        startedAtPost = await rows(familyId, 'billing_refund_started');
      },
    );
    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded' });
    expect(startedAtPost).toEqual([
      {
        actor: 'ops',
        chargeId: `ch_${id}`,
        subscriptionId: `sub_${id}`,
        stripeCustomerId: `cus_${id}`,
      },
    ]);
  });

  it('positive control: a refund that never reached Stripe is made by the next run, once', async () => {
    const fake = createFakeStripe();
    const id = `never${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.intercept(
      (call) => call.method === 'POST',
      () => stripeError(503),
      1,
    );
    expect(await run(fake, familyId)).toMatchObject({ reason: 'refund_unconfirmed' });
    expect(fake.refunds).toEqual([]);

    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded', refundId: 're_1' });
    expect(fake.refunds).toHaveLength(1);
  });

  it('a dry run over an unfinished refund writes nothing', async () => {
    const fake = createFakeStripe();
    const id = `lostdry${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    await runWithLostAnswer(fake, familyId);

    expect(await run(fake, familyId, { apply: false })).toMatchObject({
      status: 'dry_run',
      would: 'cancel_only',
      chargeId: `ch_${id}`,
    });
    expect(await rows(familyId, 'billing_refunded')).toEqual([]);
    expect(fake.deletes()).toEqual([]);
  });

  it('positive control: a later purchase on a new subscription can be refunded', async () => {
    const fake = createFakeStripe();
    const id = `again${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    await run(fake, familyId);
    buy(fake, `${id}new`, `cus_${id}`, familyId, 5);

    expect(await run(fake, familyId)).toMatchObject({
      status: 'refunded',
      subscriptionId: `sub_${id}new`,
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`, `ch_${id}new`]);
  });

  it('a duplicate purchase: the subscription its charge paid for is cancelled, not the stored one', async () => {
    const fake = createFakeStripe();
    const id = `dup${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    buy(fake, `${id}b`, `cus_${id}`, familyId, 5);

    expect(await run(fake, familyId)).toMatchObject({
      status: 'refunded',
      subscriptionId: `sub_${id}b`,
    });
    expect(fake.deletes()).toEqual([`sub_${id}b`]);
    expect(fake.subscriptions.get(`sub_${id}`)?.status).toBe('active');
  });

  it('a charge Stripe ties to no invoice falls back to the stored subscription', async () => {
    const fake = createFakeStripe();
    const id = `stored${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.invoicePayments.length = 0;

    expect(await run(fake, familyId)).toMatchObject({
      status: 'refunded',
      subscriptionId: `sub_${id}`,
    });
    expect(fake.deletes()).toEqual([`sub_${id}`]);
  });

  it('a charge tied to nothing is refunded, recorded, and named as having no subscription', async () => {
    const fake = createFakeStripe();
    const id = `none${serial}`;
    const familyId = await family(`cus_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.invoicePayments.length = 0;

    expect(await run(fake, familyId)).toEqual({
      status: 'refunded_no_subscription',
      familyId,
      refundId: 're_1',
      chargeId: `ch_${id}`,
    });
    expect(fake.deletes()).toEqual([]);
    expect(await rows(familyId, 'billing_refunded')).toHaveLength(1);
    expect(await run(fake, familyId)).toMatchObject({ status: 'already_refunded' });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);

    buy(fake, `${id}next`, `cus_${id}`, familyId, 5);
    fake.invoicePayments.length = 0;
    expect(await run(fake, familyId)).toEqual({
      status: 'skipped',
      reason: 'subscription_already_refunded',
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
  });

  it('a newer direct checkout on a customer the family row never stored is the latest payment', async () => {
    const fake = createFakeStripe();
    const id = `direct${serial}`;
    const familyId = await family(`cus_${id}old`, `sub_${id}old`);
    buy(fake, `${id}old`, `cus_${id}old`, familyId, 400);
    buy(fake, id, `cus_${id}`, null, 5);
    await db.database.insert(schema.pricingCheckoutPayments).values({
      stripeSessionId: `cs_test_${id}`,
      tier: 'plus',
      stripeCustomerId: `cus_${id}`,
      stripeSubscriptionId: `sub_${id}`,
      boundFamilyId: familyId,
      boundAt: new Date(NOW_S * 1000),
    });

    expect(await run(fake, familyId)).toMatchObject({
      status: 'refunded',
      subscriptionId: `sub_${id}`,
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(fake.deletes()).toEqual([`sub_${id}`]);
  });

  it('a refund whose answer was lost is found by the next run, recorded, and not made twice', async () => {
    const fake = createFakeStripe();
    const id = `lost${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, `${id}old`, `cus_${id}`, familyId, 400);
    buy(fake, id, `cus_${id}`, familyId, 30);

    expect(await runWithLostAnswer(fake, familyId)).toEqual({
      status: 'failed',
      reason: 'refund_unconfirmed',
    });
    expect(await rows(familyId, 'billing_refunded')).toEqual([]);

    expect(await run(fake, familyId)).toMatchObject({
      status: 'cancelled',
      subscriptionId: `sub_${id}`,
    });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(await rows(familyId, 'billing_refunded')).toMatchObject([
      { refundId: 're_1', chargeId: `ch_${id}`, subscriptionId: `sub_${id}` },
    ]);
  });

  it('a refund whose row could not be written cancels nothing, and the next run writes it and cancels', async () => {
    const fake = createFakeStripe();
    const id = `unrec${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);

    expect(await run(fake, familyId, { database: losing('billing_refunded') })).toEqual({
      status: 'failed',
      reason: 'refund_unrecorded',
    });
    expect(fake.deletes()).toEqual([]);

    expect(await run(fake, familyId)).toMatchObject({ status: 'cancelled' });
    expect(await rows(familyId, 'billing_refunded')).toMatchObject([
      { refundId: 're_1', chargeId: `ch_${id}` },
    ]);
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
  });

  it('a charge refunded in the Dashboard: only its own live subscription is ended, and no refund is recorded', async () => {
    const fake = createFakeStripe();
    const id = `dash${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}old`);
    buy(fake, `${id}old`, `cus_${id}`, familyId, 100);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.refund(`ch_${id}`);

    expect(await run(fake, familyId)).toEqual({
      status: 'cancelled',
      familyId,
      refundId: null,
      subscriptionId: `sub_${id}`,
      unrefundedChargeId: null,
    });
    expect(fake.refundPosts()).toEqual([]);
    expect(fake.subscriptions.get(`sub_${id}old`)?.status).toBe('active');
    expect(await rows(familyId, 'billing_refunded')).toEqual([]);
  });

  it('a Dashboard-refunded charge Stripe ties to nothing never ends the stored subscription', async () => {
    const fake = createFakeStripe();
    const id = `dashu${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.refund(`ch_${id}`);
    fake.invoicePayments.length = 0;

    expect(await run(fake, familyId)).toMatchObject({ status: 'already_refunded' });
    expect(fake.deletes()).toEqual([]);
  });

  it('a refund Stripe later failed is not taken for one: the charge can be refunded again, and its plan is not ended for it', async () => {
    const fake = createFakeStripe();
    const id = `bounced${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    refuseCancel(fake);
    await run(fake, familyId);
    const refund = fake.refunds[0];
    const charge = fake.charges.get(`ch_${id}`);
    if (!refund || !charge) throw new Error('fixture');
    refund.status = 'failed';
    charge.refunded = false;
    charge.amount_refunded = 0;

    expect(await run(fake, familyId, { apply: false })).toMatchObject({
      status: 'dry_run',
      would: 'refund',
    });
    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded', refundId: 're_2' });
    expect(fake.refundPosts()).toEqual([`ch_${id}`, `ch_${id}`]);
  });

  it('a refund Stripe refuses moves nothing, records nothing and cancels nothing', async () => {
    const fake = createFakeStripe();
    const id = `refuse${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.intercept(
      (call) => call.method === 'POST',
      () => stripeError(400, 'charge_disputed'),
      1,
    );

    expect(await run(fake, familyId)).toEqual({ status: 'failed', reason: 'refund_refused' });
    expect(fake.deletes()).toEqual([]);
    expect(await rows(familyId, 'billing_refunded')).toEqual([]);
  });

  it('a Stripe read that fails stops before any money moves', async () => {
    const fake = createFakeStripe();
    const id = `down${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.intercept(
      (call) => call.path === '/v1/invoice_payments',
      () => stripeError(503),
      1,
    );

    expect(await run(fake, familyId)).toEqual({ status: 'failed', reason: 'stripe_error' });
    expect(fake.refundPosts()).toEqual([]);
    expect(fake.deletes()).toEqual([]);
  });

  it('a read Stripe refuses is not reported as one to try again', async () => {
    const fake = createFakeStripe();
    const id = `scope${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.intercept(
      (call) => call.path === '/v1/invoice_payments',
      () => stripeError(403),
    );

    expect(await run(fake, familyId)).toEqual({
      status: 'failed',
      reason: 'stripe_refused',
      statusCode: 403,
    });
    expect(fake.refundPosts()).toEqual([]);
  });

  it('a recorded refund Stripe does not know is named, and nothing moves', async () => {
    const fake = createFakeStripe();
    const id = `unknown${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    await db.database.insert(schema.auditLog).values({
      familyId,
      actor: 'ops',
      actionTaken: 'billing_refunded',
      targetTable: 'families',
      targetId: familyId,
      after: { refundId: 're_gone', chargeId: 'ch_gone', subscriptionId: `sub_${id}` },
    });

    expect(await run(fake, familyId)).toEqual({
      status: 'failed',
      reason: 'refund_unknown',
      refundId: 're_gone',
    });
    expect(fake.refundPosts()).toEqual([]);
    expect(fake.deletes()).toEqual([]);
  });

  it('a subscription the webhook cancelled first is a success, not a failed cancel', async () => {
    const fake = createFakeStripe();
    const id = `raced${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    fake.intercept(
      (call) => call.method === 'DELETE',
      () => {
        const subscription = fake.subscriptions.get(`sub_${id}`);
        if (subscription) subscription.status = 'canceled';
        return stripeError(404, 'resource_missing');
      },
      1,
    );

    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded' });
  });

  it('with the refund flags on, the webhook and the script together make one refund and end one subscription', async () => {
    const fake = createFakeStripe();
    const id = `both${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, `${id}old`, `cus_${id}`, familyId, 400);
    fake.subscriptions.delete(`sub_${id}old`);
    buy(fake, id, `cus_${id}`, familyId, 30);
    refuseCancel(fake);
    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded_cancel_failed' });

    const event = {
      id: `evt_${id}`,
      type: 'charge.refunded',
      created: NOW_S,
      data: { object: { ...fake.charges.get(`ch_${id}`) } },
    };
    const deps = {
      env: {
        ...ENV,
        STRIPE_BILLING_REVOKE_ENABLED: 'true',
        STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED: 'true',
      },
      now: new Date(NOW_S * 1000),
      stripeFetch: fake.fetch,
    };
    const apply = () =>
      applyStripeBillingEvent(event, db.database, { price_plus: 'plus' }, {}, deps);
    expect(await apply()).toEqual({ status: 'applied', tier: 'free' });
    expect(await apply()).toEqual({ status: 'duplicate' });

    expect(await run(fake, familyId)).toMatchObject({ status: 'already_refunded' });
    expect(fake.refundPosts()).toEqual([`ch_${id}`]);
    expect(fake.subscriptions.get(`sub_${id}`)?.status).toBe('canceled');
  });

  // A Stripe customer two families share. The latest payment on it is the other one's.
  for (const named of ['Stripe', 'a direct checkout bound to it'] as const) {
    describe(`a charge on the family’s customer that ${named} ties to another family`, () => {
      async function shared(prefix: string) {
        const fake = createFakeStripe();
        const id = `${prefix}${named === 'Stripe' ? 's' : 'c'}${serial}`;
        const familyId = await family(`cus_${id}`, `sub_${id}`);
        const other = await family(null);
        buy(fake, id, `cus_${id}`, familyId, 100);
        buy(fake, `${id}b`, `cus_${id}`, named === 'Stripe' ? other : null, 30);
        if (named !== 'Stripe') {
          await db.database.insert(schema.pricingCheckoutPayments).values({
            stripeSessionId: `cs_test_${id}b`,
            tier: 'plus',
            stripeCustomerId: `cus_${id}`,
            stripeSubscriptionId: `sub_${id}b`,
            boundFamilyId: other,
            boundAt: new Date(NOW_S * 1000),
          });
        }
        const stopped = {
          status: 'other_family' as const,
          familyId,
          chargeId: `ch_${id}b`,
          subscriptionId: `sub_${id}b`,
        };
        return { fake, id, familyId, stopped };
      }

      for (const apply of [true, false]) {
        it(`stops before any money moves (${apply ? 'apply' : 'dry run'})`, async () => {
          const { fake, familyId, stopped } = await shared('of');

          expect(await run(fake, familyId, { apply })).toEqual(stopped);
          expect(fake.refundPosts()).toEqual([]);
          expect(fake.deletes()).toEqual([]);
          expect(await rows(familyId, 'billing_refund_started')).toEqual([]);
        });

        it(`already refunded, its subscription is not cancelled (${apply ? 'apply' : 'dry run'})`, async () => {
          const { fake, id, familyId, stopped } = await shared('ofr');
          fake.refund(`ch_${id}b`);

          expect(await run(fake, familyId, { apply })).toEqual(stopped);
          expect(fake.deletes()).toEqual([]);
          expect(fake.subscriptions.get(`sub_${id}b`)?.status).toBe('active');
        });
      }

      it('a refund already on record for it is kept, and its subscription is not cancelled', async () => {
        const { fake, id, familyId, stopped } = await shared('ofo');
        const refund = fake.refund(`ch_${id}b`);
        await db.database.insert(schema.auditLog).values({
          familyId,
          actor: 'ops',
          actionTaken: 'billing_refunded',
          targetTable: 'families',
          targetId: familyId,
          after: { refundId: refund.id, chargeId: `ch_${id}b`, subscriptionId: `sub_${id}b` },
        });

        expect(await run(fake, familyId)).toEqual(stopped);
        expect(fake.deletes()).toEqual([]);
        expect(await rows(familyId, 'billing_subscription_ended')).toEqual([]);
      });

      it('the stored subscription a charge falls back to is not cancelled when it is the other family’s', async () => {
        const { fake, id, familyId, stopped } = await shared('off');
        await db.database
          .update(schema.families)
          .set({ stripeSubscriptionId: `sub_${id}b` })
          .where(eq(schema.families.id, familyId));
        fake.invoicePayments.length = 0;

        expect(await run(fake, familyId)).toEqual(stopped);
        expect(fake.refundPosts()).toEqual([]);
        expect(fake.deletes()).toEqual([]);
      });

      it('positive control: the family’s own later payment on that customer is refunded', async () => {
        const { fake, id, familyId } = await shared('ofp');
        buy(fake, `${id}own`, `cus_${id}`, familyId, 5);

        expect(await run(fake, familyId)).toMatchObject({
          status: 'refunded',
          subscriptionId: `sub_${id}own`,
        });
        expect(fake.refundPosts()).toEqual([`ch_${id}own`]);
        expect(fake.deletes()).toEqual([`sub_${id}own`]);
      });
    });
  }

  it('a charge tied to no subscription that names another family itself is not refunded', async () => {
    const fake = createFakeStripe();
    const id = `chname${serial}`;
    const familyId = await family(`cus_${id}`);
    const other = await family(null);
    buy(fake, id, `cus_${id}`, null, 30);
    fake.invoicePayments.length = 0;
    Object.assign(fake.charges.get(`ch_${id}`) ?? {}, { metadata: { familyId: other } });

    expect(await run(fake, familyId)).toEqual({
      status: 'other_family',
      familyId,
      chargeId: `ch_${id}`,
      subscriptionId: null,
    });
    expect(fake.refundPosts()).toEqual([]);
  });

  it('positive control: a charge that names no family is refunded as before', async () => {
    const fake = createFakeStripe();
    const id = `noname${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, null, 30);

    expect(await run(fake, familyId)).toMatchObject({ status: 'refunded' });
    expect(fake.deletes()).toEqual([`sub_${id}`]);
  });

  it('dry run names the charge and the subscription, and touches nothing', async () => {
    const fake = createFakeStripe();
    const id = `dry${serial}`;
    const familyId = await family(`cus_${id}`, `sub_${id}`);
    buy(fake, id, `cus_${id}`, familyId, 30);

    expect(await run(fake, familyId, { apply: false })).toEqual({
      status: 'dry_run',
      would: 'refund',
      familyId,
      chargeId: `ch_${id}`,
      subscriptionId: `sub_${id}`,
    });
    expect(fake.calls.filter((call) => call.method !== 'GET')).toEqual([]);
    expect(await rows(familyId, 'billing_refunded')).toEqual([]);
  });

  it('names a family with no payment, no customer, or no row', async () => {
    const fake = createFakeStripe();
    expect(await run(fake, await family(`cus_empty${serial}`))).toEqual({
      status: 'skipped',
      reason: 'no_payment',
    });
    expect(await run(fake, await family(null))).toEqual({
      status: 'skipped',
      reason: 'no_customer',
    });
    expect(await run(fake, '00000000-0000-4000-8000-0000000000aa')).toEqual({
      status: 'skipped',
      reason: 'no_family',
    });
  });
});

describe('what the operator is told to do next', () => {
  const familyId = 'fam';
  const ids = { familyId, refundId: 're_1', subscriptionId: 'sub_1' };
  it.each<[RefundFamilyResult, RegExp, 'done' | 'operator']>([
    [{ status: 'refunded', ...ids }, /^Done\./, 'done'],
    [
      { status: 'refunded_cancel_failed', ...ids, chargeId: 'ch_1' },
      /Run this command again: it will retry only the cancel and refund nothing/,
      'operator',
    ],
    [
      { status: 'refunded_no_subscription', familyId, refundId: 're_1', chargeId: 'ch_1' },
      /nothing was cancelled\. Check the customer in Stripe/,
      'operator',
    ],
    [{ status: 'cancelled', ...ids, unrefundedChargeId: null }, /^Done\./, 'done'],
    [
      { status: 'cancelled', ...ids, unrefundedChargeId: 'ch_2' },
      /Payment ch_2 was paid on this subscription after the refund and has not been refunded\. Refund it in Stripe/,
      'operator',
    ],
    [
      { status: 'cancel_failed', ...ids },
      /Run this command again, or cancel it in Stripe/,
      'operator',
    ],
    [
      { status: 'cancel_failed', ...ids, refundId: null },
      /Cancel it in Stripe\. Do not run this command again/,
      'operator',
    ],
    [
      { status: 'already_refunded', familyId, chargeId: 'ch_1', unrefundedChargeId: null },
      /Nothing was refunded by this run\. Payment ch_1 is already refunded.*run this command again/,
      'done',
    ],
    [
      { status: 'already_refunded', familyId, chargeId: 'ch_1', unrefundedChargeId: 'ch_2' },
      /Payment ch_2 was paid on this subscription after the refund/,
      'operator',
    ],
    [
      {
        status: 'dry_run',
        would: 'refund',
        familyId,
        chargeId: 'ch_1',
        subscriptionId: 'sub_1',
      },
      /^Dry run\./,
      'done',
    ],
    [
      { status: 'skipped', reason: 'subscription_already_refunded' },
      /Check the charges in Stripe and refund there if one is owed/,
      'operator',
    ],
    [
      { status: 'other_family', familyId, chargeId: 'ch_1', subscriptionId: 'sub_1' },
      /Payment ch_1 \(subscription sub_1\) belongs to another family.*no refund was made and nothing was cancelled.*Check whose it is/,
      'operator',
    ],
    [{ status: 'skipped', reason: 'no_payment' }, /Nothing was done/, 'done'],
    [
      { status: 'failed', reason: 'refund_unconfirmed' },
      /Run this command again: it looks for that refund first/,
      'operator',
    ],
    [
      { status: 'failed', reason: 'refund_unrecorded' },
      /Run this command again: it will write the row and cancel, and refund nothing/,
      'operator',
    ],
    [
      { status: 'failed', reason: 'refund_refused' },
      /Check the charge in Stripe before/,
      'operator',
    ],
    [
      { status: 'failed', reason: 'stripe_error' },
      /Nothing was done.*Run this command again/,
      'operator',
    ],
    [
      { status: 'failed', reason: 'stripe_refused', statusCode: 403 },
      /Nothing was done.*HTTP 403.*Running this again will not help.*Invoices read, Payment Intents read/,
      'operator',
    ],
    [
      { status: 'failed', reason: 'refund_unknown', refundId: 're_9' },
      /Nothing was done.*refund re_9.*Running this again will not help/,
      'operator',
    ],
  ])('%j', (result, next, left) => {
    expect(refundNextStep(result)).toMatch(next);
    expect(refundNeedsOperator(result)).toBe(left === 'operator');
  });
});
