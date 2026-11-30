import { schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { failurePageOpsPager, pageFailureAlerts } from '~/lib/monitoring/failure-page';
import type { OpsPageOutcome } from '~/lib/monitoring/ops-slack';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { pageDroppedNotices } from './owed-page';
import { type BillingNoticeRunDeps, runBillingNoticeTick } from './run';

/**
 * VIL-840 · a billing text Hale gave up on reaches #ops whatever the one Slack post did. The
 * real tick, pager, claims and cron sweeps on the real tables; Slack's answers are scripted.
 */
const NOON = new Date('2026-11-23T18:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let db: TestDb;
let now: Date;
let slack: string[];
let answers: OpsPageOutcome[];

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  for (const method of ['info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  await db.database.delete(schema.billingNotices);
  await db.database.delete(schema.rateLimits);
  now = NOON;
  slack = [];
  answers = [];
});

const later = (ms: number) => {
  now = new Date(now.getTime() + ms);
};

async function post(text: string): Promise<OpsPageOutcome> {
  const answer = answers.shift() ?? 'sent';
  if (answer === 'sent') slack.push(text);
  return answer;
}

const pager = () => failurePageOpsPager(() => db.database, { post, now });

function tick(over: Partial<BillingNoticeRunDeps> = {}, database = db.database) {
  return runBillingNoticeTick(database, {
    env: {
      BILLING_THREAD_NOTICES_ENABLED: 'true',
      BILLING_THREAD_NOTICES_SINCE: '2026-11-01T00:00:00Z',
    },
    now: () => now,
    runStartedAt: now.getTime(),
    pager: pager(),
    subscriptions: null,
    charges: null,
    findDirectChat: async () => null,
    compose: async () => ({ status: 'failed', reason: 'unwritten' }),
    dispatch: async () => {
      throw new Error('nothing is sent here');
    },
    ...over,
  });
}

/** The failure-page cron, as its route runs it. */
async function cron() {
  await pageFailureAlerts(db.database, { post, now });
  return pageDroppedNotices(db.database, { now, pager: pager() });
}

/** A cancel nobody is bound to: the next tick drops it and pages. */
async function unbound(over: Partial<typeof schema.billingNotices.$inferInsert> = {}) {
  const { familyId } = await seedFamily(db.database);
  await db.database
    .update(schema.families)
    .set({ planTier: 'free' })
    .where(eq(schema.families.id, familyId));
  const [row] = await db.database
    .insert(schema.billingNotices)
    .values({
      familyId,
      lane: 'plan_change',
      facts: { eventIds: ['evt_1'], ended: { subscriptionId: 'sub_1', why: 'cancelled' } },
      lastEventAt: new Date(now.getTime() - 5 * MINUTE),
      nextTryAt: now,
      createdAt: new Date(now.getTime() - 5 * MINUTE),
      ...over,
    })
    .returning({ id: schema.billingNotices.id });
  return row?.id as string;
}

const dropped = (reason: string, at: Date, lane: 'payment' | 'plan_change' = 'plan_change') =>
  unbound({ lane, status: 'dropped', dropReason: reason, updatedAt: at, nextTryAt: at });

const reasons = async () =>
  (
    await db.database
      .select({ reason: schema.billingNotices.dropReason })
      .from(schema.billingNotices)
      .orderBy(asc(schema.billingNotices.createdAt))
  ).map(({ reason }) => reason);

const claims = () =>
  db.database
    .select({ identifier: schema.rateLimits.identifier, count: schema.rateLimits.count })
    .from(schema.rateLimits)
    .where(eq(schema.rateLimits.route, 'ops:page'));

const said = (reason: string, lane = 'plan_change') =>
  expect.stringMatching(new RegExp(`billing_notice_unsent.*${lane}.*${reason}`, 's'));

async function pagedOnceFromHere(reason: string) {
  later(5 * MINUTE);
  await cron();
  expect(slack).toEqual([said(reason)]);
  for (let hour = 0; hour < 24; hour += 1) {
    later(HOUR);
    await cron();
  }
  expect(slack).toHaveLength(1);
}

describe('a page that did not leave', () => {
  it.each(['failed', 'skipped_not_configured'] as const)(
    'Slack answered %s: the next cron pages it, once',
    async (answer) => {
      await unbound();
      answers = [answer];
      await tick();
      expect(await reasons()).toEqual(['payer_unresolved']);
      expect(slack).toEqual([]);
      await pagedOnceFromHere('payer_unresolved');
    },
  );

  it('two dropped in one tick and Slack refuses the second: both are paged', async () => {
    await unbound();
    await unbound();
    answers = ['sent', 'failed'];
    await tick();
    expect(slack).toHaveLength(1);
    later(5 * MINUTE);
    await expect(cron()).resolves.toBe(1);
    expect(slack).toHaveLength(2);
  });

  it('the process ended before the page was claimed', async () => {
    await unbound();
    const gone = {
      page: async (): Promise<never> => {
        throw new Error('the process ended here');
      },
    };
    await tick({ pager: gone });
    expect(await reasons()).toEqual(['payer_unresolved']);
    await pagedOnceFromHere('payer_unresolved');
  });

  it('the process ended between the claim and the post', async () => {
    const id = await unbound();
    answers = ['failed'];
    await tick();
    await db.database.insert(schema.rateLimits).values({
      route: 'ops:page',
      identifier: `billing_notice_unsent:${id}`,
      windowStart: NOON,
      count: Math.floor(now.getTime() / 1000),
    });
    later(MINUTE);
    await cron();
    expect(slack).toEqual([]);
    await pagedOnceFromHere('payer_unresolved');
  });

  it('the drop was committed and its answer lost', async () => {
    await unbound();
    const losing = new Proxy(db.database, {
      get(target, key) {
        if (key !== 'transaction') return Reflect.get(target, key);
        return async (run: Parameters<typeof target.transaction>[0]) => {
          await target.transaction(run);
          throw new Error('connection closed after commit');
        };
      },
    });
    await tick({}, losing);
    expect(await reasons()).toEqual(['payer_unresolved']);
    expect(slack).toEqual([]);
    await pagedOnceFromHere('payer_unresolved');
  });

  it('a text too old to send', async () => {
    await unbound({ lastEventAt: new Date(now.getTime() - 4 * DAY) });
    answers = ['failed'];
    await tick();
    expect(await reasons()).toEqual(['stale']);
    await pagedOnceFromHere('stale');
  });

  it('the last try', async () => {
    await unbound({ attempts: 3, status: 'sending', nextTryAt: new Date(now.getTime() - HOUR) });
    answers = ['failed'];
    await tick();
    expect(await reasons()).toEqual(['send_retries_exhausted']);
    await pagedOnceFromHere('send_retries_exhausted');
  });

  it('a three-hour outage: every row is paged once when Slack is back', async () => {
    await unbound();
    await unbound();
    answers = Array.from({ length: 200 }, () => 'failed' as const);
    await tick();
    for (let at = 0; at < 36; at += 1) {
      later(5 * MINUTE);
      await expect(cron()).resolves.toBe(0);
    }
    expect(slack).toEqual([]);
    answers = [];
    later(5 * MINUTE);
    await cron();
    later(HOUR);
    await cron();
    expect(slack).toEqual([said('payer_unresolved'), said('payer_unresolved')]);
  });
});

describe('which rows are owed a page', () => {
  it.each([
    ['stale', 'stale'],
    ['duplicate_under_review', 'duplicate_under_review'],
    ['duplicate_payment', 'duplicate_payment'],
    ['payer_unresolved', 'payer_unresolved'],
    ['plan_state_unsettled', 'plan_state_unsettled'],
    ['send_retries_exhausted', 'send_retries_exhausted'],
    ['send_unconfirmed', 'not_confirmed'],
  ])('%s, stranded before this was deployed: says %s', async (reason, says) => {
    await dropped(reason, new Date(now.getTime() - DAY), 'payment');
    await expect(cron()).resolves.toBe(1);
    expect(slack).toEqual([said(says, 'payment')]);
  });

  it.each([
    'before_arm',
    'erasure_scheduled',
    'recipient_gone',
    'no_thread',
    'no_consent',
    'category_off',
    'plan_not_paid',
    'plan_mismatch',
    'plan_kept',
    'flag_off',
    'merged',
    'replaced',
  ])('%s is an ordinary state: none', async (reason) => {
    await dropped(reason, new Date(now.getTime() - DAY));
    await expect(cron()).resolves.toBe(0);
    expect(slack).toEqual([]);
  });

  it('a row that was not dropped: none', async () => {
    await unbound({ updatedAt: new Date(now.getTime() - DAY) });
    await unbound({ status: 'sent', updatedAt: new Date(now.getTime() - DAY) });
    await expect(cron()).resolves.toBe(0);
  });

  it('one that is still within the run that dropped it: not yet', async () => {
    await dropped('payer_unresolved', new Date(now.getTime() - 2 * MINUTE + 1));
    await expect(cron()).resolves.toBe(0);
    later(1);
    await expect(cron()).resolves.toBe(1);
  });

  it('six days back and no further', async () => {
    await dropped('payer_unresolved', new Date(now.getTime() - 6 * DAY));
    await dropped('stale', new Date(now.getTime() - 6 * DAY - 1));
    await expect(cron()).resolves.toBe(1);
    expect(slack).toEqual([said('payer_unresolved')]);
  });

  it('a row that was paged in its own run is paged once, for nine days of crons', async () => {
    await unbound();
    await tick();
    expect(slack).toEqual([said('payer_unresolved')]);
    expect(await claims()).toHaveLength(1);
    for (let at = 0; at < 9 * 6; at += 1) {
      later(4 * HOUR);
      await cron();
    }
    expect(slack).toHaveLength(1);
    // Positive control: the claim did not outlive its own seven days.
    expect(await claims()).toEqual([]);
  });

  it('a pile of them goes out over the next runs, oldest first', async () => {
    const ids: string[] = [];
    for (let at = 0; at < 30; at += 1) {
      ids.unshift(await dropped('payer_unresolved', new Date(now.getTime() - DAY - at)));
    }
    await expect(cron()).resolves.toBe(25);
    expect((await claims()).map(({ identifier }) => identifier).sort()).toEqual(
      ids
        .slice(0, 25)
        .map((id) => `billing_notice_unsent:${id}`)
        .sort(),
    );
    later(5 * MINUTE);
    await expect(cron()).resolves.toBe(5);
    later(5 * MINUTE);
    await expect(cron()).resolves.toBe(0);
    expect(slack).toHaveLength(30);
  });
});
