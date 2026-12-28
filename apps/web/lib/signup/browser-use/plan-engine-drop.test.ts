import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignupIdentity } from '../types';
import { browserUseApi } from './client';
import type { BrowserUseEngineDeps } from './engine';
import {
  type BrowserUsePlanInput,
  type PlanResumeToken,
  runBrowserUsePlanSignup,
} from './plan-engine';

// Fake Browser Use only. No request leaves the process, and no model is called.
beforeEach(() => {
  vi.stubEnv('BROWSER_USE_SIGNUP_HARDENING_ENABLED', '');
  vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const NOW = new Date('2026-12-01T11:55:00.000Z');
const URL_ = 'https://register.example-rec.test/Clients/BookMe4LandingPages/CoursesLandingPage';
const LIVE = 'https://live.browser-use.com/s/fixture-live-view-token';
const IDENTITY: SignupIdentity = {
  childFirstName: 'Ada',
  childLastName: 'Lovelace',
  childDob: '2022-04-01',
  parentFirstName: 'Grace',
  parentEmail: 'grace@example.test',
  postalCode: 'A1A1A1',
  teenager: false,
};

const DROPPED: PlanResumeToken = {
  phase: 'signup',
  runId: 'run-1',
  sessionId: 'bu-session-1',
  browserId: 'browser-1',
};

const NOT_OPEN = {
  outcome: 'not_open',
  detail: 'none',
  choice_index: null,
  checkout_url: null,
  cart_total_cents: null,
  cart_currency: null,
  hold_minutes: null,
  saved_card_on_file: false,
  security_code_required: false,
  payment_details_entered: false,
};

type Logged = { method: string; path: string; body: Record<string, unknown> };

type Confirmation =
  | { kind: 'confirmed'; number: string }
  | { kind: 'not_on_confirmation_page' }
  | { kind: 'unreadable' };

/**
 * A signup whose browser dropped: the stored run is failed, and the session
 * answers the confirmation read, or cannot.
 */
function setup(confirmation: Confirmation) {
  const log: Logged[] = [];
  let created = 0;
  let clock = NOW.getTime();
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const path = `${parsed.pathname.replace('/api/v4', '')}${parsed.search}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    log.push({ method, path, body });

    if (method === 'POST' && path === '/runs') {
      created += 1;
      return Response.json({ id: `run-${created + 1}`, sessionId: 'bu-session-2' });
    }
    if (path === '/runs/run-1/status') return Response.json({ status: 'failed' });
    if (path.startsWith('/runs/run-1/events')) {
      return Response.json({
        events: [
          {
            id: 1,
            type: 'browser.ready',
            data: { live_view_url: LIVE, browser_session_id: 'browser-1' },
          },
        ],
        nextAfter: null,
      });
    }
    if (path === '/runs/run-1') {
      return Response.json({
        id: 'run-1',
        status: 'failed',
        sessionId: 'bu-session-1',
        output: null,
        error: 'browser dropped',
        totalCostUsd: '0.0100',
      });
    }
    if (method === 'POST' && path === '/sessions/bu-session-1/queue') {
      if (confirmation.kind === 'unreadable') return new Response('{}', { status: 404 });
      return Response.json({
        id: 7,
        sessionId: 'bu-session-1',
        runId: 'confirm-1',
        mode: 'queue',
        status: 'consumed',
        text: '(redacted)',
        createdAt: NOW.toISOString(),
      });
    }
    if (path === '/sessions/bu-session-1/queue/7') {
      return Response.json({
        id: 7,
        sessionId: 'bu-session-1',
        runId: 'confirm-1',
        mode: 'queue',
        status: 'consumed',
      });
    }
    if (method === 'PATCH' && path === '/sessions/bu-session-1/cost-cap') {
      return Response.json({ sessionId: 'bu-session-1', maxCostUsd: '0.5' });
    }
    if (path === '/runs/confirm-1/status') return Response.json({ status: 'completed' });
    if (path.startsWith('/runs/confirm-1/events')) {
      return Response.json({
        events: [
          {
            id: 9,
            type: 'browser.reattached',
            data: { browser_session_id: 'browser-1' },
          },
        ],
        nextAfter: null,
      });
    }
    if (path === '/runs/confirm-1') {
      const output =
        confirmation.kind === 'confirmed'
          ? { on_confirmation_page: true, confirmation_number: confirmation.number }
          : { on_confirmation_page: false, confirmation_number: null };
      return Response.json({
        id: 'confirm-1',
        status: 'completed',
        sessionId: 'bu-session-1',
        output,
        error: null,
        totalCostUsd: '0.0029',
      });
    }
    if (path === '/runs/run-2/status') return Response.json({ status: 'completed' });
    if (path.startsWith('/runs/run-2/events')) {
      return Response.json({
        events: [
          {
            id: 1,
            type: 'browser.ready',
            data: { live_view_url: LIVE, browser_session_id: 'browser-2' },
          },
        ],
        nextAfter: null,
      });
    }
    if (path === '/runs/run-2') {
      return Response.json({
        id: 'run-2',
        status: 'completed',
        sessionId: 'bu-session-2',
        output: NOT_OPEN,
        error: null,
        totalCostUsd: '0.0100',
      });
    }
    if (path.startsWith('/browsers/')) {
      return Response.json({ solveCaptchas: true, cdpUrl: null });
    }
    if (path === '/sessions/bu-session-1/cost' || path === '/sessions/bu-session-2/cost') {
      return Response.json({ sessionId: path.split('/')[2], totalCostUsd: '0.090000' });
    }
    throw new Error(`unexpected ${method} ${path}`);
  });

  const deps: BrowserUseEngineDeps = {
    api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl }),
    seeder: null,
    loadTask: async (skill) => `# skill ${skill}`,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
  };
  return { deps, log };
}

function plan(resume: PlanResumeToken | null) {
  const input: BrowserUsePlanInput = {
    mode: 'auto',
    correlationId: 'offer-fixture',
    registrationUrl: URL_,
    identity: IDENTITY,
    fieldsAllowed: ['child_first_name', 'child_last_name', 'child_dob', 'session'],
    choices: [
      {
        label: 'Preschool Swim Sat 9:00',
        startsAt: '2027-01-09T14:00:00.000Z',
        endsAt: '2027-01-09T14:45:00.000Z',
      },
    ],
    maxPriceCents: 10000,
    waiverAccepted: true,
    paymentEnabled: false,
    providerSession: {
      storageState: { cookies: [], origins: [] },
      browserUseProfileId: 'profile-seeded',
    },
    onProfileCreated: async () => undefined,
    proxyCountryCode: null,
    checkSpendingCap: async () => ({ ok: true, reason: 'within' }),
    stillAuthorized: async () => true,
    onStep: async () => undefined,
    resume,
    waitUntil: new Date(NOW.getTime() + 60 * 60_000),
    onCheckpoint: async () => true,
  };
  return input;
}

const signupCreates = (log: Logged[]) =>
  log.filter(
    (row) =>
      row.method === 'POST' &&
      row.path === '/runs' &&
      String(row.body.task).includes('# skill browser-use-plan-signup'),
  );

const confirmationReads = (log: Logged[]) =>
  log.filter((row) => row.method === 'POST' && row.path === '/sessions/bu-session-1/queue');

describe('a signup whose browser dropped', () => {
  it('drop after the order succeeded: no retry, reports the existing order', async () => {
    const { deps, log } = setup({ kind: 'confirmed', number: 'R-55120' });
    const result = await runBrowserUsePlanSignup(plan(DROPPED), deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');

    expect(confirmationReads(log).length).toBeGreaterThan(0);
    expect(signupCreates(log)).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'completed',
      confirmationNumber: 'R-55120',
    });
  });

  it('drop before submit: retry allowed', async () => {
    const { deps, log } = setup({ kind: 'not_on_confirmation_page' });
    const result = await runBrowserUsePlanSignup(plan(DROPPED), deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');

    expect(confirmationReads(log).length).toBeGreaterThan(0);
    expect(signupCreates(log)).toHaveLength(1);
    expect(result).toMatchObject({ outcome: 'not_open' });
  });

  it('order state unknown: no blind retry', async () => {
    const { deps, log } = setup({ kind: 'unreadable' });
    const result = await runBrowserUsePlanSignup(plan(DROPPED), deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');

    expect(signupCreates(log)).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
      confirmationNumber: null,
    });
  });

  it('review started and the order succeeded: no retry, reports the existing order', async () => {
    const { deps, log } = setup({ kind: 'confirmed', number: 'R-55120' });
    const result = await runBrowserUsePlanSignup(plan({ ...DROPPED, reviewStarted: true }), deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');

    expect(confirmationReads(log).length).toBeGreaterThan(0);
    expect(signupCreates(log)).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'completed',
      confirmationNumber: 'R-55120',
    });
  });

  it('review started and the order cannot be read: unconfirmed, no retry', async () => {
    const { deps, log } = setup({ kind: 'unreadable' });
    const result = await runBrowserUsePlanSignup(plan({ ...DROPPED, reviewStarted: true }), deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');

    expect(signupCreates(log)).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
      confirmationNumber: null,
    });
  });

  it('review started and the page is not a confirmation: no retry', async () => {
    const { deps, log } = setup({ kind: 'not_on_confirmation_page' });
    const result = await runBrowserUsePlanSignup(plan({ ...DROPPED, reviewStarted: true }), deps);
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');

    expect(confirmationReads(log).length).toBeGreaterThan(0);
    expect(signupCreates(log)).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
    });
  });

  it('a dropped claim with no session or run id is unknown: no blind retry', async () => {
    const { deps, log } = setup({ kind: 'unreadable' });
    const result = await runBrowserUsePlanSignup(
      plan({ phase: 'signup', runId: null, sessionId: null, browserId: null }),
      deps,
    );
    if (result.outcome === 'checkpointed') throw new Error('checkpointed');

    expect(signupCreates(log)).toEqual([]);
    expect(confirmationReads(log)).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'unconfirmed',
    });
  });
});
