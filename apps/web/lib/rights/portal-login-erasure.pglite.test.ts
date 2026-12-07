import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordBrowserUseProfile, storeProviderSession } from '~/lib/signup/browser-use/vault';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { runDeletionSweep } from './delete';

/**
 * VIL-844. A household erasure deletes the Browser Use profile before the row
 * goes. When Browser Use will not answer, the family stays and #ops is paged.
 * No email.
 */

const NOW = new Date('2026-11-30T15:00:00.000Z');
const PAST = new Date('2026-11-01T15:00:00.000Z');
const HOST = 'erase.example-rec.test';
const PROFILE = 'profile-erasure';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.test/ops-fixture');
  vi.stubEnv('BROWSER_USE_API_KEY', '');
  vi.stubEnv('SIGNUP_VERIFIED_CONFIRMATION_ENABLED', '');
  vi.stubEnv('BROWSER_USE_SIGNUP_PAYMENT_ENABLED', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.exec('truncate table families, users, rate_limits cascade');
});

function stubFetch(deleteStatus: number | 'absent') {
  const calls: { method: string; url: string; body: string }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const target = String(url);
    calls.push({ method: init?.method ?? 'GET', url: target, body: String(init?.body ?? '') });
    if (
      deleteStatus !== 'absent' &&
      target.startsWith('https://api.browser-use.com/') &&
      init?.method === 'DELETE'
    ) {
      return new Response(null, { status: deleteStatus });
    }
    if (target === 'https://hooks.slack.test/ops-fixture') {
      return new Response('ok', { status: 200 });
    }
    throw new Error('unexpected fetch');
  });
  return calls;
}

async function dueFamilyWithLogin(): Promise<{ familyId: string }> {
  const family = await seedFamily(db.database, 'Erasure Household');
  await db.database
    .update(schema.families)
    .set({ scheduledDeletionAt: PAST })
    .where(eq(schema.families.id, family.familyId));
  const stored = await storeProviderSession(db.database, {
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    providerHost: HOST,
    storageState: { cookies: [{ name: 'SID', value: 'c', domain: `.${HOST}` }] },
    capturedAt: NOW,
  });
  if (!stored.ok) throw new Error(stored.reason);
  const [session] = await db.database
    .select({ capturedAt: schema.providerSignupSessions.capturedAt })
    .from(schema.providerSignupSessions)
    .where(eq(schema.providerSignupSessions.id, stored.id));
  await recordBrowserUseProfile(db.database, {
    sessionRowId: stored.id,
    profileId: PROFILE,
    parentUserId: family.parentUserId,
    capturedAt: session?.capturedAt as Date,
  });
  return { familyId: family.familyId };
}

async function familyStill(familyId: string): Promise<boolean> {
  const rows = await db.database
    .select({ id: schema.families.id })
    .from(schema.families)
    .where(eq(schema.families.id, familyId));
  return rows.length > 0;
}

async function profileOnRow(): Promise<string | null> {
  const [row] = await db.database
    .select({ profile: schema.providerSignupSessions.browserUseProfileId })
    .from(schema.providerSignupSessions);
  return row?.profile ?? null;
}

function slackText(calls: { url: string; body: string }[]): string {
  return calls.find((call) => call.url === 'https://hooks.slack.test/ops-fixture')?.body ?? '';
}

function noEmail(calls: { url: string }[]): void {
  expect(
    calls.some((call) => /resend|sendgrid|postmark|mailgun|ses\.amazonaws/i.test(call.url)),
  ).toBe(false);
}

describe('erasure deletes a portal login before the row goes', () => {
  it('deletes the remote profile, then the family, and sends no email', async () => {
    vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
    const { familyId } = await dueFamilyWithLogin();
    const calls = stubFetch(204);
    const summary = await runDeletionSweep(db.database, NOW, async () => {});
    expect(summary.erased).toBe(1);
    expect(summary.portalLogins).toEqual({
      unanswered: 0,
      notConfigured: 0,
      page: 'nothing_to_page',
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toContain(
      `DELETE https://api.browser-use.com/api/v4/profiles/${PROFILE}`,
    );
    expect(slackText(calls)).toBe('');
    noEmail(calls);
    expect(await familyStill(familyId)).toBe(false);
    expect(await profileOnRow()).toBeNull();
  });

  it('counts a 404 as already deleted', async () => {
    vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
    const { familyId } = await dueFamilyWithLogin();
    const calls = stubFetch(404);
    const summary = await runDeletionSweep(db.database, NOW, async () => {});
    expect(summary.erased).toBe(1);
    expect(summary.portalLogins.unanswered).toBe(0);
    expect(calls.some((call) => call.method === 'DELETE' && call.url.endsWith(`/${PROFILE}`))).toBe(
      true,
    );
    noEmail(calls);
    expect(await familyStill(familyId)).toBe(false);
  });

  it('waits and pages #ops, with no email, when Browser Use will not answer', async () => {
    vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
    const { familyId } = await dueFamilyWithLogin();
    const waiting = stubFetch(503);
    const held = await runDeletionSweep(db.database, NOW, async () => {});
    expect(held.erased).toBe(0);
    expect(held.portalLogins).toMatchObject({ unanswered: 1, page: 'paged' });
    expect(await familyStill(familyId)).toBe(true);
    expect(await profileOnRow()).toBe(PROFILE);
    const text = slackText(waiting);
    expect(text).toContain('site erasure_portal_login');
    expect(text).toContain('reason unanswered');
    expect(text).not.toContain(PROFILE);
    expect(text).not.toContain(familyId);
    noEmail(waiting);

    vi.unstubAllGlobals();
    const done = stubFetch(204);
    const erased = await runDeletionSweep(db.database, NOW, async () => {});
    expect(erased).toMatchObject({ erased: 1, portalLogins: { unanswered: 0 } });
    expect(done.some((call) => call.method === 'DELETE' && call.url.endsWith(`/${PROFILE}`))).toBe(
      true,
    );
    expect(await familyStill(familyId)).toBe(false);
  });

  it('pages not_configured and does not call Browser Use when the key is unset', async () => {
    const { familyId } = await dueFamilyWithLogin();
    const calls = stubFetch('absent');
    const summary = await runDeletionSweep(db.database, NOW, async () => {});
    expect(summary.erased).toBe(0);
    expect(summary.portalLogins).toMatchObject({ notConfigured: 1, page: 'paged' });
    expect(calls.some((call) => call.url.includes('browser-use.com'))).toBe(false);
    expect(slackText(calls)).toContain('reason not_configured');
    noEmail(calls);
    expect(await familyStill(familyId)).toBe(true);
    expect(await profileOnRow()).toBe(PROFILE);
  });
});
