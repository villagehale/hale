import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from '~/lib/signup/credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '~/lib/signup/credentials/kms';
import { lookupLoginLink, mintFreshLoginLink } from '~/lib/signup/login-link/store';
import { recordSignupOffer } from '~/lib/signup/store';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';

const harness = vi.hoisted(() => ({ db: undefined as unknown as TestDb }));
vi.mock('~/lib/db', () => ({ db: () => harness.db.database }));

import { POST } from './route';

const HOST = 'haltonhills.perfectmind.com';

beforeAll(async () => {
  harness.db = await createTestDb();
});
afterAll(async () => {
  await harness.db.close();
});
beforeEach(() => {
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, Buffer.alloc(32, 9).toString('base64'));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function save(code: string, body: Record<string, unknown>) {
  return POST(
    new Request(`https://app.example.test/api/signup/l/${code}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ code }) },
  );
}

describe('POST /api/signup/l/<code>', () => {
  it('a bad authenticator key is a fixable 400 that leaves the card live until a good save', async () => {
    const seeded = await seedFamily(harness.db.database);
    const minted = await mintFreshLoginLink(harness.db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: null,
      providerHost: HOST,
      purpose: {
        kind: 'login_ask',
        sessionLabel: null,
        opensAt: { local: 'Tuesday, December 1, 2026 at 7:00 a.m.', timeZone: 'America/Toronto' },
        card: null,
      },
      now: new Date(),
    });
    const code = minted.url.split('/').pop() as string;

    const bad = await save(code, {
      username: 'parent-login',
      password: 'fixture-pass',
      totpSeed: 'not a key!',
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'totp' });
    expect(await lookupLoginLink(harness.db.database, code, new Date())).toMatchObject({
      ok: true,
    });

    const good = await save(code, { username: 'parent-login', password: 'fixture-pass' });
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ saved: true, host: HOST });
    expect(await lookupLoginLink(harness.db.database, code, new Date())).toEqual({
      ok: false,
      reason: 'used',
    });
  });

  it('a saved login lifts a needs_login wait and leaves any other wait', async () => {
    const now = new Date();
    const seeded = await seedFamily(harness.db.database);
    const childId = await seedChild(
      harness.db.database,
      seeded.familyId,
      'Ada',
      40,
      undefined,
      now,
    );
    const offer = await recordSignupOffer(harness.db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'swim-preschool',
      registrationUrl: `https://${HOST}/register`,
      sessions: [
        {
          id: 'sat-0900',
          label: 'Preschool Swim Sat 9:00',
          startsAt: '2027-01-09T14:00:00.000Z',
          endsAt: '2027-01-09T14:45:00.000Z',
          full: false,
          priceCents: 9800,
        },
      ],
      approvedPriceCents: null,
      now,
    });
    if (!offer.ok) throw new Error(offer.reason);
    const offers = schema.authorizedSignupOffers;
    await harness.db.database
      .update(offers)
      .set({
        status: 'planned',
        planAvailability: { kind: 'needs_login' },
        planAvailabilityAt: now,
      })
      .where(eq(offers.id, offer.id));
    const minted = await mintFreshLoginLink(harness.db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: offer.id,
      providerHost: HOST,
      purpose: { kind: 'login_ask', sessionLabel: null, opensAt: null, card: null },
      now,
    });
    const code = minted.url.split('/').pop() as string;
    const saved = await save(code, { username: 'parent-login', password: 'fixture-pass' });
    expect(saved.status).toBe(200);
    const [row] = await harness.db.database
      .select({ availability: offers.planAvailability, status: offers.status })
      .from(offers)
      .where(eq(offers.id, offer.id));
    expect(row).toEqual({ availability: null, status: 'planned' });

    const other = await recordSignupOffer(harness.db.database, {
      familyId: seeded.familyId,
      childId,
      parentUserId: seeded.parentUserId,
      activityKey: 'gym-preschool',
      registrationUrl: 'https://other.example-rec.test/register',
      sessions: [
        {
          id: 'sat-1000',
          label: 'Gym Sat 10:00',
          startsAt: '2027-01-09T15:00:00.000Z',
          endsAt: '2027-01-09T15:45:00.000Z',
          full: false,
          priceCents: 9800,
        },
      ],
      approvedPriceCents: null,
      now,
    });
    if (!other.ok) throw new Error(other.reason);
    await harness.db.database
      .update(offers)
      .set({
        status: 'planned',
        planAvailability: { kind: 'options_mismatch', choices: [] },
        planAvailabilityAt: now,
      })
      .where(eq(offers.id, other.id));
    const mismatch = await mintFreshLoginLink(harness.db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      offerId: other.id,
      providerHost: 'other.example-rec.test',
      purpose: { kind: 'account_prep', sessionLabel: null, opensAt: null, card: null },
      now,
    });
    const mismatchCode = mismatch.url.split('/').pop() as string;
    expect(
      (await save(mismatchCode, { username: 'parent-login', password: 'fixture-pass' })).status,
    ).toBe(200);
    const [kept] = await harness.db.database
      .select({ availability: offers.planAvailability })
      .from(offers)
      .where(eq(offers.id, other.id));
    expect(kept?.availability).toMatchObject({ kind: 'options_mismatch' });
  });
});
