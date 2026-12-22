import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { PROVIDER_CREDENTIALS_ENABLED_ENV } from '../credentials/flag';
import { PROVIDER_CREDENTIALS_MASTER_KEY_ENV } from '../credentials/kms';
import { prepareAutoFill } from './fill';

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-07T08:00:00.000Z');
const HOST = 'anc.ca.apm.activecommunities.com';
const HTML = '<form>Child name Waiver</form>';

let db: TestDb;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv(PROVIDER_CREDENTIALS_ENABLED_ENV, 'true');
  vi.stubEnv(PROVIDER_CREDENTIALS_MASTER_KEY_ENV, KEY);
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

async function readyFamily() {
  const family = await seedFamily(db.database);
  const childId = await seedChild(db.database, family.familyId, 'Ada', 36, undefined, NOW);
  const [child] = await db.database
    .select({ dateOfBirth: schema.children.dateOfBirth })
    .from(schema.children)
    .where(eq(schema.children.id, childId));
  await db.database
    .update(schema.children)
    .set({ lastName: 'Lovelace', dobPrecision: 'exact', dateOfBirth: child?.dateOfBirth })
    .where(eq(schema.children.id, childId));
  return { ...family, childId };
}

async function offerFor(
  family: { familyId: string; parentUserId: string; childId: string },
  waiverAccepted: boolean,
) {
  const [offer] = await db.database
    .insert(schema.authorizedSignupOffers)
    .values({
      familyId: family.familyId,
      childId: family.childId,
      parentUserId: family.parentUserId,
      activityKey: `swim-${waiverAccepted ? 'yes' : 'no'}`,
      registrationUrl: `https://${HOST}/toronto/activity/search/detail/1`,
      providerHost: HOST,
      sessions: [
        {
          id: 'sat-0900',
          label: 'Sat 9:00',
          startsAt: '2027-01-09T14:00:00.000Z',
          endsAt: '2027-01-09T14:45:00.000Z',
          full: false,
          priceCents: 9800,
        },
      ],
      planWaiverAccepted: waiverAccepted,
    })
    .returning({ id: schema.authorizedSignupOffers.id });
  if (!offer) throw new Error('offer insert returned no row');
  return offer.id;
}

describe('plan waiver already accepted', () => {
  it('asks for the waiver when the plan has not accepted it', async () => {
    const family = await readyFamily();
    const offerId = await offerFor(family, false);
    const prepared = await prepareAutoFill(db.database, {
      familyId: family.familyId,
      childId: family.childId,
      parentUserId: family.parentUserId,
      html: HTML,
      streetRequired: false,
      alreadyApproved: true,
      state: null,
      messageId: null,
      activityKey: 'swim-no',
      providerHost: HOST,
      now: NOW,
      offerId,
    });
    expect(prepared.action).toBe('ask');
    if (prepared.action !== 'ask') return;
    expect(prepared.field).toBe('waiver');
    expect(prepared.state.pendingField).toBe('waiver');
  });

  it('advances past waiver without asking again when plan_waiver_accepted is true', async () => {
    const family = await readyFamily();
    const offerId = await offerFor(family, true);
    const prepared = await prepareAutoFill(db.database, {
      familyId: family.familyId,
      childId: family.childId,
      parentUserId: family.parentUserId,
      html: HTML,
      streetRequired: false,
      alreadyApproved: true,
      state: null,
      messageId: null,
      activityKey: 'swim-yes',
      providerHost: HOST,
      now: NOW,
      offerId,
    });
    expect(prepared.action).not.toBe('ask');
    expect(prepared.state.pendingField).not.toBe('waiver');
    const [row] = await db.database
      .select({ waiver: schema.families.activityWaiverAccepted })
      .from(schema.families)
      .where(eq(schema.families.id, family.familyId));
    expect(row?.waiver).toBe(true);
  });
});
