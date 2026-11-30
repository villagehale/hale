import { type BillingNoticeEventFacts, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOrphanUserSweep } from '~/lib/rights/orphan-users';
import { sweepRecordRetention } from '~/lib/rights/record-retention';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { resolveNoticePayer } from './payer';
import { MAX_EVENT_AGE_MS, recordBillingNoticeIntent } from './record';
import { BILLING_NOTICE_RETENTION_DAYS } from './retention';

/**
 * VIL-748 · what a billing notice still holds once it can no longer change anything: no
 * amount and no Stripe id, except the subscription a payment was for, which names the payer
 * of a later cancel or refund for as long as they hold a seat in the family.
 */

const NOW = new Date('2026-12-08T15:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const WINDOW_MS = BILLING_NOTICE_RETENTION_DAYS * DAY_MS;
const PAST = ago(WINDOW_MS + 1);

const PLAN_CHANGE: BillingNoticeEventFacts = {
  eventIds: ['evt_refund'],
  ended: { subscriptionId: 'sub_1', why: 'cancelled' },
  alsoEnded: ['sub_2'],
  refunds: [
    {
      chargeId: 'ch_1',
      refundedMinor: 9000,
      chargeMinor: 15900,
      currency: 'cad',
      full: false,
      subscriptionId: 'sub_1',
    },
  ],
};
const PAYMENT: BillingNoticeEventFacts = {
  eventIds: ['evt_pay'],
  sessionCreatedAt: '2026-11-30T15:00:00.000Z',
  sessionTier: 'plus',
  subscriptionId: 'sub_1',
};
const EMPTY = { eventIds: [] };

let db: TestDb;
let familyId: string;
let payer: string;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.spyOn(console, 'info').mockImplementation(() => {});
  ({ familyId, parentUserId: payer } = await seedFamily(db.database));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db.exec('truncate table families, users cascade');
});

async function notice(over: Partial<typeof schema.billingNotices.$inferInsert> = {}) {
  const [row] = await db.database
    .insert(schema.billingNotices)
    .values({
      familyId,
      parentUserId: payer,
      lane: 'plan_change',
      status: 'sent',
      facts: PLAN_CHANGE,
      lastEventAt: PAST,
      nextTryAt: PAST,
      createdAt: PAST,
      updatedAt: PAST,
      ...over,
    })
    .returning({ id: schema.billingNotices.id });
  return row?.id as string;
}

const rowOf = async (id: string) => {
  const [row] = await db.database
    .select()
    .from(schema.billingNotices)
    .where(eq(schema.billingNotices.id, id));
  return row as NonNullable<typeof row>;
};

const leaveFamily = (userId: string) =>
  db.database.delete(schema.familyMembers).where(eq(schema.familyMembers.userId, userId));

describe('the retention window', () => {
  it('is seven days, longer than any event can still be recorded for', () => {
    expect(BILLING_NOTICE_RETENTION_DAYS).toBe(7);
    expect(MAX_EVENT_AGE_MS).toBe(72 * 3_600_000);
    expect(WINDOW_MS).toBeGreaterThan(MAX_EVENT_AGE_MS);
  });

  it.each([
    ['sent', false],
    ['sent', true],
    ['dropped', false],
    ['dropped', true],
    ['open', false],
    ['sending', true],
    ['unconfirmed', true],
  ] as const)(
    'a %s plan change (may have landed: %s) loses its amounts and Stripe ids past it',
    async (status, mayHaveLanded) => {
      const id = await notice({ status, mayHaveLanded });
      expect((await sweepRecordRetention(db.database, NOW)).billingNoticesStripped).toBe(1);
      const row = await rowOf(id);
      expect(row.facts).toEqual(EMPTY);
      expect(row).toMatchObject({ status, mayHaveLanded, parentUserId: payer, updatedAt: PAST });
      expect((await sweepRecordRetention(db.database, NOW)).billingNoticesStripped).toBe(0);
    },
  );

  it('a row exactly at the boundary keeps everything (positive control)', async () => {
    const id = await notice({ lastEventAt: ago(WINDOW_MS) });
    expect((await sweepRecordRetention(db.database, NOW)).billingNoticesStripped).toBe(0);
    expect((await rowOf(id)).facts).toEqual(PLAN_CHANGE);
  });

  it.each([false, true])(
    'a payment keeps only the subscription it was for, so a later cancel still finds its payer (bound payer only: %s)',
    async (boundPayerOnly) => {
      const id = await notice({ lane: 'payment', facts: PAYMENT });
      await sweepRecordRetention(db.database, NOW);
      expect((await rowOf(id)).facts).toEqual({ eventIds: [], subscriptionId: 'sub_1' });
      await expect(
        resolveNoticePayer(
          db.database,
          {
            familyId,
            lane: 'plan_change',
            facts: { eventIds: ['evt_2'], ended: { subscriptionId: 'sub_1', why: 'cancelled' } },
          },
          { boundPayerOnly },
        ),
      ).resolves.toEqual({ status: 'resolved', parentUserId: payer });
      expect((await sweepRecordRetention(db.database, NOW)).billingNoticesStripped).toBe(0);
    },
  );

  it('a payment whose payer has left the family keeps nothing, even with a seat elsewhere', async () => {
    const id = await notice({ lane: 'payment', facts: PAYMENT });
    await leaveFamily(payer);
    const other = await seedFamily(db.database);
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: other.familyId, userId: payer, role: 'co_parent' });
    await sweepRecordRetention(db.database, NOW);
    expect((await rowOf(id)).facts).toEqual(EMPTY);
  });

  it('a payer who leaves after the first pass loses the subscription on the next', async () => {
    const id = await notice({ lane: 'payment', facts: PAYMENT });
    await sweepRecordRetention(db.database, NOW);
    await leaveFamily(payer);
    expect((await sweepRecordRetention(db.database, NOW)).billingNoticesStripped).toBe(1);
    expect((await rowOf(id)).facts).toEqual(EMPTY);
  });

  it('a row with no payer keeps nothing', async () => {
    const id = await notice({ lane: 'payment', facts: PAYMENT, parentUserId: null });
    await sweepRecordRetention(db.database, NOW);
    expect((await rowOf(id)).facts).toEqual(EMPTY);
  });

  it('stops at the batch cap and finishes on the next run', async () => {
    for (let i = 0; i < 3; i += 1) await notice();
    const run = () => sweepRecordRetention(db.database, NOW, { batchSize: 2 });
    expect((await run()).billingNoticesStripped).toBe(2);
    expect((await run()).billingNoticesStripped).toBe(1);
  });
});

describe('a refund comparison', () => {
  const refundEvent = (id: string, total: number, created: Date) => ({
    id,
    type: 'charge.refunded',
    livemode: true,
    created: Math.floor(created.getTime() / 1000),
    data: {
      object: {
        id: 'ch_1',
        customer: `cus_${familyId}`,
        amount: 15900,
        amount_refunded: total,
        currency: 'cad',
        refunded: false,
      },
    },
  });
  const record = (event: unknown) =>
    recordBillingNoticeIntent(
      db.database,
      event,
      { status: 'kept', familyId, reason: 'partial_refund' } as never,
      {
        env: {
          BILLING_THREAD_NOTICES_ENABLED: 'true',
          BILLING_THREAD_NOTICES_SINCE: '2026-11-01T00:00:00Z',
        },
        now: NOW,
        pager: { page: async () => 'paged' },
      },
    );

  beforeEach(async () => {
    await db.database
      .update(schema.families)
      .set({ stripeCustomerId: `cus_${familyId}` })
      .where(eq(schema.families.id, familyId));
    await db.database.delete(schema.stripeBillingEvents);
  });

  it('inside the window an older, lower refund is still stale_refund after a sweep', async () => {
    const told = ago(2 * DAY_MS);
    await notice({ lastEventAt: told });
    await sweepRecordRetention(db.database, NOW);
    await expect(record(refundEvent('evt_low', 5000, ago(2.5 * DAY_MS)))).resolves.toBe(
      'stale_refund',
    );
  });

  it('a stripped row cannot be lowered: an event older than it is too old to record', async () => {
    await notice();
    await sweepRecordRetention(db.database, NOW);
    await expect(record(refundEvent('evt_old', 5000, ago(WINDOW_MS + DAY_MS)))).resolves.toBe(
      'stale_event',
    );
    expect(await db.database.select().from(schema.billingNotices)).toHaveLength(1);
  });

  it('a genuinely higher refund on that charge is still recorded (positive control)', async () => {
    await notice();
    await sweepRecordRetention(db.database, NOW);
    await expect(record(refundEvent('evt_high', 15900, ago(60_000)))).resolves.toBe('recorded');
  });
});

describe('the orphan sweep', () => {
  const seedOrphan = async () => {
    await db.database.insert(schema.loopPrefs).values({ userId: payer });
    await leaveFamily(payer);
    await db.database.insert(schema.strandedPeople).values({
      userId: payer,
      phoneHash: 'stranded-hash',
      letGoAt: NOW,
      askedAt: NOW,
      createdAt: NOW,
    });
  };
  const sweep = () => runOrphanUserSweep(db.database, NOW);
  const RECENT = ago(60_000);

  it('strips a departed payer’s finished notices without waiting for the window', async () => {
    vi.stubEnv('ORPHAN_USER_SWEEP_ENABLED', 'true');
    await seedOrphan();
    const other = await seedFamily(db.database);
    const theirs = [
      await notice({ lastEventAt: RECENT }),
      await notice({ lane: 'payment', facts: PAYMENT, lastEventAt: RECENT }),
      await notice({ status: 'dropped', mayHaveLanded: true, lastEventAt: RECENT }),
    ];
    const open = await notice({ status: 'open', lastEventAt: RECENT });
    const elses = await notice({ parentUserId: other.parentUserId, lastEventAt: RECENT });

    expect(await sweep()).toMatchObject({ swept: 1, billingNoticesStripped: 3 });

    for (const id of theirs) expect((await rowOf(id)).facts).toEqual(EMPTY);
    // The drain ends an open one as recipient_gone; another adult's is untouched.
    expect((await rowOf(open)).facts).toEqual(PLAN_CHANGE);
    expect((await rowOf(elses)).facts).toEqual(PLAN_CHANGE);
  });

  it('observe-only writes nothing, and the window still clears the row', async () => {
    vi.stubEnv('ORPHAN_USER_SWEEP_ENABLED', '');
    await seedOrphan();
    const id = await notice({ lane: 'payment', facts: PAYMENT });
    expect(await sweep()).toMatchObject({ observedOnly: 1, billingNoticesStripped: 0 });
    expect((await rowOf(id)).facts).toEqual(PAYMENT);
    await sweepRecordRetention(db.database, NOW);
    expect((await rowOf(id)).facts).toEqual(EMPTY);
  });
});
