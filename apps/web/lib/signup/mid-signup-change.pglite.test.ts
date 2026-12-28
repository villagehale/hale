import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import type { SignupApprovalAskWriter } from './approval-ask';
import { AUTHORIZED_SIGNUP_ENABLED_ENV } from './flag';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from './plan/flag';
import type { PlanReader } from './plan/reader';
import { approveSignupPlan } from './plan/store';
import type { PlanReplyFacts, PlanReplyWriter } from './plan/writer';
import { runAuthorizedSignup } from './run';
import { askStamp, markOffer, recordSignupOffer } from './store';

// The change read, the reply and the session follow-up are model or browser calls.
// Tests stand in for each at its port: what is tested is the offer, the approval
// and the session id, not the model's judgment and not a live browser.
const NOW = new Date('2026-11-30T20:00:00.000Z');
const OPENS = new Date('2026-12-01T12:00:00.000Z');
const URL = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const SESSIONS = [
  {
    id: 'sat-0900',
    label: 'Preschool Swim Sat 9:00',
    startsAt: '2027-01-09T14:00:00.000Z',
    endsAt: '2027-01-09T14:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
  {
    id: 'sun-1000',
    label: 'Preschool Swim Sun 10:00',
    startsAt: '2027-01-10T15:00:00.000Z',
    endsAt: '2027-01-10T15:45:00.000Z',
    full: false,
    priceCents: 9800,
  },
  {
    id: 'mon-1600',
    label: 'Preschool Swim Mon 4:00',
    startsAt: '2027-01-11T21:00:00.000Z',
    endsAt: '2027-01-11T21:45:00.000Z',
    full: false,
    priceCents: 12000,
  },
];

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
  vi.stubEnv(AUTHORIZED_SIGNUP_ENABLED_ENV, 'on');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function stamped(familyId: string, parentUserId: string, offerId: string) {
  const keep = await askStamp(db.database, { familyId, parentUserId, offerIds: [offerId] })();
  const sent = await sentSignupText(db.database, { familyId, parentUserId });
  expect(await keep(sent)).toBe('stamped');
}

async function oneToOneText(f: { familyId: string; parentUserId: string }, body: string) {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body,
      inGroup: false,
      sentAt: NOW,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('oneToOneText: no inbound row');
  return row.id;
}

async function plannedFamily() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
  const otherChildId = await seedChild(db.database, seeded.familyId, 'Ben', 48, undefined, NOW);
  const offer = await recordSignupOffer(db.database, {
    familyId: seeded.familyId,
    childId,
    parentUserId: seeded.parentUserId,
    activityKey: 'swim-preschool',
    activityLabel: 'Preschool Swim',
    registrationUrl: URL,
    sessions: SESSIONS,
    approvedPriceCents: null,
    planOpensAt: OPENS,
    now: new Date(NOW.getTime() - 60 * 60_000),
  });
  if (!offer.ok) throw new Error(offer.reason);
  await stamped(seeded.familyId, seeded.parentUserId, offer.id);
  const yesId = await oneToOneText(seeded, 'yes, Saturday, up to $98, tick the waiver');
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: yesId,
    choiceIds: ['sat-0900'],
    maxPriceCents: 9800,
    opensAt: OPENS,
    waiverAccepted: true,
    now: NOW,
  });
  expect(approved).toEqual({ ok: true });
  return { ...seeded, childId, otherChildId, offerId: offer.id, yesId };
}

async function runningPlan() {
  const f = await plannedFamily();
  await db.database
    .update(schema.authorizedSignupOffers)
    .set({
      status: 'submitting',
      planResume: { phase: 'signup', runId: 'run-1', sessionId: 'bu-1', browserId: 'br-1' },
      updatedAt: NOW,
    })
    .where(eq(schema.authorizedSignupOffers.id, f.offerId));
  return f;
}

async function offer(offerId: string) {
  const [row] = await db.database
    .select()
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, offerId));
  if (!row) throw new Error('no offer');
  return row;
}

async function offerCount(familyId: string) {
  const rows = await db.database
    .select({ id: schema.authorizedSignupOffers.id })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.familyId, familyId));
  return rows.length;
}

function unrelatedPlan(): PlanReader {
  return { read: vi.fn(async () => ({ verdict: 'unrelated' as const })) };
}

function planWriter() {
  const written: PlanReplyFacts[] = [];
  const writer: PlanReplyWriter = {
    write: vi.fn(async (facts: PlanReplyFacts) => {
      written.push(facts);
      return `model wrote ${facts.moment}`;
    }),
  };
  return { writer, written };
}

function changeReader(reading: {
  verdict: 'change' | 'unrelated' | 'unclear';
  childFirstName?: string | null;
  sessionId?: string | null;
  said?: string | null;
  question?: string | null;
}) {
  return {
    read: vi.fn(async () => {
      if (reading.verdict === 'unrelated') return { verdict: 'unrelated' as const };
      if (reading.verdict === 'unclear') {
        return { verdict: 'unclear' as const, question: reading.question ?? 'Which one?' };
      }
      return {
        verdict: 'change' as const,
        childFirstName: reading.childFirstName ?? null,
        sessionId: reading.sessionId ?? null,
        said: reading.said ?? 'change',
      };
    }),
  };
}

function sessionUpdater() {
  const updates: Array<{
    sessionId: string;
    childFirstName: string | null;
    session: { id: string; label: string } | null;
    approvedPriceCents: number | null;
    interrupt: boolean;
  }> = [];
  return {
    updates,
    updater: {
      update: vi.fn(async (input: (typeof updates)[number]) => {
        updates.push(input);
        return 'updated' as const;
      }),
    },
  };
}

describe('a mid-signup change updates the running signup', () => {
  it('child change mid-signup updates the running signup', async () => {
    const f = await runningPlan();
    const { writer, written } = planWriter();
    const session = sessionUpdater();
    const body = 'actually sign up Ben instead';
    const messageId = await oneToOneText(f, body);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      {
        planReader: unrelatedPlan(),
        planWriter: writer,
        changeReader: changeReader({
          verdict: 'change',
          childFirstName: 'Ben',
          sessionId: null,
          said: 'sign up Ben instead',
        }),
        sessionUpdater: session.updater,
      },
    );

    expect(result.claimed).toBe(true);
    expect(result.reply).toBe('model wrote updated');
    expect(written[0]?.moment).toBe('updated');
    expect(written[0]?.childFirstName).toBe('Ben');
    const row = await offer(f.offerId);
    expect(row.id).toBe(f.offerId);
    expect(await offerCount(f.familyId)).toBe(1);
    expect(row.status).toBe('submitting');
    expect(row.childId).toBe(f.otherChildId);
    expect(row.planChoiceIds).toEqual(['sat-0900']);
    expect(row.authorizingMessageId).toBe(messageId);
    expect(row.planResume).toEqual({
      phase: 'signup',
      runId: 'run-1',
      sessionId: 'bu-1',
      browserId: 'br-1',
    });
    expect(session.updates).toEqual([
      {
        sessionId: 'bu-1',
        childFirstName: 'Ben',
        session: { id: 'sat-0900', label: 'Preschool Swim Sat 9:00' },
        approvedPriceCents: 9800,
        interrupt: true,
      },
    ]);
    const consents = await db.database
      .select()
      .from(schema.authorizedSignupConsents)
      .where(eq(schema.authorizedSignupConsents.familyId, f.familyId));
    expect(consents.some((consent) => consent.messageId === messageId)).toBe(true);
  });

  it('session change mid-signup updates it', async () => {
    const f = await runningPlan();
    const { writer, written } = planWriter();
    const session = sessionUpdater();
    const body = 'can it be the sunday one instead';
    const messageId = await oneToOneText(f, body);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      {
        planReader: unrelatedPlan(),
        planWriter: writer,
        changeReader: changeReader({
          verdict: 'change',
          childFirstName: null,
          sessionId: 'sun-1000',
          said: 'the sunday one instead',
        }),
        sessionUpdater: session.updater,
      },
    );

    expect(result.claimed).toBe(true);
    expect(result.reply).toBe('model wrote updated');
    expect(written[0]?.moment).toBe('updated');
    expect(written[0]?.sessions.map((item) => item.label)).toEqual(['Preschool Swim Sun 10:00']);
    const row = await offer(f.offerId);
    expect(await offerCount(f.familyId)).toBe(1);
    expect(row.status).toBe('submitting');
    expect(row.childId).toBe(f.childId);
    expect(row.planChoiceIds).toEqual(['sun-1000']);
    expect(row.authorizingMessageId).toBe(messageId);
    expect(row.planMaxPriceCents).toBe(9800);
    expect(row.planResume).toMatchObject({ sessionId: 'bu-1' });
    expect(session.updates[0]?.sessionId).toBe('bu-1');
    expect(session.updates[0]?.session).toEqual({
      id: 'sun-1000',
      label: 'Preschool Swim Sun 10:00',
    });
  });

  it('price change invalidates the prior yes', async () => {
    const f = await runningPlan();
    const { writer, written } = planWriter();
    const session = sessionUpdater();
    const body = 'switch to the monday one';
    const messageId = await oneToOneText(f, body);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      {
        planReader: unrelatedPlan(),
        planWriter: writer,
        changeReader: changeReader({
          verdict: 'change',
          childFirstName: null,
          sessionId: 'mon-1600',
          said: 'the monday one',
        }),
        sessionUpdater: session.updater,
      },
    );

    expect(result.claimed).toBe(true);
    expect(result.reply).toBe('model wrote price_change');
    expect(written[0]?.moment).toBe('price_change');
    expect(written[0]?.maxPriceCents).toBe(12000);
    expect(written[0]?.sessions[0]?.priceCents).toBe(12000);
    const row = await offer(f.offerId);
    expect(await offerCount(f.familyId)).toBe(1);
    expect(row.status).toBe('pending');
    expect(row.authorizingMessageId).toBeNull();
    expect(row.planChoiceIds).toBeNull();
    expect(row.planMaxPriceCents).toBeNull();
    expect(row.planApprovedAt).toBeNull();
    expect(row.planResume).toBeNull();
    expect(row.autoRegistration).toBeNull();
    expect(result.stamp).toEqual(expect.any(Function));
    expect(session.updates[0]?.sessionId).toBe('bu-1');
    expect(session.updates[0]?.interrupt).toBe(true);
  });

  it('a planned plan takes a same-price session change without a new offer', async () => {
    const f = await plannedFamily();
    const { writer, written } = planWriter();
    const body = 'can it be the sunday one instead';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: f.familyId,
        parentUserId: f.parentUserId,
        body,
        inboundChannelMessageId: await oneToOneText(f, body),
        existingThread: true,
        now: NOW,
      },
      {
        planReader: unrelatedPlan(),
        planWriter: writer,
        changeReader: changeReader({
          verdict: 'change',
          childFirstName: null,
          sessionId: 'sun-1000',
          said: 'the sunday one instead',
        }),
      },
    );
    expect(result.reply).toBe('model wrote updated');
    expect(written[0]?.moment).toBe('updated');
    const row = await offer(f.offerId);
    expect(row.status).toBe('planned');
    expect(row.planChoiceIds).toEqual(['sun-1000']);
    expect(await offerCount(f.familyId)).toBe(1);
  });

  it('a one-shot signup already filling updates the same offer when the child changes', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
    const otherChildId = await seedChild(db.database, seeded.familyId, 'Ben', 48, undefined, NOW);
    const recorded = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'swim-preschool',
      activityLabel: 'Preschool Swim',
      registrationUrl: URL,
      sessions: SESSIONS,
      approvedPriceCents: 9800,
      now: new Date(NOW.getTime() - 60 * 60_000),
    });
    if (!recorded.ok) throw new Error(recorded.reason);
    await stamped(seeded.familyId, seeded.parentUserId, recorded.id);
    const yesId = await oneToOneText(seeded, 'yes');
    expect(
      await markOffer(db.database, {
        offerId: recorded.id,
        familyId: seeded.familyId,
        from: 'pending',
        status: 'submitting',
        sessionId: 'sat-0900',
        messageId: yesId,
        now: NOW,
      }),
    ).toBe(true);

    const { writer } = planWriter();
    const body = 'actually sign up Ben instead';
    const messageId = await oneToOneText(seeded, body);
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: messageId,
        existingThread: true,
        now: NOW,
      },
      {
        planWriter: writer,
        changeReader: changeReader({
          verdict: 'change',
          childFirstName: 'Ben',
          sessionId: null,
          said: 'sign up Ben instead',
        }),
      },
    );
    expect(result.claimed).toBe(true);
    const row = await offer(recorded.id);
    expect(row.status).toBe('submitting');
    expect(row.childId).toBe(otherChildId);
    expect(row.authorizedSessionId).toBe('sat-0900');
    expect(row.authorizingMessageId).toBe(messageId);
    expect(await offerCount(seeded.familyId)).toBe(1);
  });

  it('a one-shot price change kills the yes and asks again with the model-written price', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 40, undefined, NOW);
    const recorded = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'swim-preschool',
      activityLabel: 'Preschool Swim',
      registrationUrl: URL,
      sessions: SESSIONS,
      approvedPriceCents: 9800,
      now: new Date(NOW.getTime() - 60 * 60_000),
    });
    if (!recorded.ok) throw new Error(recorded.reason);
    await stamped(seeded.familyId, seeded.parentUserId, recorded.id);
    const yesId = await oneToOneText(seeded, 'yes');
    expect(
      await markOffer(db.database, {
        offerId: recorded.id,
        familyId: seeded.familyId,
        from: 'pending',
        status: 'submitting',
        sessionId: 'sat-0900',
        messageId: yesId,
        now: NOW,
      }),
    ).toBe(true);

    const asks: Array<{ moment: string; shownPriceCents: number | null }> = [];
    const approvalAsk: SignupApprovalAskWriter = {
      write: vi.fn(async (facts) => {
        asks.push({ moment: facts.moment, shownPriceCents: facts.shownPriceCents });
        return { bubbles: ['model asked the new price'], attachLink: true };
      }),
    };
    const body = 'switch to the monday one';
    const result = await runAuthorizedSignup(
      db.database,
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        body,
        inboundChannelMessageId: await oneToOneText(seeded, body),
        existingThread: true,
        now: NOW,
      },
      {
        approvalAsk,
        changeReader: changeReader({
          verdict: 'change',
          childFirstName: null,
          sessionId: 'mon-1600',
          said: 'the monday one',
        }),
        transport: {
          async send() {
            return { providerMessageId: 'price-reask-1' };
          },
        } as never,
      },
    );
    expect(result.outcome).toBe('price_change');
    expect(asks).toEqual([{ moment: 'price_change', shownPriceCents: 12000 }]);
    const row = await offer(recorded.id);
    expect(row.status).toBe('pending');
    expect(row.authorizingMessageId).toBeNull();
    expect(row.approvedPriceCents).toBeNull();
    expect(row.authorizedSessionId).toBeNull();
    expect(row.proposedSessionId).toBe('mon-1600');
    expect(row.autoRegistration).toBeNull();
    expect(result.stamp).toEqual(expect.any(Function));
    expect(result.replies?.at(-1)).toBe(URL);
  });
});
