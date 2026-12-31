import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from '../flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '../plan/flag';
import type { PlanReader, PlanReading } from '../plan/reader';
import { claimDuePlan } from '../plan/store';
import type { PlanReplyFacts, PlanReplyWriter } from '../plan/writer';
import { runAuthorizedSignup } from '../run';
import { askStamp, recordSignupOffer } from '../store';
import { EXPIRY_ASK_DEDUPE } from './expiry-ask';
import { PAYMENT_HOLD_EXPIRY_ASK_ENABLED_ENV } from './expiry-ask-flag';
import { PAYMENT_HANDOFF_ENABLED_ENV } from './flag';
import { EMPTY_PAGE } from './page-read';
import { type PaymentPollPorts, pollPaymentHandoffs } from './poll';
import type { PaymentReplyPorts } from './reply';

const NOW = new Date('2026-12-30T21:42:20.000Z');
const HOST = 'anc.ca.apm.activecommunities.com';
const URL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
const SESSIONS = [
  {
    id: '205038-tue-1845',
    label: 'Gymnastics - Beginner',
    startsAt: '2027-01-05T23:45:00.000Z',
    endsAt: '2027-01-05T00:45:00.000Z',
    full: false,
    priceCents: 6210,
  },
];
const APPROVE: PlanReading = {
  verdict: 'approve',
  choiceIds: ['205038-tue-1845'],
  maxPriceCents: 6210,
  waiverAccepted: true,
  named: null,
};

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv(PAYMENT_HANDOFF_ENABLED_ENV, 'true');
  vi.stubEnv('PAYMENT_HANDOFF_FAMILIES', '');
  vi.stubEnv(PAYMENT_HOLD_EXPIRY_ASK_ENABLED_ENV, 'true');
  vi.stubEnv('PAYMENT_RERUN_MODE', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('AUTO_REGISTRATION_ENABLED', '');
  vi.stubEnv('SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function handedBackHold(options: { opened?: boolean } = {}) {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 48, undefined, NOW);
  await db.database
    .update(schema.children)
    .set({ dobPrecision: 'exact' })
    .where(eq(schema.children.id, childId));
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'gymnastics-beginner',
    activityLabel: 'Gymnastics - Beginner',
    registrationUrl: URL,
    sessions: SESSIONS,
    approvedPriceCents: 6210,
    planOpensAt: NOW,
    planAlreadyOpen: true,
    now: new Date(NOW.getTime() - 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  const firstYes = await sentSignupText(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    sentAt: new Date(NOW.getTime() - 30_000),
  });
  const keep = await askStamp(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    offerIds: [offer.id],
  })();
  await keep(firstYes);
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({
      status: 'handed_back',
      planChoiceIds: ['205038-tue-1845'],
      planMaxPriceCents: 6210,
      planWaiverAccepted: true,
      authorizingMessageId: firstYes,
      planApprovedAt: new Date(NOW.getTime() - 20_000),
      updatedAt: NOW,
    })
    .where(eq(schema.authorizedSignupOffers.id, offer.id));
  await db.database.insert(schema.channelMessages).values({
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    channel: 'sms',
    direction: 'out',
    category: 'reply',
    status: 'sent',
    sentAt: new Date(NOW.getTime() - 10_000),
    dedupeKey: `signup_plan_notice:${offer.id}`,
  });
  const [attempt] = await db.database
    .insert(schema.paymentAttempts)
    .values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: offer.id,
      childId,
      lane: 'plan',
      providerHost: HOST,
      programLabel: 'Gymnastics - Beginner',
      status: 'paying',
      payUrl: 'https://app.villagehale.com/l/PayFixture1',
      holdExpiresAt: new Date(NOW.getTime() - 60_000),
      openedAt: options.opened === false ? null : new Date(NOW.getTime() - 7 * 60_000),
      engagedAt: options.opened === false ? null : new Date(NOW.getTime() - 7 * 60_000),
      browserId: 'browser-pay',
      createdAt: new Date(NOW.getTime() - 20 * 60_000),
      updatedAt: NOW,
    })
    .returning();
  if (!attempt) throw new Error('no attempt');
  return { ...seeded, childId, offerId: offer.id, attemptId: attempt.id, firstYes };
}

function pollPorts(seen: { facts: unknown[]; keys: string[]; writes: number }): PaymentPollPorts {
  return {
    readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' }),
    readMail: async () => ({ status: 'not_connected' }),
    classify: async () => null,
    recordBooking: async () => {
      throw new Error('unexpected booking');
    },
    write: async () => {
      throw new Error('expiry ask must not use the payment-handoff-notice writer');
    },
    writeExpiryAsk: async (facts) => {
      seen.facts.push(facts);
      seen.writes += 1;
      return { status: 'written', text: 'The hold ran out. Want me to grab it again?' };
    },
    deliver: async (input) => {
      seen.keys.push(input.dedupeKey);
      await db.database.insert(schema.channelMessages).values({
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        channel: 'sms',
        direction: 'out',
        category: 'reply',
        status: 'sent',
        sentAt: input.now,
        dedupeKey: `${input.dedupeKey}:0`,
        body: input.bubbles[0] ?? '',
      });
      return 'sent';
    },
    stopBrowser: async () => undefined,
    page: async () => undefined,
  };
}

async function offerStatus(offerId: string) {
  const [row] = await db.database
    .select({
      status: schema.authorizedSignupOffers.status,
      authorizingMessageId: schema.authorizedSignupOffers.authorizingMessageId,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  return row;
}

async function attemptRow(id: string) {
  const [row] = await db.database
    .select()
    .from(schema.paymentAttempts)
    .where(eq(schema.paymentAttempts.id, id));
  return row;
}

describe('payment hold expiry ask', () => {
  it('an opened hold that expires queues no run and plans one ask', async () => {
    const row = await handedBackHold();
    const seen = { facts: [] as unknown[], keys: [] as string[], writes: 0 };
    await pollPaymentHandoffs(db.database, NOW, pollPorts(seen));
    expect(seen.writes).toBe(1);
    expect(seen.facts).toEqual([
      {
        childFirstName: 'Ada',
        program: 'Gymnastics - Beginner',
        holdExpired: true,
        askToRetry: true,
      },
    ]);
    expect(seen.keys).toEqual([EXPIRY_ASK_DEDUPE(row.attemptId)]);
    expect(await offerStatus(row.offerId)).toMatchObject({ status: 'pending' });
    const attempt = await attemptRow(row.attemptId);
    expect(attempt?.status).toBe('expired');
    expect(attempt?.rerunResult).toBe('asked');
    expect(attempt?.openedAt).not.toBeNull();

    await pollPaymentHandoffs(db.database, new Date(NOW.getTime() + 60_000), pollPorts(seen));
    expect(seen.writes).toBe(1);
    expect(await offerStatus(row.offerId)).toMatchObject({ status: 'pending' });
  });

  it('a used plan-notice slot does not swallow the expiry ask', async () => {
    const row = await handedBackHold();
    const seen = { facts: [] as unknown[], keys: [] as string[], writes: 0 };
    await pollPaymentHandoffs(db.database, NOW, pollPorts(seen));
    expect(seen.keys).toEqual([EXPIRY_ASK_DEDUPE(row.attemptId)]);
    const notices = await db.database
      .select({ dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, row.familyId),
          eq(schema.channelMessages.direction, 'out'),
        ),
      );
    expect(notices.map((item) => item.dedupeKey)).toEqual(
      expect.arrayContaining([
        `signup_plan_notice:${row.offerId}`,
        `${EXPIRY_ASK_DEDUPE(row.attemptId)}:0`,
      ]),
    );
  });

  it('a yes after the ask queues the plan on that new consent', async () => {
    const row = await handedBackHold();
    const seen = { facts: [] as unknown[], keys: [] as string[], writes: 0 };
    await pollPaymentHandoffs(db.database, NOW, pollPorts(seen));
    const [inbound] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        status: 'delivered',
        body: 'yes',
        inGroup: false,
        sentAt: new Date(NOW.getTime() + 30_000),
      })
      .returning({ id: schema.channelMessages.id });
    if (!inbound) throw new Error('no inbound');
    const planReader: PlanReader = { read: vi.fn(async () => APPROVE) };
    const planWriter: PlanReplyWriter = {
      write: vi.fn(async (facts: PlanReplyFacts) => `reply for ${facts.moment}`),
    };
    const paymentHandoff: PaymentReplyPorts = {
      classify: async () => {
        throw new Error('the plan yes must be read before the handoff');
      },
      readPage: async () => ({ ...EMPTY_PAGE, read: 'no_browser' }),
      readDetection: async () => null,
      recordBooking: async () => {
        throw new Error('unexpected booking');
      },
      write: async () => ({ status: 'written', text: 'handoff' }),
      deliver: async () => 'sent',
      stopBrowser: async () => undefined,
      page: async () => undefined,
    };
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        body: 'yes',
        inboundChannelMessageId: inbound.id,
        existingThread: true,
        now: new Date(NOW.getTime() + 30_000),
      },
      { planReader, planWriter, paymentHandoff },
    );
    expect(result.claimed).toBe(true);
    expect(await offerStatus(row.offerId)).toEqual({
      status: 'planned',
      authorizingMessageId: inbound.id,
    });
    const [consent] = await db.database
      .select({ messageId: schema.authorizedSignupConsents.messageId })
      .from(schema.authorizedSignupConsents)
      .where(
        and(
          eq(schema.authorizedSignupConsents.familyId, row.familyId),
          eq(schema.authorizedSignupConsents.messageId, inbound.id),
        ),
      );
    expect(consent?.messageId).toBe(inbound.id);
    expect(inbound.id).not.toBe(row.firstYes);
    let claimed = await claimDuePlan(db.database, {
      now: new Date(NOW.getTime() + 30_000),
      leadMs: 0,
      leaseMs: 60_000,
    });
    while (claimed && claimed !== 'contended' && claimed.offerId !== row.offerId) {
      claimed = await claimDuePlan(db.database, {
        now: new Date(NOW.getTime() + 30_000),
        leadMs: 0,
        leaseMs: 60_000,
      });
    }
    expect(claimed && claimed !== 'contended' ? claimed.offerId : claimed).toBe(row.offerId);
  });

  it('no reply after the ask queues no run', async () => {
    const row = await handedBackHold();
    const seen = { facts: [] as unknown[], keys: [] as string[], writes: 0 };
    await pollPaymentHandoffs(db.database, NOW, pollPorts(seen));
    await pollPaymentHandoffs(db.database, new Date(NOW.getTime() + 5 * 60_000), pollPorts(seen));
    expect(seen.writes).toBe(1);
    expect(await offerStatus(row.offerId)).toMatchObject({ status: 'pending' });
    const [still] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, row.offerId));
    expect(still?.status).toBe('pending');
  });

  it('with the flag off, an opened expiry still requeues the plan', async () => {
    vi.stubEnv(PAYMENT_HOLD_EXPIRY_ASK_ENABLED_ENV, '');
    const row = await handedBackHold();
    const seen = { facts: [] as unknown[], keys: [] as string[], writes: 0 };
    const ports = pollPorts(seen);
    ports.write = async () => ({ status: 'written', text: 'unused' });
    await pollPaymentHandoffs(db.database, NOW, ports);
    expect(seen.writes).toBe(0);
    expect(await offerStatus(row.offerId)).toMatchObject({ status: 'planned' });
    const attempt = await attemptRow(row.attemptId);
    expect(attempt?.rerunResult).toBe('queued');
  });
});
