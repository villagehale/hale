import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLAG_BY_KEY } from '@hale/flags';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignupIdentity } from '../types';
import { browserUseApi } from './client';
import {
  type BrowserUseEngineDeps,
  type BrowserUseSignupInput,
  runBrowserUseSignup,
} from './engine';
import browserCreated from './fixtures/browser-created.json';
import profileCreated from './fixtures/profile-created.json';
import runCreated from './fixtures/run-created.json';
import checkoutSummary from './fixtures/run-summary-checkout.json';
import failedSignIn from './fixtures/signin-failed-invented-email.json';
import okSignIn from './fixtures/signin-ok-aliases.json';
import { type BrowserUsePlanInput, runBrowserUsePlanSignup } from './plan-engine';
import { readSavedSignInEvents, withSavedSignIn } from './saved-signin';

const FLAG = 'BROWSER_USE_SAVED_SIGNIN_ENABLED';
const USERNAME = 'saved-city-user';
const PASSWORD = 'saved-city-pass';
const SKILL_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../packages/agent/skills/browser-use-saved-signin.md',
);

const IDENTITY: SignupIdentity = {
  childFirstName: 'Ada',
  childLastName: 'Lovelace',
  childDob: '2022-04-01',
  parentFirstName: 'Grace',
  parentEmail: 'grace@example.test',
  postalCode: 'M5V2T6',
  teenager: false,
};

const NOW = new Date('2026-12-30T16:00:00.000Z');
const RUN = `/runs/${runCreated.id}`;

afterEach(() => {
  vi.unstubAllEnvs();
});

function eventsBody(events: { id: number; type: string; data: Record<string, unknown> }[]) {
  return {
    events: [
      {
        id: 0,
        type: 'browser.ready',
        data: {
          live_view_url: 'https://live.browser-use.com/s/fixture-live-view-token',
          browser_session_id: browserCreated.id,
        },
      },
      ...events.map((event) => ({ ...event, id: event.id + 10 })),
    ],
    nextAfter: null,
    hasMore: false,
  };
}

function fixtureFetch(
  routes: Record<
    string,
    { status?: number; body?: unknown } | { status?: number; body?: unknown }[]
  >,
) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const key = `${method} ${parsed.pathname.replace('/api/v4', '')}`;
    requests.push({
      method,
      path: `${parsed.pathname}${parsed.search}`,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const entry =
      routes[key] ??
      (key.startsWith('GET /browsers/') ? { body: { solveCaptchas: true } } : undefined);
    const route = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
    if (!route && method === 'DELETE' && parsed.pathname.includes('/profiles/')) {
      return new Response(null, { status: 204 });
    }
    if (!route) throw new Error(`unexpected ${key}`);
    const status = route.status ?? 200;
    if (status === 204) return new Response(null, { status });
    return Response.json(route.body ?? {}, { status });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
}

function signupRoutes(events: unknown, summary: unknown = checkoutSummary) {
  return {
    'POST /profiles': { body: profileCreated },
    'POST /browsers': { body: browserCreated },
    [`PATCH /browsers/${browserCreated.id}`]: { body: { ...browserCreated, status: 'stopped' } },
    'POST /runs': { body: runCreated },
    [`GET ${RUN}/status`]: { body: { status: 'completed' } },
    [`GET ${RUN}/events`]: { body: events },
    [`GET ${RUN}`]: { body: summary },
    [`POST ${RUN}/cancel`]: { body: { ...runCreated, status: 'cancelled' } },
    [`GET /browsers/${browserCreated.id}`]: { body: { solveCaptchas: true } },
    [`PATCH /browsers/${browserCreated.id}`]: { body: { ...browserCreated, status: 'stopped' } },
    [`GET /sessions/${runCreated.sessionId}/cost`]: {
      body: { sessionId: runCreated.sessionId, totalCostUsd: '0.020000' },
    },
  };
}

function depsFor(fetchImpl: typeof fetch): BrowserUseEngineDeps {
  let clock = NOW.getTime();
  return {
    api: browserUseApi({ apiKey: 'test-key', fetch: fetchImpl }),
    seeder: { seed: async () => undefined },
    loadTask: async (skill) => `# skill ${skill}`,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => new Date(clock),
  };
}

function signupInput(overrides: Partial<BrowserUseSignupInput> = {}): BrowserUseSignupInput {
  return {
    correlationId: 'offer-fixture',
    payment: null,
    registrationUrl: 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/123',
    identity: IDENTITY,
    fieldsAllowed: ['child_first_name', 'child_last_name', 'child_dob', 'session'],
    session: {
      label: 'Preschool Swim — Sat 9:00',
      startsAt: '2026-11-07T14:00:00.000Z',
      endsAt: '2026-11-07T14:45:00.000Z',
    },
    approvedPriceCents: 9800,
    providerSession: {
      storageState: { cookies: [], origins: [] },
      browserUseProfileId: 'profile-seeded',
    },
    onProfileCreated: async () => undefined,
    credentials: { username: USERNAME, password: PASSWORD, totp: null },
    ...overrides,
  };
}

function planInput(overrides: Partial<BrowserUsePlanInput> = {}): BrowserUsePlanInput {
  return {
    mode: 'auto',
    correlationId: 'offer-fixture',
    registrationUrl: 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/123',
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
    resume: null,
    waitUntil: new Date(NOW.getTime() + 60 * 60_000),
    onCheckpoint: async () => true,
    credentials: { username: USERNAME, password: PASSWORD, totp: null },
    ...overrides,
  };
}

function postedRun(requests: { method: string; path: string; body: unknown }[]) {
  const run = requests.find(
    (request) => request.method === 'POST' && request.path === '/api/v4/runs',
  );
  return run?.body as {
    task: string;
    secretBindings?: { alias: string; source?: { value?: string } }[];
  };
}

function assertNoSecrets(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(USERNAME);
  expect(text).not.toContain(PASSWORD);
}

describe('saved city sign-in', () => {
  it('is a default-off env-only flag', () => {
    expect(FLAG_BY_KEY['browser-use-saved-signin'].env).toBe(FLAG);
    expect(FLAG_BY_KEY['browser-use-saved-signin'].envOnly).toBe(true);
    expect(FLAG_BY_KEY['browser-use-saved-signin'].parser).toBe('exact-true');
    expect(FLAG_BY_KEY['browser-use-saved-signin'].default).toBe(false);
  });

  it('leaves the task unchanged while the flag is off', async () => {
    const task = await withSavedSignIn(
      { loadTask: async (skill) => `# skill ${skill}` },
      '# skill browser-use-plan-signup',
      { username: USERNAME, password: PASSWORD },
    );
    expect(task).toBe('# skill browser-use-plan-signup');
  });

  it('names both aliases and keeps each secret in its own field', async () => {
    vi.stubEnv(FLAG, 'true');
    const skill = await readFile(SKILL_PATH, 'utf8');
    const task = await withSavedSignIn(
      { loadTask: async () => skill },
      '# skill browser-use-plan-signup',
      { username: USERNAME, password: PASSWORD },
    );
    expect(task).toContain('provider_username');
    expect(task).toContain('provider_password');
    expect(task).toContain('Click the username or email field');
    expect(task).toContain('Click the password field');
    expect(task).toContain('The password field holds only the password');
    expect(task).toContain('Never type an email address');
    expect(task).not.toContain(USERNAME);
    expect(task).not.toContain(PASSWORD);
  });

  it('replays the failed run: invented email, then the username alias after the password', () => {
    const watch = readSavedSignInEvents(failedSignIn.events, [IDENTITY.parentEmail ?? '']);
    expect(watch.inventedEmail).toBe(true);
    expect(watch.passwordTyped).toBe(true);
    expect(watch.usernameTyped).toBe(true);
    assertNoSecrets(watch);
    assertNoSecrets(failedSignIn);
  });

  it('replays the successful run: only the username and password aliases', () => {
    const watch = readSavedSignInEvents(okSignIn.events, [IDENTITY.parentEmail ?? '']);
    expect(watch).toEqual({
      usernameTyped: true,
      passwordTyped: true,
      inventedEmail: false,
    });
  });

  it('allows the parent email on an account-create form', () => {
    const watch = readSavedSignInEvents(
      [
        {
          id: 1,
          type: 'core.event',
          data: {
            part: {
              state: { input: { code: "await page.fill('#email', 'grace@example.test')" } },
            },
          },
        },
      ],
      ['grace@example.test'],
    );
    expect(watch.inventedEmail).toBe(false);
  });

  it('off: a one-shot run still binds both secrets and does not append the sign-in skill', async () => {
    const { fetchImpl, requests } = fixtureFetch(signupRoutes(eventsBody([])));
    await runBrowserUseSignup(signupInput(), depsFor(fetchImpl));
    const body = postedRun(requests);
    expect(body.secretBindings?.map((item) => item.alias).sort()).toEqual([
      'provider_password',
      'provider_username',
    ]);
    expect(body.task).not.toContain('browser-use-saved-signin');
    expect(body.task).toContain('provider_username');
    expect(body.task).toContain('provider_password');
    assertNoSecrets(body.task);
    assertNoSecrets(requests.map((request) => ({ ...request, body: request.path })));
  });

  it('on: a one-shot run binds both secrets and tells the agent to use those aliases', async () => {
    vi.stubEnv(FLAG, 'true');
    const { fetchImpl, requests } = fixtureFetch(signupRoutes(eventsBody(okSignIn.events)));
    const result = await runBrowserUseSignup(signupInput(), depsFor(fetchImpl));
    const body = postedRun(requests);
    expect(result.outcome).toBe('reached_checkout');
    expect(body.secretBindings?.map((item) => item.alias).sort()).toEqual([
      'provider_password',
      'provider_username',
    ]);
    expect(body.task).toContain('# skill browser-use-saved-signin');
    expect(body.task).toContain('provider_username');
    expect(body.task).toContain('provider_password');
    assertNoSecrets(body.task);
  });

  it('on: an invented email ends needs_login and never keeps the run going', async () => {
    vi.stubEnv(FLAG, 'true');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { fetchImpl, requests } = fixtureFetch(
        signupRoutes(eventsBody(failedSignIn.events), {
          ...checkoutSummary,
          output: { ...checkoutSummary.output, outcome: 'needs_login', detail: 'login_wall' },
        }),
      );
      const result = await runBrowserUseSignup(signupInput(), depsFor(fetchImpl));
      expect(result).toMatchObject({ outcome: 'needs_login', detail: 'login_wall' });
      expect(
        requests.some((request) => request.method === 'POST' && request.path.endsWith('/cancel')),
      ).toBe(true);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('example.invalid');
      expect(JSON.stringify(warn.mock.calls)).not.toContain(USERNAME);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(PASSWORD);
    } finally {
      warn.mockRestore();
    }
  });

  it('on: a plan run binds both secrets, appends the skill, and rejects the invented email', async () => {
    vi.stubEnv(FLAG, 'true');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { fetchImpl, requests } = fixtureFetch(
        signupRoutes(eventsBody(failedSignIn.events), {
          id: runCreated.id,
          status: 'completed',
          sessionId: runCreated.sessionId,
          output: {
            outcome: 'reached_checkout',
            detail: 'none',
            choice_index: 0,
            checkout_url: 'https://anc.ca.apm.activecommunities.com/toronto/checkout',
            cart_total_cents: 9800,
            cart_currency: 'cad',
            hold_minutes: 5,
            saved_card_on_file: true,
            security_code_required: false,
            payment_details_entered: false,
          },
          error: null,
          totalCostUsd: '0.0200',
        }),
      );
      const result = await runBrowserUsePlanSignup(planInput(), depsFor(fetchImpl));
      const body = postedRun(requests);
      expect(result).toMatchObject({ outcome: 'needs_login', detail: 'login_wall' });
      expect(body.secretBindings?.map((item) => item.alias).sort()).toEqual([
        'provider_password',
        'provider_username',
      ]);
      expect(body.task.startsWith('# skill browser-use-plan-signup')).toBe(true);
      expect(body.task).toContain('# skill browser-use-saved-signin');
      assertNoSecrets(body.task);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(PASSWORD);
    } finally {
      warn.mockRestore();
    }
  });

  it('on: a plan run whose events type only the aliases is not stopped for sign-in', async () => {
    vi.stubEnv(FLAG, 'true');
    const { fetchImpl, requests } = fixtureFetch(
      signupRoutes(eventsBody(okSignIn.events), {
        id: runCreated.id,
        status: 'completed',
        sessionId: runCreated.sessionId,
        output: {
          outcome: 'needs_login',
          detail: 'login_wall',
          choice_index: null,
          checkout_url: null,
          cart_total_cents: null,
          cart_currency: null,
          hold_minutes: null,
          saved_card_on_file: false,
          security_code_required: false,
          payment_details_entered: false,
        },
        error: null,
        totalCostUsd: '0.0200',
      }),
    );
    const result = await runBrowserUsePlanSignup(planInput(), depsFor(fetchImpl));
    const body = postedRun(requests);
    expect(result).toMatchObject({ outcome: 'needs_login', detail: 'login_wall' });
    expect(body.task).toContain('# skill browser-use-saved-signin');
    expect(
      requests.some((request) => request.method === 'POST' && request.path.endsWith('/cancel')),
    ).toBe(false);
  });
});
