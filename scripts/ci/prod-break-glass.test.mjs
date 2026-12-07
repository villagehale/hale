import { describe, expect, it } from 'vitest';
import {
  HALE_TEAM_ID,
  HALE_WEB_PROJECT,
  PROD_DOMAIN,
  breakGlassIssue,
  breakGlassReason,
  endPing,
  isRepoAdmin,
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
    OPS_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/services/T000/B000/webhook-secret-value',
    ...overrides,
  };
}

function harness(routes, overrides = {}) {
  const calls = [];
  const defaults = [
    {
      match: (url, method) => method === 'GET' && url.includes('/collaborators/'),
      body: { permission: 'admin' },
    },
    {
      match: (url, method) => method === 'POST' && url.startsWith('https://hooks.slack.test/'),
      body: 'ok',
    },
  ];
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const route = [...routes, ...defaults].find((candidate) => candidate.match(url, init.method));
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
        return typeof payload === 'string' ? payload : JSON.stringify(payload);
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
        summary: overrides.summary,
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

describe('break-glass admin check and #ops ping', () => {
  const issueRoute = {
    match: (url, method) => method === 'POST' && url.endsWith('/issues'),
    body: { number: 41, html_url: 'https://github.com/villagehale/hale/issues/41' },
  };
  const commentRoute = {
    match: (url, method) => method === 'POST' && url.includes('/comments'),
    body: { id: 1 },
  };
  const slackCalls = (calls) =>
    calls.filter((call) => call.url.startsWith('https://hooks.slack.test/'));

  it('reads admin only from permission admin', () => {
    expect(isRepoAdmin({ permission: 'admin' })).toBe(true);
    expect(isRepoAdmin({ permission: 'write' })).toBe(false);
    expect(isRepoAdmin(null)).toBe(false);
  });

  it('refuses a non-admin before any issue or Vercel call, and tells #ops', async () => {
    const { calls, run } = harness([
      {
        match: (url, method) => method === 'GET' && url.includes('/collaborators/'),
        body: { permission: 'write' },
      },
    ]);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('not_admin');
    expect(calls.some((call) => call.url.endsWith('/issues'))).toBe(false);
    expect(calls.some((call) => call.url.includes('api.vercel.com'))).toBe(false);
    expect(slackCalls(calls)).toHaveLength(1);
    expect(slackCalls(calls)[0].body.text).toContain('REFUSED');
  });

  it('refuses when the permission lookup fails', async () => {
    const { calls, run } = harness([
      {
        match: (url, method) => method === 'GET' && url.includes('/collaborators/'),
        status: 403,
        body: { message: 'forbidden' },
      },
    ]);
    const result = await run();
    expect(result.reason).toBe('not_admin');
    expect(result.lines.join('\n')).toContain('HTTP 403');
    expect(calls.some((call) => call.url.includes('api.vercel.com'))).toBe(false);
  });

  it('pings #ops at the start and the finish with who, why, the commit and the issue', async () => {
    const lines = [];
    const { calls, run } = harness(
      [
        issueRoute,
        commentRoute,
        {
          match: (url, method) => method === 'GET' && url.includes(`/deployments/${PROD_DOMAIN}`),
          body: {
            id: 'dpl_live',
            name: HALE_WEB_PROJECT,
            meta: { githubCommitSha: '271b5f47aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
          },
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
          body: { id: 'dpl_new', readyState: 'READY', alias: [PROD_DOMAIN] },
        },
      ],
      { summary: (line) => lines.push(line) },
    );
    const result = await run();
    expect(result.ok).toBe(true);
    const pings = slackCalls(calls);
    expect(pings).toHaveLength(2);
    expect(pings[0].body.channel).toBe('C0C5XMCAQ56');
    expect(pings[0].body.text).toContain('sloane');
    expect(pings[0].body.text).toContain('pause the coach flag');
    expect(pings[0].body.text).toContain('https://github.com/villagehale/hale/issues/41');
    expect(pings[1].body.text).toContain('271b5f47aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(pings[1].body.text).toContain('dpl_new');
    expect(pings[1].body.text).toContain('issues/41');
    expect(lines.join('\n')).not.toContain('webhook-secret-value');
    expect(result.lines.join('\n')).not.toContain('webhook-secret-value');
  });

  it('pings #ops when the run stops, and does not hide the stop', async () => {
    const { calls, run } = harness([
      issueRoute,
      commentRoute,
      {
        match: (url, method) => method === 'GET' && url.includes(`/deployments/${PROD_DOMAIN}`),
        status: 403,
        body: { error: 'forbidden' },
      },
    ]);
    const result = await run();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('source_unreadable');
    const pings = slackCalls(calls);
    expect(pings).toHaveLength(2);
    expect(pings[1].body.text).toContain('STOPPED');
    expect(pings[1].body.text).toContain('HTTP 403');
  });

  it('still redeploys when the webhook is missing, and says the ping was not sent', async () => {
    const { calls, run } = harness(
      [
        issueRoute,
        commentRoute,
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
          body: { id: 'dpl_new', readyState: 'READY', alias: [PROD_DOMAIN] },
        },
      ],
      { env: { OPS_SLACK_WEBHOOK_URL: '' } },
    );
    const result = await run();
    expect(result.ok).toBe(true);
    expect(slackCalls(calls)).toHaveLength(0);
    expect(result.lines.join('\n')).toContain('OPS_SLACK_WEBHOOK_URL');
  });

  it('escapes Slack markup in a typed reason', () => {
    const text = endPing({
      actor: 'a<b',
      ok: true,
      summary: '<!channel> & more',
      issueUrl: 'https://github.com/villagehale/hale/issues/1',
      runUrl: 'https://github.com/villagehale/hale/actions/runs/1',
    });
    expect(text).not.toContain('<!channel>');
    expect(text).toContain('&lt;!channel&gt; &amp; more');
  });
});
