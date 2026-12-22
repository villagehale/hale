import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { loadFamilyMemory, rememberFamilyField, satisfyPlanWaiver } from './memory-store';

const KEY = Buffer.alloc(32, 4).toString('base64');
const NOW = new Date('2026-12-07T08:00:00.000Z');

let db: TestDb;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
  vi.unstubAllEnvs();
});

describe('family memory store', () => {
  it('keeps a street, an empty allergy note, and an encrypted emergency phone', async () => {
    const family = await seedFamily(db.database);
    const childId = await seedChild(db.database, family.familyId, 'Ada', 36);
    const base = {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      now: NOW,
    };
    await rememberFamilyField(db.database, {
      ...base,
      update: { field: 'street_address', value: '1 Main Street' },
    });
    await rememberFamilyField(db.database, {
      ...base,
      update: { field: 'allergy_notes', value: '' },
    });
    await rememberFamilyField(db.database, {
      ...base,
      update: {
        field: 'emergency_contact',
        value: { name: 'Sam', phone: '+14165550199', relationship: 'aunt' },
      },
    });
    const memory = await loadFamilyMemory(db.database, base);
    expect(memory.streetAddress).toBe('1 Main Street');
    expect(memory.allergyNotes).toBe('');
    expect(memory.emergencyContact).toEqual({
      name: 'Sam',
      phone: '+14165550199',
      relationship: 'aunt',
    });
    const [row] = await db.database
      .select({ phone: schema.familyEmergencyContacts.phoneEncrypted })
      .from(schema.familyEmergencyContacts)
      .where(eq(schema.familyEmergencyContacts.familyId, family.familyId));
    expect(row?.phone).not.toContain('416');
    expect(decryptString(row?.phone ?? '')).toBe('+14165550199');
    const again = await rememberFamilyField(db.database, {
      ...base,
      update: { field: 'street_address', value: '1 Main Street' },
    });
    expect(again.streetAddress).toBe('1 Main Street');
    expect(again.emergencyContact?.phone).toBe('+14165550199');
  });

  it('treats a plan waiver already accepted as known and stores it on the family', async () => {
    const family = await seedFamily(db.database);
    const childId = await seedChild(db.database, family.familyId, 'Ada', 36);
    const [offer] = await db.database
      .insert(schema.authorizedSignupOffers)
      .values({
        familyId: family.familyId,
        childId,
        parentUserId: family.parentUserId,
        activityKey: 'swim-preschool',
        registrationUrl:
          'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/1',
        providerHost: 'anc.ca.apm.activecommunities.com',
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
        planWaiverAccepted: true,
      })
      .returning({ id: schema.authorizedSignupOffers.id });
    if (!offer) throw new Error('offer insert returned no row');
    const loaded = await loadFamilyMemory(db.database, {
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
    });
    expect(loaded.waiverAccepted).toBeNull();
    const memory = await satisfyPlanWaiver(
      db.database,
      { familyId: family.familyId, offerId: offer.id, now: NOW },
      loaded,
    );
    expect(memory.waiverAccepted).toBe(true);
    const [row] = await db.database
      .select({ waiver: schema.families.activityWaiverAccepted })
      .from(schema.families)
      .where(eq(schema.families.id, family.familyId));
    expect(row?.waiver).toBe(true);
  });
});
