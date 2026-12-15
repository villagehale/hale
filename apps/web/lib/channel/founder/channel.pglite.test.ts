import { type Database, schema } from '@hale/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { resolveFounderChannel } from './channel';

const NOW = new Date('2026-12-15T13:00:00.000Z');

describe('resolveFounderChannel by FOUNDER_ALERT_FAMILY_ID', () => {
  let db: TestDb;
  let database: Database;

  beforeEach(async () => {
    db = await createTestDb();
    database = db.database;
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 5).toString('base64'));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.close();
  });

  async function seed(email: string | null, phone: string) {
    const [user] = await database
      .insert(schema.users)
      .values({ email, name: 'Parent', timezone: 'America/Toronto' })
      .returning({ id: schema.users.id });
    const [family] = await database
      .insert(schema.families)
      .values({ displayName: 'Family', onboardingStage: 'sms_active' })
      .returning({ id: schema.families.id });
    const userId = (user as { id: string }).id;
    const familyId = (family as { id: string }).id;
    await database.insert(schema.parentChannels).values({
      userId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: NOW,
    });
    return { userId, familyId };
  }

  it('reads the verified sms channel of the configured family when no user has the founder email, and falls back to the email path', async () => {
    const founder = await seed(null, '+14165550111');
    const byEmail = await seed('founder@villagehale.com', '+14165550133');
    vi.stubEnv('FOUNDER_ALERT_EMAIL', 'founder@villagehale.com');

    vi.stubEnv('FOUNDER_ALERT_FAMILY_ID', founder.familyId);
    expect(await resolveFounderChannel(database)).toEqual({
      userId: founder.userId,
      familyId: founder.familyId,
      phoneE164: '+14165550111',
    });

    vi.stubEnv('FOUNDER_ALERT_FAMILY_ID', '');
    expect(await resolveFounderChannel(database)).toEqual({
      userId: byEmail.userId,
      familyId: byEmail.familyId,
      phoneE164: '+14165550133',
    });
  });
});
