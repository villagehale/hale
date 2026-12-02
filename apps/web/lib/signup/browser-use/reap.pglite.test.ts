import { randomUUID } from 'node:crypto';
import { type AuthorizedSignupPlanResume, schema } from '@hale/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import type { CloudBrowser } from './reap';
import { browserUseReapApi, reapOrphanBrowsers } from './reap';

/**
 * Mocked fetch only. Ownership is the real rows; nothing leaves the process.
 */
const NOW = new Date('2026-10-25T14:00:00.000Z');
const FUTURE = new Date(NOW.getTime() + 10 * 60_000);
const PAST = new Date(NOW.getTime() - 60_000);

function paying(
  browserId: string,
  sessionId: string,
  holdExpiresAt: string | null,
): AuthorizedSignupPlanResume {
  return {
    phase: 'paying',
    runId: `run-${browserId}`,
    sessionId,
    browserId,
    choiceIndex: 0,
    cartTotalCents: 1000,
    holdExpiresAt,
    costUsd: null,
  };
}

function takeover(input: {
  browserId: string;
  sessionId: string;
  expiresAt: string;
  doneAt: string | null;
  lapsedAt: string | null;
}): AuthorizedSignupPlanResume {
  return {
    phase: 'takeover',
    runId: `run-${input.browserId}`,
    sessionId: input.sessionId,
    browserId: input.browserId,
    purpose: 'sign_in',
    loginLinkId: randomUUID(),
    expiresAt: input.expiresAt,
    round: 1,
    doneAt: input.doneAt,
    lapsedAt: input.lapsedAt,
  };
}

describe('reap orphan browsers', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });

  async function offer(status: string, planResume: AuthorizedSignupPlanResume, host: string) {
    const family = await seedFamily(db.database);
    const childId = await seedChild(db.database, family.familyId, 'Kid', 36, undefined, NOW);
    await db.database.insert(schema.authorizedSignupOffers).values({
      familyId: family.familyId,
      childId,
      parentUserId: family.parentUserId,
      activityKey: 'swim',
      registrationUrl: `https://${host}/swim`,
      sessions: [],
      providerHost: host,
      status,
      planResume,
    });
    return family;
  }

  async function link(browserId: string, expiresAt: Date, consumedAt: Date | null) {
    const family = await seedFamily(db.database);
    await db.database.insert(schema.providerLoginLinks).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      providerHost: `${browserId}.example`,
      tokenHash: `token-${browserId}`,
      browserId,
      expiresAt,
      consumedAt,
    });
  }

  it('stops orphans and keeps live runs and unexpired holds', async () => {
    await offer(
      'submitting',
      {
        phase: 'signup',
        runId: 'run-live',
        sessionId: 'sess-live',
        browserId: 'br-live',
      },
      'live.example',
    );
    await offer(
      'submitting',
      {
        phase: 'signup',
        runId: 'run-session',
        sessionId: 'sess-only',
        browserId: null,
      },
      'session.example',
    );
    await offer(
      'submitting',
      paying('br-paying-live', 'sess-paying-live', PAST.toISOString()),
      'paying-live.example',
    );
    await offer(
      'handed_back',
      paying('br-hold', 'sess-hold', FUTURE.toISOString()),
      'hold.example',
    );
    await offer(
      'handed_back',
      paying('br-expired', 'sess-expired', PAST.toISOString()),
      'expired.example',
    );
    await offer('handed_back', paying('br-no-hold', 'sess-no-hold', null), 'no-hold.example');
    await offer(
      'completed',
      {
        phase: 'signup',
        runId: 'run-done',
        sessionId: 'sess-done',
        browserId: 'br-signup-done',
      },
      'signup-done.example',
    );
    await offer(
      'submitting',
      takeover({
        browserId: 'br-takeover',
        sessionId: 'sess-takeover',
        expiresAt: FUTURE.toISOString(),
        doneAt: null,
        lapsedAt: null,
      }),
      'takeover.example',
    );
    await offer(
      'submitting',
      takeover({
        browserId: 'br-takeover-done',
        sessionId: 'sess-takeover-done',
        expiresAt: PAST.toISOString(),
        doneAt: NOW.toISOString(),
        lapsedAt: null,
      }),
      'takeover-done.example',
    );
    await offer(
      'submitting',
      takeover({
        browserId: 'br-takeover-expired',
        sessionId: 'sess-takeover-expired',
        expiresAt: PAST.toISOString(),
        doneAt: null,
        lapsedAt: null,
      }),
      'takeover-expired.example',
    );
    await offer(
      'submitting',
      takeover({
        browserId: 'br-takeover-lapsed',
        sessionId: 'sess-takeover-lapsed',
        expiresAt: FUTURE.toISOString(),
        doneAt: null,
        lapsedAt: PAST.toISOString(),
      }),
      'takeover-lapsed.example',
    );
    await link('br-link', FUTURE, null);
    await link('br-link-expired', PAST, null);
    await link('br-link-used', FUTURE, PAST);

    const [watch] = await db.database
      .insert(schema.providerWatchTargets)
      .values({
        providerHost: 'watch.example',
        sourceUrl: 'https://watch.example/live',
        kind: 'openings',
        liveBrowserId: 'br-watch',
        liveSessionId: 'sess-watch',
        liveUntil: FUTURE,
      })
      .returning();
    await db.database.insert(schema.providerWatchTargets).values({
      providerHost: 'watch.example',
      sourceUrl: 'https://watch.example/old',
      kind: 'waitlist',
      liveBrowserId: 'br-watch-old',
      liveSessionId: 'sess-watch-old',
      liveUntil: PAST,
    });
    if (!watch) throw new Error('no watch target');
    await db.database.insert(schema.providerWatchReadings).values({
      targetId: watch.id,
      providerHost: 'watch.example',
      outcome: 'failed',
      browserId: 'br-reading',
      sessionId: 'sess-reading',
      costUsd: '0.0100',
      readAt: NOW,
    });

    const browsers: CloudBrowser[] = [
      { id: 'br-live', status: 'active', agentSessionId: 'sess-live' },
      { id: 'br-session', status: 'active', agentSessionId: 'sess-only' },
      { id: 'br-paying-live', status: 'active', agentSessionId: 'sess-paying-live' },
      { id: 'br-hold', status: 'active', agentSessionId: 'sess-hold' },
      { id: 'br-expired', status: 'active', agentSessionId: 'sess-expired' },
      { id: 'br-no-hold', status: 'active', agentSessionId: 'sess-no-hold' },
      { id: 'br-signup-done', status: 'active', agentSessionId: 'sess-done' },
      { id: 'br-takeover', status: 'active', agentSessionId: 'sess-takeover' },
      { id: 'br-takeover-done', status: 'active', agentSessionId: 'sess-takeover-done' },
      { id: 'br-takeover-expired', status: 'active', agentSessionId: 'sess-takeover-expired' },
      { id: 'br-takeover-lapsed', status: 'active', agentSessionId: 'sess-takeover-lapsed' },
      { id: 'br-link', status: 'active', agentSessionId: null },
      { id: 'br-link-expired', status: 'active', agentSessionId: null },
      { id: 'br-link-used', status: 'active', agentSessionId: null },
      { id: 'br-watch', status: 'active', agentSessionId: 'sess-watch' },
      { id: 'br-watch-old', status: 'active', agentSessionId: 'sess-watch-old' },
      { id: 'br-reading', status: 'active', agentSessionId: 'sess-reading' },
      { id: 'br-orphan', status: 'active', agentSessionId: 'sess-orphan' },
      { id: 'br-stopped', status: 'stopped', agentSessionId: null },
    ];
    const stoppedIds = new Set<string>();
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace('https://api.browser-use.com/api/v4', '');
      if (path.startsWith('/browsers?')) {
        const items = browsers.filter((browser) => !stoppedIds.has(browser.id));
        return Response.json({
          items,
          totalItems: items.length,
          pageNumber: 1,
          pageSize: 100,
        });
      }
      if ((init.method ?? 'GET') === 'PATCH') {
        const id = decodeURIComponent(path.split('/')[2] ?? '');
        if (id === 'br-orphan') return new Response('gone', { status: 404 });
        stoppedIds.add(id);
        return Response.json({ id, status: 'stopped' });
      }
      return new Response('unexpected', { status: 500 });
    });

    const api = browserUseReapApi({ apiKey: 'test-key', fetch: fetchImpl });
    const first = await reapOrphanBrowsers(db.database, api, NOW);
    const patched = fetchImpl.mock.calls
      .filter((call) => call[1]?.method === 'PATCH')
      .map((call) => decodeURIComponent(String(call[0]).split('/').at(-1) ?? ''))
      .sort();
    expect(patched).toEqual(
      [
        'br-expired',
        'br-link-expired',
        'br-link-used',
        'br-no-hold',
        'br-orphan',
        'br-reading',
        'br-signup-done',
        'br-takeover-expired',
        'br-takeover-lapsed',
        'br-watch-old',
      ].sort(),
    );
    expect(first).toMatchObject({
      stopped: patched.length,
      kept: 8,
      stopFailed: 0,
      skipped: null,
      list: 'ok',
    });
    for (const call of fetchImpl.mock.calls) {
      expect(JSON.stringify(call[1]?.headers)).not.toMatch(/family/i);
      expect(String(call[1]?.body ?? '')).not.toContain('test-key');
    }

    stoppedIds.add('br-orphan');
    fetchImpl.mockClear();
    const second = await reapOrphanBrowsers(db.database, api, NOW);
    expect(second).toMatchObject({ stopped: 0, stopFailed: 0, list: 'ok' });
    expect(fetchImpl.mock.calls.some((call) => call[1]?.method === 'PATCH')).toBe(false);
  });
});
