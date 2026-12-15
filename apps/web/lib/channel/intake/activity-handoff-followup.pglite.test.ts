import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityKeyFor } from '~/lib/signup/offer-from-facts';
import { recordSignupOffer } from '~/lib/signup/store';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { intakeActivityReply } from './activity-handoff';

const NOW = new Date('2026-12-15T08:04:30.000Z');
const ENROLL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/enroll/208717';
const FOLLOW_UP = 'So can you sign Leo up for the class I sent?';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(() => {
  vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
  vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', '');
  vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_ENABLED', '');
  vi.stubEnv('AUTHORIZED_SIGNUP_FAMILIES', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Toronto: the follow-up after the parent signed in', () => {
  it('writes a follow-up offer on the family, with a session a writer can name', async () => {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Leo', 84, undefined, NOW);
    // The enroll link on the first text opened an offer that stopped at the login.
    const first = await recordSignupOffer(db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: activityKeyFor(ENROLL),
      activityLabel: null,
      registrationUrl: ENROLL,
      sessions: [
        { id: '208717', label: '208717', startsAt: '', endsAt: '', full: false, priceCents: null },
      ],
      approvedPriceCents: null,
      now: NOW,
    });
    if (!first.ok) throw new Error(first.reason);
    await db.database
      .update(schema.authorizedSignupOffers)
      .set({ status: 'handed_back' })
      .where(eq(schema.authorizedSignupOffers.id, first.id));

    const seen: { label: string | undefined; activityLabel: string | null | undefined }[] = [];
    const offer = await intakeActivityReply(
      {
        parentWords: FOLLOW_UP,
        remembered: ENROLL,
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
        readActivity: async () => {
          throw new Error('page read');
        },
        readTerms: async () => {
          throw new Error('page read');
        },
        offerWriter: {
          // Stands in for the real writer: it can only name a session whose label is not
          // the parent's own sentence.
          write: async (facts) => {
            const label = facts.sessions[0]?.label;
            seen.push({ label, activityLabel: facts.activityLabel });
            if (!label || FOLLOW_UP.includes(label)) return null;
            return 'Leo can go in this class. Reply yes and I will continue. ' + facts.registrationUrl;
          },
        },
      },
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(offer && 'offerId' in offer ? offer.offerId : null).toBeTruthy();
    const rows = await db.database
      .select({
        id: schema.authorizedSignupOffers.id,
        familyId: schema.authorizedSignupOffers.familyId,
        status: schema.authorizedSignupOffers.status,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(rows.some((row) => row.status === 'pending')).toBe(true);
  });
});
