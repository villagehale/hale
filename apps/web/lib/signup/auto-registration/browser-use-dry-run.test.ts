import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSkill } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import { browserUseApi } from '../browser-use/client';
import { CHECKOUT_KEEP_ALIVE_SECONDS } from '../browser-use/engine';
import { generateSignupPassword } from './account';
import {
  DRY_RUN_SKILL,
  dryCostEstimate,
  isPaySubmitName,
  liveDryRunRefusal,
  readDryRunCapUsd,
  refusedSecretArg,
  runBrowserUseDryRun,
  stepClicksPay,
} from './browser-use-dry-run';
import { captchaVendorOf, foldCaptcha } from './captcha-watch';
import { type DryRunIdentity, identityFields, parseDryRunIdentity } from './identity';

const NOW = new Date('2026-10-21T15:00:00.000Z');
const SESSION = '1b7e4a52-9c0e-4f0a-8e57-6c4a0f3d2e90';
const RUN = '6f1c2d1e-0d4b-4c39-9a3e-2b1f7f0b9a11';
const RUN_2 = '7a2b3c4d-1e2f-4a5b-8c6d-9e0f1a2b3c4d';
const RUN_3 = '8b3c4d5e-2f30-4b6c-9d7e-0f1a2b3c4d5e';
const BROWSER = '040b64a4-e01c-4b87-8179-44f5bc9093fe';
const API_KEY = 'test-browser-use-key';
const CDP = 'wss://cdp.example.test/dry-run-fixture';
const PAGE = 'https://www.amilia.com/en/register';
const SKILL = 'Fill from fields. Never pay.';

type Route = { status?: number; body?: unknown };

function exampleIdentity(): DryRunIdentity {
  const parsed = parseDryRunIdentity(
    JSON.parse(readFileSync(new URL('./example-identity.json', import.meta.url), 'utf8')),
  );
  if (!parsed) throw new Error('example identity');
  return parsed;
}

function costBody(total: string, model = '0.250000') {
  return {
    sessionId: SESSION,
    numRuns: 1,
    llmCostUsd: model,
    searchCostUsd: '0.000000',
    browserCostUsd: '0.750000',
    proxyCostUsd: '0.000000',
    proxyUsedMb: '0',
    totalCostUsd: total,
  };
}

function dryOutput(overrides: Record<string, unknown> = {}) {
  return {
    outcome: 'reached_payment',
    detail: null,
    page_url: null,
    payment_details_entered: false,
    steps: ['Create account'],
    ...overrides,
  };
}

function readyEvents(
  extra: Array<{ id: number; type: string; data: Record<string, unknown> }> = [],
) {
  return {
    events: [
      { id: 1, type: 'run.started', data: {} },
      {
        id: 2,
        type: 'browser.ready',
        data: {
          live_view_url: 'https://live.browser-use.com/s/fixture-live-view-token',
          browser_session_id: BROWSER,
        },
      },
      ...extra,
    ],
    nextAfter: null,
  };
}

function fixtureFetch(routes: Record<string, Route | Route[]>) {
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
    const entry = routes[key];
    const route = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
    if (!route) throw new Error(`unexpected ${key}`);
    const status = route.status ?? 200;
    if (status === 204) return new Response(null, { status });
    return Response.json(route.body ?? {}, { status });
  });
  return { fetchImpl, requests };
}

function posts(requests: { method: string; path: string; body: unknown }[]) {
  return requests.filter((request) => request.method === 'POST' && request.path === '/api/v4/runs');
}

function stops(requests: { method: string; path: string }[]) {
  return requests.filter(
    (request) => request.method === 'PATCH' && request.path.includes('/browsers/'),
  );
}

function straddle(secret: string): string {
  const start = 160 - Math.floor(secret.length / 2);
  return `${'q'.repeat(start)}${secret}${'z'.repeat(12)}`;
}

function factsOf(body: unknown): {
  fields: { kind: string; name: string; value: string }[];
  verification_code: string | null;
  verification_channel: string | null;
  captcha_solved: boolean;
  activation_opened?: boolean;
  generated_account_sign_in?: boolean;
  site_terms?: string;
} {
  const task = (body as { task: string }).task;
  const match = task.match(/```json\n([\s\S]*?)\n```/);
  if (!match?.[1]) throw new Error('task facts missing');
  return JSON.parse(match[1]);
}

function harness(routes: Record<string, Route | Route[]>) {
  const { fetchImpl, requests } = fixtureFetch(routes);
  const opened: string[] = [];
  const loaded: string[] = [];
  const pauses: string[] = [];
  let clock = NOW.getTime();
  const api = browserUseApi({ apiKey: API_KEY, fetch: fetchImpl, solveCaptchas: true });
  return {
    requests,
    opened,
    loaded,
    pauses,
    run: (
      overrides: Partial<Parameters<typeof runBrowserUseDryRun>[0]> = {},
      deps: Partial<Parameters<typeof runBrowserUseDryRun>[1]> = {},
    ) =>
      runBrowserUseDryRun(
        { url: PAGE, identity: exampleIdentity(), capUsd: 5, code: null, ...overrides },
        {
          api,
          loadTask: async (name) => {
            loaded.push(name);
            return SKILL;
          },
          sleep: async (ms) => {
            clock += ms;
          },
          now: () => new Date(clock),
          openCaptcha: (cdpUrl) => {
            opened.push(cdpUrl);
            return { snapshot: () => [], close: () => undefined };
          },
          secrets: [API_KEY],
          onPause: (pause) => {
            pauses.push(pause.state);
          },
          ...deps,
        },
      ),
  };
}

function baseRoutes(summary: unknown, extra: Record<string, Route | Route[]> = {}) {
  return {
    'POST /runs': { body: { id: RUN, sessionId: SESSION } },
    [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
    [`GET /runs/${RUN}/events`]: { body: readyEvents() },
    [`GET /runs/${RUN}`]: {
      body: { id: RUN, status: 'completed', sessionId: SESSION, output: summary },
    },
    [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
    [`PATCH /browsers/${BROWSER}`]: { body: { id: BROWSER, status: 'stopped' } },
    [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
    [`POST /runs/${RUN}/cancel`]: { body: { id: RUN, status: 'cancelled' } },
    ...extra,
  };
}

describe('identity fields', () => {
  it('fills text, select, date, radio, and checkbox, and has no card', () => {
    const identity = exampleIdentity();
    const fields = identityFields(identity);
    const kinds = new Set(fields.map((field) => field.kind));
    expect(kinds).toEqual(new Set(['text', 'select', 'date', 'radio', 'checkbox']));
    expect(fields.find((field) => field.name === 'street')?.value).toBe('123 Example Street');
    expect(fields.find((field) => field.name === 'child_gender')).toMatchObject({
      kind: 'radio',
      value: 'girl',
    });
    expect(fields.find((field) => field.name === 'child_grade')).toMatchObject({
      kind: 'select',
      value: 'preschool',
    });
    expect(fields.find((field) => field.name === 'parent_date_of_birth')).toMatchObject({
      kind: 'date',
      value: '1990-01-15',
    });
    expect(fields.find((field) => field.name === 'waiver_liability')?.value).toBe('yes');
    expect(fields.find((field) => field.name === 'waiver_photo_release')?.value).toBe('no');
    expect(fields.some((field) => /card|cvv|pan/i.test(field.name))).toBe(false);
    expect(fields.some((field) => /\d{13,19}/.test(field.value))).toBe(false);
  });

  it('omits an optional grade', () => {
    const identity = exampleIdentity();
    const { grade: _grade, ...child } = identity.child;
    const parsed = parseDryRunIdentity({ ...identity, child });
    if (!parsed) throw new Error('identity');
    expect(identityFields(parsed).some((field) => field.name === 'child_grade')).toBe(false);
  });
});

describe('captcha vendors', () => {
  it('names recaptcha, hcaptcha, turnstile, other, and none', () => {
    expect(captchaVendorOf('reCAPTCHA v2')).toBe('recaptcha');
    expect(captchaVendorOf('hCaptcha')).toBe('hcaptcha');
    expect(captchaVendorOf('Cloudflare Turnstile')).toBe('turnstile');
    expect(captchaVendorOf('friendly-captcha')).toBe('other');
    expect(captchaVendorOf('')).toBe('none');
    expect(foldCaptcha([])).toMatchObject({ vendor: 'none', solverSuccess: null, solveMs: null });
  });
});

describe('payment stop', () => {
  it('treats pay controls as payment and checkout as the page to stop on', () => {
    expect(isPaySubmitName('Pay now')).toBe(true);
    expect(isPaySubmitName('Submit payment')).toBe(true);
    expect(isPaySubmitName('Place order')).toBe(true);
    expect(isPaySubmitName('Checkout')).toBe(false);
    expect(isPaySubmitName('Submit waiver')).toBe(false);
    expect(isPaySubmitName('Next')).toBe(false);
    expect(isPaySubmitName('Continue')).toBe(false);
    expect(stepClicksPay('Click Pay now')).toBe(true);
    expect(stepClicksPay('Checkout')).toBe(false);
  });
});

describe('dry cost', () => {
  it('prints the cap and does not fetch', () => {
    const previous = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error('network');
    };
    try {
      expect(dryCostEstimate({})).toEqual({
        ok: true,
        dryCost: true,
        worstCaseUsd: '5.00',
        browserUseMaxUsd: '5.00',
        modelMaxUsd: '0.00',
        capUsd: '5.00',
        modelSpend: 'included_in_browser_use',
      });
      expect(dryCostEstimate({ HALE_MAX_USD: '1.25' })).toMatchObject({
        ok: true,
        worstCaseUsd: '1.25',
        capUsd: '1.25',
      });
      expect(readDryRunCapUsd({ HALE_MAX_USD: '1.25' })).toBe(1.25);
      expect(dryCostEstimate({ HALE_MAX_USD: '-1' })).toEqual({ ok: false, refused: 'cap' });
      expect(dryCostEstimate({ HALE_MAX_USD: '0' })).toEqual({ ok: false, refused: 'cap' });
    } finally {
      globalThis.fetch = previous;
    }
  });

  it('refuses a secret flag and an unarmed live run', () => {
    expect(refusedSecretArg(['--url', 'https://example.com', '--card', 'nope'])).toBe(true);
    expect(refusedSecretArg(['--url', 'https://example.com'])).toBe(false);
    expect(liveDryRunRefusal({})).toBe('not_armed');
    expect(liveDryRunRefusal({ CI: '1', AUTO_REGISTRATION_DRY_RUN_LIVE: '1' })).toBe('ci');
    expect(liveDryRunRefusal({ AUTO_REGISTRATION_DRY_RUN_LIVE: '1' })).toBeNull();
  });
});

describe('browser use dry run', () => {
  it('sends every identity field on the production run and stops at payment', async () => {
    const { requests, opened, loaded, run } = harness(
      baseRoutes(
        dryOutput({
          steps: [
            'Create account',
            'typed not-a-real-password',
            `typed ${API_KEY}`,
            'saw 4242424242424242 on the page',
            'Checkout',
          ],
        }),
      ),
    );
    const result = await run();
    expect(result.state).toBe('reached_payment');
    expect(result.platform).toBe('amilia');
    expect(result.pause).toBeNull();
    expect(result.browserUseCostUsd).toBe('1.000000');
    expect(result.modelCostUsd).toBe('0.250000');
    expect(result.captcha).toEqual({ vendor: 'none', solverSuccess: null, solveMs: null });
    expect(loaded).toEqual([DRY_RUN_SKILL]);
    expect(opened).toEqual([CDP]);
    const sent = posts(requests);
    expect(sent).toHaveLength(1);
    const body = sent[0]?.body as { maxCostUsd: number; keepAlive: number; agentmail: boolean };
    expect(body).not.toHaveProperty('solveCaptchas');
    if (process.env.PAYMENT_HANDOFF_ENABLED === 'true') {
      expect(body).toMatchObject({ browserSettings: { allowResizing: true } });
    } else {
      expect(body).not.toHaveProperty('browserSettings');
    }
    expect(body).not.toHaveProperty('sessionId');
    expect(body.maxCostUsd).toBe(5);
    expect(body.keepAlive).toBe(CHECKOUT_KEEP_ALIVE_SECONDS);
    expect(body.agentmail).toBe(false);
    expect(JSON.stringify(body)).not.toContain('solveCaptchas');
    expect(JSON.stringify(body)).not.toContain('browser-use-payment');
    const facts = factsOf(sent[0]?.body);
    expect(facts.verification_code).toBeNull();
    expect(facts.captcha_solved).toBe(false);
    expect(new Set(facts.fields.map((field) => field.kind))).toEqual(
      new Set(['text', 'select', 'date', 'radio', 'checkbox']),
    );
    expect(facts.fields.find((field) => field.name === 'street')?.value).toBe('123 Example Street');
    expect(stops(requests)).toHaveLength(1);
    const printed = JSON.stringify(result);
    expect(printed).not.toContain(API_KEY);
    expect(printed).not.toContain('not-a-real-password');
    expect(printed).not.toContain('4242424242424242');
    expect(printed).not.toContain(CDP);
    expect(printed).not.toContain('live.browser-use.com');
    expect(printed).toContain('[redacted]');
  });

  it('stops when a payment field or a pay control is reported', async () => {
    const paid = harness(
      baseRoutes(dryOutput({ payment_details_entered: true, steps: ['Card number'] })),
    );
    const result = await paid.run();
    expect(result).toMatchObject({ state: 'error', detail: 'payment_entered' });
    expect(posts(paid.requests)).toHaveLength(1);
    expect(stops(paid.requests)).toHaveLength(1);

    const clicked = harness(baseRoutes(dryOutput({ steps: ['Pay now'] })));
    const clickedResult = await clicked.run();
    expect(clickedResult).toMatchObject({ state: 'error', detail: 'payment_entered' });
    expect(posts(clicked.requests)).toHaveLength(1);
  });

  it('pauses for an email code and resumes the same session', async () => {
    const order: string[] = [];
    const { requests, pauses, run } = harness({
      'POST /runs': [
        { body: { id: RUN, sessionId: SESSION } },
        { body: { id: RUN_2, sessionId: SESSION } },
      ],
      [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN_2}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN}/events`]: { body: readyEvents() },
      [`GET /runs/${RUN_2}/events`]: { body: { events: [], nextAfter: null } },
      [`GET /runs/${RUN}`]: {
        body: {
          id: RUN,
          status: 'completed',
          output: dryOutput({ outcome: 'awaiting_email_code', steps: ['Account email'] }),
        },
      },
      [`GET /runs/${RUN_2}`]: {
        body: {
          id: RUN_2,
          status: 'completed',
          output: dryOutput({ steps: ['entered 000111'] }),
        },
      },
      [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
      [`PATCH /browsers/${BROWSER}`]: { body: { status: 'stopped' } },
      [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
    });
    const result = await run(
      {},
      {
        onPause: (pause) => {
          order.push('pause');
          pauses.push(pause.state);
          expect(pause.sessionId).toBe(SESSION);
        },
        readCode: async () => {
          order.push('read');
          return '000111';
        },
        readActivationLink: async () => {
          throw new Error('a typed code does not read an activation link');
        },
      },
    );
    expect(order).toEqual(['pause', 'read']);
    expect(pauses).toEqual(['awaiting_email_code']);
    expect(result.state).toBe('reached_payment');
    const sent = posts(requests);
    expect(sent).toHaveLength(2);
    expect(factsOf(sent[0]?.body).verification_code).toBeNull();
    expect(factsOf(sent[1]?.body)).toMatchObject({
      verification_code: '000111',
      verification_channel: 'email',
    });
    expect(sent[1]?.body).toMatchObject({ sessionId: SESSION, maxCostUsd: 4 });
    expect(JSON.stringify(sent[1]?.body)).not.toContain('solveCaptchas');
    const between = requests.findIndex((request) => request.path === `/api/v4/runs/${RUN_2}`);
    const stopBeforeResume = requests
      .slice(0, between)
      .some((request) => request.method === 'PATCH');
    expect(stopBeforeResume).toBe(false);
    expect(stops(requests)).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('000111');
  });

  it('opens an activation link in the same session and does not type it', async () => {
    const link = 'https://www.amilia.com/activate?id=fixture-dry-token';
    const opened: string[] = [];
    const { requests, run } = harness({
      'POST /runs': [
        { body: { id: RUN, sessionId: SESSION } },
        { body: { id: RUN_2, sessionId: SESSION } },
      ],
      [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN_2}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN}/events`]: { body: readyEvents() },
      [`GET /runs/${RUN_2}/events`]: { body: { events: [], nextAfter: null } },
      [`GET /runs/${RUN}`]: {
        body: {
          id: RUN,
          status: 'completed',
          output: dryOutput({ outcome: 'awaiting_email_link', steps: ['Activation email'] }),
        },
      },
      [`GET /runs/${RUN_2}`]: {
        body: { id: RUN_2, status: 'completed', output: dryOutput({ steps: ['Signed in'] }) },
      },
      [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
      [`PATCH /browsers/${BROWSER}`]: { body: { status: 'stopped' } },
      [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
    });
    const result = await run(
      {},
      {
        readCode: async () => {
          throw new Error('an activation link is not a typed code');
        },
        readActivationLink: async () => ({ status: 'link', url: link }),
        openActivationLink: async ({ url, browserId }) => {
          opened.push(`${browserId} ${url}`);
          return 'opened';
        },
      },
    );
    expect(result.state).toBe('reached_payment');
    expect(opened).toEqual([`${BROWSER} ${link}`]);
    const sent = posts(requests);
    expect(sent).toHaveLength(2);
    expect(factsOf(sent[1]?.body).activation_opened).toBe(true);
    expect(factsOf(sent[1]?.body).verification_code).toBeNull();
    expect(JSON.stringify(sent[1]?.body)).not.toContain('fixture-dry-token');
    expect(JSON.stringify(result)).not.toContain('fixture-dry-token');
    const between = requests.findIndex((request) => request.path === `/api/v4/runs/${RUN_2}`);
    expect(requests.slice(0, between).some((request) => request.method === 'PATCH')).toBe(false);
  });

  it('keeps the same browser for the parent when activation ends on a sign-in page', async () => {
    const link = 'https://www.amilia.com/activate?id=fixture-dry-token';
    const live = 'https://live.browser-use.com/s/fixture-live-view-token';
    const { requests, run } = harness({
      'POST /runs': [
        { body: { id: RUN, sessionId: SESSION } },
        { body: { id: RUN_2, sessionId: SESSION } },
      ],
      [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN_2}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN}/events`]: { body: readyEvents() },
      [`GET /runs/${RUN_2}/events`]: { body: readyEvents() },
      [`GET /runs/${RUN}`]: {
        body: {
          id: RUN,
          status: 'completed',
          output: dryOutput({ outcome: 'awaiting_email_link', steps: ['Activation email'] }),
        },
      },
      [`GET /runs/${RUN_2}`]: {
        body: {
          id: RUN_2,
          status: 'completed',
          output: dryOutput({ outcome: 'needs_sign_in', steps: ['Sign-in page'] }),
        },
      },
      [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
      [`PATCH /browsers/${BROWSER}`]: { body: { status: 'stopped' } },
      [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
    });
    const result = await run(
      {},
      {
        readActivationLink: async () => ({ status: 'link', url: link }),
        openActivationLink: async () => 'opened',
      },
    );
    expect(result).toMatchObject({
      state: 'needs_sign_in',
      detail: 'login_wall',
      liveViewUrl: live,
      sessionId: SESSION,
    });
    expect(stops(requests)).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain('fixture-dry-token');
    expect(factsOf(posts(requests)[1]?.body).activation_opened).toBe(true);
    expect(factsOf(posts(requests)[1]?.body).generated_account_sign_in).toBe(true);
  });

  function signInRoutes(third: Record<string, unknown> | null) {
    const created = [
      { body: { id: RUN, sessionId: SESSION } },
      { body: { id: RUN_2, sessionId: SESSION } },
      ...(third ? [{ body: { id: RUN_3, sessionId: SESSION } }] : []),
    ];
    return {
      'POST /runs': created,
      [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN_2}/status`]: { body: { status: 'completed' } },
      ...(third ? { [`GET /runs/${RUN_3}/status`]: { body: { status: 'completed' } } } : {}),
      [`GET /runs/${RUN}/events`]: { body: readyEvents() },
      [`GET /runs/${RUN_2}/events`]: { body: readyEvents() },
      ...(third ? { [`GET /runs/${RUN_3}/events`]: { body: readyEvents() } } : {}),
      [`GET /runs/${RUN}`]: {
        body: {
          id: RUN,
          status: 'completed',
          output: dryOutput({ outcome: 'awaiting_email_link', steps: ['Activation email'] }),
        },
      },
      [`GET /runs/${RUN_2}`]: {
        body: {
          id: RUN_2,
          status: 'completed',
          output: dryOutput({
            outcome: 'needs_sign_in',
            page_url: 'https://www.amilia.com/en/login',
            steps: ['Sign-in page'],
          }),
        },
      },
      ...(third
        ? {
            [`GET /runs/${RUN_3}`]: {
              body: { id: RUN_3, status: 'completed', output: dryOutput(third) },
            },
          }
        : {}),
      [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
      [`PATCH /browsers/${BROWSER}`]: { body: { status: 'stopped' } },
      [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
    };
  }

  const activationLink = 'https://www.amilia.com/activate?id=fixture-dry-token';

  it('signs in with the generated credential on the same origin', async () => {
    const { requests, run } = harness(signInRoutes({ steps: ['Payment page'] }));
    const result = await run(
      {},
      {
        readActivationLink: async () => ({ status: 'link', url: activationLink }),
        openActivationLink: async () => 'opened',
      },
    );
    expect(result.state).toBe('reached_payment');
    expect(result.liveViewUrl).toBeNull();
    const sent = posts(requests);
    expect(sent).toHaveLength(3);
    expect(factsOf(sent[1]?.body).generated_account_sign_in).toBe(true);
    expect(factsOf(sent[2]?.body).generated_account_sign_in).toBe(true);
    expect(JSON.stringify(result)).not.toContain('not-a-real-password');
    expect(JSON.stringify(result)).not.toContain('fixture-dry-token');
  });

  it('refuses a sign-in on a different origin', async () => {
    const read = vi.fn(async () => 'https://evil.example/login');
    const { requests, run } = harness(signInRoutes(null));
    const result = await run(
      {},
      {
        readActivationLink: async () => ({ status: 'link', url: activationLink }),
        openActivationLink: async () => 'opened',
        readSignInPage: read,
      },
    );
    expect(result).toMatchObject({
      state: 'needs_sign_in',
      detail: 'login_wall',
      liveViewUrl: 'https://live.browser-use.com/s/fixture-live-view-token',
    });
    expect(posts(requests)).toHaveLength(2);
    expect(factsOf(posts(requests)[1]?.body).generated_account_sign_in).toBeUndefined();
    expect(stops(requests)).toHaveLength(0);
    expect(read).toHaveBeenCalledWith(BROWSER);
  });

  it('refuses a sign-in when no stored credential exists', async () => {
    const { requests, run } = harness(signInRoutes(null));
    const result = await run(
      { generatedAccount: false },
      {
        readActivationLink: async () => ({ status: 'link', url: activationLink }),
        openActivationLink: async () => 'opened',
      },
    );
    expect(result).toMatchObject({ state: 'needs_sign_in', detail: 'login_wall' });
    expect(posts(requests)).toHaveLength(2);
    expect(factsOf(posts(requests)[1]?.body).generated_account_sign_in).toBeUndefined();
    expect(stops(requests)).toHaveLength(0);
    expect(result.liveViewUrl).toBe('https://live.browser-use.com/s/fixture-live-view-token');
  });

  it('hands the browser back when the generated sign-in fails', async () => {
    const { requests, run } = harness(
      signInRoutes({ outcome: 'needs_sign_in', steps: ['Password rejected'] }),
    );
    const result = await run(
      {},
      {
        readActivationLink: async () => ({ status: 'link', url: activationLink }),
        openActivationLink: async () => 'opened',
      },
    );
    expect(result).toMatchObject({
      state: 'needs_sign_in',
      detail: 'login_wall',
      liveViewUrl: 'https://live.browser-use.com/s/fixture-live-view-token',
    });
    const sent = posts(requests);
    expect(sent).toHaveLength(3);
    expect(factsOf(sent[1]?.body).generated_account_sign_in).toBe(true);
    expect(factsOf(sent[2]?.body).generated_account_sign_in).toBe(true);
    expect(stops(requests)).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain('not-a-real-password');
  });

  it('instructs sign-in after activation and retries once on the activation host', async () => {
    const account = 'https://anc.ca.apm.activecommunities.com/fixturetown/activity/search';
    const signIn = 'https://anprodca.active.com/fixturetown/login';
    const link =
      'https://anprodca.active.com/fixturetown/servlet/OnlineActivate.sdi?id=fixture-ca-token';
    const read = vi.fn(async () => signIn);
    const { requests, run } = harness(
      signInRoutes({ outcome: 'needs_sign_in', page_url: signIn, steps: ['Still signed out'] }),
    );
    const result = await run(
      { url: account },
      {
        readActivationLink: async () => ({ status: 'link', url: link }),
        openActivationLink: async () => 'opened',
        readSignInPage: read,
      },
    );
    expect(result).toMatchObject({ state: 'needs_sign_in', detail: 'login_wall' });
    const sent = posts(requests);
    expect(sent).toHaveLength(3);
    expect(factsOf(sent[1]?.body).activation_opened).toBe(true);
    expect(factsOf(sent[1]?.body).generated_account_sign_in).toBe(true);
    expect(factsOf(sent[2]?.body).generated_account_sign_in).toBe(true);
    expect(JSON.stringify(result)).not.toContain('fixture-ca-token');
    expect(JSON.stringify(result)).not.toContain('not-a-real-password');
  });

  it('redacts a generated password and an activation URL that straddle the step cut', async () => {
    const password = generateSignupPassword(() => Buffer.alloc(24, 7));
    const link = 'https://anprodca.active.com/activate?id=fixture-straddle-token';
    const passwordStep = straddle(password);
    const linkStep = straddle(link);
    const passwordAt = passwordStep.indexOf(password);
    const linkAt = linkStep.indexOf(link);
    expect(passwordAt).toBeGreaterThan(0);
    expect(passwordAt).toBeLessThan(160);
    expect(passwordAt + password.length).toBeGreaterThan(160);
    expect(linkAt).toBeGreaterThan(0);
    expect(linkAt).toBeLessThan(160);
    expect(linkAt + link.length).toBeGreaterThan(160);
    const fragments = [
      password,
      password.slice(0, 160 - passwordAt),
      password.slice(160 - passwordAt),
      link,
      link.slice(0, 160 - linkAt),
      link.slice(160 - linkAt),
    ];
    for (const fragment of fragments) expect(fragment.length).toBeGreaterThanOrEqual(4);
    const identity = exampleIdentity();
    const { run } = harness(
      baseRoutes(
        dryOutput({
          outcome: 'reached_payment',
          steps: [passwordStep, linkStep],
        }),
      ),
    );
    const result = await run(
      { identity: { ...identity, account: { ...identity.account, password } } },
      { secrets: [link] },
    );
    const logged = JSON.stringify(result);
    expect(result.state).toBe('reached_payment');
    expect(result.steps.every((line) => line.length <= 160)).toBe(true);
    for (const fragment of fragments) expect(logged).not.toContain(fragment);
  });

  it('keeps awaiting_email_link when a step line is longer than 160 characters', async () => {
    const step = 'x'.repeat(162);
    const { pauses, run } = harness(
      baseRoutes(
        dryOutput({
          outcome: 'awaiting_email_link',
          steps: [step, 'Opened the mailbox'],
        }),
      ),
    );
    const result = await run({}, { readActivationLink: async () => ({ status: 'none' }) });
    expect(pauses).toEqual(['awaiting_email_link']);
    expect(result.detail).not.toBe('unreadable_output');
    expect(result.steps).toContain('x'.repeat(160));
    expect(result.steps).toContain('Opened the mailbox');
    expect(result.steps.every((line) => line.length <= 160)).toBe(true);
  });

  it('fails closed when no activation link arrives', async () => {
    const opened: string[] = [];
    const { requests, run } = harness(
      baseRoutes(dryOutput({ outcome: 'awaiting_email_link', steps: ['Activation email'] })),
    );
    const result = await run(
      {},
      {
        readActivationLink: async () => ({ status: 'none' }),
        openActivationLink: async () => {
          opened.push('opened');
          return 'opened';
        },
      },
    );
    expect(result).toMatchObject({ state: 'error', detail: 'activation_link_timeout' });
    expect(opened).toEqual([]);
    expect(posts(requests)).toHaveLength(1);
    expect(stops(requests)).toHaveLength(1);
  });

  it('stops as pending approval when the mailbox has a staff-approval note', async () => {
    const opened: string[] = [];
    const { run } = harness(
      baseRoutes(dryOutput({ outcome: 'awaiting_email_link', steps: ['Activation email'] })),
    );
    const result = await run(
      {},
      {
        readActivationLink: async () => ({ status: 'pending_approval' }),
        openActivationLink: async () => {
          opened.push('opened');
          return 'opened';
        },
      },
    );
    expect(result).toMatchObject({ state: 'pending_approval', detail: 'pending_approval' });
    expect(opened).toEqual([]);
  });

  it('does not open a link on another host', async () => {
    const opened: string[] = [];
    const { requests, run } = harness(
      baseRoutes(dryOutput({ outcome: 'awaiting_email_link', steps: ['Activation email'] })),
    );
    const result = await run(
      {},
      {
        readActivationLink: async () => ({ status: 'link', url: 'https://evil.example/activate' }),
        openActivationLink: async () => {
          opened.push('opened');
          return 'opened';
        },
      },
    );
    expect(result).toMatchObject({ state: 'error', detail: 'activation_link_refused' });
    expect(opened).toEqual([]);
    expect(posts(requests)).toHaveLength(1);
    expect(stops(requests)).toHaveLength(1);
  });

  it('keeps the browser when an SMS code never arrives', async () => {
    const { requests, run } = harness(
      baseRoutes(dryOutput({ outcome: 'awaiting_sms_code', steps: ['Phone'] })),
    );
    const result = await run({}, { readCode: async () => null });
    expect(result).toMatchObject({
      state: 'awaiting_code',
      pause: 'awaiting_sms_code',
    });
    expect(posts(requests)).toHaveLength(1);
    expect(stops(requests)).toHaveLength(0);
  });

  it('does not resume when the session cost cannot be read', async () => {
    const { requests, pauses, run } = harness({
      ...baseRoutes(dryOutput({ outcome: 'awaiting_email_code' })),
      [`GET /sessions/${SESSION}/cost`]: { status: 500, body: {} },
    });
    const result = await run(
      {},
      {
        readCode: async () => {
          throw new Error('should not ask');
        },
      },
    );
    expect(result).toMatchObject({ state: 'error', detail: 'cost_unread' });
    expect(pauses).toEqual([]);
    expect(posts(requests)).toHaveLength(1);
    expect(stops(requests)).toHaveLength(1);
  });

  it('does not resume once the cap is spent', async () => {
    const { requests, pauses, run } = harness({
      ...baseRoutes(dryOutput({ outcome: 'awaiting_email_code' })),
      [`GET /sessions/${SESSION}/cost`]: { body: costBody('6.000000') },
    });
    const result = await run({}, { readCode: async () => '000111' });
    expect(result).toMatchObject({ state: 'error', detail: 'over_cap' });
    expect(pauses).toEqual([]);
    expect(posts(requests)).toHaveLength(1);
    expect(stops(requests)).toHaveLength(1);
  });

  it('records a failed solver and does not continue', async () => {
    const shot = 'https://cdn.example.test/captcha.png';
    const { requests, run } = harness(
      baseRoutes(dryOutput(), {
        [`GET /runs/${RUN}/events`]: {
          body: readyEvents([
            {
              id: 3,
              type: 'BrowserUse.captchaSolverFinished',
              data: {
                vendor: 'reCAPTCHA',
                success: false,
                durationMs: 1200,
                targetId: 't1',
                screenshot_url: shot,
              },
            },
          ]),
        },
      }),
    );
    const result = await run();
    expect(result.state).toBe('captcha_solver_failed');
    expect(result.captcha).toEqual({ vendor: 'recaptcha', solverSuccess: false, solveMs: 1200 });
    expect(result.screenshots).toEqual([shot]);
    expect(posts(requests)).toHaveLength(1);
    expect(requests.some((request) => request.path === `/api/v4/runs/${RUN}/cancel`)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(CDP);
  });

  it('continues once after the solver finishes', async () => {
    const { requests, run } = harness({
      'POST /runs': [
        { body: { id: RUN, sessionId: SESSION } },
        { body: { id: RUN_2, sessionId: SESSION } },
      ],
      [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN_2}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN}/events`]: {
        body: readyEvents([
          {
            id: 3,
            type: 'BrowserUse.captchaSolverStarted',
            data: { vendor: 'hCaptcha', targetId: 't1' },
          },
          {
            id: 4,
            type: 'BrowserUse.captchaSolverFinished',
            data: { vendor: 'hCaptcha', success: true, durationMs: 3181, targetId: 't1' },
          },
        ]),
      },
      [`GET /runs/${RUN_2}/events`]: { body: { events: [], nextAfter: null } },
      [`GET /runs/${RUN}`]: {
        body: {
          id: RUN,
          status: 'completed',
          output: dryOutput({ outcome: 'error', detail: 'captcha', steps: ['Captcha'] }),
        },
      },
      [`GET /runs/${RUN_2}`]: { body: { id: RUN_2, output: dryOutput() } },
      [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
      [`PATCH /browsers/${BROWSER}`]: { body: { status: 'stopped' } },
      [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
      [`POST /runs/${RUN}/cancel`]: { body: { status: 'cancelled' } },
    });
    const result = await run();
    expect(result.state).toBe('reached_payment');
    expect(result.captcha).toEqual({ vendor: 'hcaptcha', solverSuccess: true, solveMs: 3181 });
    const sent = posts(requests);
    expect(sent).toHaveLength(2);
    expect(factsOf(sent[1]?.body).captcha_solved).toBe(true);
    expect(factsOf(sent[1]?.body).verification_code).toBeNull();
  });

  it('does not resume a second time when the solver already finished', async () => {
    const { requests, run } = harness({
      'POST /runs': [
        { body: { id: RUN, sessionId: SESSION } },
        { body: { id: RUN_2, sessionId: SESSION } },
      ],
      [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN_2}/status`]: { body: { status: 'completed' } },
      [`GET /runs/${RUN}/events`]: {
        body: readyEvents([
          {
            id: 3,
            type: 'BrowserUse.captchaSolverFinished',
            data: { vendor: 'Turnstile', success: true, durationMs: 800, targetId: 't1' },
          },
        ]),
      },
      [`GET /runs/${RUN_2}/events`]: { body: { events: [], nextAfter: null } },
      [`GET /runs/${RUN}`]: {
        body: { output: dryOutput({ outcome: 'error', detail: 'captcha' }) },
      },
      [`GET /runs/${RUN_2}`]: {
        body: { output: dryOutput({ outcome: 'error', detail: 'captcha' }) },
      },
      [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
      [`PATCH /browsers/${BROWSER}`]: { body: { status: 'stopped' } },
      [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
    });
    const result = await run();
    expect(result.state).toBe('captcha_solver_failed');
    expect(result.captcha.vendor).toBe('turnstile');
    expect(posts(requests)).toHaveLength(2);
  });

  it('names an unfinished captcha when the run ends first', async () => {
    const { run } = harness(
      baseRoutes(dryOutput(), {
        [`GET /runs/${RUN}/events`]: {
          body: readyEvents([
            {
              id: 3,
              type: 'BrowserUse.captchaSolverStarted',
              data: { vendor: 'recaptcha', targetId: 't1' },
            },
          ]),
        },
      }),
    );
    const result = await run();
    expect(result).toMatchObject({
      state: 'captcha_solver_failed',
      detail: 'captcha_unfinished',
    });
    expect(result.captcha.vendor).toBe('recaptcha');
  });
});

describe('solver switch', () => {
  it('omits solveCaptchas on the dry-run and sends true only on a signup browser', async () => {
    const { fetchImpl, requests } = fixtureFetch({
      'POST /browsers': { body: { id: BROWSER, cdpUrl: null } },
      'POST /runs': { body: { id: RUN, sessionId: SESSION } },
    });
    const on = browserUseApi({ apiKey: API_KEY, fetch: fetchImpl, solveCaptchas: true });
    await on.createBrowser({ profileId: 'profile-1', timeoutMinutes: 5, proxyCountryCode: 'CA' });
    await on.createRun({
      task: 'dry',
      outputSchema: {},
      model: 'gpt-6-luna',
      modelParams: { reasoning: { effort: 'high' } },
      agentmail: false,
      maxCostUsd: 5,
    });
    expect(requests[0]?.body).not.toHaveProperty('solveCaptchas');
    expect(requests[1]?.body).not.toHaveProperty('solveCaptchas');

    const signupFetch = fixtureFetch({
      'POST /browsers': { body: { id: BROWSER } },
      'POST /runs': { body: { id: RUN, sessionId: SESSION } },
    });
    const signup = browserUseApi({ apiKey: API_KEY, fetch: signupFetch.fetchImpl });
    await signup.createBrowser({
      profileId: 'profile-1',
      timeoutMinutes: 5,
      proxyCountryCode: null,
    });
    await signup.createRun({
      task: 'signup',
      outputSchema: {},
      model: 'gpt-6-luna',
      modelParams: { reasoning: { effort: 'high' } },
      browserSettings: { profileId: 'profile-1', record: false, proxyCountryCode: null },
      agentmail: false,
      maxCostUsd: 3,
    });
    expect(signupFetch.requests[0]?.body).toMatchObject({ solveCaptchas: true });
    expect(signupFetch.requests[1]?.body).not.toHaveProperty('solveCaptchas');
    expect(
      (signupFetch.requests[1]?.body as { browserSettings?: Record<string, unknown> } | undefined)
        ?.browserSettings,
    ).not.toHaveProperty('solveCaptchas');
  });
});

function page(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function resumeRoutes(detail: string) {
  return {
    'POST /runs': [
      { body: { id: RUN, sessionId: SESSION } },
      { body: { id: RUN_2, sessionId: SESSION } },
    ],
    [`GET /runs/${RUN}/status`]: { body: { status: 'completed' } },
    [`GET /runs/${RUN_2}/status`]: { body: { status: 'completed' } },
    [`GET /runs/${RUN}/events`]: { body: readyEvents() },
    [`GET /runs/${RUN_2}/events`]: { body: { events: [], nextAfter: null } },
    [`GET /runs/${RUN}`]: {
      body: {
        id: RUN,
        status: 'completed',
        output: dryOutput({ outcome: 'missing_field', detail, steps: [detail] }),
      },
    },
    [`GET /runs/${RUN_2}`]: {
      body: { id: RUN_2, status: 'completed', output: dryOutput({ steps: ['Checkout'] }) },
    },
    [`GET /browsers/${BROWSER}`]: { body: { id: BROWSER, cdpUrl: CDP, solveCaptchas: true } },
    [`PATCH /browsers/${BROWSER}`]: { body: { status: 'stopped' } },
    [`GET /sessions/${SESSION}/cost`]: { body: costBody('1.000000') },
  };
}

describe('recorded missing fields', () => {
  it('tells the agent the parent yes covers site terms, without naming the boxes', async () => {
    const { requests, run } = harness(baseRoutes(dryOutput()));
    const result = await run({ pageHtml: page('denver-activenet-terms.html') });
    expect(result.state).toBe('reached_payment');
    const facts = factsOf(posts(requests)[0]?.body);
    expect(facts.site_terms).toBe('accepted');
    expect(facts.fields).toContainEqual({ kind: 'checkbox', name: 'waiver_terms', value: 'yes' });
    const names = facts.fields.map((field) => field.name);
    expect(names).not.toContain('I agree to the Denver Terms of Use');
    expect(names).not.toContain('I agree to the Active Network Terms and Privacy Policy');
    expect(posts(requests)).toHaveLength(1);
  });

  it('pauses for a parent gender, then resumes with the answer', async () => {
    const paused = harness(baseRoutes(dryOutput({ outcome: 'missing_field', detail: 'Gender' })));
    const waiting = await paused.run();
    expect(waiting.state).toBe('awaiting_field');
    expect(waiting.detail).toBe('Gender');
    expect(posts(paused.requests)).toHaveLength(1);

    const { requests, run } = harness(resumeRoutes('Gender'));
    const result = await run(
      {},
      {
        readField: async (ask) => {
          expect(ask.key).toBe('parent_gender');
          return 'woman';
        },
      },
    );
    expect(result.state).toBe('reached_payment');
    expect(factsOf(posts(requests)[1]?.body).fields).toContainEqual({
      kind: 'radio',
      name: 'parent_gender',
      value: 'woman',
    });
  });

  it('generates a username when the site rejects an email and keeps it for the resume', async () => {
    const seen: string[] = [];
    const { requests, run } = harness(resumeRoutes('User Name must contain letters and numbers.'));
    const result = await run(
      { random: () => Buffer.alloc(4, 0) },
      {
        onUsername: (username) => {
          seen.push(username);
        },
      },
    );
    expect(result.state).toBe('reached_payment');
    expect(result.accountUsername).toBe('testparent0000');
    expect(seen).toEqual(['testparent0000']);
    const second = factsOf(posts(requests)[1]?.body).fields.find(
      (field) => field.name === 'account_username',
    );
    expect(second?.value).toBe('testparent0000');
    expect(JSON.stringify(result.steps)).not.toContain('testparent0000');
  });

  it('names the calendar-fitting session on the first task', async () => {
    const { requests, run } = harness(baseRoutes(dryOutput()));
    const result = await run({
      pageHtml: page('boulder-amilia-sessions.html'),
      busy: [{ startsAt: '2026-12-07T21:00:00.000Z', endsAt: '2026-12-07T22:00:00.000Z' }],
    });
    expect(result.state).toBe('reached_payment');
    expect(factsOf(posts(requests)[0]?.body).fields).toContainEqual({
      kind: 'text',
      name: 'class_session',
      value: 'Saturday Tumble',
    });
  });
});

describe('operator script', () => {
  it('does not open a database or call Anthropic, and leaves the solver on', () => {
    const source = readFileSync(
      join(import.meta.dirname, '../../../scripts/auto-registration-dry-run.ts'),
      'utf8',
    );
    expect(source).toContain('solveCaptchas: true');
    expect(source).toContain('--dry-cost');
    expect(source).not.toContain('createDb');
    expect(source).not.toContain('DATABASE_URL');
    expect(source).not.toContain('ANTHROPIC');
    expect(source).not.toContain('playwright');
    expect(source).not.toContain('@hale/db');
    expect(source).not.toContain('solveCaptchas: false');
  });

  it('the dry-run skill tells the agent to fill every kind and never pay', async () => {
    const skill = await loadSkill(
      join(
        import.meta.dirname,
        '../../../../../packages/agent/skills/auto-registration-browser-use-dry-run.md',
      ),
    );
    expect(skill.meta.name).toBe(DRY_RUN_SKILL);
    expect(skill.meta.tools).toEqual([]);
    expect(skill.instructions).toContain('text');
    expect(skill.instructions).toContain('select');
    expect(skill.instructions).toContain('date');
    expect(skill.instructions).toContain('radio');
    expect(skill.instructions).toContain('checkbox');
    expect(skill.instructions).toContain('Never press pay');
    expect(skill.instructions).toContain('awaiting_email_code');
    expect(skill.instructions).toContain('awaiting_email_link');
    expect(skill.instructions).toContain('needs_sign_in');
    expect(skill.instructions).toContain('only into a new-account password field');
    expect(skill.instructions).toContain('generated_account_sign_in');
    expect(skill.instructions).toContain('before returning `needs_sign_in`');
    expect(skill.instructions).not.toContain('Sign in to the same account');
    expect(skill.instructions).toContain('awaiting_sms_code');
    expect(skill.instructions).toContain('captcha_solved');
    expect(skill.instructions).toContain('## Dialogs, dropdowns, and date of birth');
    expect(skill.instructions).toContain("element.scrollIntoView({block:'center'})");
    expect(skill.instructions).toContain('document.elementFromPoint');
    expect(skill.instructions).toContain('child_date_of_birth');
    expect(skill.instructions).toContain(
      'Never stop with an error while a control is only scrolled out of view.',
    );
    expect(skill.instructions.indexOf('## Dialogs, dropdowns, and date of birth')).toBeLessThan(
      skill.instructions.indexOf('## Codes'),
    );
  });

  it('the signup skills keep the new-account password rule and hand a sign-in back', async () => {
    const root = join(import.meta.dirname, '../../../../../packages/agent/skills');
    for (const name of [
      'browser-use-signup.md',
      'browser-use-signup-fill.md',
      'browser-use-plan-signup.md',
    ]) {
      const skill = await loadSkill(join(root, name));
      expect(skill.instructions).toContain('activation_link');
      expect(skill.instructions).toContain('new-account password field');
      expect(skill.instructions).toContain('needs_login');
      expect(skill.instructions).toContain('login_wall');
      expect(skill.instructions).toContain('generated_account_sign_in');
      expect(skill.instructions).not.toContain('Sign in to the same account');
    }
  });
});
