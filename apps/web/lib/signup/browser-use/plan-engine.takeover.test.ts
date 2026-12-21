import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TAKEOVER_LINK_ENABLED_ENV } from '../takeover/flag';
import type { SignupIdentity } from '../types';
import { BROWSER_USE_ASSISTED_OUTPUT_SCHEMA, runBrowserUseAssistedSignup } from './assisted-engine';
import { browserUseApi } from './client';
import { type BrowserUseEngineDeps, CHECKOUT_KEEP_ALIVE_SECONDS, signupRunModel } from './engine';
import { BROWSER_USE_PLAN_OUTPUT_SCHEMA } from './outcome';
import {
  type BrowserUsePlanInput,
  type PlanEngineStep,
  PlanEngineThrew,
  type PlanResumeToken,
  TAKEOVER_RESUME_RUN_MAX_COST_USD,
  runBrowserUsePlanSignup,
} from './plan-engine';

// VIL-718 · the plan engine's side of the takeover link. Fake Browser Use answers only, in the
// v4 shapes the recorded fixtures carry; no request leaves the process. The flag and the
// engines' refusals are pinned here; each test that needs them says so.
const NOW = new Date('2026-12-01T12:01:00.000Z');
const HARDENING = 'BROWSER_USE_SIGNUP_HARDENING_ENABLED';

beforeEach(() => {
  vi.stubEnv(TAKEOVER_LINK_ENABLED_ENV, '');
  vi.stubEnv(HARDENING, '');
  // Path scope is its own flag. These proofs keep today's checkout URL.
  vi.stubEnv('SIGNUP_PATH_SCOPE_ENABLED', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});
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

function stopAt(outcome: string, detail: string): Record<string, unknown> {
  return {
    outcome,
    detail,
    choice_index: null,
    checkout_url: null,
    cart_total_cents: null,
    cart_currency: null,
    hold_minutes: null,
    saved_card_on_file: false,
    security_code_required: false,
    payment_details_entered: false,
  };
}

const CHECKOUT = {
  ...stopAt('reached_checkout', 'none'),
  choice_index: 0,
  checkout_url: 'https://register.example-rec.test/Checkout',
  cart_total_cents: 9800,
  cart_currency: 'cad',
  hold_minutes: 5,
  saved_card_on_file: true,
};

type Logged = { method: string; path: string; body: Record<string, unknown> };

/**
 * `first`: what the run the engine creates answers. `queued`: what the follow-up after a
 * takeover answers. `followUp: 'busy'` makes that session answer 409, so the resume falls
 * back to an interrupting queue. `queue` is how that fallback behaves. `queuePost` is the
 * follow-up create's own refusal.
 */
function setup(options: {
  first?: unknown;
  queued?: unknown;
  followUp?: 'busy';
  queue?: 'dispatches' | 'dropped' | 'never';
  queuePost?: number | 'lost';
  afterTaken?: { read?: number; cap?: number };
  assisted?: boolean;
}) {
  let clock = NOW.getTime();
  const log: Logged[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const path = `${parsed.pathname.replace('/api/v4', '')}${parsed.search}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    log.push({ method, path, body });
    if (method === 'POST' && path === '/runs') {
      // A follow-up on a session the parent already used (Browser Use HITL) is a new run
      // id. The idle queue below stays pending, which is what the preview saw.
      if (typeof body.sessionId === 'string') {
        if (options.queuePost === 'lost') throw new TypeError('fetch failed');
        if (typeof options.queuePost === 'number') {
          return new Response('{}', { status: options.queuePost });
        }
        if (options.followUp === 'busy') return new Response('busy', { status: 409 });
        return Response.json({ id: 'run-q1', sessionId: body.sessionId });
      }
      return Response.json({ id: 'run-1', sessionId: 'bu-session-1' });
    }
    if (method === 'POST' && path === '/sessions/bu-session-1/queue') {
      return Response.json({ id: 7, sessionId: 'bu-session-1', runId: null, status: 'pending' });
    }
    if (method === 'GET' && path === '/sessions/bu-session-1/queue/7') {
      if (options.afterTaken?.read) return new Response('{}', { status: options.afterTaken.read });
      if (options.queue === 'never') {
        return Response.json({ id: 7, sessionId: 'bu-session-1', runId: null, status: 'pending' });
      }
      return options.queue === 'dropped'
        ? Response.json({ id: 7, sessionId: 'bu-session-1', runId: null, status: 'cancelled' })
        : Response.json({ id: 7, sessionId: 'bu-session-1', runId: 'run-q1', status: 'consumed' });
    }
    if (method === 'PATCH' && path === '/sessions/bu-session-1/cost-cap') {
      if (options.afterTaken?.cap) return new Response('{}', { status: options.afterTaken.cap });
      return Response.json({});
    }
    const run = /^\/runs\/(run-[a-z0-9]+)/.exec(path)?.[1];
    if (run && path.endsWith('/status')) return Response.json({ status: 'completed' });
    if (run && path.includes('/events')) {
      return Response.json({
        events: [
          {
            id: 1,
            type: run === 'run-1' ? 'browser.ready' : 'browser.reattached',
            data: { live_view_url: LIVE, browser_session_id: 'browser-1' },
          },
        ],
        nextAfter: null,
      });
    }
    if (run && path.endsWith('/cancel')) return Response.json({ id: run, status: 'cancelled' });
    if (run) {
      return Response.json({
        id: run,
        status: 'completed',
        sessionId: 'bu-session-1',
        output: run === 'run-1' ? options.first : options.queued,
        error: null,
        totalCostUsd: '0.0400',
      });
    }
    if (path.startsWith('/browsers/')) return Response.json({ solveCaptchas: true });
    if (path === '/sessions/bu-session-1/cost') {
      return Response.json({ sessionId: 'bu-session-1', totalCostUsd: '0.090000' });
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

function plan(overrides: Partial<BrowserUsePlanInput> = {}) {
  const checkpoints: PlanResumeToken[] = [];
  const steps: PlanEngineStep[] = [];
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
    credentials: { username: 'ada-parent', password: 'fixture-pass', totp: null },
    checkSpendingCap: async () => ({ ok: true, reason: 'within' }),
    stillAuthorized: async () => true,
    onStep: async (step) => {
      steps.push(step);
    },
    resume: null,
    waitUntil: new Date(NOW.getTime() + 60 * 60_000),
    onCheckpoint: async (token) => {
      checkpoints.push(token);
      return true;
    },
    ...overrides,
  };
  return { input, checkpoints, steps };
}

const stopsBrowser = (log: Logged[]) =>
  log.some((r) => r.method === 'PATCH' && r.path === '/browsers/browser-1');

const detailEnum = (schema: unknown) =>
  (schema as { properties: { detail: { enum: string[] } } }).properties.detail.enum;

describe('VIL-718 · a stop only the parent can take over', () => {
  it('with the takeover link on, keeps the browser for a captcha and says how long it stays', async () => {
    const { deps, log } = setup({ first: stopAt('needs_human', 'captcha') });
    const { input } = plan({ takeover: true });
    const result = await runBrowserUsePlanSignup(input, deps);
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'captcha',
      liveViewUrl: LIVE,
      sessionId: 'bu-session-1',
      runId: 'run-1',
      browserId: 'browser-1',
      sessionCostUsd: null,
    });
    if (result.outcome === 'checkpointed') throw new Error('not a checkpoint');
    expect(result.holdExpiresAt?.toISOString()).toBe(
      new Date(NOW.getTime() + 900 * 1000).toISOString(),
    );
    // The browser stays open for the parent; the task told the agent the link is on, and the
    // run may answer `passkey`.
    expect(stopsBrowser(log)).toBe(false);
    const created = log.find((r) => r.method === 'POST' && r.path === '/runs');
    expect(String(created?.body.task)).toContain(
      '# skill browser-use-plan-signup\n\n# skill browser-use-takeover\n\n## This registration',
    );
    expect(detailEnum(created?.body.outputSchema)).toContain('passkey');
  });

  it('with the takeover link off, a captcha closes the browser and the task is unchanged', async () => {
    const { deps, log } = setup({ first: stopAt('needs_human', 'captcha') });
    const { input } = plan();
    const result = await runBrowserUsePlanSignup(input, deps);
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'captcha',
      liveViewUrl: null,
      holdExpiresAt: null,
      sessionCostUsd: '0.090000',
    });
    expect(stopsBrowser(log)).toBe(true);
    const created = log.find((r) => r.method === 'POST' && r.path === '/runs');
    expect(String(created?.body.task)).not.toContain('takeover');
    expect(created?.body.outputSchema).toEqual(BROWSER_USE_PLAN_OUTPUT_SCHEMA);
  });

  it('reads a passkey as the sign-in wall it always was while the link is off', async () => {
    const off = setup({ first: stopAt('needs_login', 'passkey') });
    const offResult = await runBrowserUsePlanSignup(plan().input, off.deps);
    expect(offResult).toMatchObject({ outcome: 'needs_login', detail: 'login_wall' });
    expect(offResult).toMatchObject({ liveViewUrl: LIVE, holdExpiresAt: null });

    const on = setup({ first: stopAt('needs_login', 'passkey') });
    const onResult = await runBrowserUsePlanSignup(plan({ takeover: true }).input, on.deps);
    expect(onResult).toMatchObject({
      outcome: 'needs_login',
      detail: 'passkey',
      liveViewUrl: LIVE,
    });
    if (onResult.outcome === 'checkpointed') throw new Error('not a checkpoint');
    expect(onResult.holdExpiresAt).not.toBeNull();
  });

  it('a run created with an outputSchema is not read from JSON text, on either lane', async () => {
    const auto = setup({ first: JSON.stringify(stopAt('needs_login', 'login_wall')) });
    expect(await runBrowserUsePlanSignup(plan().input, auto.deps)).toMatchObject({
      outcome: 'error',
      detail: 'unreadable_output',
    });

    const assisted = setup({
      first: JSON.stringify({
        outcome: 'ready_for_parent',
        detail: 'none',
        choice_index: 0,
        page_url: 'https://register.example-rec.test/Enroll',
        fee_cents: 9800,
        submitted: false,
        payment_details_entered: false,
      }),
      assisted: true,
    });
    expect(
      await runBrowserUseAssistedSignup(plan({ mode: 'assisted' }).input, assisted.deps),
    ).toMatchObject({ outcome: 'error', detail: 'unreadable_output' });
  });

  it('keeps a checkout hand-off exactly as before: the takeover link does not touch it', async () => {
    const { deps } = setup({ first: CHECKOUT });
    const result = await runBrowserUsePlanSignup(plan({ takeover: true }).input, deps);
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'payment_off',
      liveViewUrl: LIVE,
      choiceIndex: 0,
    });
  });
});

describe('VIL-718 · picking the session back up after the parent is done', () => {
  const resume = {
    sessionId: 'bu-session-1',
    browserId: 'browser-1',
    purpose: 'captcha' as const,
    round: 1,
  };

  it.each(['code', 'captcha'] as const)(
    'after a %s, resumes on the same session even when a queued message would stay pending',
    async (purpose) => {
      const { deps, log } = setup({ queued: CHECKOUT, queue: 'never' });
      const result = await runBrowserUsePlanSignup(
        plan({ takeover: true, takeoverResume: { ...resume, purpose } }).input,
        deps,
      );
      const follow = log.filter((r) => r.method === 'POST' && r.path === '/runs');
      expect(follow).toHaveLength(1);
      expect(follow[0]?.body).toMatchObject({
        sessionId: 'bu-session-1',
        agentmail: false,
        maxCostUsd: TAKEOVER_RESUME_RUN_MAX_COST_USD,
        ...signupRunModel(),
      });
      expect(follow[0]?.body.browserSettings).toBeUndefined();
      expect(follow[0]?.body.secretBindings).toBeUndefined();
      expect(follow[0]?.body.keepAlive).toBe(CHECKOUT_KEEP_ALIVE_SECONDS);
      expect(String(follow[0]?.body.task)).toContain(`"takeover_done": "${purpose}"`);
      expect(log.some((r) => r.path.includes('/queue'))).toBe(false);
      expect(result).toMatchObject({
        outcome: 'needs_human',
        detail: 'payment_off',
        charged: 'nothing',
        runId: 'run-q1',
      });
    },
  );

  it('records the follow-up run at once, with the resume skill and no credential', async () => {
    const { deps, log } = setup({ queued: JSON.stringify(CHECKOUT) });
    const { input, checkpoints } = plan({ takeover: true, takeoverResume: resume });
    const result = await runBrowserUsePlanSignup(input, deps);

    const follow = log.find((r) => r.method === 'POST' && r.path === '/runs');
    const text = String(follow?.body.task);
    // The resume skill, then the plan's own skill and facts, then the answer format.
    expect(text.indexOf('# skill browser-use-takeover-resume')).toBe(0);
    expect(text).toContain('# skill browser-use-plan-signup');
    expect(text).toContain('"takeover_done": "captcha"');
    // The parent signed in themselves: no credential alias for a turn with no secret bindings.
    expect(text).toContain('"credentials": null');
    expect(text).not.toContain('fixture-pass');
    expect(follow?.body.secretBindings).toBeUndefined();
    expect(text).toContain('## Answer format');
    expect(log.some((r) => r.path.includes('/queue'))).toBe(false);
    expect(log.some((r) => r.path === '/sessions/bu-session-1/cost-cap')).toBe(false);
    expect(checkpoints[0]).toEqual({
      phase: 'signup',
      runId: 'run-q1',
      sessionId: 'bu-session-1',
      browserId: 'browser-1',
      takeover: { purpose: 'captcha', round: 1 },
    });
    // The follow-up answered in JSON text; it reads like any run's answer.
    expect(result).toMatchObject({
      outcome: 'needs_human',
      detail: 'payment_off',
      choiceIndex: 0,
      cartTotalCents: 9800,
      runId: 'run-q1',
      liveViewUrl: LIVE,
    });
  });

  it('a second stop after the resume keeps its browser for another takeover', async () => {
    const { deps } = setup({ queued: JSON.stringify(stopAt('needs_login', 'verification_code')) });
    const result = await runBrowserUsePlanSignup(
      plan({ takeover: true, takeoverResume: resume }).input,
      deps,
    );
    expect(result).toMatchObject({
      outcome: 'needs_login',
      detail: 'verification_code',
      liveViewUrl: LIVE,
      runId: 'run-q1',
    });
  });

  it('a busy session whose queued resume is dropped ends as an error and stops the browser', async () => {
    const { deps, log } = setup({ followUp: 'busy', queue: 'dropped' });
    const result = await runBrowserUsePlanSignup(
      plan({ takeover: true, takeoverResume: resume }).input,
      deps,
    );
    expect(result).toMatchObject({ outcome: 'error', detail: 'run_cancelled', liveViewUrl: null });
    expect(log.find((r) => r.path.endsWith('/queue'))?.body.interrupt).toBe(true);
    expect(stopsBrowser(log)).toBe(true);
  });

  it('a throw before the follow-up still stops the parent’s browser', async () => {
    const { deps, log } = setup({});
    const broken = {
      ...deps,
      loadTask: async () => {
        throw new Error('skill unavailable');
      },
    };
    await expect(
      runBrowserUsePlanSignup(plan({ takeover: true, takeoverResume: resume }).input, broken),
    ).rejects.toThrow(PlanEngineThrew);
    expect(stopsBrowser(log)).toBe(true);
    expect(log.some((r) => r.path === '/sessions/bu-session-1/queue')).toBe(false);
  });

  it('never waits on a takeover token as if its run were still going', async () => {
    const { deps } = setup({});
    const token: PlanResumeToken = {
      phase: 'takeover',
      runId: 'run-1',
      sessionId: 'bu-session-1',
      browserId: 'browser-1',
      purpose: 'captcha',
      loginLinkId: '00000000-0000-4000-8000-000000000001',
      expiresAt: NOW.toISOString(),
      round: 1,
      doneAt: NOW.toISOString(),
      lapsedAt: null,
    };
    await expect(runBrowserUsePlanSignup(plan({ resume: token }).input, deps)).rejects.toThrow(
      PlanEngineThrew,
    );
  });

  it('a later sweep waits on the assisted turn already started instead of opening a second browser', async () => {
    const ready = {
      outcome: 'ready_for_parent',
      detail: 'none',
      choice_index: 0,
      page_url: 'https://register.example-rec.test/Enroll',
      fee_cents: 9800,
      submitted: false,
      payment_details_entered: false,
    };
    const { deps, log } = setup({ queued: JSON.stringify(ready), assisted: true });
    const { input } = plan({
      mode: 'assisted',
      takeover: true,
      resume: {
        phase: 'signup',
        runId: 'run-q1',
        sessionId: 'bu-session-1',
        browserId: 'browser-1',
        takeover: { purpose: 'sign_in', round: 1 },
      },
    });
    const result = await runBrowserUseAssistedSignup(input, deps);
    expect(log.some((r) => r.method === 'POST' && r.path === '/runs')).toBe(false);
    expect(log.some((r) => r.method === 'POST' && r.path.endsWith('/queue'))).toBe(false);
    expect(log.some((r) => r.method === 'GET' && r.path === '/runs/run-q1/status')).toBe(true);
    expect(result).toMatchObject({
      outcome: 'ready_for_parent',
      choiceIndex: 0,
      liveViewUrl: LIVE,
      sessionId: 'bu-session-1',
    });
  });

  it('the assisted engine picks the same session back up too', async () => {
    const ready = {
      outcome: 'ready_for_parent',
      detail: 'none',
      choice_index: 0,
      page_url: 'https://register.example-rec.test/Enroll',
      fee_cents: 9800,
      submitted: false,
      payment_details_entered: false,
    };
    const { deps, log } = setup({ queued: JSON.stringify(ready), assisted: true });
    const { input, checkpoints } = plan({
      mode: 'assisted',
      takeover: true,
      takeoverResume: { ...resume, purpose: 'sign_in' },
    });
    const result = await runBrowserUseAssistedSignup(input, deps);
    const follow = log.find((r) => r.method === 'POST' && r.path === '/runs');
    expect(follow?.body.sessionId).toBe('bu-session-1');
    expect(String(follow?.body.task)).toContain('# skill browser-use-assisted-signup');
    expect(String(follow?.body.task)).toContain('"takeover_done": "sign_in"');
    expect(checkpoints[0]).toMatchObject({ phase: 'signup', runId: 'run-q1' });
    expect(result).toMatchObject({
      outcome: 'ready_for_parent',
      choiceIndex: 0,
      liveViewUrl: LIVE,
    });
  });

  it('the assisted turn after a done on a class with no stated price carries its addendum too', async () => {
    const ready = {
      outcome: 'ready_for_parent',
      detail: 'none',
      choice_index: 0,
      page_url: 'https://register.example-rec.test/Enroll',
      fee_cents: 12500,
      submitted: false,
      payment_details_entered: false,
    };
    const { deps, log } = setup({ queued: JSON.stringify(ready), assisted: true });
    const { input } = plan({
      mode: 'assisted',
      takeover: true,
      takeoverResume: { ...resume, purpose: 'sign_in' },
      binding: {
        approved: {
          v: 1,
          sessions: [
            {
              sessionId: 'sat-0900',
              program: { courseIds: [], name: 'Preschool Swim' },
              startsAt: '2027-01-09T14:00:00.000Z',
              sharesDate: false,
              amount: { kind: 'unstated' },
            },
          ],
          quantity: 1,
          maxCents: 0,
          countsAgainstSeason: false,
          seasonKey: null,
          hold: 'price_unstated',
        },
        childFirstName: 'Ada',
        siblingFirstNames: [],
        timeZone: 'America/Toronto',
        freeCheckoutEnabled: false,
        priorChargeNow: async () => false,
      },
    });
    const result = await runBrowserUseAssistedSignup(input, deps);
    const follow = log.find((r) => r.method === 'POST' && r.path === '/runs');
    expect(String(follow?.body.task)).toContain(
      '# skill browser-use-assisted-signup\n\n# skill browser-use-price-unstated\n\n# skill browser-use-takeover\n\n## This registration',
    );
    expect(String(follow?.body.task)).toContain('"max_price_cents": null');
    // A fee over the plan's maximum is not a stop: the class had no price to hold it to.
    expect(result).toMatchObject({ outcome: 'ready_for_parent', detail: 'price_unstated' });
  });
});

describe('VIL-718 · off, a run is what it was on main', () => {
  const READY = {
    outcome: 'ready_for_parent',
    detail: 'none',
    choice_index: 0,
    page_url: 'https://register.example-rec.test/Enroll',
    fee_cents: 9800,
    submitted: false,
    payment_details_entered: false,
  };
  const created = (log: Logged[]) => log.find((r) => r.method === 'POST' && r.path === '/runs');

  it.each([false, true])(
    'takeover %s: the addendum and `passkey` go only to a run the parent may take over',
    async (takeover) => {
      const auto = setup({ first: stopAt('sold_out', 'none') });
      await runBrowserUsePlanSignup(plan({ takeover }).input, auto.deps);
      const assisted = setup({ first: READY, assisted: true });
      await runBrowserUseAssistedSignup(plan({ mode: 'assisted', takeover }).input, assisted.deps);

      for (const [log, schema] of [
        [auto.log, BROWSER_USE_PLAN_OUTPUT_SCHEMA],
        [assisted.log, BROWSER_USE_ASSISTED_OUTPUT_SCHEMA],
      ] as const) {
        const body = created(log)?.body;
        expect(String(body?.task).includes('# skill browser-use-takeover')).toBe(takeover);
        if (takeover) {
          expect(detailEnum(body?.outputSchema)).toEqual([...detailEnum(schema), 'passkey']);
        } else {
          expect(body?.outputSchema).toEqual(schema);
        }
      }
    },
  );

  it('a caller that does not say has the flag’s answer', async () => {
    vi.stubEnv(TAKEOVER_LINK_ENABLED_ENV, 'true');
    const lit = setup({ first: stopAt('needs_human', 'captcha') });
    expect(await runBrowserUsePlanSignup(plan().input, lit.deps)).toMatchObject({
      liveViewUrl: LIVE,
    });
    vi.stubEnv(TAKEOVER_LINK_ENABLED_ENV, 'true\n');
    const dark = setup({ first: stopAt('needs_human', 'captcha') });
    expect(await runBrowserUsePlanSignup(plan().input, dark.deps)).toMatchObject({
      liveViewUrl: null,
    });
    expect(String(created(dark.log)?.body.task)).not.toContain('takeover');
  });
});

// VIL-825 · the turn after a takeover runs in the parent's signed-in account like the first
// run. Hardened, a turn Browser Use took and nobody read is a charge of unknown amount, with
// the payment row the engine writes for one. Unhardened it is main's: nothing.
describe('VIL-718 · the turn after a takeover nobody read', () => {
  const resume = {
    sessionId: 'bu-session-1',
    browserId: 'browser-1',
    purpose: 'captcha' as const,
    round: 1,
  };
  const turn = async (options: Parameters<typeof setup>[0], hardening: string) => {
    vi.stubEnv(HARDENING, hardening);
    const { deps, log } = setup(options);
    const { input, steps } = plan({ takeover: true, takeoverResume: resume });
    const result = await runBrowserUsePlanSignup(input, deps);
    return { result, log, payments: steps.filter((step) => step.step === 'payment') };
  };

  it.each<[string, Parameters<typeof setup>[0], string]>([
    ['Browser Use drops the turn', { followUp: 'busy', queue: 'dropped' }, 'run_cancelled'],
    ['the turn never dispatches', { followUp: 'busy', queue: 'never' }, 'timeout'],
    [
      'a read of the taken turn answers 404',
      { followUp: 'busy', afterTaken: { read: 404 } },
      'api_error',
    ],
    [
      'its cap is refused once it runs',
      { followUp: 'busy', afterTaken: { cap: 404 } },
      'api_error',
    ],
  ])('%s: hardened, unknown with its payment row; off, nothing', async (_why, options, detail) => {
    const off = await turn(options, '');
    expect(off.result).toMatchObject({ outcome: 'error', detail, charged: 'nothing' });
    expect(off.payments).toEqual([]);

    const on = await turn(options, 'true');
    expect(on.result).toMatchObject({ outcome: 'error', detail, charged: 'unknown' });
    expect(on.payments).toEqual([
      { step: 'payment', outcome: 'error', detail, amountChargedCents: null, confirmed: false },
    ]);
    expect(stopsBrowser(on.log)).toBe(true);
  });

  it('a turn whose cap is refused once it runs is cancelled, not left going', async () => {
    const { log } = await turn({ followUp: 'busy', afterTaken: { cap: 404 } }, 'true');
    expect(log.some((r) => r.method === 'POST' && r.path === '/runs/run-q1/cancel')).toBe(true);
  });

  it('a follow-up create that refuses the turn made none: nothing, hardened too', async () => {
    const { result, payments } = await turn({ queuePost: 422 }, 'true');
    expect(result).toMatchObject({ outcome: 'error', detail: 'api_error', charged: 'nothing' });
    expect(payments).toEqual([]);
  });

  it('a turn lost on its way to Browser Use throws as a run that may exist', async () => {
    vi.stubEnv(HARDENING, 'true');
    const { deps, log } = setup({ queuePost: 'lost' });
    const thrown = await runBrowserUsePlanSignup(
      plan({ takeover: true, takeoverResume: resume }).input,
      deps,
    ).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(PlanEngineThrew);
    expect(thrown).toMatchObject({ runAttempted: true, runId: null });
    expect(stopsBrowser(log)).toBe(true);
  });

  it('assisted: the queued turn’s answer, read as text, gives up no card number', async () => {
    vi.stubEnv(HARDENING, 'true');
    const card = '4242424242424242';
    const { deps } = setup({
      assisted: true,
      queued: JSON.stringify({
        outcome: 'ready_for_parent',
        detail: 'none',
        choice_index: 0,
        page_url: `https://register.example-rec.test/Enroll?ref=${card}`,
        fee_cents: 9800,
        submitted: false,
        payment_details_entered: false,
      }),
    });
    const result = await runBrowserUseAssistedSignup(
      plan({ mode: 'assisted', takeover: true, takeoverResume: { ...resume, purpose: 'sign_in' } })
        .input,
      deps,
    );
    expect(result).toMatchObject({ outcome: 'ready_for_parent', choiceIndex: 0 });
    expect(JSON.stringify(result)).not.toContain(card);
  });
});
