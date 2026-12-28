#!/usr/bin/env node
/**
 * Production text gate (VIL-696). Runs in GitHub Actions, off the deployment
 * it is judging.
 *
 *   node prod-text-gate.mjs
 *     GET $DEPLOYMENT_URL/api/cron/prod-text-gate and exit with its verdict.
 *   node prod-text-gate.mjs --stdin <httpStatus>
 *     Judge a body on stdin. The test path. No network.
 *   node prod-text-gate.mjs --status start|finish
 *     Write the commit status Vercel waits on, or leave it alone.
 *   node prod-text-gate.mjs --event
 *     Count this dispatch only when its commit is the SHA being gated.
 *
 * Exit 0 only when the candidate deployment answered the probe itself.
 * Anything else — a refusal, a redirect, an unparseable body, a skipped
 * preview cron — exits 1. A pass is that commit status. This script never
 * promotes and never rolls back.
 *
 * The route takes the real coach path when COACH_PATH_CANARY_ENABLED is
 * exactly true, which is how production runs: the probe calls the model.
 * This script only reads the verdict. It does not text a parent.
 *
 * Names only. The secret values are headers, never logs, never the issue body.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const FETCH_TIMEOUT_MS = 280_000;

/** Hosts that already serve parents. A pass against one of these would alias
 * a build this script never called. */
const LIVE_HOSTS = new Set(['app.villagehale.com', 'villagehale.com', 'www.villagehale.com']);

/** The context the hale-web Deployment Check is required to name. */
export const PROD_STATUS_CONTEXT = 'Vercel - hale-web: prod-text-gate (production)';

function normalizeSha(value) {
  const sha = String(value ?? '')
    .trim()
    .toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha : '';
}

function shaMatches(left, right) {
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

/**
 * Whether this Vercel dispatch is for the commit the gate is judging.
 *
 * A `vercel.deployment.error` for an older SHA is a late report about a
 * deployment that is not the one production is waiting on. Counting it skips
 * the probe path and holds production. The event counts when its commit is
 * main's current head or the SHA being gated. A missing SHA fails closed and
 * still counts.
 *
 * @param {{
 *   action?: string,
 *   eventSha?: string,
 *   gatedSha?: string,
 *   mainHeadSha?: string,
 * }} event
 */
export function deploymentEventCounts(event) {
  const action = String(event?.action ?? '');
  const eventSha = normalizeSha(event?.eventSha);
  const gatedSha = normalizeSha(event?.gatedSha);
  const mainHeadSha = normalizeSha(event?.mainHeadSha);
  const probeWanted = action === 'vercel.deployment.ready';

  if (!eventSha || (!gatedSha && !mainHeadSha)) {
    return {
      count: true,
      ignore: false,
      probe: probeWanted,
      reason: 'sha_unknown',
    };
  }

  const matchesGated = shaMatches(eventSha, gatedSha);
  const matchesHead = shaMatches(eventSha, mainHeadSha);
  if (matchesGated || matchesHead) {
    return {
      count: true,
      ignore: false,
      probe: probeWanted,
      reason: matchesHead ? 'current_head' : 'gated_sha',
    };
  }
  return { count: false, ignore: true, probe: false, reason: 'stale_sha' };
}

/**
 * True only for a hale-web production deployment. Preview events are not.
 * @param {{ project?: string, environment?: string, target?: string }} event
 */
export function productionLane(event) {
  if (event?.project !== 'hale-web') return false;
  return event.environment === 'production' || event.target === 'production';
}

/**
 * @param {{ deploymentId?: string, runId?: string, stage?: string }} marker
 */
export function encodeStatusDescription(marker) {
  const deployment = String(marker.deploymentId || 'unknown').replace(/\s+/g, '');
  const run = String(marker.runId || 'unknown').replace(/\s+/g, '');
  let stage = String(marker.stage || 'none').replace(/\s+/g, '');
  const prefix = `deployment=${deployment} run=${run} stage=`;
  if (prefix.length + stage.length > 140) {
    stage = stage.slice(0, Math.max(0, 140 - prefix.length));
  }
  return `${prefix}${stage}`.slice(0, 140);
}

function descriptionField(description, name) {
  const found = new RegExp(`(?:^|\\s)${name}=([^\\s]+)`).exec(String(description ?? ''));
  return found ? found[1] : '';
}

/** One commit status, reduced to the fields the gate compares. */
export function readStatusMarker(status) {
  const description = String(status?.description ?? '');
  const deploymentId = descriptionField(description, 'deployment');
  const describedRun = descriptionField(description, 'run');
  const stage = descriptionField(description, 'stage');
  const target = String(status?.target_url ?? status?.targetUrl ?? '');
  const urlRun = /\/actions\/runs\/(\d+)/.exec(target)?.[1] ?? '';
  const runId = describedRun && describedRun !== 'unknown' ? describedRun : urlRun;
  return {
    state: String(status?.state ?? ''),
    createdAt: String(status?.created_at ?? status?.createdAt ?? ''),
    deploymentId: deploymentId && deploymentId !== 'unknown' ? deploymentId : '',
    runId: runId || '',
    stage: stage && stage !== 'none' ? stage : '',
  };
}

function runNumber(runId) {
  const value = Number(runId);
  return Number.isSafeInteger(value) ? value : 0;
}

function latestMarker(prior) {
  const markers = (prior ?? [])
    .map((status) => readStatusMarker(status))
    .filter((status) => status.state && status.createdAt);
  markers.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return markers.length > 0 ? markers[markers.length - 1] : null;
}

/**
 * What to write on `PROD_STATUS_CONTEXT`.
 *
 * Preview never writes. A skipped or cancelled probe is a failure. Success is
 * only this run's probe reaching `answered` on its own deployment. An older
 * run does not overwrite a newer status: the Vercel status action graded the
 * first job in the workflow, so the receipt job's success was posted after
 * the probe had already failed.
 *
 * @param {{
 *   production: boolean,
 *   phase: 'start' | 'finish',
 *   outcome?: string,
 *   stage?: string,
 *   deploymentId?: string,
 *   runId?: string,
 *   prior?: Array<Record<string, unknown>>,
 * }} input
 */
export function decideCommitStatus(input) {
  if (!input.production) {
    return { write: false, state: null, reason: 'not_production', description: '' };
  }
  const deploymentId = String(input.deploymentId || '').trim();
  const runId = String(input.runId || '').trim();
  const latest = latestMarker(input.prior);
  if (runId && latest && runNumber(runId) < runNumber(latest.runId)) {
    return { write: false, state: null, reason: 'stale_run', description: '' };
  }
  if (!deploymentId || !runId) {
    return {
      write: true,
      state: 'failure',
      reason: 'deployment_unknown',
      description: encodeStatusDescription({
        deploymentId,
        runId,
        stage: 'deployment_unknown',
      }),
    };
  }
  if (input.phase === 'start') {
    return {
      write: true,
      state: 'pending',
      reason: 'started',
      description: encodeStatusDescription({ deploymentId, runId, stage: 'pending' }),
    };
  }
  const outcome = String(input.outcome || 'skipped');
  const stage = String(input.stage || '').trim();
  const realPass = outcome === 'success' && stage === 'answered';
  if (!realPass) {
    const reason =
      outcome === 'cancelled' ? 'cancelled' : outcome === 'skipped' ? 'skipped' : 'not_a_pass';
    return {
      write: true,
      state: 'failure',
      reason,
      description: encodeStatusDescription({
        deploymentId,
        runId,
        stage: stage || reason,
      }),
    };
  }
  return {
    write: true,
    state: 'success',
    reason: 'answered',
    description: encodeStatusDescription({ deploymentId, runId, stage: 'answered' }),
  };
}

/**
 * The candidate's origin, or a refusal. https, not a live parent domain, and
 * a Vercel deployment host — the URL `vercel.deployment.ready` carries.
 */
export function candidateOrigin(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    return { ok: false, summary: 'DEPLOYMENT_URL is missing or not a URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, summary: 'DEPLOYMENT_URL is not https' };
  }
  if (LIVE_HOSTS.has(url.hostname) || !url.hostname.endsWith('.vercel.app')) {
    return {
      ok: false,
      summary: 'DEPLOYMENT_URL is not a candidate deployment host',
    };
  }
  return { ok: true, origin: url.origin };
}

/** Pure verdict on one HTTP status + body. */
export function evaluate(httpStatus, rawBody) {
  if (httpStatus < 200 || httpStatus >= 300) {
    return hold(`prod text gate answered ${httpStatus}`, 'unreachable');
  }
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return hold('prod text gate returned an unparseable body', 'unparseable');
  }
  if (body && body.ok === true && body.stage === 'answered') {
    return {
      ok: true,
      stage: 'answered',
      summary: 'prod text gate answered on the candidate deployment',
      title: '',
      body: '',
    };
  }
  const stage = body && typeof body.stage === 'string' && body.stage ? body.stage : 'unexpected';
  return hold(`prod text gate held production. stage ${stage}.`, stage);
}

/**
 * How long the deciding turn took, from the body the route returned. Null when the body has
 * no timing (an older build, a refusal). Read for tracking only: evaluate() decides the pass.
 */
export function timingOf(rawBody) {
  try {
    const body = JSON.parse(rawBody);
    const replyMs = Number(body?.replyMs);
    const budgetMs = Number(body?.budgetMs);
    if (!Number.isFinite(replyMs) || !Number.isFinite(budgetMs) || body?.replyMs == null) {
      return null;
    }
    return { replyMs, budgetMs };
  } catch {
    return null;
  }
}

function noteTiming(rawBody) {
  const timing = timingOf(rawBody);
  if (!timing) return;
  const used = timing.budgetMs > 0 ? Math.round((timing.replyMs / timing.budgetMs) * 100) : 0;
  const line = `prod text gate time to reply ${timing.replyMs} ms of a ${timing.budgetMs} ms budget (${used}%)`;
  console.info(line);
  writeOutput('reply_ms', String(timing.replyMs));
  writeOutput('budget_ms', String(timing.budgetMs));
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${line}\n`);
}

function hold(summary, stage) {
  return { ok: false, stage, summary, title: '', body: '' };
}

/** One GitHub issue. The title is the commit, so a re-run finds the open one. */
export function fixTask({ stage, deploymentUrl, sha, runUrl }) {
  const short = String(sha || 'unknown').slice(0, 12);
  const title = `Prod text gate held ${short}`;
  const lines = [
    'The production text gate did not get a reply from the candidate build, so the production domains stay on the previous deployment.',
    '',
    `- Stage: \`${stage}\``,
    `- Commit: \`${sha || 'unknown'}\``,
    `- Deployment: ${deploymentUrl || 'unknown'}`,
    `- Run: ${runUrl || 'unknown'}`,
    '',
    'The probe is the synthetic canary line. With COACH_PATH_CANARY_ENABLED exactly true it is a real coach turn, so it calls the model. It does not text a parent. No eval suite ran.',
    '',
    'Vercel aliases the production domains only after the commit status `Vercel - hale-web: prod-text-gate (production)` succeeds. This run did not succeed.',
  ];
  return { title, body: lines.join('\n') };
}

function writeOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const marker = `gate_${name}_${process.pid}`;
  appendFileSync(file, `${name}<<${marker}\n${value}\n${marker}\n`);
}

function finish(verdict, task) {
  const title = task?.title ?? '';
  const body = task?.body ?? '';
  writeOutput('stage', verdict.stage);
  writeOutput('summary', verdict.summary);
  writeOutput('title', title);
  writeOutput('body', body);
  if (!verdict.ok) {
    console.error(`ALARM ${verdict.summary}`);
    process.exitCode = 1;
    return;
  }
  console.info(verdict.summary);
}

function taskFor(verdict) {
  if (verdict.ok) return null;
  return fixTask({
    stage: verdict.stage,
    deploymentUrl: process.env.DEPLOYMENT_URL ?? '',
    sha: process.env.GIT_SHA ?? '',
    runUrl: process.env.RUN_URL ?? '',
  });
}

/**
 * The deployment this run is about. Vercel puts it at `client_payload.id`, not
 * `client_payload.deployment.id`; the workflow reads both. When neither is
 * there, the candidate host label (`hale-abc123-team`) names it, so a missing
 * id cannot turn every production run into a failure.
 * @param {string | undefined} id
 * @param {string | undefined} url
 */
export function deploymentMarker(id, url) {
  const named = String(id || '').trim();
  if (named) return named;
  try {
    const host = new URL(String(url ?? '').trim()).hostname;
    return host.endsWith('.vercel.app') ? host.slice(0, -'.vercel.app'.length) : '';
  } catch {
    return '';
  }
}

function statusInput(phase) {
  return {
    production: productionLane({
      project: process.env.GATE_PROJECT,
      environment: process.env.GATE_ENVIRONMENT,
      target: process.env.GATE_TARGET,
    }),
    phase,
    outcome: process.env.PROBE_OUTCOME || '',
    stage: process.env.PROBE_STAGE || '',
    deploymentId: deploymentMarker(process.env.DEPLOYMENT_ID, process.env.DEPLOYMENT_URL),
    runId: process.env.RUN_ID || process.env.GITHUB_RUN_ID || '',
    prior: [],
  };
}

function noteStatus(decision) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const line = decision.write
    ? `Prod text gate status ${decision.state} (${decision.reason}). ${decision.description}`
    : `Prod text gate status not set (${decision.reason}).`;
  appendFileSync(file, `${line}\n`);
}

async function githubStatuses(owner, repo, sha, token) {
  const response = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${sha}/status`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'hale-prod-text-gate',
      },
    },
  );
  if (!response.ok) {
    throw new Error(`GitHub status list HTTP ${response.status}`);
  }
  const body = await response.json();
  const statuses = Array.isArray(body?.statuses) ? body.statuses : [];
  return statuses.filter((status) => status?.context === PROD_STATUS_CONTEXT);
}

async function writeCommitStatus(owner, repo, sha, token, decision) {
  const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/statuses/${sha}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'hale-prod-text-gate',
    },
    body: JSON.stringify({
      state: decision.state,
      context: PROD_STATUS_CONTEXT,
      description: decision.description,
      target_url: process.env.RUN_URL || undefined,
    }),
  });
  if (!response.ok) {
    throw new Error(`GitHub status write HTTP ${response.status}`);
  }
}

async function reportStatus(phase) {
  const input = statusInput(phase);
  if (!input.production) {
    const decision = decideCommitStatus(input);
    noteStatus(decision);
    console.info(`prod text gate status not set (${decision.reason})`);
    return;
  }
  const sha = String(process.env.GIT_SHA || '').trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    console.error('prod text gate cannot set the commit status — GIT_SHA is missing');
    process.exitCode = 1;
    return;
  }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  if (!token) {
    console.error('prod text gate cannot set the commit status — missing GH_TOKEN');
    process.exitCode = 1;
    return;
  }
  const repository = String(process.env.GITHUB_REPOSITORY || '');
  const slash = repository.indexOf('/');
  if (slash <= 0 || slash !== repository.lastIndexOf('/')) {
    console.error('prod text gate cannot set the commit status — missing GITHUB_REPOSITORY');
    process.exitCode = 1;
    return;
  }
  const owner = repository.slice(0, slash);
  const repo = repository.slice(slash + 1);
  const prior = await githubStatuses(owner, repo, sha, token);
  const decision = decideCommitStatus({ ...input, prior });
  noteStatus(decision);
  if (!decision.write) {
    console.info(`prod text gate status not set (${decision.reason})`);
    const realPass =
      phase === 'finish' &&
      input.outcome === 'success' &&
      String(input.stage || '').trim() === 'answered';
    if (phase === 'finish' && !realPass) process.exitCode = 1;
    return;
  }
  await writeCommitStatus(owner, repo, sha, token, decision);
  console.info(`prod text gate status ${decision.state} (${decision.reason})`);
  if (decision.state === 'failure') process.exitCode = 1;
}

function reportEvent() {
  const decision = deploymentEventCounts({
    action: process.env.EVENT_ACTION || '',
    eventSha: process.env.EVENT_SHA || '',
    gatedSha: process.env.GATED_SHA || process.env.GITHUB_SHA || '',
    mainHeadSha: process.env.MAIN_SHA || process.env.GITHUB_SHA || '',
  });
  writeOutput('ignore', decision.ignore ? 'true' : 'false');
  writeOutput('probe', decision.probe ? 'true' : 'false');
  writeOutput('reason', decision.reason);
  const sha = String(process.env.EVENT_SHA || 'unknown');
  const action = process.env.EVENT_ACTION || 'event';
  const line = decision.ignore
    ? `prod text gate ignored ${action} for ${sha} (${decision.reason}); probe=${decision.probe}`
    : `prod text gate counted ${action} for ${sha} (${decision.reason}); probe=${decision.probe}`;
  console.info(line);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${line}\n`);
}

async function main() {
  if (process.argv[2] === '--event') {
    reportEvent();
    return;
  }
  if (process.argv[2] === '--status') {
    const phase = process.argv[3];
    if (phase !== 'start' && phase !== 'finish') {
      console.error('prod text gate --status needs start or finish');
      process.exitCode = 1;
      return;
    }
    await reportStatus(phase);
    return;
  }
  if (process.argv[2] === '--stdin') {
    const status = Number(process.argv[3]);
    const raw = readFileSync(0, 'utf8');
    const verdict = evaluate(Number.isFinite(status) ? status : 0, raw);
    noteTiming(raw);
    finish(verdict, taskFor(verdict));
    return;
  }

  const candidate = candidateOrigin(process.env.DEPLOYMENT_URL);
  if (!candidate.ok) {
    const verdict = hold(candidate.summary, 'not_configured');
    finish(verdict, taskFor(verdict));
    return;
  }
  if (!process.env.CRON_SECRET) {
    const verdict = hold(
      'prod text gate cannot run — missing Actions secret CRON_SECRET',
      'not_configured',
    );
    finish(verdict, taskFor(verdict));
    return;
  }

  const headers = { authorization: `Bearer ${process.env.CRON_SECRET}` };
  if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) {
    headers['x-vercel-protection-bypass'] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  }
  if (process.env.VERCEL_OIDC_TOKEN) {
    headers['x-vercel-trusted-oidc-idp-token'] = process.env.VERCEL_OIDC_TOKEN;
  }

  let response;
  try {
    response = await fetch(`${candidate.origin}/api/cron/prod-text-gate`, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    const summary = 'prod text gate could not reach the candidate deployment';
    finish(hold(summary, 'unreachable'), taskFor(hold(summary, 'unreachable')));
    return;
  }

  let raw;
  try {
    raw = await response.text();
  } catch {
    const summary = 'prod text gate could not read the candidate response';
    finish(hold(summary, 'unparseable'), taskFor(hold(summary, 'unparseable')));
    return;
  }
  const verdict = evaluate(response.status, raw);
  noteTiming(raw);
  finish(verdict, taskFor(verdict));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'status request failed';
    console.error(`prod text gate status request failed (${message})`);
    process.exitCode = 1;
  });
}
