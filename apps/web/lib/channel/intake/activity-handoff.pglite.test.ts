import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanReader, PlanReading } from '~/lib/signup/plan/reader';
import type { PlanReplyFacts, PlanReplyWriter } from '~/lib/signup/plan/writer';
import { runAuthorizedSignup } from '~/lib/signup/run';
import { sentSignupText } from '~/lib/signup/sent-text.fixture';
import { loadLastAsked } from '~/lib/signup/store';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { intakeActivityReply, keepIntakeActivityOffer } from './activity-handoff';

const NOW = new Date('2026-12-14T15:00:00.000Z');
const OPENS = '2026-12-20T12:00:00.000Z';
const PAGE = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';
const ACTIVITY = {
  name: 'Wednesday soccer',
  priceCents: 2208,
  opensAt: OPENS,
  sessions: [
    {
      id: 'wed-1630',
      label: 'Wednesday soccer',
      startsAt: '2027-03-17T16:30:00',
      endsAt: '2027-03-17T17:30:00',
      full: false,
      priceCents: 2208,
    },
  ],
};
const APPROVE: PlanReading = {
  verdict: 'approve',
  choiceIds: ['wed-1630'],
  maxPriceCents: 2208,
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
  vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
  vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
  vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function offeredFamily() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Leo', 84, undefined, NOW);
  const planWriter: PlanReplyWriter = {
    write: vi.fn(async () => "Wednesday soccer is at 4:30pm. I'll fill it in and stop at payment."),
  };
  const offer = await intakeActivityReply(
    {
      parentWords: `sign Leo up ${PAGE}`,
      signupAsk: true,
      childName: 'Leo',
      language: 'en',
      now: NOW,
      timeZone: 'America/Toronto',
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      database: db.database,
    },
    {
      readActivity: async () => ACTIVITY,
      readTerms: async () => null,
      planWriter,
    },
  );
  if (!offer || !('offerId' in offer) || !offer.offerId) {
    throw new Error('offeredFamily: the intake did not record an offer');
  }
  return { ...seeded, childId, offerId: offer.offerId };
}

async function yes(familyId: string, parentUserId: string) {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId,
      parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: 'yes',
      inGroup: false,
      sentAt: new Date(NOW.getTime() + 60_000),
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('yes: no inbound row');
  const planReader: PlanReader = { read: vi.fn(async () => APPROVE) };
  const planWriter: PlanReplyWriter = {
    write: vi.fn(async () => "I'll fill it in and stop at payment."),
  };
  return runAuthorizedSignup(
    db.database,
    {
      familyId,
      parentUserId,
      body: 'yes',
      inboundChannelMessageId: row.id,
      existingThread: true,
      now: new Date(NOW.getTime() + 60_000),
    },
    { planReader, planWriter },
  );
}

describe('an intake class link, then a connect card, then yes', () => {
  it('stays unnamed when the offer text is never stamped', async () => {
    const family = await offeredFamily();
    const asked = await loadLastAsked(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
    });
    expect(asked.status).toBe('none');
    const result = await yes(family.familyId, family.parentUserId);
    expect(result.outcome).toBe('plan_unnamed');
  });

  it('approves the plan after the offer is stamped and a connect card follows', async () => {
    const family = await offeredFamily();
    const messageId = await sentSignupText(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      sentAt: NOW,
    });
    await keepIntakeActivityOffer(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      offerId: family.offerId,
      channelMessageId: messageId,
    });
    await db.database.insert(schema.channelMessages).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'reply',
      status: 'queued',
      body: 'Connect Gmail and your calendar: https://accounts.google.com/o/oauth2/v2/auth?client_id=hale',
      sentAt: new Date(NOW.getTime() + 1_000),
    });
    const asked = await loadLastAsked(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
    });
    expect(asked.status).toBe('asked');
    const result = await yes(family.familyId, family.parentUserId);
    expect(result.outcome).toBe('plan_approved');
    expect(result.claimed).toBe(true);
    const [row] = await db.database
      .select({ status: schema.authorizedSignupOffers.status })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, family.offerId));
    expect(row?.status).toBe('planned');
  });

  it('finds the class and records no ask while the family is off the signup list', async () => {
    const seeded = await seedFamily(db.database);
    await seedChild(db.database, seeded.familyId, 'Leo', 84, undefined, NOW);
    vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', 'someone-else');
    const seen: PlanReplyFacts[] = [];
    const offer = await intakeActivityReply(
      {
        parentWords: `sign Leo up ${PAGE}`,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: NOW,
        timeZone: 'America/Toronto',
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        database: db.database,
      },
      {
        readActivity: async () => ACTIVITY,
        readTerms: async () => null,
        planWriter: {
          write: async (facts) => {
            seen.push(facts);
            return 'Wednesday soccer is on the page. I can help you sign up soon.';
          },
        },
      },
    );
    const rows = await db.database
      .select({ id: schema.authorizedSignupOffers.id })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(rows).toEqual([]);
    expect(seen[0]?.signupLater).toBe(true);
    expect(seen[0]?.activityLabel).toBe('Wednesday soccer');
    expect(offer && 'body' in offer && offer.body).toContain('soon');
    if (offer && 'body' in offer) expect(offer.offerId).toBeUndefined();
  });
});

const ENROLL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/enroll/208717';

describe('an enroll link', () => {
  it('stores the offer on the family without reading the page', async () => {
    const seeded = await seedFamily(db.database);
    await seedChild(db.database, seeded.familyId, 'Leo', 84, undefined, NOW);
    const readActivity = vi.fn(async () => {
      throw new Error('page read');
    });
    const offer = await intakeActivityReply(
      {
        parentWords: `swim for Leo ${ENROLL}`,
        signupAsk: true,
        childName: 'Leo',
        language: 'en',
        now: NOW,
        timeZone: 'America/Toronto',
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        database: db.database,
      },
      {
        readActivity,
        readTerms: async () => {
          throw new Error('page read');
        },
        offerWriter: {
          write: async (facts) =>
            `${facts.childFirstName} — ${facts.sessions[0]?.label}. I'll fill it in and stop at payment. ${facts.registrationUrl}`,
        },
      },
    );
    expect(readActivity).not.toHaveBeenCalled();
    if (!offer || !('offerId' in offer) || !offer.offerId) {
      throw new Error('enroll link: no offer stored');
    }
    const [row] = await db.database
      .select({
        familyId: schema.authorizedSignupOffers.familyId,
        registrationUrl: schema.authorizedSignupOffers.registrationUrl,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(row?.familyId).toBe(seeded.familyId);
    expect(row?.registrationUrl).toBe(ENROLL);
  });
});
