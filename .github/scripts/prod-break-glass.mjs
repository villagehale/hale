#!/usr/bin/env node
/**
 * The only path that skips the production text gate (VIL-696).
 *
 *   node prod-break-glass.mjs
 *
 * Change the flag on hale-web Production first. This rebuilds the deployment
 * that is serving app.villagehale.com with the env saved there, then assigns
 * that domain to the new deployment. It does not write the gate's commit
 * status, and a laptop `vercel redeploy` is not this path.
 *
 * A missing reason, a missing GH_TOKEN, or a missing VERCEL_TOKEN stops the
 * redeploy and names what is missing. The domain is reported moved only
 * after a read-back shows it on the new deployment.
 */

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PROD_DOMAIN = 'app.villagehale.com';
export const HALE_WEB_PROJECT = 'hale-web';
export const HALE_WEB_PROJECT_ID = 'prj_mgKC9hkarpw5Vc7d6JwLPmV3znrH';
export const HALE_TEAM_ID = 'team_hnMVowINxJ4MK7qSLHDihNPp';

const REASON_MIN = 8;

const OPS_CHANNEL_DEFAULT = 'C0C5XMCAQ56';

/** Slack mrkdwn treats & < > as markup. The reason is typed by a person. */
export function slackText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * One #ops line. The webhook URL is never logged; a refusal logs the HTTP
 * status only. Returns whether the ping posted.
 * @param {{ env: Record<string, string | undefined>, fetch: typeof fetch }} deps
 * @param {(line: string) => void} note
 * @param {string} text
 */
async function pingOps(deps, note, text) {
  const url = String(deps.env.OPS_SLACK_WEBHOOK_URL || '').trim();
  if (!url) {
    note('The #ops ping was not sent — missing Actions secret OPS_SLACK_WEBHOOK_URL.');
    return false;
  }
  if (!url.startsWith('https://')) {
    note('The #ops ping was not sent — OPS_SLACK_WEBHOOK_URL must be an https URL.');
    return false;
  }
  const channel = String(deps.env.SLACK_OPS_CHANNEL || OPS_CHANNEL_DEFAULT).trim();
  try {
    const response = await deps.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, channel }),
    });
    if (!response.ok) {
      note(`The #ops ping was not sent — Slack HTTP ${response.status}.`);
      return false;
    }
  } catch {
    note('The #ops ping was not sent — the Slack request failed.');
    return false;
  }
  note('#ops pinged.');
  return true;
}

/** @param {{ permission?: string } | null | undefined} body */
export function isRepoAdmin(body) {
  return body?.permission === 'admin';
}

/**
 * @param {{ actor: string, reason: string, issueUrl: string, runUrl: string }} input
 */
export function startPing(input) {
  return [
    `Hale: PROD BREAK-GLASS started by ${slackText(input.actor)}.`,
    `Why: ${slackText(input.reason)}`,
    `Issue: ${input.issueUrl}`,
    `Run: ${input.runUrl}`,
  ].join('\n');
}

/**
 * @param {{ actor: string, ok: boolean, summary: string, sha?: string, deploymentId?: string, issueUrl: string, runUrl: string }} input
 */
export function endPing(input) {
  return [
    `Hale: prod break-glass ${input.ok ? 'finished' : 'STOPPED'} (${slackText(input.actor)}). ${slackText(input.summary)}`,
    `Source commit: ${input.sha || 'unknown'}`,
    input.deploymentId ? `New deployment: ${input.deploymentId}` : '',
    `Issue: ${input.issueUrl}`,
    `Run: ${input.runUrl}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * @param {unknown} reason
 */
export function breakGlassReason(reason) {
  const text = String(reason ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length < REASON_MIN) return { ok: false, text: '', reason: 'reason_required' };
  return { ok: true, text, reason: '' };
}

/**
 * @param {{ actor?: string, reason: string, at: string, runUrl?: string, runId?: string }} input
 */
export function breakGlassIssue(input) {
  const runId = input.runId || 'unknown';
  return {
    title: `Prod break-glass ${runId}`,
    body: [
      'Emergency flag-only production redeploy. This is the only path that skips the prod text gate.',
      '',
      `- Who: \`${input.actor || 'unknown'}\``,
      `- When: ${input.at}`,
      `- Why: ${input.reason}`,
      `- Run: ${input.runUrl || 'unknown'}`,
      '',
      `The deployment serving ${PROD_DOMAIN} is rebuilt with the env saved on ${HALE_WEB_PROJECT} Production. The domain is then assigned to that new deployment without waiting for the text gate.`,
      '',
      'A laptop `vercel redeploy` is not this path.',
    ].join('\n'),
  };
}

/**
 * @param {{ id?: string, name?: string } | null | undefined} source
 */
export function redeployRequest(source) {
  if (!source?.id || source.name !== HALE_WEB_PROJECT) {
    return { ok: false, reason: 'not_hale_web', path: '', body: null };
  }
  return {
    ok: true,
    reason: '',
    path: `/v13/deployments?forceNew=1&teamId=${HALE_TEAM_ID}`,
    body: {
      deploymentId: source.id,
      name: HALE_WEB_PROJECT,
      target: 'production',
      meta: { action: 'redeploy' },
    },
  };
}

/** @param {{ alias?: string[] } | null | undefined} deployment */
export function servesProdDomain(deployment) {
  return Array.isArray(deployment?.alias) && deployment.alias.includes(PROD_DOMAIN);
}

/** @param {{ readyState?: string, state?: string } | null | undefined} deployment */
export function deploymentState(deployment) {
  return String(deployment?.readyState || deployment?.state || '');
}

/** @param {unknown} body */
function unwrapDeployment(body) {
  if (body && typeof body === 'object' && 'deployment' in body) {
    const wrapped = /** @type {{ deployment?: { id?: string } }} */ (body).deployment;
    if (wrapped?.id) return wrapped;
  }
  return body && typeof body === 'object' ? body : null;
}

function teamPath(path) {
  const join = path.includes('?') ? '&' : '?';
  return `${path}${join}teamId=${HALE_TEAM_ID}`;
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} token
 * @param {string} path
 * @param {{ method: string, body?: unknown }} request
 */
async function vercel(fetchImpl, token, path, request) {
  const init = {
    method: request.method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    redirect: 'manual',
  };
  if (request.body !== undefined) {
    init.body = JSON.stringify(request.body);
  }
  const response = await fetchImpl(`https://api.vercel.com${path}`, init);
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { ok: response.ok, status: response.status, body: unwrapDeployment(body) };
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} token
 * @param {string} repository
 * @param {string} path
 * @param {{ method: string, body?: unknown }} request
 */
async function github(fetchImpl, token, repository, path, request) {
  const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
    method: request.method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'hale-prod-break-glass',
    },
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { ok: response.ok, status: response.status, body };
}

/**
 * @param {{
 *   env: Record<string, string | undefined>,
 *   fetch: typeof fetch,
 *   now?: () => Date,
 *   sleep?: (ms: number) => Promise<void>,
 *   summary?: (line: string) => void,
 *   maxPolls?: number,
 *   pollIntervalMs?: number,
 * }} deps
 */
export async function runBreakGlass(deps) {
  const env = deps.env;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const lines = [];
  const note = (line) => {
    lines.push(line);
    deps.summary?.(line);
  };

  const reason = breakGlassReason(env.REASON);
  const actor = String(env.ACTOR || 'unknown');
  const at = now().toISOString();
  const runId = String(env.RUN_ID || 'unknown');
  const runUrl = String(env.RUN_URL || '');
  note(`Who: ${actor}`);
  note(`When: ${at}`);
  note(`Why: ${reason.ok ? reason.text : '(missing)'}`);
  note(`Run: ${runUrl || runId}`);

  if (!reason.ok) {
    note('Redeploy did not start: a reason is required.');
    return { ok: false, reason: 'reason_required', lines, aliasMoved: false, issueNumber: null };
  }

  const ghToken = env.GH_TOKEN || env.GITHUB_TOKEN || '';
  const repository = String(env.GITHUB_REPOSITORY || '');
  if (!ghToken || !repository.includes('/')) {
    note('Redeploy did not start — missing GH_TOKEN or GITHUB_REPOSITORY.');
    return {
      ok: false,
      reason: 'github_token_missing',
      lines,
      aliasMoved: false,
      issueNumber: null,
    };
  }

  // Admins only. A lookup that fails is a refusal: the path that skips the
  // gate does not run on a guess.
  let permission = { ok: false, status: 0, body: null };
  try {
    permission = await github(
      deps.fetch,
      ghToken,
      repository,
      `/collaborators/${encodeURIComponent(actor)}/permission`,
      { method: 'GET' },
    );
  } catch {
    permission = { ok: false, status: 0, body: null };
  }
  if (!permission.ok || !isRepoAdmin(permission.body)) {
    note(
      permission.ok
        ? `Redeploy did not start — ${actor} is not a repository admin.`
        : `Redeploy did not start — could not confirm ${actor} is a repository admin (HTTP ${permission.status}).`,
    );
    await pingOps(
      deps,
      note,
      `Hale: prod break-glass REFUSED for ${slackText(actor)} (not confirmed as repo admin). Why given: ${slackText(reason.text)}\nRun: ${runUrl}`,
    );
    return { ok: false, reason: 'not_admin', lines, aliasMoved: false, issueNumber: null };
  }

  const issue = breakGlassIssue({ actor, reason: reason.text, at, runUrl, runId });
  let created;
  try {
    created = await github(deps.fetch, ghToken, repository, '/issues', {
      method: 'POST',
      body: { title: issue.title, body: issue.body },
    });
  } catch {
    note('Redeploy did not start — the GitHub issue request failed.');
    return { ok: false, reason: 'issue_unopened', lines, aliasMoved: false, issueNumber: null };
  }
  const issueNumber = created.ok ? (created.body?.number ?? null) : null;
  if (!issueNumber) {
    note(`Redeploy did not start — GitHub issue HTTP ${created.status}.`);
    return { ok: false, reason: 'issue_unopened', lines, aliasMoved: false, issueNumber: null };
  }
  note(`Issue: #${issueNumber}`);
  const issueUrl = String(
    created.body?.html_url || `https://github.com/${repository}/issues/${issueNumber}`,
  );
  await pingOps(deps, note, startPing({ actor, reason: reason.text, issueUrl, runUrl }));
  let sourceSha = '';
  const finish = async (result, summary, deploymentId) => {
    await pingOps(
      deps,
      note,
      endPing({
        actor,
        ok: result.ok,
        summary,
        sha: sourceSha,
        deploymentId,
        issueUrl,
        runUrl,
      }),
    );
    return result;
  };

  const comment = async (text) => {
    try {
      const posted = await github(
        deps.fetch,
        ghToken,
        repository,
        `/issues/${issueNumber}/comments`,
        {
          method: 'POST',
          body: { body: text },
        },
      );
      if (!posted.ok) note(`The issue comment was not posted — HTTP ${posted.status}.`);
    } catch {
      note('The issue comment was not posted.');
    }
  };

  const vercelToken = String(env.VERCEL_TOKEN || '').trim();
  if (!vercelToken) {
    const message = 'Redeploy did not start — missing Actions secret VERCEL_TOKEN.';
    note(message);
    await comment(message);
    return finish(
      { ok: false, reason: 'vercel_token_missing', lines, aliasMoved: false, issueNumber },
      message,
    );
  }

  const stop = async (reasonName, message) => {
    note(message);
    await comment(message);
    return finish(
      { ok: false, reason: reasonName, lines, aliasMoved: false, issueNumber },
      message,
    );
  };

  let current;
  try {
    current = await vercel(deps.fetch, vercelToken, teamPath(`/v13/deployments/${PROD_DOMAIN}`), {
      method: 'GET',
    });
  } catch {
    return stop(
      'source_unreadable',
      `Could not read the deployment serving ${PROD_DOMAIN}. The domain was not moved.`,
    );
  }
  if (!current.ok || !current.body) {
    return stop(
      'source_unreadable',
      `Could not read the deployment serving ${PROD_DOMAIN} — HTTP ${current.status}. The domain was not moved.`,
    );
  }
  const request = redeployRequest(current.body);
  if (!request.ok) {
    return stop(
      'not_hale_web',
      `Refused to redeploy: the deployment serving ${PROD_DOMAIN} is not ${HALE_WEB_PROJECT}.`,
    );
  }
  sourceSha = String(current.body.meta?.githubCommitSha || '');
  note(`Source deployment: ${current.body.id}${sourceSha ? ` (${sourceSha})` : ''}`);

  let createdDeployment;
  try {
    createdDeployment = await vercel(deps.fetch, vercelToken, request.path, {
      method: 'POST',
      body: request.body,
    });
  } catch {
    return stop('redeploy_refused', 'Redeploy request failed. The domain was not moved.');
  }
  if (!createdDeployment.ok || !createdDeployment.body?.id) {
    return stop(
      'redeploy_refused',
      `Redeploy was refused — HTTP ${createdDeployment.status}. The domain was not moved.`,
    );
  }
  const deploymentId = String(createdDeployment.body.id);
  note(`New deployment: ${deploymentId}`);

  const polls = deps.maxPolls ?? 120;
  const intervalMs = deps.pollIntervalMs ?? 5_000;
  let ready = createdDeployment.body;
  for (let attempt = 0; attempt < polls && deploymentState(ready) !== 'READY'; attempt += 1) {
    const state = deploymentState(ready);
    if (state === 'ERROR' || state === 'CANCELED') {
      return stop(
        'redeploy_failed',
        `Redeploy ${deploymentId} ended ${state}. The domain was not moved.`,
      );
    }
    await sleep(intervalMs);
    let again;
    try {
      again = await vercel(deps.fetch, vercelToken, teamPath(`/v13/deployments/${deploymentId}`), {
        method: 'GET',
      });
    } catch {
      return stop(
        'redeploy_unreadable',
        `Could not read redeploy ${deploymentId}. The domain was not moved.`,
      );
    }
    if (!again.ok || !again.body) {
      return stop(
        'redeploy_unreadable',
        `Could not read redeploy ${deploymentId} — HTTP ${again.status}. The domain was not moved.`,
      );
    }
    ready = again.body;
  }
  if (deploymentState(ready) !== 'READY') {
    return stop(
      'redeploy_not_ready',
      `Redeploy ${deploymentId} was not ready. The domain was not moved.`,
    );
  }

  let aliased;
  try {
    aliased = await vercel(
      deps.fetch,
      vercelToken,
      teamPath(`/v2/deployments/${deploymentId}/aliases`),
      { method: 'POST', body: { alias: PROD_DOMAIN } },
    );
  } catch {
    aliased = { ok: false, status: 0, body: null };
  }
  if (!aliased.ok) {
    note(`Alias API HTTP ${aliased.status}. Requesting promote.`);
    let promoted;
    try {
      promoted = await vercel(
        deps.fetch,
        vercelToken,
        teamPath(`/v10/projects/${HALE_WEB_PROJECT_ID}/promote/${deploymentId}`),
        { method: 'POST', body: {} },
      );
    } catch {
      promoted = { ok: false, status: 0, body: null };
    }
    if (!promoted.ok) {
      return stop(
        'alias_refused',
        `Neither alias (HTTP ${aliased.status}) nor promote (HTTP ${promoted.status}) assigned ${PROD_DOMAIN}. The domain was not moved.`,
      );
    }
  }

  // Promote answers 202 and assigns a moment later. The read-back is the
  // only success. A handful of reads, not the probe's poll.
  let confirmed = { ok: false, status: 0, body: null };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      confirmed = await vercel(
        deps.fetch,
        vercelToken,
        teamPath(`/v13/deployments/${deploymentId}`),
        { method: 'GET' },
      );
    } catch {
      confirmed = { ok: false, status: 0, body: null };
    }
    if (confirmed.ok && servesProdDomain(confirmed.body)) break;
    if (attempt < 2) await sleep(intervalMs);
  }
  if (!confirmed.ok) {
    return stop(
      'alias_unconfirmed',
      `${PROD_DOMAIN} could not be read back on ${deploymentId}. The domain was not confirmed.`,
    );
  }
  if (!servesProdDomain(confirmed.body)) {
    return stop(
      'alias_unconfirmed',
      `${PROD_DOMAIN} is not on ${deploymentId} after the assign. The domain was not confirmed.`,
    );
  }
  const message = `${PROD_DOMAIN} now serves ${deploymentId}. The text gate was skipped. Source was ${current.body.id}.`;
  note(message);
  await comment(message);
  return finish(
    {
      ok: true,
      reason: 'aliased',
      lines,
      aliasMoved: true,
      issueNumber,
      deploymentId,
    },
    message,
    deploymentId,
  );
}

async function main() {
  const file = process.env.GITHUB_STEP_SUMMARY;
  const result = await runBreakGlass({
    env: process.env,
    fetch,
    summary(line) {
      console.info(line);
      if (file) appendFileSync(file, `${line}\n`);
    },
  });
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'break-glass failed';
    console.error(`prod break-glass failed (${message})`);
    process.exitCode = 1;
  });
}
