import { type BillingNoticeEventFacts, schema } from '@hale/db';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordPricingDirectCheckout } from '~/lib/billing/pricing-checkout';
import { dispatchLoopMessage } from '~/lib/channel/dispatch';
import { loadClaimShadowContext } from '~/lib/channel/reconcile/candidate-rows';
import {
  bindDispatchClaimEnforce,
  createClaimEnforcer,
} from '~/lib/channel/reconcile/claim-enforce';
import type { Channel, ChannelSendOutcome } from '~/lib/channel/types';
import { buildDispatchPorts } from '~/lib/channel/wiring';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { loopTemplateRenderer } from '~/lib/loop/templates/registry';
import type { OpsPage } from '~/lib/monitoring/failure-page';
import { assembleFamilyExport } from '~/lib/rights/export';
import { scriptedClaimReader } from '~/lib/testing/claim-reader';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { BUYER_PROOF_HASH, sendAsBuyer, verifyAsBuyer } from '~/lib/testing/checkout-buyer';
import type { BillingNoticeCompose, BillingNoticeFacts } from './compose';
import { recordBillingNoticeIntent } from './record';
import { stripAgedBillingNotices } from './retention';
import {
  type BillingNoticeRunDeps,
  type NoticeSendGuard,
  guardedChannels,
  runBillingNoticeTick,
} from './run';

/**
 * VIL-729 · who hears about a plan change, through the real drain and dispatch. The payer is
 * the adult bound to that subscription and nobody else. The other parent hears only that the
 * plan they have went down. Stood in: the two model calls, Stripe's reads, Linq's answers.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const ARMED = {
  BILLING_THREAD_NOTICES_ENABLED: 'true',
  BILLING_THREAD_NOTICES_SINCE: '2026-11-01T00:00:00Z',
};
const ON = { ...ARMED, PLAN_CHANGE_PAYER_ENABLED: 'true' };
/** 13:00 in Toronto. */
const AFTERNOON = new Date('2026-11-23T18:00:00Z');
const AREA_CODES = [416, 647, 437, 905, 289, 365, 343, 613];
const A_PAID_AT = new Date('2026-11-20T17:00:00Z');
const B_PAID_AT = new Date('2026-11-21T17:00:00Z');
const later = (from: Date, n: number) => new Date(from.getTime() + n * 60_000);

type Tier = 'free' | 'plus' | 'family';

let db: TestDb;
let familyId: string;
let payer: string;
let other: string;
let seq = 0;
let clock: { now: Date };
let env: Record<string, string | undefined>;
let pages: OpsPage[];
let linq: { to: string; text: string; key: string | undefined }[];
let linqAnswers: ChannelSendOutcome[];
let composed: BillingNoticeFacts[];
let claims: unknown[];
let stripeSub: Record<string, string>;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

async function seedPhone(userId: string) {
  seq += 1;
  const area = AREA_CODES[Math.floor(seq / 100)];
  const phone = `+1${area}55501${String(seq % 100).padStart(2, '0')}`;
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date('2026-10-01T12:00:00Z'),
  });
  await db.database.insert(schema.channelMessages).values({
    familyId,
    parentUserId: userId,
    channel: 'imessage',
    direction: 'in',
    category: 'reply',
    status: 'delivered',
    providerChatId: `chat-${phone}`,
    sentAt: new Date('2026-11-02T15:00:00Z'),
    createdAt: new Date('2026-11-02T15:00:00Z'),
  });
  return phone;
}

async function seedAdult(role: 'co_parent' | 'extended' = 'co_parent') {
  seq += 1;
  const [user] = await db.database
    .insert(schema.users)
    .values({ email: `adult-${seq}@example.test`, timezone: 'America/Toronto' })
    .returning({ id: schema.users.id });
  const id = user?.id as string;
  await db.database.insert(schema.familyMembers).values({ familyId, userId: id, role });
  await seedPhone(id);
  return id;
}

async function checkoutStarted(actor: string, at: Date) {
  await db.database.insert(schema.auditLog).values({
    familyId,
    actor,
    actionTaken: 'billing_checkout_started',
    targetTable: 'families',
    targetId: familyId,
    after: { tier: 'plus', period: 'annual' },
    occurredAt: later(at, 0.02),
  });
}

/** A signed-in purchase whose receipt the drain already sent: the subscription's binding. */
async function paid(actor: string, subscriptionId: string, at: Date) {
  await checkoutStarted(actor, at);
  await db.database.insert(schema.billingNotices).values({
    familyId,
    lane: 'payment',
    status: 'sent',
    parentUserId: actor,
    facts: {
      eventIds: [`evt_${subscriptionId}`],
      sessionCreatedAt: at.toISOString(),
      sessionTier: 'plus',
      subscriptionId,
    },
    lastEventAt: at,
    nextTryAt: at,
  });
}

const setTier = (planTier: Tier) =>
  db.database.update(schema.families).set({ planTier }).where(eq(schema.families.id, familyId));

async function planRow(eventId: string, before: Tier, after: Tier, at = later(clock.now, -2)) {
  await setTier(after);
  await db.database.insert(schema.auditLog).values({
    familyId,
    actor: 'system',
    actionTaken: 'family_plan_updated',
    targetTable: 'families',
    targetId: familyId,
    before: { planTier: before },
    after: { planTier: after, source: 'stripe', stripeEventId: eventId },
    occurredAt: at,
  });
}

beforeEach(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LOOP_SEND_ENABLED', 'true');
  vi.stubEnv('PROACTIVE_CADENCE', 'off');
  vi.stubEnv('STRIPE_SECRET_KEY', '');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  clock = { now: AFTERNOON };
  env = ON;
  pages = [];
  linq = [];
  linqAnswers = [];
  composed = [];
  claims = [];
  stripeSub = {};
  await db.database.delete(schema.billingNotices);
  await db.database.delete(schema.stripeBillingEvents);
  ({ familyId, parentUserId: payer } = await seedFamily(db.database));
  await db.database
    .update(schema.users)
    .set({ timezone: 'America/Toronto' })
    .where(eq(schema.users.id, payer));
  await db.database
    .update(schema.families)
    .set({ planTier: 'plus', stripeCustomerId: `cus_${familyId}` })
    .where(eq(schema.families.id, familyId));
  await seedPhone(payer);
  other = await seedAdult();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const REFUND = {
  chargeId: 'ch_1',
  refundedMinor: 15900,
  chargeMinor: 15900,
  currency: 'cad',
  full: true,
};

async function owed(facts: BillingNoticeEventFacts, over: { createdAt?: Date } = {}) {
  const [row] = await db.database
    .insert(schema.billingNotices)
    .values({
      familyId,
      lane: 'plan_change',
      facts,
      lastEventAt: later(clock.now, -5),
      nextTryAt: clock.now,
      createdAt: over.createdAt ?? later(clock.now, -5),
    })
    .returning();
  return row as typeof schema.billingNotices.$inferSelect;
}

/** The subscription's deletion, as apply and the webhook recorder leave it. */
async function ended(subscriptionId = 'sub_1', from: Tier = 'plus', to: Tier = 'free') {
  const eventId = `evt_del_${subscriptionId}`;
  await planRow(eventId, from, to);
  return owed({ eventIds: [eventId], ended: { subscriptionId, why: 'payment_failed' } });
}

const refunded = (subscriptionId: string | null | undefined = 'sub_1', chargeId = 'ch_1') =>
  owed({
    eventIds: [`evt_refund_${chargeId}`],
    refunds: [{ ...REFUND, chargeId, subscriptionId }],
  });

function sentText(facts: BillingNoticeFacts): string {
  const named = facts.plan === 'Free' ? 'the free plan' : facts.plan;
  const money = facts.refunds.length > 0 ? ` ${facts.refunds[0]?.amount} went back to you.` : '';
  return `You're on ${named} now.${money}`;
}

type Answer = BillingNoticeCompose | (() => Promise<BillingNoticeCompose | undefined>);

interface Hooks {
  answers?: (Answer | undefined)[];
  atDispatch?: () => Promise<void>;
  duringClaimRead?: () => Promise<void>;
  afterSend?: () => Promise<void>;
  findDirectChat?: BillingNoticeRunDeps['findDirectChat'];
  env?: Record<string, string | undefined>;
}

function tick(hooks: Hooks = {}) {
  const { answers, atDispatch, duringClaimRead, afterSend } = hooks;
  const sms: Channel = {
    kind: 'sms',
    async send({ userId, rendered, sendKey }) {
      linq.push({ to: userId, text: rendered.text, key: sendKey });
      return (
        linqAnswers.shift() ?? {
          status: 'sent',
          providerMessageId: `linq-${linq.length}-${Math.random()}`,
          providerChatId: `chat-to-${userId}`,
          transport: 'imessage',
        }
      );
    },
  };
  const portsFor = (guard: NoticeSendGuard) => ({
    ...buildDispatchPorts(db.database, {
      channels: guardedChannels({ sms }, guard),
      renderer: loopTemplateRenderer,
      now: () => clock.now,
    }),
    claimEnforce: bindDispatchClaimEnforce(
      db.database,
      createClaimEnforcer({
        enforces: () => true,
        reader: {
          async read(input) {
            await duringClaimRead?.();
            return scriptedClaimReader(() => []).read(input);
          },
        },
        loadContext: loadClaimShadowContext,
      }),
    ),
  });
  return runBillingNoticeTick(db.database, {
    env: hooks.env ?? env,
    now: () => clock.now,
    runStartedAt: clock.now.getTime(),
    pager: {
      async page(page) {
        pages.push(page);
        return 'paged';
      },
    },
    subscriptions: {
      read: async () => ({
        status: 'active',
        createdAt: A_PAID_AT,
        currentPeriodEnd: new Date('2027-11-21T17:00:00Z'),
        cancelAtPeriodEnd: false,
      }),
    },
    charges: {
      lookupCharge: async (chargeId) => ({
        customerId: `cus_${familyId}`,
        subscriptionId: stripeSub[chargeId] ?? null,
        subscriptionStatus: 'active',
        familyId: null,
      }),
    },
    findDirectChat: hooks.findDirectChat ?? (async (phone) => `chat-${phone}`),
    compose: async ({ facts, claimFacts }) => {
      composed.push(facts);
      claims.push(claimFacts);
      const next = answers?.shift();
      const given = typeof next === 'function' ? await next() : next;
      return given ?? { status: 'written', text: sentText(facts) };
    },
    dispatch: async (message, guard) => {
      await atDispatch?.();
      const result = await dispatchLoopMessage(message, portsFor(guard));
      await afterSend?.();
      return result;
    },
  });
}

/** Every due tick until nothing is owed, a minute apart. */
async function drain(hooks: Hooks = {}, ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await tick(hooks);
    clock.now = later(clock.now, 1);
  }
}

const rowsIn = (lane: 'payment' | 'plan_change' | 'other_parent') =>
  db.database
    .select()
    .from(schema.billingNotices)
    .where(and(eq(schema.billingNotices.familyId, familyId), eq(schema.billingNotices.lane, lane)))
    .orderBy(asc(schema.billingNotices.createdAt));

const noticeRow = async (id: string) => {
  const [row] = await db.database
    .select()
    .from(schema.billingNotices)
    .where(eq(schema.billingNotices.id, id));
  return row as typeof schema.billingNotices.$inferSelect;
};

const audits = (verb: string) =>
  db.database
    .select({
      audience: schema.auditLog.audience,
      targetId: schema.auditLog.targetId,
      after: schema.auditLog.after,
    })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, verb)));

const unseat = (userId: string) => async () => {
  await db.database
    .delete(schema.familyMembers)
    .where(
      and(eq(schema.familyMembers.familyId, familyId), eq(schema.familyMembers.userId, userId)),
    );
};
const demote = (userId: string) => async () => {
  await db.database
    .update(schema.familyMembers)
    .set({ role: 'extended' })
    .where(
      and(eq(schema.familyMembers.familyId, familyId), eq(schema.familyMembers.userId, userId)),
    );
};
const scheduleErasure = async () => {
  await db.database
    .update(schema.families)
    .set({ scheduledDeletionAt: later(AFTERNOON, 60) })
    .where(eq(schema.families.id, familyId));
};

const refused502: ChannelSendOutcome = {
  status: 'error',
  code: 'http_502',
  message: 'bad gateway',
  transient: true,
};

describe('two adults, the subscription bound to one', () => {
  beforeEach(async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
  });

  it.each([
    ['Plus ends', 'plus', 'free', 'Plus', 'Free'],
    ['Max ends', 'family', 'free', 'Max', 'Free'],
    ['Max drops to Plus', 'family', 'plus', 'Max', 'Plus'],
  ] as const)(
    '%s: one text each, and the other parent’s facts are the plan alone',
    async (_l, from, to, was, now) => {
      const notice = await ended('sub_1', from, to);
      await drain();

      expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
      expect(composed).toHaveLength(2);
      expect(composed[0]).toMatchObject({ plan: now, ended: { why: 'payment_failed' } });
      expect(composed[1]).toEqual({
        happened: 'plan_change',
        language: 'en',
        plan: now,
        previousPlan: was,
        ended: { why: null },
        refunds: [],
        paidThrough: null,
      });
      expect(claims[1]).toEqual({
        language: 'en',
        plan: now,
        previousPlan: was,
        ended: true,
        refunds: [],
        paidThrough: null,
      });

      const [theirs, ...more] = await rowsIn('other_parent');
      expect(more).toEqual([]);
      expect(theirs).toMatchObject({
        status: 'sent',
        parentUserId: other,
        facts: { eventIds: [], lostPlan: was },
      });
      expect(linq.map((sent) => sent.key)).toEqual([
        `billing_notice:${notice.id}`,
        `billing_notice:${theirs?.id}`,
      ]);
      expect(await audits('billing_notice_sent')).toEqual(
        expect.arrayContaining([
          {
            audience: payer,
            targetId: notice.id,
            after: { lane: 'plan_change', attempts: 0 },
          },
          {
            audience: other,
            targetId: theirs?.id,
            after: { lane: 'other_parent', attempts: 0 },
          },
        ]),
      );
      expect(await audits('billing_notice_sent')).toHaveLength(2);
      expect(pages).toEqual([]);
    },
  );

  it('a refund that keeps the plan: the payer alone', async () => {
    await refunded();
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(linq[0]?.text).toContain('$159.00');
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('a subscription that ended while the plan stayed: the payer alone', async () => {
    await ended('sub_1', 'plus', 'plus');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('a payment receipt: the payer alone', async () => {
    await planRow('evt_buy', 'free', 'plus', later(AFTERNOON, -4));
    await checkoutStarted(payer, later(AFTERNOON, -5));
    await db.database.insert(schema.billingNotices).values({
      familyId,
      lane: 'payment',
      facts: {
        eventIds: ['evt_buy'],
        sessionCreatedAt: later(AFTERNOON, -5).toISOString(),
        sessionTier: 'plus',
        subscriptionId: 'sub_2',
      },
      lastEventAt: later(AFTERNOON, -5),
      nextTryAt: AFTERNOON,
    });
    await drain({});
    expect((await rowsIn('payment')).map((row) => row.status)).toContain('sent');
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('a receipt that could not be sent owes the other parent nothing, whatever the plan did', async () => {
    await planRow('evt_buy', 'family', 'plus');
    await db.database.insert(schema.billingNotices).values({
      familyId,
      lane: 'payment',
      facts: {
        eventIds: ['evt_buy'],
        sessionCreatedAt: A_PAID_AT.toISOString(),
        sessionTier: 'plus',
        subscriptionId: 'sub_1',
      },
      lastEventAt: later(AFTERNOON, -5),
      nextTryAt: AFTERNOON,
    });
    await drain({ findDirectChat: async () => null });
    expect((await rowsIn('payment')).map((row) => row.dropReason)).toContain('no_thread');
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('a duplicate payment put under review before the other parent is told: not told, paged', async () => {
    await ended();
    await tick();
    await db.database.insert(schema.billingNotices).values({
      familyId,
      lane: 'payment',
      status: 'dropped',
      dropReason: 'duplicate_payment',
      facts: { eventIds: ['evt_dup'] },
      lastEventAt: clock.now,
      nextTryAt: clock.now,
      updatedAt: clock.now,
    });
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(pages.map((page) => page.facts)).toEqual([
      { lane: 'other_parent', reason: 'duplicate_under_review' },
    ]);
  });

  it('a full refund that took the plan to Free: no money in the other parent’s facts or row', async () => {
    await planRow('evt_refund_ch_1', 'family', 'free');
    await refunded();
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
    expect(linq[0]?.text).toContain('$159.00');
    expect(composed[1]).toMatchObject({ refunds: [], ended: { why: null }, previousPlan: 'Max' });
    expect(linq[1]?.text).toBe("You're on the free plan now.");
    expect((await rowsIn('other_parent'))[0]?.facts).toEqual({ eventIds: [], lostPlan: 'Max' });
  });

  it('the other parent’s draft naming the refund is refused and never leaves', async () => {
    await planRow('evt_refund_ch_1', 'plus', 'free');
    await refunded();
    await tick();
    await tick({
      answers: [{ status: 'written', text: "You're on the free plan now. $159.00 went back." }],
    });
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await audits('billing_notice_send_failed')).toMatchObject([
      { audience: other, after: { lane: 'other_parent', reason: 'claim_gate', attempts: 1 } },
    ]);
  });

  it('each adult’s access copy has their own notice, and the other’s has no amount', async () => {
    await planRow('evt_refund_ch_1', 'plus', 'free');
    await refunded();
    await drain();
    const copyOf = async (actorUserId: string) =>
      (
        await assembleFamilyExport(db.database, familyId, { actorUserId, now: clock.now })
      ).requesterOnly.billingNotices.filter((entry) => entry.lane !== 'payment');
    expect(await copyOf(payer)).toMatchObject([
      { lane: 'plan_change', status: 'sent', refunds: [{ refundedMinor: 15900 }] },
    ]);
    expect(await copyOf(other)).toMatchObject([
      { lane: 'other_parent', status: 'sent', refunds: [] },
    ]);
  });

  it('a third parent’s seat, which no door allows: neither is guessed at, and it is on record', async () => {
    await seedAdult();
    const notice = await ended();
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await rowsIn('other_parent')).toEqual([]);
    expect(await audits('billing_notice_dropped')).toEqual([
      {
        audience: payer,
        targetId: notice.id,
        after: { lane: 'other_parent', reason: 'other_parent_unresolved', attempts: 0 },
      },
    ]);
  });

  it('months later, when the receipt holds only its subscription, the payer is still found', async () => {
    await db.database
      .update(schema.billingNotices)
      .set({ facts: { eventIds: [], subscriptionId: 'sub_1' } })
      .where(eq(schema.billingNotices.lane, 'payment'));
    await ended();
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
  });

  it('the payer’s row drops as no_thread after another adult’s refund merged in: nobody else is told', async () => {
    await paid(other, 'sub_2', B_PAID_AT);
    const notice = await ended();
    let merged = false;
    await drain({
      findDirectChat: async () => {
        if (!merged) {
          merged = true;
          await db.database
            .update(schema.billingNotices)
            .set({
              facts: {
                ...notice.facts,
                refunds: [{ ...REFUND, chargeId: 'ch_2', subscriptionId: 'sub_2' }],
              },
            })
            .where(eq(schema.billingNotices.id, notice.id));
        }
        return null;
      },
    });
    expect(linq).toEqual([]);
    expect(await noticeRow(notice.id)).toMatchObject({
      dropReason: 'no_thread',
      parentUserId: null,
    });
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('only a parent’s seat counts: a caregiver is told nothing', async () => {
    await demote(other)();
    await ended();
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('seven days on, the other parent’s row keeps no plan', async () => {
    await ended();
    await drain();
    await stripAgedBillingNotices(db.database, later(AFTERNOON, 8 * 24 * 60), 100);
    expect((await rowsIn('other_parent'))[0]?.facts).toEqual({ eventIds: [] });
  });

  it('the payer cannot be reached: the other parent is still told their plan ended', async () => {
    const notice = await ended();
    await drain({
      findDirectChat: async (phone) =>
        phoneBlindIndex(phone) === (await phoneHashOf(payer)) ? null : `chat-${phone}`,
    });
    expect((await noticeRow(notice.id)).dropReason).toBe('no_thread');
    expect(linq.map((sent) => sent.to)).toEqual([other]);
  });

  it('the other parent has no thread: theirs ends as no_thread, the payer’s is sent', async () => {
    await ended();
    const otherHash = await phoneHashOf(other);
    await drain({
      findDirectChat: async (phone) =>
        phoneBlindIndex(phone) === otherHash ? null : `chat-${phone}`,
    });
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await rowsIn('other_parent')).toMatchObject([
      { status: 'dropped', dropReason: 'no_thread' },
    ]);
    expect(pages).toEqual([]);
  });

  it('the plan is back before the other parent is told: no model call, no text', async () => {
    await ended();
    await tick();
    await setTier('plus');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(composed).toHaveLength(1);
    expect(await rowsIn('other_parent')).toMatchObject([
      { status: 'dropped', dropReason: 'plan_kept' },
    ]);
    expect(pages).toEqual([]);
  });

  it('the plan comes back while the other parent’s text is written: the draft never leaves', async () => {
    await ended();
    await tick();
    await tick({
      duringClaimRead: async () => {
        await setTier('plus');
      },
    });
    clock.now = later(clock.now, 5);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect((await rowsIn('other_parent'))[0]?.dropReason).toBe('plan_kept');
  });

  it('Max to Plus and then Free before the other parent is told: one text, from Max', async () => {
    await paid(payer, 'sub_2', B_PAID_AT);
    await ended('sub_1', 'family', 'plus');
    await tick();
    await db.database
      .update(schema.billingNotices)
      .set({ nextTryAt: later(clock.now, 30) })
      .where(eq(schema.billingNotices.lane, 'other_parent'));
    await ended('sub_2', 'plus', 'free');
    await tick();
    clock.now = later(clock.now, 31);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, payer, other]);
    expect(composed[2]).toMatchObject({ previousPlan: 'Max', plan: 'Free' });
    expect(await rowsIn('other_parent')).toHaveLength(1);
  });

  it('the other parent’s text fails while a second loss is owed to them: the two rows become one text', async () => {
    await paid(payer, 'sub_2', B_PAID_AT);
    await ended('sub_1', 'family', 'plus');
    await tick();
    await tick({
      answers: [
        async () => {
          await ended('sub_2', 'plus', 'free');
          await tick();
          return { status: 'failed', reason: 'unwritten' };
        },
      ],
    });
    clock.now = later(clock.now, 10);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, payer, other]);
    expect(composed.at(-1)).toMatchObject({ previousPlan: 'Max', plan: 'Free' });
  });

  it('a stale owed row for a parent who was replaced does not stop the new parent’s', async () => {
    await db.database.insert(schema.billingNotices).values({
      familyId,
      lane: 'other_parent',
      parentUserId: other,
      facts: { eventIds: [], lostPlan: 'Max' },
      lastEventAt: later(AFTERNOON, -60),
      nextTryAt: later(AFTERNOON, 600),
    });
    await unseat(other)();
    const replacement = await seedAdult();
    await ended();
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, replacement]);
    expect(
      (await rowsIn('other_parent')).map((row) => [row.parentUserId, row.status, row.dropReason]),
    ).toEqual(
      expect.arrayContaining([
        [other, 'dropped', 'replaced'],
        [replacement, 'sent', null],
      ]),
    );
  });

  it('two payers, one loss each, and the first one’s text to the other fails: each is told their own', async () => {
    await paid(other, 'sub_2', B_PAID_AT);
    await ended('sub_1', 'family', 'plus');
    await tick();
    const [theirs] = await rowsIn('other_parent');
    expect(theirs).toMatchObject({ parentUserId: other, status: 'open' });
    await tick({
      answers: [
        async () => {
          await ended('sub_2', 'plus', 'free');
          await tick();
          return { status: 'failed', reason: 'unwritten' };
        },
      ],
    });
    expect(await noticeRow(theirs?.id as string)).toMatchObject({
      status: 'dropped',
      dropReason: 'replaced',
      parentUserId: other,
      facts: { lostPlan: 'Max' },
    });
    clock.now = later(clock.now, 10);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, other, payer]);
    expect(composed.at(-1)).toMatchObject({ previousPlan: 'Plus', plan: 'Free' });
  });

  it('two payers, one loss each, and the second comes while the first’s other parent is written to: theirs still leaves', async () => {
    await paid(other, 'sub_2', B_PAID_AT);
    await ended('sub_1', 'family', 'plus');
    await tick();
    const [theirs] = await rowsIn('other_parent');
    await tick({
      atDispatch: async () => {
        if (linq.length !== 1) return;
        await db.database.insert(schema.billingNotices).values({
          familyId,
          lane: 'other_parent',
          parentUserId: payer,
          facts: { eventIds: [], lostPlan: 'Plus' },
          lastEventAt: clock.now,
          nextTryAt: later(clock.now, 30),
        });
      },
    });
    expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
    expect((await noticeRow(theirs?.id as string)).status).toBe('sent');
  });
});

async function phoneHashOf(userId: string) {
  const [row] = await db.database
    .select({ hash: schema.parentChannels.phoneE164Hash })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.userId, userId));
  return row?.hash;
}

describe('a subscription nobody is bound to', () => {
  const unresolved = async (id: string) => {
    await drain();
    expect(composed).toEqual([]);
    expect(linq).toEqual([]);
    expect(await noticeRow(id)).toMatchObject({
      status: 'dropped',
      dropReason: 'payer_unresolved',
      parentUserId: null,
    });
    expect(pages).toEqual([
      {
        site: 'billing_notice_unsent',
        ref: id,
        facts: { lane: 'plan_change', reason: 'payer_unresolved' },
      },
    ]);
    expect(await rowsIn('other_parent')).toEqual([]);
  };

  it('two checkouts by one adult: never the only adult who ever opened a checkout', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    await checkoutStarted(payer, B_PAID_AT);
    await unresolved((await ended('sub_unbound')).id);
  });

  it('the same for a one-adult family', async () => {
    await unseat(other)();
    await checkoutStarted(payer, A_PAID_AT);
    await unresolved((await ended('sub_unbound')).id);
  });

  it('a refund of it: no text, and the amounts leave the row', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    const notice = await refunded('sub_unbound');
    await unresolved(notice.id);
    expect(JSON.stringify((await noticeRow(notice.id)).facts)).not.toContain('15900');
  });

  it('a charge with no subscription has no payer', async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
    await unresolved((await refunded(null)).id);
  });

  it('a bound refund merged with a charge that names no subscription is not resolved by the first', async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
    const notice = await owed({
      eventIds: ['evt_r'],
      refunds: [
        { ...REFUND, subscriptionId: 'sub_1' },
        { ...REFUND, chargeId: 'ch_2', subscriptionId: null },
      ],
    });
    await unresolved(notice.id);
  });

  it('a payment whose own session is bound to nobody binds nobody later', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    await db.database.insert(schema.billingNotices).values({
      familyId,
      lane: 'payment',
      status: 'dropped',
      dropReason: 'payer_unresolved',
      facts: {
        eventIds: ['evt_p'],
        sessionCreatedAt: later(B_PAID_AT, 0).toISOString(),
        sessionTier: 'plus',
        subscriptionId: 'sub_1',
      },
      lastEventAt: B_PAID_AT,
      nextTryAt: B_PAID_AT,
    });
    await unresolved((await ended()).id);
  });

  it('a receipt the old rule sent to an adult its session does not name binds nobody', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    await db.database.insert(schema.billingNotices).values({
      familyId,
      lane: 'payment',
      status: 'sent',
      parentUserId: payer,
      facts: {
        eventIds: ['evt_p'],
        sessionCreatedAt: B_PAID_AT.toISOString(),
        sessionTier: 'plus',
        subscriptionId: 'sub_1',
      },
      lastEventAt: B_PAID_AT,
      nextTryAt: B_PAID_AT,
    });
    await unresolved((await ended()).id);
  });

  it('a row the old rule resolved, retried under this one, is not sent to them', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    const notice = await ended('sub_unbound');
    await tick({ env: ARMED, answers: [{ status: 'failed', reason: 'unwritten' }] });
    expect(await noticeRow(notice.id)).toMatchObject({ status: 'open', parentUserId: payer });
    composed = [];
    clock.now = later(clock.now, 10);
    await unresolved(notice.id);
  });

  it('a row the old rule resolved, dropped under this one before it is read: names nobody, keeps no amount', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    const notice = await refunded('sub_unbound');
    await tick({ env: ARMED, answers: [{ status: 'failed', reason: 'unwritten' }] });
    expect(await noticeRow(notice.id)).toMatchObject({ status: 'open', parentUserId: payer });
    await scheduleErasure();
    clock.now = later(clock.now, 10);
    await tick();
    const row = await noticeRow(notice.id);
    expect(row).toMatchObject({
      status: 'dropped',
      dropReason: 'erasure_scheduled',
      parentUserId: null,
    });
    expect(row.facts.refunds?.[0]).not.toHaveProperty('refundedMinor');
    expect((await audits('billing_notice_dropped')).map(({ audience }) => audience)).toEqual([
      null,
    ]);
  });

  it('a payer this rule resolved is kept through the same drop', async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
    const notice = await refunded();
    await tick({ answers: [{ status: 'failed', reason: 'unwritten' }] });
    expect(await noticeRow(notice.id)).toMatchObject({ status: 'open', parentUserId: payer });
    await scheduleErasure();
    clock.now = later(clock.now, 10);
    await tick();
    const row = await noticeRow(notice.id);
    expect(row).toMatchObject({ dropReason: 'erasure_scheduled', parentUserId: payer });
    expect(row.facts.refunds?.[0]).toMatchObject({ refundedMinor: 15900 });
  });

  it('a text the old rule sent, settled under this one after a crash: owes the other parent nothing', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    const notice = await ended('sub_unbound');
    await tick({ env: ARMED });
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    await db.database
      .update(schema.billingNotices)
      .set({ status: 'sending', channelMessageId: null, nextTryAt: clock.now })
      .where(eq(schema.billingNotices.id, notice.id));
    clock.now = later(clock.now, 1);
    await drain();
    expect((await noticeRow(notice.id)).status).toBe('sent');
    expect(await rowsIn('other_parent')).toEqual([]);
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
  });

  it('a text the old rule could not send, dropped under this one: owes the other parent nothing', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    const notice = await ended('sub_unbound');
    await tick({ env: ARMED, answers: [{ status: 'failed', reason: 'unwritten' }] });
    await db.database
      .update(schema.billingNotices)
      .set({ status: 'sending', attempts: 3, nextTryAt: clock.now })
      .where(eq(schema.billingNotices.id, notice.id));
    clock.now = later(clock.now, 10);
    await drain();
    expect(await noticeRow(notice.id)).toMatchObject({
      status: 'dropped',
      dropReason: 'send_retries_exhausted',
      parentUserId: null,
    });
    expect(await rowsIn('other_parent')).toEqual([]);
  });
});

describe('two subscriptions', () => {
  beforeEach(async () => {
    await paid(payer, 'sub_a', A_PAID_AT);
    await paid(other, 'sub_b', B_PAID_AT);
  });

  it('a rebuy on the same customer by the other adult: an old refund reaches the first payer', async () => {
    stripeSub = { ch_old: 'sub_a' };
    await owed({ eventIds: ['evt_old'], refunds: [{ ...REFUND, chargeId: 'ch_old' }] });
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
  });

  it('and the new subscription ending reaches the second, with the first as the other parent', async () => {
    await ended('sub_b', 'family', 'free');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([other, payer]);
    expect(composed[1]).toMatchObject({ refunds: [], ended: { why: null }, previousPlan: 'Max' });
  });

  it.each([
    [
      'two cancels',
      {
        eventIds: ['evt_x', 'evt_y'],
        ended: { subscriptionId: 'sub_a', why: 'cancelled' as const },
        alsoEnded: ['sub_b'],
      },
    ],
    [
      'a cancel and the other’s refund',
      {
        eventIds: ['evt_x', 'evt_y'],
        ended: { subscriptionId: 'sub_b', why: 'cancelled' as const },
        refunds: [{ ...REFUND, subscriptionId: 'sub_a' }],
      },
    ],
    [
      'one bound and one unbound',
      {
        eventIds: ['evt_x', 'evt_y'],
        ended: { subscriptionId: 'sub_a', why: 'cancelled' as const },
        alsoEnded: ['sub_unbound'],
      },
    ],
  ])('%s in one notice: unresolved, no text to either, one page', async (_label, facts) => {
    await planRow('evt_x', 'plus', 'free');
    const notice = await owed(facts);
    await drain();
    expect(linq).toEqual([]);
    expect(composed).toEqual([]);
    expect((await noticeRow(notice.id)).dropReason).toBe('payer_unresolved');
    expect(pages).toHaveLength(1);
    expect(await rowsIn('other_parent')).toEqual([]);
  });
});

describe('a cancel and its refund', () => {
  const at = () => Math.floor(clock.now.getTime() / 1000);
  const cancel = async () => {
    await planRow('evt_cancel', 'plus', 'free', clock.now);
    await recordBillingNoticeIntent(
      db.database,
      {
        id: 'evt_cancel',
        type: 'customer.subscription.deleted',
        livemode: true,
        created: at(),
        data: { object: { id: 'sub_1', metadata: { familyId } } },
      },
      { status: 'applied', tier: 'free' },
      { env, now: clock.now },
    );
  };
  const refund = () =>
    recordBillingNoticeIntent(
      db.database,
      {
        id: 'evt_refund',
        type: 'charge.refunded',
        livemode: true,
        created: at(),
        data: {
          object: {
            id: 'ch_1',
            customer: `cus_${familyId}`,
            amount: 15900,
            amount_refunded: 15900,
            currency: 'cad',
            refunded: true,
          },
        },
      },
      { status: 'kept', reason: 'plan_unchanged' },
      { env, now: clock.now },
    );

  beforeEach(async () => {
    stripeSub = { ch_1: 'sub_1' };
    await paid(payer, 'sub_1', A_PAID_AT);
  });

  it.each([
    ['cancel, then refund', [cancel, refund]],
    ['refund, then cancel', [refund, cancel]],
  ] as const)('%s, merged: one text each', async (_label, events) => {
    for (const event of events) {
      await event();
      clock.now = later(clock.now, 2);
    }
    clock.now = later(clock.now, 15);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
    expect(composed[0]).toMatchObject({ refunds: [{ amount: '$159.00' }], previousPlan: 'Plus' });
    expect(composed[1]).toMatchObject({ refunds: [], previousPlan: 'Plus', plan: 'Free' });
  });

  it.each([
    ['cancel, then refund', [cancel, refund], 2],
    ['refund, then cancel', [refund, cancel], 2],
  ] as const)(
    '%s, the second after the first was sent: the other parent hears once',
    async (_label, events, payerTexts) => {
      for (const event of events) {
        await event();
        clock.now = later(clock.now, 15);
        await drain();
      }
      expect(linq.filter((sent) => sent.to === payer)).toHaveLength(payerTexts);
      expect(linq.filter((sent) => sent.to === other)).toHaveLength(1);
    },
  );

  it('a purchase paid and cancelled overnight, before its receipt went: still bound by its session', async () => {
    await db.database.delete(schema.billingNotices);
    clock.now = new Date('2026-11-24T04:00:00Z');
    await checkoutStarted(other, clock.now);
    await db.database.insert(schema.billingNotices).values({
      familyId,
      lane: 'payment',
      facts: {
        eventIds: ['evt_p'],
        sessionCreatedAt: clock.now.toISOString(),
        sessionTier: 'plus',
        subscriptionId: 'sub_1',
      },
      lastEventAt: clock.now,
      nextTryAt: new Date('2026-11-24T14:30:00Z'),
    });
    await cancel();
    clock.now = new Date('2026-11-24T14:00:00Z');
    await tick();
    expect(linq.map((sent) => sent.to)).toEqual([other]);
    expect(pages).toEqual([]);
  });
});

describe('the payer is gone: nobody is told in their place', () => {
  const PAYER_GONE = [
    ['left', (id: string) => unseat(id), 'recipient_gone'],
    ['was demoted', (id: string) => demote(id), 'recipient_gone'],
    ['asked for erasure', () => scheduleErasure, 'erasure_scheduled'],
  ] as const;
  const POINTS = ['before', 'write', 'failed write', 'claim gate', 'claim read'] as const;

  const at = (point: (typeof POINTS)[number], change: () => Promise<void>): Hooks => {
    switch (point) {
      case 'before':
        return {};
      case 'write':
        return {
          answers: [
            async () => {
              await change();
              return undefined;
            },
          ],
        };
      case 'failed write':
        return {
          answers: [
            async () => {
              await change();
              return { status: 'failed', reason: 'unwritten' };
            },
          ],
        };
      case 'claim gate':
        return { atDispatch: change };
      case 'claim read':
        return { duringClaimRead: change };
    }
  };
  const table = PAYER_GONE.flatMap(([who, change, reason]) =>
    POINTS.map((point) => [who, point, change, reason] as const),
  );

  describe.each(['signed-in', 'pricing'] as const)('a %s purchase', (door) => {
    it.each(table)('the payer %s, at %s', async (_who, point, changeOf, reason) => {
      if (door === 'signed-in') await paid(payer, 'sub_1', A_PAID_AT);
      else await boundByCode(payer, 'sub_1');
      const notice = await ended();
      const change = changeOf(payer);
      if (point === 'before') await change();
      await tick(at(point, change));
      expect(await noticeRow(notice.id)).toMatchObject({ status: 'dropped', dropReason: reason });
      clock.now = later(clock.now, 24 * 60);
      await drain();
      expect(linq).toEqual([]);
      expect(await rowsIn('other_parent')).toEqual([]);
      expect(pages).toEqual([]);
    });
  });

  it('the payer left between a failed try and its retry: recipient_gone, not paged', async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
    const notice = await ended();
    await tick({ answers: [{ status: 'failed', reason: 'unwritten' }] });
    expect(await noticeRow(notice.id)).toMatchObject({ status: 'open', parentUserId: payer });
    await unseat(payer)();
    clock.now = later(clock.now, 10);
    await drain();
    expect((await noticeRow(notice.id)).dropReason).toBe('recipient_gone');
    expect(linq).toEqual([]);
    expect(pages).toEqual([]);
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  describe('the other parent, once the payer has their text', () => {
    beforeEach(async () => {
      await paid(payer, 'sub_1', A_PAID_AT);
      await ended();
      await tick();
      expect(linq.map((sent) => sent.to)).toEqual([payer]);
      expect(await rowsIn('other_parent')).toHaveLength(1);
    });

    it.each(table)('%s, at %s: no text to them', async (_who, point, changeOf, reason) => {
      const change = changeOf(other);
      if (point === 'before') await change();
      await tick(at(point, change));
      clock.now = later(clock.now, 24 * 60);
      await drain();
      expect(linq.map((sent) => sent.to)).toEqual([payer]);
      expect(await rowsIn('other_parent')).toMatchObject([
        { status: 'dropped', dropReason: reason, attempts: 0 },
      ]);
      expect(await audits('billing_notice_dropped')).toMatchObject([
        { audience: other, after: { lane: 'other_parent', reason, attempts: 0 } },
      ]);
      expect(pages).toEqual([]);
    });

    it('their account is erased and the row names nobody: recipient_gone', async () => {
      await db.database
        .update(schema.billingNotices)
        .set({ parentUserId: null })
        .where(eq(schema.billingNotices.lane, 'other_parent'));
      await drain();
      expect(linq).toHaveLength(1);
      expect(await rowsIn('other_parent')).toMatchObject([
        { status: 'dropped', dropReason: 'recipient_gone', parentUserId: null },
      ]);
    });
  });
});

/** A direct /pricing purchase through the real webhook store, code and bind. */
async function boundByCode(userId: string, subscriptionId: string) {
  seq += 1;
  const sessionId = `cs_test_payer_${seq}`;
  const [channel] = await db.database
    .select({
      hash: schema.parentChannels.phoneE164Hash,
      phone: schema.parentChannels.phoneE164Encrypted,
    })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.userId, userId));
  const { decryptString } = await import('~/lib/crypto/string-cipher');
  const phone = decryptString(channel?.phone as string);
  await recordPricingDirectCheckout(db.database, {
    id: `evt_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        payment_status: 'paid',
        customer: `cus_${sessionId}`,
        subscription: subscriptionId,
        customer_details: { phone },
        metadata: {
          source: 'pricing_direct',
          tier: 'plus',
          currency: 'CAD',
          checkout_proof_sha256: BUYER_PROOF_HASH,
        },
      },
    },
  });
  let code = '';
  await sendAsBuyer(db.database, {
    sessionId,
    sender: {
      sendCode: async (input) => {
        code = input.code;
        return { status: 'sent' };
      },
    },
  });
  const result = await verifyAsBuyer(
    db.database,
    { sessionId, code },
    { onBound: async () => {} },
  );
  expect(result.familyId).toBe(familyId);
  return sessionId;
}

describe('a /pricing purchase bound by code', () => {
  it('the adult whose code bound it is the payer, whoever opened a signed-in checkout', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    await boundByCode(other, 'sub_direct');
    await ended('sub_direct');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([other, payer]);
  });

  it('the rule before this one resolved the other adult, and the drop is under this one: nobody is named', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    await boundByCode(other, 'sub_direct');
    const notice = await refunded('sub_direct');
    await tick({ env: ARMED, answers: [{ status: 'failed', reason: 'unwritten' }] });
    expect(await noticeRow(notice.id)).toMatchObject({ status: 'open', parentUserId: payer });
    await scheduleErasure();
    clock.now = later(clock.now, 10);
    await tick();
    expect(await noticeRow(notice.id)).toMatchObject({
      dropReason: 'erasure_scheduled',
      parentUserId: null,
    });
  });

  it('a refund of it that keeps the plan reaches them alone', async () => {
    await boundByCode(other, 'sub_direct');
    await refunded('sub_direct');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([other]);
  });

  it('a second direct purchase, refused as a duplicate, is still its own payer’s', async () => {
    await db.database
      .update(schema.families)
      .set({ stripeSubscriptionId: 'sub_first' })
      .where(eq(schema.families.id, familyId));
    await boundByCode(other, 'sub_second');
    await refunded('sub_second');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([other]);
  });

  it('bound by both doors to two adults: unresolved', async () => {
    await paid(payer, 'sub_direct', A_PAID_AT);
    await boundByCode(other, 'sub_direct');
    await ended('sub_direct');
    await drain();
    expect(linq).toEqual([]);
    expect(pages).toHaveLength(1);
  });

  it('paid and never bound by a code: nobody is the payer', async () => {
    await recordPricingDirectCheckout(db.database, {
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_payer_unbound',
          payment_status: 'paid',
          subscription: 'sub_unverified',
          metadata: { source: 'pricing_direct', tier: 'plus' },
        },
      },
    });
    await ended('sub_unverified');
    await drain();
    expect(linq).toEqual([]);
    expect(pages).toHaveLength(1);
  });

  it('bound to another family: not this family’s payer', async () => {
    const sessionId = await boundByCode(other, 'sub_direct');
    const elsewhere = await seedFamily(db.database);
    await db.database
      .update(schema.pricingCheckoutPayments)
      .set({ boundFamilyId: elsewhere.familyId })
      .where(eq(schema.pricingCheckoutPayments.stripeSessionId, sessionId));
    await ended('sub_direct');
    await drain();
    expect(linq).toEqual([]);
    expect(pages).toHaveLength(1);
  });
});

describe('each adult gets at most one', () => {
  beforeEach(async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
  });

  it('Linq accepted the payer’s and not the other’s: only the other’s is retried, same key', async () => {
    await ended();
    await tick();
    linqAnswers = [refused502];
    clock.now = later(clock.now, 1);
    await tick();
    expect((await rowsIn('other_parent'))[0]).toMatchObject({ status: 'unconfirmed', attempts: 1 });
    clock.now = later(clock.now, 10);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, other, other]);
    expect(linq[2]?.key).toBe(linq[1]?.key);
    expect(linq[1]?.key).not.toBe(linq[0]?.key);
    expect((await rowsIn('other_parent'))[0]?.status).toBe('sent');
  });

  it('the payer’s send is unconfirmed and then exhausted: the other parent still gets theirs, once', async () => {
    const notice = await ended();
    linqAnswers = [refused502, refused502, refused502, refused502];
    await tick();
    expect(await rowsIn('other_parent')).toEqual([]);
    for (const gap of [5, 10, 20]) {
      clock.now = later(clock.now, gap);
      await tick();
    }
    expect((await noticeRow(notice.id)).dropReason).toBe('send_unconfirmed');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, payer, payer, payer, other]);
    expect(await rowsIn('other_parent')).toHaveLength(1);
  });

  it('a crash after Linq accepted the payer’s: settled without a second text, and the other is owed once', async () => {
    const notice = await ended();
    await tick({
      afterSend: async () => {
        await db.database
          .update(schema.billingNotices)
          .set({ status: 'sending', nextTryAt: later(clock.now, 25) })
          .where(eq(schema.billingNotices.id, notice.id));
        throw new Error('the process died here');
      },
    });
    await db.database
      .update(schema.billingNotices)
      .set({ status: 'sending', nextTryAt: clock.now })
      .where(eq(schema.billingNotices.id, notice.id));
    await db.database
      .delete(schema.billingNotices)
      .where(eq(schema.billingNotices.lane, 'other_parent'));
    clock.now = later(clock.now, 26);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
    expect(await rowsIn('other_parent')).toHaveLength(1);
  });

  it('a crash after Linq accepted the other’s: settled without a second text', async () => {
    await ended();
    await tick();
    const [theirs] = await rowsIn('other_parent');
    await tick();
    await db.database
      .update(schema.billingNotices)
      .set({ status: 'sending', channelMessageId: null, nextTryAt: clock.now })
      .where(eq(schema.billingNotices.id, theirs?.id as string));
    clock.now = later(clock.now, 1);
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
    expect((await noticeRow(theirs?.id as string)).status).toBe('sent');
  });

  it('another run settled the payer’s row first: this one records nothing and owes nothing', async () => {
    const notice = await ended();
    const result = await tick({
      afterSend: async () => {
        await db.database
          .update(schema.billingNotices)
          .set({ status: 'sent' })
          .where(eq(schema.billingNotices.id, notice.id));
      },
    });
    expect(result).toMatchObject({ sent: 1 });
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await audits('billing_notice_sent')).toEqual([]);
    expect(await audits('billing_notice_send_failed')).toEqual([]);
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('overlapping ticks send each once', async () => {
    await ended();
    await Promise.all([tick(), tick()]);
    await Promise.all([tick(), tick()]);
    await Promise.all([tick(), tick()]);
    expect(linq.map((sent) => sent.to)).toEqual([payer, other]);
  });

  it('the other parent’s text is never written: retried, then paged in its own lane', async () => {
    await ended();
    await tick();
    const failed = { status: 'failed', reason: 'unwritten' } as const;
    for (const gap of [1, 5, 10, 20]) {
      clock.now = later(clock.now, gap);
      await tick({ answers: [failed] });
    }
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    const [theirs] = await rowsIn('other_parent');
    expect(theirs?.dropReason).toBe('send_retries_exhausted');
    expect(pages).toEqual([
      {
        site: 'billing_notice_unsent',
        ref: theirs?.id,
        facts: { lane: 'other_parent', reason: 'unwritten' },
      },
    ]);
  });

  it('a one-adult family gets exactly one', async () => {
    await unseat(other)();
    await ended('sub_1', 'family', 'free');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await rowsIn('other_parent')).toEqual([]);
  });
});

describe('flag off', () => {
  beforeEach(() => {
    env = ARMED;
  });

  it.each([undefined, '', 'false', 'TRUE', 'true\n', '1'])(
    'PLAN_CHANGE_PAYER_ENABLED=%j: the plan ends and only the payer is told',
    async (value) => {
      await paid(payer, 'sub_1', A_PAID_AT);
      await ended();
      await drain({ env: { ...ARMED, PLAN_CHANGE_PAYER_ENABLED: value } });
      expect(linq.map((sent) => sent.to)).toEqual([payer]);
      expect(await rowsIn('other_parent')).toEqual([]);
    },
  );

  it('the payer cannot be reached: nobody else is told', async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
    await ended();
    await drain({ findDirectChat: async () => null });
    expect(linq).toEqual([]);
    expect(await rowsIn('other_parent')).toEqual([]);
  });

  it('an unbound subscription still falls back to the only adult who opened a checkout', async () => {
    await checkoutStarted(payer, A_PAID_AT);
    await checkoutStarted(payer, B_PAID_AT);
    await ended('sub_unbound');
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(pages).toEqual([]);
  });

  it('a /pricing bind is not read', async () => {
    await boundByCode(other, 'sub_direct');
    await ended('sub_direct');
    await drain();
    expect(linq).toEqual([]);
    expect(pages).toHaveLength(1);
  });

  it('turned off with the other parent’s text owed: it ends unsent, with its audit row', async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
    await ended();
    await tick({ env: ON });
    await drain();
    expect(linq.map((sent) => sent.to)).toEqual([payer]);
    expect(await rowsIn('other_parent')).toMatchObject([
      { status: 'dropped', dropReason: 'flag_off' },
    ]);
    expect(await audits('billing_notice_dropped')).toMatchObject([
      { audience: other, after: { lane: 'other_parent', reason: 'flag_off' } },
    ]);
    expect(pages).toEqual([]);
  });

  it('BILLING_THREAD_NOTICES off is the outer gate', async () => {
    await paid(payer, 'sub_1', A_PAID_AT);
    await ended();
    await expect(tick({ env: { PLAN_CHANGE_PAYER_ENABLED: 'true' } })).resolves.toEqual({
      skipped: 'flag_off',
    });
    expect(linq).toEqual([]);
  });
});

describe('migration 0273', () => {
  const FILE = '0273_billing_notices_other_parent.sql';
  const insertLane = (lane: string) =>
    db.database.insert(schema.billingNotices).values({
      familyId,
      lane: lane as 'payment',
      facts: { eventIds: [] },
      lastEventAt: AFTERNOON,
      nextTryAt: AFTERNOON,
    });

  it('applies twice, admits the new lane beside the old two, and still refuses any other', async () => {
    await db.applyMigration(FILE);
    await db.applyMigration(FILE);
    for (const lane of ['payment', 'plan_change', 'other_parent']) await insertLane(lane);
    await expect(insertLane('someone_else')).rejects.toThrow();
  });
});
