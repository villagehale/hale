import { schema } from '@hale/db';
import { isNull } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { createSession } from './session';

/**
 * A burst used to lose the second insert: onConflictDoNothing returned no row
 * and createSession threw. Both callers now receive the one open session.
 */

const PHONE = '+14165550161';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await db.exec('truncate table sms_intake_sessions cascade');
});

describe('createSession', () => {
  it('returns the same open session to two callers at once', async () => {
    const [first, second] = await Promise.all([
      createSession(db.database, {
        phoneE164: PHONE,
        state: 'awaiting_details',
        sourceCode: null,
      }),
      createSession(db.database, {
        phoneE164: PHONE,
        state: 'awaiting_details',
        sourceCode: null,
      }),
    ]);
    expect(first.id).toBe(second.id);
    const open = await db.database
      .select({ id: schema.smsIntakeSessions.id })
      .from(schema.smsIntakeSessions)
      .where(isNull(schema.smsIntakeSessions.closedAt));
    expect(open).toHaveLength(1);
  });
});
