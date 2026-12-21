import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserUseApiError, browserUseApi } from './client';
import type { BrowserUseEngineDeps } from './engine';
import { resumeSessionRun } from './session-resume';
import { signupWorkerPin } from './worker-model';

const SCHEMA = { type: 'object' };

function depsFor(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  now: () => Date = () => new Date('2026-12-02T00:00:00.000Z'),
) {
  return {
    api: browserUseApi({ apiKey: 'fixture-key', fetch: fetchImpl }),
    seeder: null,
    loadTask: async () => '',
    sleep: async () => {},
    now,
  } as BrowserUseEngineDeps;
}

describe('resumeSessionRun', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('starts a follow-up run on the session and does not queue an idle one', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED', '');
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const deps = depsFor(async (url, init) => {
      const parsed = new URL(url);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? 'GET', path: parsed.pathname, body });
      if (init?.method === 'POST' && parsed.pathname.endsWith('/runs')) {
        return Response.json({ id: 'run-q', sessionId: 'sess-1' });
      }
      return new Response('unexpected', { status: 500 });
    });
    const result = await resumeSessionRun(
      deps,
      { browserId: null, runId: null, sessionId: null, runAttempted: false, turnTaken: false },
      { sessionId: 'sess-1', text: 'carry on', maxCostUsd: 2, outputSchema: SCHEMA },
    );
    expect(result).toEqual({ ok: true, runId: 'run-q' });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/v4/runs',
        body: {
          task: 'carry on',
          outputSchema: SCHEMA,
          model: 'deepseek-v4.1-flash',
          sessionId: 'sess-1',
          keepAlive: 900,
          agentmail: false,
          maxCostUsd: 2,
        },
      },
    ]);
    expect(calls[0]?.body).not.toHaveProperty('modelParams');
    expect(signupWorkerPin()).toEqual({ route: 'browser-use', model: 'deepseek-v4.1-flash' });
  });

  it('follows the session onto Gemini 4 when the GCP flag is exactly on', async () => {
    vi.stubEnv('BROWSER_USE_SIGNUP_GEMINI_GCP_ENABLED', 'true');
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const deps = depsFor(async (url, init) => {
      const parsed = new URL(url);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? 'GET', path: parsed.pathname, body });
      if (init?.method === 'POST' && parsed.pathname.endsWith('/runs')) {
        return Response.json({ id: 'run-q', sessionId: 'sess-1' });
      }
      return new Response('unexpected', { status: 500 });
    });
    await resumeSessionRun(
      deps,
      { browserId: null, runId: null, sessionId: null, runAttempted: false, turnTaken: false },
      { sessionId: 'sess-1', text: 'carry on', maxCostUsd: 2, outputSchema: SCHEMA },
    );
    expect(calls[0]?.body).toMatchObject({ model: 'gemini-4-hydrogen', sessionId: 'sess-1' });
    expect(calls[0]?.body).not.toHaveProperty('modelParams');
    expect(calls[0]?.body).not.toHaveProperty('project');
    expect(signupWorkerPin()).toEqual({
      route: 'gcp',
      project: 'hale-499819',
      location: 'global',
      model: 'gemini-4-hydrogen',
    });
  });

  it('a 422 on the follow-up is a plain refusal, not the captcha solver', async () => {
    const deps = depsFor(async () => new Response('{}', { status: 422 }));
    const error = await resumeSessionRun(
      deps,
      { browserId: null, runId: null, sessionId: null, runAttempted: false, turnTaken: false },
      { sessionId: 'sess-1', text: 'carry on', maxCostUsd: 2, outputSchema: SCHEMA },
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BrowserUseApiError);
    expect(error).toMatchObject({ name: 'BrowserUseApiError', status: 422 });
  });

  it('when the session is still busy, interrupts and waits, and authorizes a held turn', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    let clock = Date.parse('2026-12-02T00:00:00.000Z');
    const deps = depsFor(
      async (url, init) => {
        const parsed = new URL(url);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method: init?.method ?? 'GET', path: parsed.pathname, body });
        if (init?.method === 'POST' && parsed.pathname.endsWith('/runs')) {
          return new Response('busy', { status: 409 });
        }
        if (
          init?.method === 'POST' &&
          body &&
          typeof body === 'object' &&
          'confirmInputId' in body
        ) {
          return Response.json({
            id: 8,
            sessionId: 'sess-1',
            runId: null,
            status: 'pending',
            needsConfirmation: false,
          });
        }
        if (init?.method === 'POST' && parsed.pathname.endsWith('/queue')) {
          return Response.json({
            id: 7,
            sessionId: 'sess-1',
            runId: null,
            status: 'pending',
            needsConfirmation: true,
          });
        }
        if (parsed.pathname.endsWith('/queue/8')) {
          return Response.json({
            id: 8,
            sessionId: 'sess-1',
            runId: 'run-q',
            status: 'consumed',
            needsConfirmation: false,
          });
        }
        if (parsed.pathname.endsWith('/cost-cap')) return Response.json({});
        return new Response('unexpected', { status: 500 });
      },
      () => new Date(clock),
    );
    deps.sleep = async (ms) => {
      clock += ms;
    };
    const result = await resumeSessionRun(
      deps,
      { browserId: null, runId: null, sessionId: null, runAttempted: false, turnTaken: false },
      { sessionId: 'sess-1', text: 'carry on', maxCostUsd: 2, outputSchema: SCHEMA },
    );
    expect(result).toEqual({ ok: true, runId: 'run-q' });
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([
      expect.objectContaining({ sessionId: 'sess-1', task: 'carry on' }),
      { text: 'carry on', interrupt: true },
      { confirmInputId: 7 },
    ]);
    expect(calls.some((call) => call.path.endsWith('/cost-cap'))).toBe(true);
    expect(calls.some((call) => call.path.endsWith('/queue/7'))).toBe(false);
  });
});
