import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ErasureBillingDeps, endBillingForFamilyErasure } from '~/lib/billing/erasure-billing';
import { GOOGLE_REVOKE_PENDING_RETENTION_MS } from '~/lib/integrations/google-disconnect';
import {
  ERASURE_BILLING_PAGE_ROUTE,
  pageErasureBillingNotEnded,
  pageFailureAlerts,
} from '~/lib/monitoring/failure-page';
import { type FakeStripe, createFakeStripe, stripeError } from '~/lib/testing/fake-stripe';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { runDeletionSweep } from './delete';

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

const summaryOf = (cancelled: number, notEnded: number) => ({
  cancelled,
  notEnded,
  erasedNotEnded: 0,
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
        async () => ({ status: 'past_wait', reason: 'no_key', subscriptionIds: [] }),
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
    expect(summary.erasureBilling).toEqual(summaryOf(0, 1));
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
    expect(summary.erasureBilling.notEnded).toBe(1);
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

  async function verifiedNumber(familyId: string): Promise<void> {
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
    });
  }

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

  it('an unbound direct checkout paid from the family’s number is ended too, and one bound to another family is not', async () => {
    const fake = createFakeStripe();
    const pages: string[] = [];
    const familyId = await dueFamily(null);
    await verifiedNumber(familyId);
    const { familyId: otherFamily } = await seedFamily(db.database, 'Other family');
    live(fake, `sub_open${serial}`, `cus_open${serial}`, null);
    live(fake, `sub_theirs${serial}`, `cus_theirs${serial}`, null);
    live(fake, `sub_stranger${serial}`, `cus_stranger${serial}`, null);
    await directCheckout(`open${serial}`, { phoneHash: PHONE_HASH });
    await directCheckout(`theirs${serial}`, { phoneHash: PHONE_HASH, boundFamilyId: otherFamily });
    await directCheckout(`stranger${serial}`, { phoneHash: 'b2'.repeat(32) });

    const summary = await runDeletionSweep(
      db.database,
      NOW,
      async () => {},
      noPager,
      (due) => endBillingForFamilyErasure(db.database, due, billingDeps(fake, pages)),
    );

    expect(fake.deletes()).toEqual([`sub_open${serial}`]);
    expect(fake.subscriptions.get(`sub_theirs${serial}`)?.status).toBe('active');
    expect(fake.subscriptions.get(`sub_stranger${serial}`)?.status).toBe('active');
    expect(await familyStands(familyId)).toBe(false);
    expect(summary.erasureBilling).toEqual(summaryOf(1, 0));
  });

  for (const off of ['STRIPE_REFUND_ENDS_SUBSCRIPTION_ENABLED', 'STRIPE_BILLING_REVOKE_ENABLED']) {
    it(`${off} off: nothing is read or cancelled and the family is erased, as on main`, async () => {
      const fake = createFakeStripe();
      const pages: string[] = [];
      const suffix = `off${serial}`;
      const familyId = await dueFamily(suffix);
      live(fake, `sub_${suffix}`, `cus_${suffix}`, familyId);

      await runDeletionSweep(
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
      );

      expect(fake.calls).toEqual([]);
      expect(await familyStands(familyId)).toBe(false);
      expect(pages).toEqual([]);
    });
  }
});
