import type { AuthorizedSignupPlanResume, Database } from '@hale/db';
import { describe, expect, it, vi } from 'vitest';
import { BrowserUseApiError } from './client';
import {
  PAYING_ACTIVITY_WINDOW_MS,
  UNTRACKED_BROWSER_MIN_AGE_MS,
  browserIsOwned,
  browserReapAction,
  browserUseReapApi,
  browserUseReapApiFromEnv,
  ownerFromResume,
  reapOrphanBrowsers,
} from './reap';

const NOW = new Date('2026-10-25T14:00:00.000Z');
const FUTURE = new Date(NOW.getTime() + 10 * 60_000).toISOString();
const PAST = new Date(NOW.getTime() - 60_000).toISOString();

function paying(holdExpiresAt: string | null): AuthorizedSignupPlanResume {
  return {
    phase: 'paying',
    runId: 'run-pay',
    sessionId: 'sess-pay',
    browserId: 'br-pay',
    choiceIndex: 0,
    cartTotalCents: 1000,
    holdExpiresAt,
    costUsd: null,
  };
}

describe('browser use reap client', () => {
  it('names a missing key and does not call the network', async () => {
    const fetchImpl = vi.fn();
    expect(browserUseReapApiFromEnv({}, fetchImpl)).toBeNull();
    expect(browserUseReapApiFromEnv({ BROWSER_USE_API_KEY: '  ' }, fetchImpl)).toBeNull();
    const database = new Proxy({} as Database, {
      get() {
        throw new Error('database touched');
      },
    });
    await expect(reapOrphanBrowsers(database, null, NOW)).resolves.toEqual({
      stopped: 0,
      kept: 0,
      deferred: 0,
      stopFailed: 0,
      skipped: 'not_configured',
      list: 'ok',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('walks every page of active browsers and stops with PATCH action stop', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('pageNumber=1')) {
        return Response.json({
          items: [{ id: 'br-1', status: 'active', agentSessionId: 'sess-1' }],
          totalItems: 2,
          pageNumber: 1,
          pageSize: 100,
        });
      }
      if (url.includes('pageNumber=2')) {
        return Response.json({
          items: [{ id: 'br-2', status: 'active', agentSessionId: null }],
          totalItems: 2,
          pageNumber: 2,
          pageSize: 100,
        });
      }
      if (init.method === 'PATCH') return Response.json({ id: 'br-2', status: 'stopped' });
      return new Response('nope', { status: 500 });
    });
    const api = browserUseReapApi({ apiKey: 'test-key', fetch: fetchImpl });
    expect(await api.listActive()).toEqual([
      { id: 'br-1', status: 'active', agentSessionId: 'sess-1', startedAt: null },
      { id: 'br-2', status: 'active', agentSessionId: null, startedAt: null },
    ]);
    expect(calls[0]?.url).toBe(
      'https://api.browser-use.com/api/v4/browsers?filterBy=active&pageSize=100&pageNumber=1',
    );
    expect((calls[0]?.init.headers as Record<string, string>)['X-Browser-Use-API-Key']).toBe(
      'test-key',
    );
    expect(calls[1]?.url).toContain('pageNumber=2');
    await api.stop('br-2');
    const stop = calls[2];
    expect(stop?.init.method).toBe('PATCH');
    expect(stop?.url).toBe('https://api.browser-use.com/api/v4/browsers/br-2');
    expect(JSON.parse(String(stop?.init.body))).toEqual({ action: 'stop' });
  });

  it('treats a 404 stop as already not billing and still throws other statuses', async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'PATCH' && url.endsWith('/missing')) {
        return new Response('gone', { status: 404 });
      }
      return new Response('no', { status: 500 });
    });
    const api = browserUseReapApi({ apiKey: 'test-key', fetch: fetchImpl });
    await expect(api.stop('missing')).resolves.toBe('missing');
    await expect(api.stop('br-down')).rejects.toBeInstanceOf(BrowserUseApiError);
  });

  it('stops nothing when the active list cannot be read', async () => {
    const fetchImpl = vi.fn(async () => new Response('no', { status: 500 }));
    const database = new Proxy({} as Database, {
      get() {
        throw new Error('database touched');
      },
    });
    const api = browserUseReapApi({ apiKey: 'test-key', fetch: fetchImpl });
    await expect(reapOrphanBrowsers(database, api, NOW)).resolves.toEqual({
      stopped: 0,
      kept: 0,
      deferred: 0,
      stopFailed: 0,
      skipped: null,
      list: 'failed',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('who owns a browser', () => {
  const browser = { id: 'br-pay', status: 'active', agentSessionId: 'sess-pay', startedAt: null };

  it('keeps a live submitting run and an unexpired hold, and drops the rest', () => {
    const recentHold = ownerFromResume('submitting', paying(PAST), NOW);
    expect(recentHold?.kind).toBe('hold');
    expect(recentHold?.holdUntil?.toISOString()).toBe(
      new Date(new Date(PAST).getTime() + PAYING_ACTIVITY_WINDOW_MS).toISOString(),
    );
    expect(ownerFromResume('handed_back', paying(FUTURE), NOW)?.kind).toBe('hold');
    expect(ownerFromResume('handed_back', paying(PAST), NOW)).toBeNull();
    expect(ownerFromResume('handed_back', paying(null), NOW)).toBeNull();
    expect(ownerFromResume('completed', paying(FUTURE), NOW)?.kind).toBe('hold');
    expect(
      ownerFromResume(
        'submitting',
        {
          phase: 'signup',
          runId: 'run-1',
          sessionId: 'sess-pay',
          browserId: null,
        },
        NOW,
      ),
    ).toMatchObject({ kind: 'live', sessionId: 'sess-pay' });
    expect(
      ownerFromResume(
        'completed',
        {
          phase: 'signup',
          runId: 'run-1',
          sessionId: 'sess-pay',
          browserId: 'br-pay',
        },
        NOW,
      ),
    ).toBeNull();
    const held = ownerFromResume('handed_back', paying(FUTURE), NOW);
    if (!held) throw new Error('expected a hold');
    expect(browserIsOwned(browser, [held], NOW)).toBe(true);
    expect(browserIsOwned(browser, [], NOW)).toBe(false);
    expect(
      browserIsOwned(
        { id: 'br-other', status: 'active', agentSessionId: 'sess-pay', startedAt: null },
        [{ browserId: null, sessionId: 'sess-pay', kind: 'live', holdUntil: null }],
        NOW,
      ),
    ).toBe(true);
    expect(
      browserIsOwned(
        { id: 'br-other', status: 'active', agentSessionId: 'sess-else', startedAt: null },
        [{ browserId: 'br-pay', sessionId: 'sess-pay', kind: 'live', holdUntil: null }],
        NOW,
      ),
    ).toBe(false);
  });

  it('keeps a takeover only while the parent still holds it, or the sweep will resume it', () => {
    const token = {
      phase: 'takeover' as const,
      runId: 'run-t',
      sessionId: 'sess-t',
      browserId: 'br-t',
      purpose: 'sign_in' as const,
      loginLinkId: '00000000-0000-4000-8000-000000000001',
      expiresAt: FUTURE,
      round: 1,
      doneAt: null,
      lapsedAt: null,
    };
    expect(ownerFromResume('submitting', token, NOW)?.kind).toBe('hold');
    expect(ownerFromResume('submitting', { ...token, expiresAt: PAST }, NOW)).toBeNull();
    expect(ownerFromResume('submitting', { ...token, lapsedAt: PAST }, NOW)).toBeNull();
    expect(ownerFromResume('handed_back', token, NOW)).toBeNull();
    expect(
      ownerFromResume('submitting', { ...token, expiresAt: PAST, doneAt: FUTURE }, NOW)?.kind,
    ).toBe('live');
  });

  it('keeps a submitting payment only through its hold, or 30 minutes past the last activity', () => {
    const within = new Date(NOW.getTime() - PAYING_ACTIVITY_WINDOW_MS + 60_000);
    const beyond = new Date(NOW.getTime() - PAYING_ACTIVITY_WINDOW_MS - 60_000);
    expect(ownerFromResume('submitting', paying(null), NOW, within)?.kind).toBe('hold');
    expect(ownerFromResume('submitting', paying(null), NOW, beyond)).toBeNull();
    expect(ownerFromResume('submitting', paying(null), NOW, null)).toBeNull();
    expect(ownerFromResume('submitting', paying(beyond.toISOString()), NOW, beyond)).toBeNull();
    expect(ownerFromResume('handed_back', paying(null), NOW, within)).toBeNull();
  });
});

describe('which environment a browser belongs to', () => {
  const young = new Date(NOW.getTime() - 60_000);
  const old = new Date(NOW.getTime() - UNTRACKED_BROWSER_MIN_AGE_MS - 1);
  const atCap = new Date(NOW.getTime() - UNTRACKED_BROWSER_MIN_AGE_MS);
  const none = { browserIds: new Set<string>(), sessionIds: new Set<string>() };
  const browser = (startedAt: Date | null, id = 'br-foreign') => ({
    id,
    status: 'active',
    agentSessionId: 'sess-foreign',
    startedAt,
  });

  it('leaves a young or undated browser this database has never stored', () => {
    expect(browserReapAction(browser(young), [], none, NOW)).toBe('defer');
    expect(browserReapAction(browser(null), [], none, NOW)).toBe('defer');
    expect(browserReapAction(browser(atCap), [], none, NOW)).toBe('defer');
  });

  it('stops an untracked browser only once it is older than the 4-hour lifetime', () => {
    expect(browserReapAction(browser(old), [], none, NOW)).toBe('stop');
  });

  it('stops a browser this database stored even when the browser is young', () => {
    const known = { browserIds: new Set(['br-ours']), sessionIds: new Set<string>() };
    expect(browserReapAction(browser(young, 'br-ours'), [], known, NOW)).toBe('stop');
  });

  it('keeps a live browser of any age', () => {
    const known = { browserIds: new Set(['br-ours']), sessionIds: new Set<string>() };
    expect(
      browserReapAction(
        browser(old, 'br-ours'),
        [{ browserId: 'br-ours', sessionId: null, kind: 'live', holdUntil: null }],
        known,
        NOW,
      ),
    ).toBe('keep');
  });
});
