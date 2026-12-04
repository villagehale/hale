import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily, seedIntegration } from '~/lib/testing/pglite';
import { pageFailureAlerts } from './failure-page';
import {
  GOOGLE_OAUTH_USER_PAGE_AT,
  countActiveGoogleUsers,
  noteGoogleOauthUsers,
} from './google-oauth-cap';
import { aggregateOpsDaily, composeOpsDailyPost } from './ops-daily';

/**
 * The unverified-app user count on the daily #ops post, and the one page at 80.
 * Invented households only. The Slack post is faked at pageOps's port.
 */

const KEY = Buffer.alloc(32, 8).toString('base64');
const NOW = new Date('2026-12-04T13:14:00Z');

let db: TestDb;
const posted: string[] = [];
const post = async (text: string) => {
  posted.push(text);
  return 'sent' as const;
};

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LINQ_API_KEY', '');
  vi.stubEnv('PREVIEW_CAPTURE_TRANSPORT', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  db = await createTestDb();
});

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.close();
});

describe('countActiveGoogleUsers', () => {
  it('counts a user once across Gmail and Calendar, and leaves other rows out', async () => {
    const both = await seedFamily(db.database, 'Both Grants');
    const calendar = await seedFamily(db.database, 'Calendar Only');
    const drive = await seedFamily(db.database, 'Drive Only');
    const revoked = await seedFamily(db.database, 'Revoked Grant');
    const connecting = await seedFamily(db.database, 'Still Connecting');

    await seedIntegration(db.database, both.familyId, both.parentUserId, 'gmail');
    await seedIntegration(db.database, both.familyId, both.parentUserId, 'gcal');
    await seedIntegration(db.database, calendar.familyId, calendar.parentUserId, 'gcal');
    await seedIntegration(db.database, drive.familyId, drive.parentUserId, 'gdrive');
    const revokedId = await seedIntegration(
      db.database,
      revoked.familyId,
      revoked.parentUserId,
      'gmail',
    );
    await db.database
      .update(schema.integrations)
      .set({ status: 'revoked' })
      .where(eq(schema.integrations.id, revokedId));
    await db.database.insert(schema.integrations).values({
      familyId: connecting.familyId,
      userId: connecting.parentUserId,
      provider: 'gmail',
      status: 'connecting',
    });

    expect(await countActiveGoogleUsers(db.database)).toBe(2);

    const report = await aggregateOpsDaily(db.database, NOW, {
      countApi: async () => ({ status: 'not_configured' }),
    });
    expect(report.googleUsers).toBe(2);
    expect(composeOpsDailyPost(report)).toContain('Google connections: 2 active users');
  });
});

describe('the page at 80', () => {
  it('pages once at 80, keeps that page through the sweep, and re-arms below it', async () => {
    expect(GOOGLE_OAUTH_USER_PAGE_AT).toBe(80);
    posted.length = 0;

    expect(await noteGoogleOauthUsers(db.database, 79, { post, now: NOW })).toBe('below');
    expect(posted).toEqual([]);

    expect(await noteGoogleOauthUsers(db.database, 80, { post, now: NOW })).toBe('paged');
    expect(posted).toEqual(['Hale: ops page. site google_oauth_users. count 80.']);

    expect(await noteGoogleOauthUsers(db.database, 96, { post, now: NOW })).toBe('already_paged');
    expect(posted).toHaveLength(1);

    const later = new Date('2026-12-20T13:14:00Z');
    await pageFailureAlerts(db.database, { post, now: later });
    expect(await noteGoogleOauthUsers(db.database, 96, { post, now: later })).toBe('already_paged');
    expect(posted).toEqual(['Hale: ops page. site google_oauth_users. count 80.']);

    expect(await noteGoogleOauthUsers(db.database, 79, { post, now: later })).toBe('below');
    expect(await noteGoogleOauthUsers(db.database, 80, { post, now: later })).toBe('paged');
    expect(posted).toEqual([
      'Hale: ops page. site google_oauth_users. count 80.',
      'Hale: ops page. site google_oauth_users. count 80.',
    ]);
  });
});
