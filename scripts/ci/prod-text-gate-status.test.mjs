import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PROD_STATUS_CONTEXT,
  decideCommitStatus,
  deploymentEventCounts,
  deploymentMarker,
  encodeStatusDescription,
  readStatusMarker,
  timingOf,
} from '../../.github/scripts/prod-text-gate.mjs';

const script = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.github/scripts/prod-text-gate.mjs',
);

const production = { production: true, deploymentId: 'dpl_abc', runId: '200' };

function prior({ state, runId, deploymentId, createdAt, description, targetUrl }) {
  return {
    state,
    context: PROD_STATUS_CONTEXT,
    created_at: createdAt,
    description:
      description ??
      encodeStatusDescription({
        deploymentId: deploymentId ?? 'dpl_old',
        runId,
        stage: state,
      }),
    target_url: targetUrl ?? `https://github.com/villagehale/hale/actions/runs/${runId}`,
  };
}

describe('decideCommitStatus', () => {
  it('does not write the production status for a preview event', () => {
    const start = decideCommitStatus({
      production: false,
      phase: 'start',
      deploymentId: 'dpl_abc',
      runId: '200',
    });
    expect(start).toMatchObject({ write: false, reason: 'not_production' });
    const finish = decideCommitStatus({
      production: false,
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
      deploymentId: 'dpl_abc',
      runId: '200',
    });
    expect(finish).toMatchObject({ write: false, reason: 'not_production' });
  });

  it('sets pending when a production check starts', () => {
    const decision = decideCommitStatus({ ...production, phase: 'start' });
    expect(decision).toMatchObject({ write: true, state: 'pending', reason: 'started' });
    expect(decision.description).toContain('deployment=dpl_abc');
    expect(decision.description).toContain('run=200');
  });

  it('sets success only when this run answered', () => {
    const decision = decideCommitStatus({
      ...production,
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
    });
    expect(decision).toMatchObject({ write: true, state: 'success', reason: 'answered' });
  });

  it('fails a probe that did not answer, including a green step with the wrong stage', () => {
    const held = decideCommitStatus({
      ...production,
      phase: 'finish',
      outcome: 'failure',
      stage: 'not_landed',
    });
    expect(held).toMatchObject({ write: true, state: 'failure', reason: 'not_a_pass' });
    expect(held.description).toContain('stage=not_landed');

    const wrongStage = decideCommitStatus({
      ...production,
      phase: 'finish',
      outcome: 'success',
      stage: 'never_answered',
    });
    expect(wrongStage.state).toBe('failure');
  });

  it('counts a skipped or cancelled check as a failure', () => {
    expect(decideCommitStatus({ ...production, phase: 'finish', outcome: 'skipped' }).reason).toBe(
      'skipped',
    );
    expect(decideCommitStatus({ ...production, phase: 'finish', outcome: '' }).reason).toBe(
      'skipped',
    );
    expect(
      decideCommitStatus({ ...production, phase: 'finish', outcome: 'cancelled' }).reason,
    ).toBe('cancelled');
    for (const outcome of ['skipped', '', 'cancelled']) {
      expect(decideCommitStatus({ ...production, phase: 'finish', outcome }).state).toBe('failure');
    }
  });

  it('does not let an older run overwrite a newer failure or success', () => {
    const failure = prior({
      state: 'failure',
      runId: '200',
      createdAt: '2026-12-07T15:06:14Z',
    });
    const latePass = decideCommitStatus({
      ...production,
      runId: '199',
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
      prior: [failure],
    });
    expect(latePass).toMatchObject({ write: false, reason: 'stale_run' });

    const success = prior({
      state: 'success',
      runId: '200',
      createdAt: '2026-12-07T15:06:14Z',
    });
    const lateFailure = decideCommitStatus({
      ...production,
      runId: '199',
      phase: 'finish',
      outcome: 'failure',
      stage: 'not_landed',
      prior: [success],
    });
    expect(lateFailure).toMatchObject({ write: false, reason: 'stale_run' });

    const lateStart = decideCommitStatus({
      ...production,
      runId: '199',
      phase: 'start',
      prior: [failure],
    });
    expect(lateStart).toMatchObject({ write: false, reason: 'stale_run' });
  });

  it('lets a newer pass clear an older failure, and the same run clear its own', () => {
    const failure = prior({
      state: 'failure',
      runId: '200',
      deploymentId: 'dpl_abc',
      createdAt: '2026-12-07T15:06:14Z',
    });
    const newer = decideCommitStatus({
      ...production,
      runId: '201',
      deploymentId: 'dpl_next',
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
      prior: [failure],
    });
    expect(newer).toMatchObject({ write: true, state: 'success' });
    expect(newer.description).toContain('deployment=dpl_next');

    const rerun = decideCommitStatus({
      ...production,
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
      prior: [failure],
    });
    expect(rerun).toMatchObject({ write: true, state: 'success' });

    const restart = decideCommitStatus({
      ...production,
      phase: 'start',
      prior: [failure],
    });
    expect(restart).toMatchObject({ write: true, state: 'pending' });
  });

  it('fails when the deployment or the run is missing', () => {
    const decision = decideCommitStatus({
      production: true,
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
      deploymentId: '',
      runId: '200',
    });
    expect(decision).toMatchObject({
      write: true,
      state: 'failure',
      reason: 'deployment_unknown',
    });
  });

  it('keeps the description within 140 characters and reads the run back', () => {
    const description = encodeStatusDescription({
      deploymentId: 'dpl_CsaV9YWSgSaT5zrwW4qQTGVFABhT',
      runId: '47849717994',
      stage: 'not_landed'.repeat(40),
    });
    expect(description.length).toBeLessThanOrEqual(140);
    const marker = readStatusMarker({
      state: 'failure',
      created_at: '2026-12-07T15:06:14Z',
      description,
    });
    expect(marker.deploymentId).toBe('dpl_CsaV9YWSgSaT5zrwW4qQTGVFABhT');
    expect(marker.runId).toBe('47849717994');
    expect(marker.stage.startsWith('not_landed')).toBe(true);

    const fromUrl = readStatusMarker({
      state: 'success',
      created_at: '2026-12-07T15:06:14Z',
      description: 'Deployment has completed',
      target_url: 'https://github.com/villagehale/hale/actions/runs/47849717994/job/146734871710',
    });
    expect(fromUrl.runId).toBe('47849717994');
    const blocked = decideCommitStatus({
      ...production,
      runId: '47849717993',
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
      prior: [
        {
          state: 'failure',
          created_at: '2026-12-07T15:39:10Z',
          description: '',
          target_url:
            'https://github.com/villagehale/hale/actions/runs/47849717994/job/146734871710',
        },
      ],
    });
    expect(blocked.reason).toBe('stale_run');
  });
});

describe('prod text gate status command', () => {
  it('a preview finish exits 0 and does not need a token', () => {
    const result = spawnSync(process.execPath, [script, '--status', 'finish'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GATE_PROJECT: 'hale-web',
        GATE_ENVIRONMENT: 'preview',
        GATE_TARGET: '',
        PROBE_OUTCOME: 'success',
        PROBE_STAGE: 'answered',
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        GITHUB_STEP_SUMMARY: '',
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('not_production');
  });

  it('a production finish without GH_TOKEN exits 1 and names it', () => {
    const result = spawnSync(process.execPath, [script, '--status', 'finish'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GATE_PROJECT: 'hale-web',
        GATE_ENVIRONMENT: 'production',
        GATE_TARGET: '',
        DEPLOYMENT_ID: 'dpl_abc',
        RUN_ID: '10',
        GIT_SHA: '2cfdccbbb1037152c6c1548e320e4828092a1043',
        GITHUB_REPOSITORY: 'villagehale/hale',
        PROBE_OUTCOME: 'failure',
        PROBE_STAGE: 'not_landed',
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
        GITHUB_STEP_SUMMARY: '',
      },
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('GH_TOKEN');
  });
});

describe('deployment marker', () => {
  it('uses the payload id when there is one', () => {
    expect(deploymentMarker('dpl_abc', 'https://hale-x-team.vercel.app')).toBe('dpl_abc');
  });

  it('falls back to the candidate host label, so a missing id is not a failure', () => {
    expect(deploymentMarker('', 'https://hale-c5bxo9deo-village-hale-project.vercel.app')).toBe(
      'hale-c5bxo9deo-village-hale-project',
    );
    expect(deploymentMarker(undefined, 'https://app.villagehale.com')).toBe('');
    expect(deploymentMarker('', 'not a url')).toBe('');
  });

  it('a production finish with no payload id still passes on a real answer', () => {
    const decision = decideCommitStatus({
      production: true,
      phase: 'finish',
      outcome: 'success',
      stage: 'answered',
      deploymentId: deploymentMarker('', 'https://hale-c5bxo9deo-village-hale-project.vercel.app'),
      runId: '5',
      prior: [],
    });
    expect(decision.state).toBe('success');
  });
});

/** Run 52406856551: vercel.deployment.error for #1417, not main's head. */
const STALE_ERROR_EVENT = {
  action: 'vercel.deployment.error',
  eventSha: '30054865f06d1f91d86b265e5472b4aecb89b7c4',
  gatedSha: 'beb3d1491c678599543b686aeda92366a6ddd5d4',
  mainHeadSha: 'beb3d1491c678599543b686aeda92366a6ddd5d4',
  deploymentId: 'dpl_DUaduVeF2ezQfi8Q3ymCGh4QfuR8',
  url: 'https://hale-push9p8q8-village-hale-project.vercel.app',
  project: 'hale-web',
  environment: 'production',
};

function runEvent(env) {
  return spawnSync(process.execPath, [script, '--event'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: '',
      GITHUB_OUTPUT: '',
      ...env,
    },
  });
}

describe('deploymentEventCounts', () => {
  it('replays the stale-SHA error from run 52406856551 and passes', () => {
    const decision = deploymentEventCounts(STALE_ERROR_EVENT);
    expect(decision).toMatchObject({
      count: false,
      ignore: true,
      probe: false,
      reason: 'stale_sha',
    });
  });

  it('still counts a vercel.deployment.error for the gated head', () => {
    const decision = deploymentEventCounts({
      ...STALE_ERROR_EVENT,
      eventSha: STALE_ERROR_EVENT.gatedSha,
    });
    expect(decision).toMatchObject({
      count: true,
      ignore: false,
      probe: false,
      reason: 'current_head',
    });
  });

  it('counts an error whose SHA is the SHA being gated even if main has moved', () => {
    const decision = deploymentEventCounts({
      ...STALE_ERROR_EVENT,
      eventSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      gatedSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      mainHeadSha: STALE_ERROR_EVENT.mainHeadSha,
    });
    expect(decision).toMatchObject({ count: true, ignore: false, reason: 'gated_sha' });
  });

  it('keeps the probe running for a ready event on the gated head', () => {
    const decision = deploymentEventCounts({
      action: 'vercel.deployment.ready',
      eventSha: STALE_ERROR_EVENT.gatedSha,
      gatedSha: STALE_ERROR_EVENT.gatedSha,
      mainHeadSha: STALE_ERROR_EVENT.mainHeadSha,
    });
    expect(decision).toMatchObject({
      count: true,
      ignore: false,
      probe: true,
      reason: 'current_head',
    });
  });

  it('does not let a stale ready event skip or replace the current probe', () => {
    const decision = deploymentEventCounts({
      action: 'vercel.deployment.ready',
      eventSha: STALE_ERROR_EVENT.eventSha,
      gatedSha: STALE_ERROR_EVENT.gatedSha,
      mainHeadSha: STALE_ERROR_EVENT.mainHeadSha,
    });
    expect(decision).toMatchObject({
      count: false,
      ignore: true,
      probe: false,
      reason: 'stale_sha',
    });
  });
});

describe('prod text gate --event command', () => {
  it('replays the stale-SHA error event and exits 0', () => {
    const result = runEvent({
      EVENT_ACTION: STALE_ERROR_EVENT.action,
      EVENT_SHA: STALE_ERROR_EVENT.eventSha,
      GATED_SHA: STALE_ERROR_EVENT.gatedSha,
      MAIN_SHA: STALE_ERROR_EVENT.mainHeadSha,
      DEPLOYMENT_ID: STALE_ERROR_EVENT.deploymentId,
      DEPLOYMENT_URL: STALE_ERROR_EVENT.url,
    });
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('stale_sha');
    expect(`${result.stdout}${result.stderr}`).toContain(STALE_ERROR_EVENT.eventSha.slice(0, 12));
  });

  it('a current-head error still fails after the probe is skipped', () => {
    const counted = runEvent({
      EVENT_ACTION: 'vercel.deployment.error',
      EVENT_SHA: STALE_ERROR_EVENT.gatedSha,
      GATED_SHA: STALE_ERROR_EVENT.gatedSha,
      MAIN_SHA: STALE_ERROR_EVENT.mainHeadSha,
      DEPLOYMENT_ID: 'dpl_CTiHCuYg3S2uqYP7vWm5jCgLjqR5',
    });
    expect(counted.status).toBe(0);
    expect(`${counted.stdout}${counted.stderr}`).toContain('current_head');

    expect(
      decideCommitStatus({
        production: true,
        phase: 'finish',
        outcome: 'skipped',
        deploymentId: 'dpl_CTiHCuYg3S2uqYP7vWm5jCgLjqR5',
        runId: '52406856551',
      }),
    ).toMatchObject({ write: true, state: 'failure', reason: 'skipped' });
  });

  it('a ready event on the gated head still asks for the probe', () => {
    const result = runEvent({
      EVENT_ACTION: 'vercel.deployment.ready',
      EVENT_SHA: STALE_ERROR_EVENT.gatedSha,
      GATED_SHA: STALE_ERROR_EVENT.gatedSha,
      MAIN_SHA: STALE_ERROR_EVENT.mainHeadSha,
    });
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/probe/);
  });
});

describe('timingOf', () => {
  it('reads the time to reply and the budget from the route body', () => {
    expect(
      timingOf(JSON.stringify({ ok: true, stage: 'answered', replyMs: 18200, budgetMs: 60000 })),
    ).toEqual({ replyMs: 18200, budgetMs: 60000 });
  });

  it('is null when the body carries no timing, and never decides the verdict', () => {
    expect(timingOf(JSON.stringify({ ok: true, stage: 'answered' }))).toBeNull();
    expect(
      timingOf(JSON.stringify({ stage: 'injection', replyMs: null, budgetMs: null })),
    ).toBeNull();
    expect(timingOf('not json')).toBeNull();
  });
});
