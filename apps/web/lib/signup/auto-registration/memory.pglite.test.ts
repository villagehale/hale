import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { loadFamilyMemory, rememberFamilyField } from './memory-store';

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
});
