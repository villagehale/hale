import { describe, expect, it } from 'vitest';
import { browserUseApi } from './client';
import type { BrowserUseEngineDeps } from './engine';
import { queueSessionRun } from './session-queue';

function message(over: Record<string, unknown> = {}) {
  return {
    id: 7,
    sessionId: 'sess-1',
    runId: null,
    mode: 'queue',
    status: 'pending',
    text: 'carry on',
    createdAt: '2026-12-02T00:00:00.000Z',
    needsConfirmation: false,
    ...over,
  };
}

describe('queueSessionRun', () => {
  it('authorizes a turn Browser Use holds, then waits on the authorized message', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const api = browserUseApi({
      apiKey: 'fixture-key',
      fetch: async (url, init) => {
        const parsed = new URL(url);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method: init?.method ?? 'GET', path: parsed.pathname, body });
        if (
          init?.method === 'POST' &&
          body &&
          typeof body === 'object' &&
          'confirmInputId' in body
        ) {
          return Response.json(message({ id: 8, needsConfirmation: false }));
        }
        if (init?.method === 'POST') return Response.json(message({ needsConfirmation: true }));
        if (parsed.pathname.endsWith('/queue/8')) {
          return Response.json(message({ id: 8, runId: 'run-q', status: 'consumed' }));
        }
        if (parsed.pathname.endsWith('/cost-cap')) return Response.json({});
        return new Response('unexpected', { status: 500 });
      },
    });
    const deps = {
      api,
      seeder: null,
      loadTask: async () => '',
      sleep: async () => {},
      now: () => new Date('2026-12-02T00:00:00.000Z'),
    } as BrowserUseEngineDeps;
    const result = await queueSessionRun(
      deps,
      { browserId: null, runId: null, sessionId: null, runAttempted: false, turnTaken: false },
      { sessionId: 'sess-1', text: 'carry on', maxCostUsd: 2 },
    );
    expect(result).toEqual({ ok: true, runId: 'run-q' });
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([
      { text: 'carry on', interrupt: false },
      { confirmInputId: 7 },
    ]);
    expect(calls.some((call) => call.path.endsWith('/queue/7'))).toBe(false);
  });
});
