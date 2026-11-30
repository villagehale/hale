import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ErasureBillingDeps, endBillingForFamilyErasure } from '~/lib/billing/erasure-billing';
import {
  GOOGLE_REVOKE_PENDING_RETENTION_MS,
  endGoogleForFamilyErasure,
} from '~/lib/integrations/google-disconnect';
import {
  ERASURE_BILLING_PAGE_ROUTE,
  pageErasureBillingNotEnded,
  pageFailureAlerts,
} from '~/lib/monitoring/failure-page';
import { type FakeStripe, createFakeStripe, stripeError } from '~/lib/testing/fake-stripe';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { runDeletionSweep } from './delete';

vi.mock('~/lib/integrations/google-disconnect', async (original) => {
  const real = await original<typeof import('~/lib/integrations/google-disconnect')>();
  return { ...real, endGoogleForFamilyErasure: vi.fn(real.endGoogleForFamilyErasure) };
});

/**
 * A family erased while Stripe still bills it. With both refund flags on, the sweep ends
 * every subscription Stripe still has for the family before the family row goes, and keeps
 * the family for the next sweep, paged, when Stripe will not end one.
 */

const FLAGS_ON = {
  STRIPE_SECRET_KEY: 'sk_test_fixture',
  STRIPE_BILLING_REVOKE_ENABLED: 'true',
  STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED: 'true',
};
const NOW = new Date('2026-11-20T12:00:00.000Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const DAY = 86_400;
const PAST = new Date(NOW.getTime() - 60_000);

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
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db.exec('truncate table families, users, rate_limits cascade');
});

async function dueFamily(suffix: string | null, scheduledDeletionAt = PAST): Promise<string> {
  const { familyId } = await seedFamily(db.database, 'Erased family');
  await db.database
    .update(schema.families)
    .set({
      planTier: suffix ? 'plus' : 'free',
      stripeCustomerId: suffix ? `cus_${suffix}` : null,
      stripeSubscriptionId: suffix ? `sub_${suffix}` : null,
      scheduledDeletionAt,
    })
    .where(eq(schema.families.id, familyId));
  return familyId;
}

function live(fake: FakeStripe, id: string, customer: string, familyId: string | null): void {
  fake.addSubscription({
    id,
    customer,
    familyId,
    created: NOW_S - 30 * DAY,
    periodStart: NOW_S - 30 * DAY,
    periodEnd: NOW_S + 335 * DAY,
  });
}

async function familyStands(familyId: string): Promise<boolean> {
  const rows = await db.database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return rows.length === 1;
}

function billingDeps(fake: FakeStripe, pages: string[], env = FLAGS_ON): ErasureBillingDeps {
  return {
    env,
    now: NOW,
    stripeFetch: fake.fetch,
    pageDeps: {
      post: async (text) => {
        pages.push(text);
        return 'sent';
      },
      now: new Date(NOW.getTime() + serial * 3_600_000),
    },
  };
}

const record = (pages: string[]) => async (text: string) => {
  pages.push(text);
  return 'sent' as const;
};

async function owedPages(): Promise<string[]> {
  const rows = await db.database
    .select({ identifier: schema.rateLimits.identifier })
    .from(schema.rateLimits)
    .where(eq(schema.rateLimits.route, ERASURE_BILLING_PAGE_ROUTE));
  return rows.map((row) => row.identifier);
}

async function endedRows(familyId: string) {
  return db.database
    .select({
      actor: schema.auditLog.actor,
      targetTable: schema.auditLog.targetTable,
      targetId: schema.auditLog.targetId,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.actionTaken, 'billing_subscription_ended'),
      ),
    );
}

const summaryOf = (cancelled: number, notEnded: number) => ({
  cancelled,
  notEnded,
  erasedNotEnded: 0,
  unboundLeft: 0,
  page: 'nothing_to_page',
});

const noPager = async () => ({ posted: 0, deduped: 0, failed: 0 });

describe('erasing a family Stripe still bills', () => {
  it('production wiring: the live subscription is cancelled before the family row is deleted', async () => {
    const fake = createFakeStripe();
    const suffix = `wired${serial}`;
    const familyId = await dueFamily(suffix);
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    for (const [name, value] of Object.entries(FLAGS_ON)) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', fake.fetch);
    let standingAtCancel: boolean | null = null;
    fake.duringDelete(async () => {
      standingAtCancel = await familyStands(familyId);
    });

    const summary = await runDeletionSweep(db.database, NOW, async () => {}, noPager);

    expect(fake.deletes()).toEqual([`sub_${suffix}`]);
    expect(standingAtCancel).toBe(true);
    const cancel = fake.calls.find((call) => call.method === 'DELETE');
    expect(cancel?.body).toBe('prorate=false&invoice_now=false');
    expect(fake.subscriptions.get(`sub_${suffix}`)?.status).toBe('canceled');
    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erased).toBe(1);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
  });

  it('a subscription on the same customer that names another family is left alone', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `shared${serial}`;
    const familyId = await dueFamily(suffix);
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    live(fake, `sub_other_${suffix}`, `cus_${suffix}`, '00000000-0000-4000-8000-0000000000aa');

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
    );

    expect(fake.deletes()).toEqual([`sub_${suffix}`]);
    expect(fake.subscriptions.get(`sub_other_${suffix}`)?.status).toBe('active');
    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
    expect(pages).toEqual([]);
  });

  it('a cancel Stripe refuses keeps the family for the next sweep and pages #ops', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `refused${serial}`;
    const familyId = await dueFamily(suffix);
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    fake.intercept(
      (call) => call.method === 'DELETE',
      () => stripeError(403),
      1,
    );
    const sweep = () =>
      runDeletionSweep(
        db.database,
        NOW,
        async () => {},
        noPager,
        (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
      );

    const first = await sweep();

    expect(await familyStands(familyId)).toBe(true);
    expect(fake.subscriptions.get(`sub_${suffix}`)?.status).toBe('active');
    expect(first.erased).toBe(0);
    expect(first.erasureBilling).toEqual(summaryOf(0, 1));
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain('erasure_billing_not_ended');
    expect(pages[0]).toContain('stripe_refused');

    const second = await sweep();

    expect(fake.subscriptions.get(`sub_${suffix}`)?.status).toBe('canceled');
    expect(await familyStands(familyId)).toBe(false);
    expect(second.erasureBilling).toEqual(summaryOf(1, 0));
  });

  it('past the erasure wait, a cancel Stripe still refuses no longer holds the erasure, and #ops is paged with the family', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `overdue${serial}`;
    const familyId = await dueFamily(
      suffix,
      new Date(NOW.getTime() - GOOGLE_REVOKE_PENDING_RETENTION_MS - 60_000),
    );
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    fake.intercept(
      (call) => call.method === 'DELETE',
      () => stripeError(403),
      1,
    );

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
      () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
    );

    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erased).toBe(1);
    expect(fake.subscriptions.get(`sub_${suffix}`)?.status).toBe('active');
    expect(summary.erasureBilling).toEqual({
      cancelled: 0,
      notEnded: 0,
      erasedNotEnded: 1,
      unboundLeft: 0,
      page: { posted: 1, deduped: 0, failed: 0 },
    });
    expect(pages).toEqual([
      `Hale: a family was erased while Stripe may still bill it. Cancel its subscriptions by hand. reason stripe_refused. metadata.familyId ${familyId}. on file sub_${suffix}.`,
    ]);
    // The erased family's id does not outlive the page.
    expect(await owedPages()).toEqual([]);
  });

  it('past the wait, a page Slack refused stays owed after the family is gone, and the cron posts it once', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(
      `lost${serial}`,
      new Date(NOW.getTime() - GOOGLE_REVOKE_PENDING_RETENTION_MS - 60_000),
    );

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) =>
        endBillingForFamilyErasure(db.database, id, {
          ...billingDeps(fake, pages),
          env: { ...FLAGS_ON, STRIPE_SECRET_KEY: '' },
        }),
      () => pageErasureBillingNotEnded(db.database, { now: NOW, post: async () => 'failed' }),
    );

    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erasureBilling.page).toEqual({ posted: 0, deduped: 0, failed: 1 });
    expect(await owedPages()).toEqual([`${familyId}:no_key:sub_lost${serial}`]);

    const cron = await pageFailureAlerts(db.database, { now: NOW, post: record(pages) });
    expect(cron.erasureBilling).toEqual({ posted: 1, deduped: 0, failed: 0 });
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain(familyId);

    const again = await pageFailureAlerts(db.database, { now: NOW, post: record(pages) });
    expect(again.erasureBilling).toBeUndefined();
    expect(pages).toHaveLength(1);
  });

  it('past the wait, a purge that throws leaves the family standing and owes no page', async () => {
    const familyId = await dueFamily(
      `purge${serial}`,
      new Date(NOW.getTime() - GOOGLE_REVOKE_PENDING_RETENTION_MS - 60_000),
    );
    const childId = await seedChild(db.database, familyId, 'Robin', 30, undefined, NOW);
    await db.database
      .update(schema.children)
      .set({ avatarPath: `avatars/${familyId}/${childId}` })
      .where(eq(schema.children.id, childId));

    await expect(
      runDeletionSweep(
        db.database,
        NOW,
        async () => {
          throw new Error('storage down');
        },
        noPager,
        async () => ({ status: 'past_wait', reason: 'no_key', cancelled: 0, subscriptionIds: [] }),
      ),
    ).rejects.toThrow('storage down');

    expect(await familyStands(familyId)).toBe(true);
    expect(await owedPages()).toEqual([]);
  });

  it('one cancel Stripe refuses does not leave the family’s other subscription billing', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `two${serial}`;
    const familyId = await dueFamily(suffix);
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    live(fake, `sub_${suffix}b`, `cus_${suffix}`, familyId);
    fake.intercept(
      (call) => call.method === 'DELETE' && call.path === `/v1/subscriptions/sub_${suffix}`,
      () => stripeError(403),
    );

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
    );

    expect(fake.subscriptions.get(`sub_${suffix}`)?.status).toBe('active');
    expect(fake.subscriptions.get(`sub_${suffix}b`)?.status).toBe('canceled');
    expect(await familyStands(familyId)).toBe(true);
    // Stripe was changed, so the kept family's trail and the run's count both say so.
    expect(summary.erasureBilling).toEqual(summaryOf(1, 1));
    expect(await endedRows(familyId)).toEqual([
      {
        actor: 'system',
        targetTable: 'families',
        targetId: familyId,
        after: { subscriptionId: `sub_${suffix}b`, reason: 'family_erasure' },
      },
    ]);
  });

  it('past the wait, a run that ended one subscription and was refused the other counts the one it ended', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `mixed${serial}`;
    const familyId = await dueFamily(
      suffix,
      new Date(NOW.getTime() - GOOGLE_REVOKE_PENDING_RETENTION_MS - 60_000),
    );
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    live(fake, `sub_${suffix}b`, `cus_${suffix}`, familyId);
    fake.intercept(
      (call) => call.method === 'DELETE' && call.path === `/v1/subscriptions/sub_${suffix}`,
      () => stripeError(403),
    );

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
      () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
    );

    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erasureBilling).toEqual({
      cancelled: 1,
      notEnded: 0,
      erasedNotEnded: 1,
      unboundLeft: 0,
      page: { posted: 1, deduped: 0, failed: 0 },
    });
  });

  it('a subscription ended before Google keeps the family is on that family’s trail, once', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `google${serial}`;
    const familyId = await dueFamily(suffix);
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    vi.mocked(endGoogleForFamilyErasure).mockRejectedValueOnce(new Error('google down'));
    const sweep = () =>
      runDeletionSweep(
        db.database,
        NOW,
        async () => {},
        noPager,
        (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
      );

    const summary = await sweep();

    expect(await familyStands(familyId)).toBe(true);
    expect(summary.googleEndFailed).toBe(1);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
    expect(await endedRows(familyId)).toEqual([
      {
        actor: 'system',
        targetTable: 'families',
        targetId: familyId,
        after: { subscriptionId: `sub_${suffix}`, reason: 'family_erasure' },
      },
    ]);

    vi.mocked(endGoogleForFamilyErasure).mockRejectedValueOnce(new Error('google down'));
    const again = await sweep();

    expect(again.erasureBilling).toEqual(summaryOf(0, 0));
    expect(fake.deletes()).toEqual([`sub_${suffix}`]);
    expect(await endedRows(familyId)).toHaveLength(1);
  });

  it('each ended subscription is recorded before the next one is cancelled', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `order${serial}`;
    const familyId = await dueFamily(suffix);
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    live(fake, `sub_${suffix}b`, `cus_${suffix}`, familyId);
    const recordedAtCancel: number[] = [];
    fake.duringDelete(async () => {
      recordedAtCancel.push((await endedRows(familyId)).length);
    });

    const outcome = await endBillingForFamilyErasure(
      db.database,
      familyId,
      billingDeps(fake, pages),
    );

    expect(outcome).toEqual({ status: 'ended', cancelled: 2 });
    expect(recordedAtCancel).toEqual([0, 1]);
    expect(await endedRows(familyId)).toHaveLength(2);
  });

  it('a family whose row holds no Stripe id is still found by its metadata and cancelled', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);
    live(fake, `sub_meta${serial}`, `cus_meta${serial}`, familyId);

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
    );

    expect(fake.deletes()).toEqual([`sub_meta${serial}`]);
    expect(fake.subscriptions.get(`sub_meta${serial}`)?.status).toBe('canceled');
    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
    expect(pages).toEqual([]);
  });

  it('a refund-ready subscription search has not indexed yet is cancelled before erasure', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);
    const subscriptionId = `sub_ready${serial}`;
    live(fake, subscriptionId, `cus_ready${serial}`, familyId);
    fake.unindexed.add(subscriptionId);
    await db.database.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'billing_refund_ready',
      targetTable: 'families',
      targetId: familyId,
      after: { stripeEventId: `evt_ready${serial}`, subscriptionId, refund: 'ready' },
    });

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
    );

    expect(fake.deletes()).toEqual([subscriptionId]);
    expect(fake.subscriptions.get(subscriptionId)?.status).toBe('canceled');
    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
    expect(pages).toEqual([]);
  });

  it('a subscription list Stripe cut short keeps the family for the next sweep and pages #ops', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `cut${serial}`;
    const familyId = await dueFamily(suffix);
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    fake.intercept(
      (call) => call.path === '/v1/subscriptions/search',
      () => Response.json({ object: 'search_result', has_more: true, data: [] }),
      1,
    );

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
    );

    expect(fake.deletes()).toEqual([`sub_${suffix}`]);
    expect(await familyStands(familyId)).toBe(true);
    expect(summary.erased).toBe(0);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 1));
    expect(pages).toHaveLength(1);
    expect(pages[0]).toContain('erasure_billing_not_ended');
    expect(pages[0]).toContain('truncated');
  });

  it('positive control: a family Stripe has no subscription for is erased after one search', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (id) => endBillingForFamilyErasure(db.database, id, billingDeps(fake, pages)),
    );

    expect(await familyStands(familyId)).toBe(false);
    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /v1/subscriptions/search',
    ]);
    expect(summary.erasureBilling).toEqual(summaryOf(0, 0));
    expect(pages).toEqual([]);
  });

  const PHONE_HASH = 'a1'.repeat(32);

  async function directCheckout(
    id: string,
    over: { boundFamilyId?: string; phoneHash?: string; customerId?: string },
  ): Promise<void> {
    await db.database.insert(schema.pricingCheckoutPayments).values({
      stripeSessionId: `cs_test_${id}`,
      tier: 'plus',
      stripeCustomerId: over.customerId ?? `cus_${id}`,
      stripeSubscriptionId: `sub_${id}`,
      phoneE164Hash: over.phoneHash ?? null,
      ...(over.boundFamilyId ? { boundFamilyId: over.boundFamilyId, boundAt: PAST } : {}),
    });
  }

  async function checkouts(): Promise<string[]> {
    const rows = await db.database
      .select({ id: schema.pricingCheckoutPayments.stripeSessionId })
      .from(schema.pricingCheckoutPayments);
    return rows.map((row) => row.id).sort();
  }

  async function channel(
    familyId: string,
    over: { verifiedAt?: Date | null; revokedAt?: Date } = {},
  ): Promise<void> {
    const [member] = await db.database
      .select({ userId: schema.familyMembers.userId })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.familyId, familyId));
    if (!member) throw new Error('fixture');
    await db.database.insert(schema.parentChannels).values({
      familyId,
      userId: member.userId,
      phoneE164Encrypted: 'fixture',
      phoneE164Hash: PHONE_HASH,
      verifiedAt: PAST,
      ...over,
    });
  }

  const unboundPage = (id: string) =>
    `Hale: a /pricing purchase nobody has claimed was removed from our records, because the phone number typed at checkout matches a family being erased. Nothing was cancelled and it may still bill. Find out in Stripe who paid before you cancel anything. on file ${id}.`;

  it('a direct checkout bound to the family is ended before its row and the family go, though neither names it in Stripe', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);
    const id = `bound${serial}`;
    // The bind's two best-effort writes both failed: no stored id, no metadata.
    live(fake, `sub_${id}`, `cus_${id}`, null);
    await directCheckout(id, { boundFamilyId: familyId });
    let atCancel: { family: boolean; checkouts: string[] } | null = null;
    fake.duringDelete(async () => {
      atCancel = { family: await familyStands(familyId), checkouts: await checkouts() };
    });

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (due) => endBillingForFamilyErasure(db.database, due, billingDeps(fake, pages)),
    );

    expect(atCancel).toEqual({ family: true, checkouts: [`cs_test_${id}`] });
    expect(fake.deletes()).toEqual([`sub_${id}`]);
    expect(await familyStands(familyId)).toBe(false);
    expect(await checkouts()).toEqual([]);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
  });

  // The number on an unbound checkout is only what somebody typed at Stripe, so it names
  // nobody: it may not end money, whatever the erased family's channel row looks like.
  for (const [name, over] of [
    ['the family’s verified number', {}],
    ['a departed co-parent’s revoked row', { revokedAt: PAST }],
    ['a number nobody verified', { verifiedAt: null }],
  ] as const) {
    it(`an unbound direct checkout that matches ${name} is left alone, and #ops is told which`, async () => {
      const fake = createFakeStripe();
      const pages: string[] = [];
      const suffix = `own${serial}`;
      const familyId = await dueFamily(suffix);
      await channel(familyId, over);
      live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
      live(fake, `sub_open${serial}`, `cus_open${serial}`, null);
      live(fake, `sub_stranger${serial}`, `cus_stranger${serial}`, null);
      await directCheckout(`open${serial}`, { phoneHash: PHONE_HASH });
      await directCheckout(`stranger${serial}`, { phoneHash: 'b2'.repeat(32) });

      const summary = await runDeletionSweep(
        db.database,
        NOW,
        async () => {},
        noPager,
        (due) => endBillingForFamilyErasure(db.database, due, billingDeps(fake, pages)),
        () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
      );

      // The positive control: the family's own subscription is the one that ends.
      expect(fake.deletes()).toEqual([`sub_${suffix}`]);
      expect(fake.subscriptions.get(`sub_open${serial}`)?.status).toBe('active');
      expect(await familyStands(familyId)).toBe(false);
      expect(await checkouts()).toEqual([`cs_test_stranger${serial}`]);
      expect(summary.erasureBilling).toEqual({
        cancelled: 1,
        notEnded: 0,
        erasedNotEnded: 0,
        unboundLeft: 1,
        page: { posted: 1, deduped: 0, failed: 0 },
      });
      expect(pages).toEqual([unboundPage(`sub_open${serial}`)]);
      expect(await owedPages()).toEqual([]);
    });
  }

  it('an unbound direct checkout whose payer corrected the number is left alone', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);
    await channel(familyId);
    live(fake, `sub_fixed${serial}`, `cus_fixed${serial}`, null);
    await directCheckout(`fixed${serial}`, { phoneHash: PHONE_HASH });
    await db.database.insert(schema.pricingCheckoutCodes).values({
      stripeSessionId: `cs_test_fixed${serial}`,
      phoneE164Encrypted: 'fixture',
      phoneE164Hash: 'c3'.repeat(32),
      codeHash: 'fixture',
      expiresAt: new Date(NOW.getTime() + 600_000),
    });

    await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (due) => endBillingForFamilyErasure(db.database, due, billingDeps(fake, pages)),
      () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
    );

    expect(fake.deletes()).toEqual([]);
    expect(fake.subscriptions.get(`sub_fixed${serial}`)?.status).toBe('active');
    expect(await familyStands(familyId)).toBe(false);
    expect(pages).toEqual([unboundPage(`sub_fixed${serial}`)]);
  });

  it('a direct checkout another family binds while Stripe is being read is left alone, and not called unclaimed', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `race${serial}`;
    const familyId = await dueFamily(suffix);
    await channel(familyId);
    const { familyId: otherFamily } = await seedFamily(db.database, 'Other family');
    live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
    live(fake, `sub_open${serial}`, `cus_open${serial}`, null);
    await directCheckout(`open${serial}`, { phoneHash: PHONE_HASH });
    fake.duringDelete(async () => {
      await db.database
        .update(schema.pricingCheckoutPayments)
        .set({ boundFamilyId: otherFamily, boundAt: NOW })
        .where(eq(schema.pricingCheckoutPayments.stripeSessionId, `cs_test_open${serial}`));
    });

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (due) => endBillingForFamilyErasure(db.database, due, billingDeps(fake, pages)),
      () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
    );

    expect(fake.deletes()).toEqual([`sub_${suffix}`]);
    expect(fake.subscriptions.get(`sub_open${serial}`)?.status).toBe('active');
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
    expect(pages).toEqual([]);
  });

  it('an unbound direct checkout whose subscription already ended pages nobody', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);
    await channel(familyId);
    await directCheckout(`gone${serial}`, { phoneHash: PHONE_HASH });
    await db.database.update(schema.pricingCheckoutPayments).set({ endedAt: PAST });

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (due) => endBillingForFamilyErasure(db.database, due, billingDeps(fake, pages)),
      () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
    );

    expect(await checkouts()).toEqual([]);
    expect(summary.erasureBilling).toEqual(summaryOf(0, 0));
    expect(pages).toEqual([]);
  });

  it('a purge that throws after the checkout row went still owes the page that names it', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);
    await channel(familyId);
    live(fake, `sub_kept${serial}`, `cus_kept${serial}`, null);
    await directCheckout(`kept${serial}`, { phoneHash: PHONE_HASH });
    const childId = await seedChild(db.database, familyId, 'Robin', 30, undefined, NOW);
    await db.database
      .update(schema.children)
      .set({ avatarPath: `avatars/${familyId}/${childId}` })
      .where(eq(schema.children.id, childId));

    await expect(
      runDeletionSweep(
        db.database,
        NOW,
        async () => {
          throw new Error('storage down');
        },
        noPager,
        (due) => endBillingForFamilyErasure(db.database, due, billingDeps(fake, pages)),
      ),
    ).rejects.toThrow('storage down');

    expect(await familyStands(familyId)).toBe(true);
    expect(await checkouts()).toEqual([]);
    const cron = await pageFailureAlerts(db.database, { now: NOW, post: record(pages) });
    expect(cron.erasureBilling).toEqual({ posted: 1, deduped: 0, failed: 0 });
    expect(pages).toEqual([unboundPage(`sub_kept${serial}`)]);
  });

  it('an unbound checkout is never among the subscriptions the past-wait page says to cancel', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const suffix = `late${serial}`;
    const familyId = await dueFamily(
      suffix,
      new Date(NOW.getTime() - GOOGLE_REVOKE_PENDING_RETENTION_MS - 60_000),
    );
    await channel(familyId);
    await directCheckout(`open${serial}`, { phoneHash: PHONE_HASH });

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (due) =>
        endBillingForFamilyErasure(db.database, due, {
          ...billingDeps(fake, pages),
          env: { ...FLAGS_ON, STRIPE_SECRET_KEY: '' },
        }),
      () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
    );

    expect(summary.erasureBilling.page).toEqual({ posted: 2, deduped: 0, failed: 0 });
    expect([...pages].sort()).toEqual([
      unboundPage(`sub_open${serial}`),
      `Hale: a family was erased while Stripe may still bill it. Cancel its subscriptions by hand. reason no_key. metadata.familyId ${familyId}. on file sub_${suffix}.`,
    ]);
  });

  for (const off of ['STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED', 'STRIPE_BILLING_REVOKE_ENABLED']) {
    it(`${off} off: nothing is read or cancelled and the family is erased, as on main`, async () => {
      const fake = createFakeStripe();
      const pages: string[] = [];
      const suffix = `off${serial}`;
      const familyId = await dueFamily(suffix);
      live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);
      await channel(familyId);
      await directCheckout(`open${serial}`, { phoneHash: PHONE_HASH });

      const summary = await runDeletionSweep(
        db.database,
        NOW,
        async () => {},
        noPager,
        (id) =>
          endBillingForFamilyErasure(
            db.database,
            id,
            billingDeps(fake, pages, { ...FLAGS_ON, [off]: 'false' }),
          ),
        () => pageErasureBillingNotEnded(db.database, { now: NOW, post: record(pages) }),
      );

      expect(fake.calls).toEqual([]);
      expect(await familyStands(familyId)).toBe(false);
      expect(await checkouts()).toEqual([]);
      expect(summary.erasureBilling).toEqual(summaryOf(0, 0));
      expect(pages).toEqual([]);
      expect(await owedPages()).toEqual([]);
    });
  }
});
