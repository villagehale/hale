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

  async function offer(
    status: string,
    planResume: AuthorizedSignupPlanResume,
    host: string,
    activityAt?: Date,
  ) {
    const family = await seedFamily(db.database);
    const childId = await seedChild(db.database, family.familyId, 'Kid', 36, undefined, NOW);
    const [row] = await db.database
      .insert(schema.authorizedSignupOffers)
      .values({
        familyId: family.familyId,
        childId,
        parentUserId: family.parentUserId,
        activityKey: 'swim',
        registrationUrl: `https://${host}/swim`,
        sessions: [],
        providerHost: host,
        status,
        planResume,
        ...(activityAt ? { updatedAt: activityAt, planLeaseUntil: activityAt } : {}),
      })
      .returning({ id: schema.authorizedSignupOffers.id });
    if (!row) throw new Error('no offer');
    return row.id;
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
    const stalePaying = await offer(
      'submitting',
      paying('br-paying-stale', 'sess-paying-stale', null),
      'paying-stale.example',
      new Date(NOW.getTime() - 2 * 60 * 60_000),
    );
    await offer(
      'submitting',
      paying('br-paying-recent', 'sess-paying-recent', null),
      'paying-recent.example',
      new Date(NOW.getTime() - 10 * 60_000),
    );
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

    const young = new Date(NOW.getTime() - 60_000);
    const olderThanLifetime = new Date(NOW.getTime() - 4 * 60 * 60_000 - 60_000);
    const row = (id: string, agentSessionId: string | null, startedAt: Date): CloudBrowser => ({
      id,
      status: 'active',
      agentSessionId,
      startedAt,
    });
    const browsers: CloudBrowser[] = [
      row('br-live', 'sess-live', young),
      row('br-session', 'sess-only', young),
      row('br-paying-live', 'sess-paying-live', young),
      row('br-paying-recent', 'sess-paying-recent', young),
      row('br-paying-stale', 'sess-paying-stale', young),
      row('br-hold', 'sess-hold', young),
      row('br-expired', 'sess-expired', young),
      row('br-no-hold', 'sess-no-hold', young),
      row('br-signup-done', 'sess-done', young),
      row('br-takeover', 'sess-takeover', young),
      row('br-takeover-done', 'sess-takeover-done', young),
      row('br-takeover-expired', 'sess-takeover-expired', young),
      row('br-takeover-lapsed', 'sess-takeover-lapsed', young),
      row('br-link', null, young),
      row('br-link-expired', null, young),
      row('br-link-used', null, young),
      row('br-watch', 'sess-watch', young),
      row('br-watch-old', 'sess-watch-old', young),
      row('br-reading', 'sess-reading', young),
      row('br-orphan', 'sess-orphan', olderThanLifetime),
      row('br-preview', 'sess-preview', young),
      { id: 'br-stopped', status: 'stopped', agentSessionId: null, startedAt: young },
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
    const paged: string[] = [];
    const first = await reapOrphanBrowsers(db.database, api, NOW, async (_database, offerId) => {
      paged.push(offerId);
    });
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
        'br-paying-stale',
        'br-reading',
        'br-signup-done',
        'br-takeover-expired',
        'br-takeover-lapsed',
        'br-watch-old',
      ].sort(),
    );
    expect(first).toMatchObject({
      stopped: patched.length,
      kept: 9,
      deferred: 1,
      stopFailed: 0,
      skipped: null,
      list: 'ok',
    });
    expect(patched).not.toContain('br-preview');
    expect(paged).toEqual([stalePaying]);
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
