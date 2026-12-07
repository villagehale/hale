import { describe, expect, it } from 'vitest';
import {
  HALE_TEAM_ID,
  HALE_WEB_PROJECT,
  PROD_DOMAIN,
  breakGlassIssue,
  breakGlassReason,
  redeployRequest,
  runBreakGlass,
} from '../../.github/scripts/prod-break-glass.mjs';

const when = new Date('2026-12-07T15:28:00.000Z');

function env(overrides = {}) {
  return {
    REASON: 'pause the coach flag',
    ACTOR: 'sloane',
    RUN_ID: '99',
    RUN_URL: 'https://github.com/villagehale/hale/actions/runs/99',
    GH_TOKEN: 'github-token-value',
    GITHUB_REPOSITORY: 'villagehale/hale',
    VERCEL_TOKEN: 'vercel-token-value',
    ...overrides,
  };
}

function harness(routes, overrides = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const route = routes.find((candidate) => candidate.match(url, init.method));
    if (!route) {
      return {
        ok: false,
        status: 404,
        async text() {
          return '';
        },
      };
    }
    const payload = typeof route.body === 'function' ? route.body() : (route.body ?? {});
    return {
      ok: route.status ? route.status >= 200 && route.status < 300 : true,
      status: route.status ?? 200,
      async text() {
        return JSON.stringify(payload);
      },
    };
  };
  return {
    calls,
    run: () =>
      runBreakGlass({
        env: env(overrides.env),
        fetch,
        now: () => when,
        sleep: async () => {},
        maxPolls: overrides.maxPolls ?? 3,
        pollIntervalMs: 0,
      }),
  };
}

describe('break-glass reason and record', () => {
  it('refuses a blank or short reason', () => {
    expect(breakGlassReason('').ok).toBe(false);
    expect(breakGlassReason('   pause').ok).toBe(false);
    expect(breakGlassReason('pause the coach flag').ok).toBe(true);
  });

  it('names who, when, and why, and does not name the gate status', () => {
    const issue = breakGlassIssue({
      actor: 'sloane',
      reason: 'pause the coach flag',
      at: when.toISOString(),
      runUrl: 'https://github.com/villagehale/hale/actions/runs/99',
      runId: '99',
    });
    expect(issue.title).toBe('Prod break-glass 99');
    expect(issue.body).toContain('sloane');
    expect(issue.body).toContain('pause the coach flag');
    expect(issue.body).toContain(when.toISOString());
    expect(issue.body).not.toContain('prod-text-gate (production)');
    expect(issue.body).not.toContain('vercel-token-value');
  });

  it('refuses a deployment that is not hale-web', () => {
    expect(redeployRequest({ id: 'dpl_other', name: 'site' }).ok).toBe(false);
    const request = redeployRequest({ id: 'dpl_live', name: HALE_WEB_PROJECT });
    expect(request.path).toContain('forceNew=1');
    expect(request.path).toContain(HALE_TEAM_ID);
    expect(request.body).toMatchObject({
      deploymentId: 'dpl_live',
      name: HALE_WEB_PROJECT,
      target: 'production',
    });
  });
});

describe('runBreakGlass', () => {
  it('does not call the network when the reason is missing', async () => {
    const { calls, run } = harness([], { env: { REASON: 'short' } });
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('reason_required');
    expect(calls).toHaveLength(0);
  });

  it('opens the issue and stops when VERCEL_TOKEN is missing', async () => {
    const { calls, run } = harness(
      [
        {
          match: (url, method) => method === 'POST' && url.endsWith('/issues'),
          body: { number: 41 },
        },
        {
          match: (url, method) => method === 'POST' && url.includes('/comments'),
          body: { id: 1 },
        },
      ],
      { env: { VERCEL_TOKEN: '' } },
    );
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('vercel_token_missing');
    expect(result.lines.join('\n')).toContain('VERCEL_TOKEN');
    expect(calls.some((call) => call.url.includes('api.vercel.com'))).toBe(false);
    expect(calls.some((call) => call.url.includes('/statuses/'))).toBe(false);
    const opened = calls.find((call) => call.url.endsWith('/issues'));
    expect(opened.body.body).toContain('sloane');
    expect(opened.body.body).not.toContain('github-token-value');
  });

  it('names GH_TOKEN and does not redeploy when it is missing', async () => {
    const { calls, run } = harness([], { env: { GH_TOKEN: '', GITHUB_TOKEN: '' } });
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('github_token_missing');
    expect(result.lines.join('\n')).toContain('GH_TOKEN');
    expect(calls).toHaveLength(0);
  });

  it('redeploys the current production deployment and assigns the domain', async () => {
    let polls = 0;
    const { calls, run } = harness([
      {
        match: (url, method) => method === 'POST' && url.endsWith('/issues'),
        body: { number: 41 },
      },
      {
        match: (url, method) => method === 'GET' && url.includes(`/deployments/${PROD_DOMAIN}`),
        body: { id: 'dpl_live', name: HALE_WEB_PROJECT, readyState: 'READY' },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/v13/deployments?'),
        body: { id: 'dpl_new', name: HALE_WEB_PROJECT, readyState: 'BUILDING' },
      },
      {
        match: (url, method) => method === 'GET' && url.includes('/deployments/dpl_new'),
        body: () => {
          polls += 1;
          return polls < 2
            ? { id: 'dpl_new', readyState: 'BUILDING' }
            : { id: 'dpl_new', readyState: 'READY', alias: [PROD_DOMAIN] };
        },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/aliases'),
        body: { alias: PROD_DOMAIN },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/comments'),
        body: { id: 1 },
      },
    ]);
    const result = await run();
    expect(result.ok).toBe(true);
    expect(result.aliasMoved).toBe(true);
    expect(result.deploymentId).toBe('dpl_new');
    expect(calls.some((call) => call.url.includes('/statuses/'))).toBe(false);
    const redeploy = calls.find(
      (call) => call.method === 'POST' && call.url.includes('/v13/deployments?'),
    );
    expect(redeploy.body.deploymentId).toBe('dpl_live');
    expect(redeploy.body.target).toBe('production');
    const comment = calls.find((call) => call.url.includes('/comments'));
    expect(comment.body.body).toContain('dpl_new');
    expect(comment.body.body).not.toContain('vercel-token-value');
  });

  it('promotes when the alias API refuses, and still requires the domain on a read-back', async () => {
    const { calls, run } = harness([
      {
        match: (url, method) => method === 'POST' && url.endsWith('/issues'),
        body: { number: 41 },
      },
      {
        match: (url, method) => method === 'GET' && url.includes(`/deployments/${PROD_DOMAIN}`),
        body: { id: 'dpl_live', name: HALE_WEB_PROJECT },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/v13/deployments?'),
        body: { id: 'dpl_new', readyState: 'READY' },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/aliases'),
        status: 409,
        body: { error: 'refused' },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/promote/'),
        body: { id: 'dpl_new' },
      },
      {
        match: (url, method) =>
          method === 'GET' && url.includes('/deployments/dpl_new') && !url.includes(PROD_DOMAIN),
        body: { id: 'dpl_new', readyState: 'READY', alias: [PROD_DOMAIN] },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/comments'),
        body: { id: 1 },
      },
    ]);
    const result = await run();
    expect(result.ok).toBe(true);
    expect(calls.some((call) => call.url.includes('/promote/'))).toBe(true);
  });

  it('does not report success when the read-back is missing the domain', async () => {
    const { run } = harness([
      {
        match: (url, method) => method === 'POST' && url.endsWith('/issues'),
        body: { number: 41 },
      },
      {
        match: (url, method) => method === 'GET' && url.includes(`/deployments/${PROD_DOMAIN}`),
        body: { id: 'dpl_live', name: HALE_WEB_PROJECT },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/v13/deployments?'),
        body: { id: 'dpl_new', readyState: 'READY' },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/aliases'),
        body: { alias: PROD_DOMAIN },
      },
      {
        match: (url, method) => method === 'GET' && url.includes('/deployments/dpl_new'),
        body: { id: 'dpl_new', readyState: 'READY', alias: ['hale-web.vercel.app'] },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/comments'),
        body: { id: 1 },
      },
    ]);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('alias_unconfirmed');
    expect(result.aliasMoved).toBe(false);
  });

  it('does not redeploy a project that is not hale-web', async () => {
    const { calls, run } = harness([
      {
        match: (url, method) => method === 'POST' && url.endsWith('/issues'),
        body: { number: 41 },
      },
      {
        match: (url, method) => method === 'GET' && url.includes(`/deployments/${PROD_DOMAIN}`),
        body: { id: 'dpl_site', name: 'site' },
      },
      {
        match: (url, method) => method === 'POST' && url.includes('/comments'),
        body: { id: 1 },
      },
    ]);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('not_hale_web');
    expect(calls.some((call) => call.url.includes('/v13/deployments?'))).toBe(false);
  });
});
