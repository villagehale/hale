import { randomBytes } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import {
  PROVIDER_SESSION_TTL_MS,
  type RemoteProfileDeleter,
  deleteProviderSession,
  loadProviderSession,
  recordBrowserUseProfile,
  remoteProfileDeleterFromEnv,
  storeProviderSession,
  sweepExpiredProviderSessions,
} from './vault';

const CAPTURED = new Date('2026-10-20T15:00:00.000Z');
const STATE = {
  cookies: [{ name: 'JSESSIONID', value: 'cookie-secret-fixture', domain: '.perfectmind.com' }],
  origins: [],
};

describe('provider session vault', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(() => {
    vi.stubEnv('APP_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
  });

  async function stored(host = 'cityofvaughan.perfectmind.com') {
    const family = await seedFamily(db.database);
    const result = await storeProviderSession(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      providerHost: host,
      storageState: STATE,
      capturedAt: CAPTURED,
    });
    if (!result.ok) throw new Error(result.reason);
    return { family, result };
  }

  it('stores the session encrypted with a 48 hour stamp and reads it back', async () => {
    const { family, result } = await stored('www.Example-Rec.test');
    const [row] = await db.database
      .select()
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(row?.providerHost).toBe('www.example-rec.test');
    expect(row?.storageStateCiphertext).not.toContain('cookie-secret-fixture');
    expect(row?.expiresAt.getTime()).toBe(CAPTURED.getTime() + PROVIDER_SESSION_TTL_MS);

    const loaded = await loadProviderSession(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      providerHost: 'WWW.example-rec.test',
      now: new Date(CAPTURED.getTime() + 60_000),
    });
    if (loaded.status !== 'ready') throw new Error(loaded.status);
    expect(loaded.session.storageState.cookies[0]?.value).toBe('cookie-secret-fixture');
    expect(loaded.session.browserUseProfileId).toBeNull();
  });

  it("does not open the other parent's session: it is not even decrypted", async () => {
    const { family, result } = await stored();
    const other = await seedFamily(db.database);
    const read = () =>
      loadProviderSession(db.database, {
        familyId: family.familyId,
        parentUserId: other.parentUserId,
        providerHost: 'cityofvaughan.perfectmind.com',
        now: new Date(CAPTURED.getTime() + 60_000),
      });
    expect(await read()).toEqual({ status: 'other_parent' });

    await db.database
      .update(schema.providerSignupSessions)
      .set({ storageStateCiphertext: 'not a ciphertext' })
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(await read()).toEqual({ status: 'other_parent' });
  });

  it("the other parent's session past its time is no session", async () => {
    const { family } = await stored();
    const other = await seedFamily(db.database);
    const read = await loadProviderSession(db.database, {
      familyId: family.familyId,
      parentUserId: other.parentUserId,
      providerHost: 'cityofvaughan.perfectmind.com',
      now: new Date(CAPTURED.getTime() + PROVIDER_SESSION_TTL_MS),
    });
    expect(read).toEqual({ status: 'absent' });
  });

  it('does not hand out a session past 48 hours', async () => {
    const { family } = await stored();
    const loaded = await loadProviderSession(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      providerHost: 'cityofvaughan.perfectmind.com',
      now: new Date(CAPTURED.getTime() + PROVIDER_SESSION_TTL_MS),
    });
    expect(loaded).toEqual({ status: 'absent' });
  });

  it('refuses a state that carries a password', async () => {
    const family = await seedFamily(db.database);
    const result = await storeProviderSession(db.database, {
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      providerHost: 'example-rec.test',
      storageState: { cookies: [{ name: 'password', value: 'x', domain: 'example-rec.test' }] },
      capturedAt: CAPTURED,
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_state' });
  });

  it("deletes the row and its remote profile once the parent says they're in", async () => {
    const { family, result } = await stored();
    await recordBrowserUseProfile(db.database, {
      sessionRowId: result.id,
      profileId: 'bu-p1',
      parentUserId: family.parentUserId,
      capturedAt: CAPTURED,
    });
    const deleted: string[] = [];
    const remote: RemoteProfileDeleter = {
      kind: 'api',
      deleteProfile: async (id) => {
        deleted.push(id);
      },
    };
    const outcome = await deleteProviderSession(
      db.database,
      { familyId: family.familyId, providerHost: 'cityofvaughan.perfectmind.com' },
      remote,
    );
    expect(outcome).toBe('deleted');
    expect(deleted).toEqual(['bu-p1']);
    const rows = await db.database
      .select()
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(rows).toHaveLength(0);
  });

  it('sweeps expired rows, and keeps a row whose remote profile it cannot delete yet', async () => {
    await db.database.delete(schema.providerSignupSessions);
    const plain = await stored('plain.example.test');
    const seeded = await stored('seeded.example.test');
    const failing = await stored('failing.example.test');
    await recordBrowserUseProfile(db.database, {
      sessionRowId: seeded.result.id,
      profileId: 'bu-seeded',
      parentUserId: seeded.family.parentUserId,
      capturedAt: CAPTURED,
    });
    await recordBrowserUseProfile(db.database, {
      sessionRowId: failing.result.id,
      profileId: 'bu-failing',
      parentUserId: failing.family.parentUserId,
      capturedAt: CAPTURED,
    });
    const fresh = await storeProviderSession(db.database, {
      familyId: plain.family.familyId,
      parentUserId: plain.family.parentUserId,
      providerHost: 'fresh.example.test',
      storageState: STATE,
      capturedAt: new Date(CAPTURED.getTime() + PROVIDER_SESSION_TTL_MS),
    });
    expect(fresh.ok).toBe(true);
    const after = new Date(CAPTURED.getTime() + PROVIDER_SESSION_TTL_MS + 1);

    const offline = await sweepExpiredProviderSessions(db.database, after, {
      kind: 'not_configured',
    });
    expect(offline).toEqual({ deleted: 1, remotePending: 2, remoteFailed: 0 });

    const online = await sweepExpiredProviderSessions(db.database, after, {
      kind: 'api',
      deleteProfile: async (id) => {
        if (id === 'bu-failing') throw new Error('502');
      },
    });
    expect(online).toEqual({ deleted: 1, remotePending: 0, remoteFailed: 1 });
    const left = await db.database
      .select({ host: schema.providerSignupSessions.providerHost })
      .from(schema.providerSignupSessions);
    expect(left.map((row) => row.host).sort()).toEqual([
      'failing.example.test',
      'fresh.example.test',
    ]);
  });

  function fakeDelete(status: number) {
    const calls: { method: string; url: string }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', url: String(url) });
      if (String(url).startsWith('https://api.browser-use.com/') && init?.method === 'DELETE') {
        return new Response(null, { status });
      }
      throw new Error(`unexpected ${init?.method ?? 'GET'}`);
    });
    return {
      calls,
      remote: remoteProfileDeleterFromEnv({ BROWSER_USE_API_KEY: 'test-key' }, fetchImpl),
    };
  }

  it('a recapture deletes the old remote profile before it replaces the row', async () => {
    const { family, result } = await stored('recapture.example-rec.test');
    await recordBrowserUseProfile(db.database, {
      sessionRowId: result.id,
      profileId: 'profile-old',
      parentUserId: family.parentUserId,
      capturedAt: CAPTURED,
    });
    const other = await seedFamily(db.database);
    await db.database.insert(schema.familyMembers).values({
      familyId: family.familyId,
      userId: other.parentUserId,
      role: 'co_parent',
    });
    const { calls, remote } = fakeDelete(204);
    const again = await storeProviderSession(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: other.parentUserId,
        providerHost: 'recapture.example-rec.test',
        storageState: {
          cookies: [{ name: 'SID', value: 'new-cookie', domain: '.example-rec.test' }],
        },
        capturedAt: new Date(CAPTURED.getTime() + 60_000),
      },
      remote,
    );
    expect(again.ok).toBe(true);
    expect(calls).toEqual([
      {
        method: 'DELETE',
        url: 'https://api.browser-use.com/api/v4/profiles/profile-old',
      },
    ]);
    const [row] = await db.database
      .select({
        parentUserId: schema.providerSignupSessions.parentUserId,
        browserUseProfileId: schema.providerSignupSessions.browserUseProfileId,
      })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(row).toEqual({ parentUserId: other.parentUserId, browserUseProfileId: null });
    const late = await recordBrowserUseProfile(db.database, {
      sessionRowId: result.id,
      profileId: 'profile-loaded-for-the-first-parent',
      parentUserId: family.parentUserId,
      capturedAt: CAPTURED,
    });
    expect(late).toBe(false);
    const [after] = await db.database
      .select({ browserUseProfileId: schema.providerSignupSessions.browserUseProfileId })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(after?.browserUseProfileId).toBeNull();
  });

  it('a recapture that Browser Use does not answer leaves the row the sweep owns', async () => {
    const { family, result } = await stored('pending.example-rec.test');
    await recordBrowserUseProfile(db.database, {
      sessionRowId: result.id,
      profileId: 'profile-kept',
      parentUserId: family.parentUserId,
      capturedAt: CAPTURED,
    });
    const refused = fakeDelete(503);
    const again = await storeProviderSession(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        providerHost: 'pending.example-rec.test',
        storageState: {
          cookies: [{ name: 'SID', value: 'replacement', domain: '.example-rec.test' }],
        },
        capturedAt: new Date(CAPTURED.getTime() + 60_000),
      },
      refused.remote,
    );
    expect(again).toEqual({ ok: false, reason: 'remote_pending' });
    const [row] = await db.database
      .select({
        browserUseProfileId: schema.providerSignupSessions.browserUseProfileId,
        capturedAt: schema.providerSignupSessions.capturedAt,
      })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(row?.browserUseProfileId).toBe('profile-kept');
    expect(row?.capturedAt).toEqual(CAPTURED);

    const swept = fakeDelete(204);
    const summary = await sweepExpiredProviderSessions(
      db.database,
      new Date(CAPTURED.getTime() + PROVIDER_SESSION_TTL_MS + 1),
      swept.remote,
    );
    expect(summary.deleted).toBeGreaterThanOrEqual(1);
    expect(swept.calls.some((call) => call.url.endsWith('/profiles/profile-kept'))).toBe(true);
    const left = await db.database
      .select({ id: schema.providerSignupSessions.id })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(left).toEqual([]);
  });

  it('a 404 from Browser Use counts as deleted and the row goes', async () => {
    const { family, result } = await stored('missing.example-rec.test');
    await recordBrowserUseProfile(db.database, {
      sessionRowId: result.id,
      profileId: 'profile-gone',
      parentUserId: family.parentUserId,
      capturedAt: CAPTURED,
    });
    const { calls, remote } = fakeDelete(404);
    const outcome = await deleteProviderSession(
      db.database,
      { familyId: family.familyId, providerHost: 'missing.example-rec.test' },
      remote,
    );
    expect(outcome).toBe('deleted');
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.url).toBe('https://api.browser-use.com/api/v4/profiles/profile-gone');
    const rows = await db.database
      .select({ id: schema.providerSignupSessions.id })
      .from(schema.providerSignupSessions)
      .where(eq(schema.providerSignupSessions.id, result.id));
    expect(rows).toEqual([]);
  });
});
