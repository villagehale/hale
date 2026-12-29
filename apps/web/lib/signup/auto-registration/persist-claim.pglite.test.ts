import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { REGISTRATION_PLAN_RUN_ENABLED_ENV } from '../plan/flag';
import { approveSignupPlan, claimDuePlan } from '../plan/store';
import { recordSignupOffer } from '../store';
import { freshAutoRun } from './flow';
import { savePersistedAuto } from './persist';

const NOW = new Date('2026-12-29T18:11:22.000Z');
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

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv(REGISTRATION_PLAN_RUN_ENABLED_ENV, 'true');
});

async function plannedOffer() {
  const seeded = await seedFamily(db.database);
  const childId = await seedChild(db.database, seeded.familyId, 'Ada', 48, undefined, NOW);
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
  const approved = await approveSignupPlan(db.database, {
    offerId: offer.id,
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    messageId: `msg-${offer.id}`,
    choiceIds: ['205038-tue-1845'],
    maxPriceCents: 6210,
    opensAt: NOW,
    waiverAccepted: true,
    alreadyOpen: true,
    now: NOW,
  });
  expect(approved).toEqual({ ok: true });
  return { ...seeded, offerId: offer.id };
}

describe('releasing a persisted auto claim', () => {
  it('does not reset a plan the sweep already claimed', async () => {
    const f = await plannedOffer();
    const claimed = await claimDuePlan(db.database, { now: NOW, leadMs: 0, leaseMs: 60_000 });
    expect(claimed).toMatchObject({ offerId: f.offerId });
    const [before] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        planResume: schema.authorizedSignupOffers.planResume,
        planLeaseUntil: schema.authorizedSignupOffers.planLeaseUntil,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(before?.status).toBe('submitting');
    expect(before?.planResume).not.toBeNull();
    expect(before?.planLeaseUntil).not.toBeNull();

    await savePersistedAuto(db.database, {
      offerId: f.offerId,
      familyId: f.familyId,
      parentUserId: f.parentUserId,
      state: {
        ...freshAutoRun(),
        phase: 'awaiting_field',
        parentSaidYes: true,
        pendingField: 'child_last_name',
        asked: ['child_last_name'],
        actions: ['yes'],
      },
      required: ['child_last_name'],
      now: NOW,
      releaseClaim: true,
    });

    const [after] = await db.database
      .select({
        status: schema.authorizedSignupOffers.status,
        planResume: schema.authorizedSignupOffers.planResume,
        planLeaseUntil: schema.authorizedSignupOffers.planLeaseUntil,
        autoRegistration: schema.authorizedSignupOffers.autoRegistration,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.id, f.offerId));
    expect(after?.status).toBe('submitting');
    expect(after?.planResume).toEqual(before?.planResume);
    expect(after?.planLeaseUntil).toEqual(before?.planLeaseUntil);
    expect(after?.autoRegistration).toMatchObject({ phase: 'awaiting_field' });
  });
});
