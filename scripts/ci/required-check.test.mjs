import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REQUIRED_CI_JOB, pickFailedJob } from './classify.mjs';
import { requiredCheckPasses } from './required-check.mjs';

describe('requiredCheckPasses', () => {
  const ok = {
    changes: 'success',
    verify: 'success',
    tests: 'success',
    evals: 'success',
    workerEvals: 'true',
    everyEval: 'success',
  };

  it('passes when workspace checks and worker evals passed', () => {
    expect(requiredCheckPasses(ok)).toMatchObject({ ok: true });
  });

  it('passes a site-only diff when evals were skipped', () => {
    expect(requiredCheckPasses({ ...ok, evals: 'skipped', workerEvals: 'false' })).toMatchObject({
      ok: true,
    });
  });

  it('fails when evals were required and did not succeed', () => {
    expect(requiredCheckPasses({ ...ok, evals: 'failure' }).ok).toBe(false);
    expect(requiredCheckPasses({ ...ok, evals: 'skipped' }).ok).toBe(false);
    expect(requiredCheckPasses({ ...ok, workerEvals: '', evals: 'skipped' }).ok).toBe(false);
  });

  it('fails when the path filter or workspace checks failed', () => {
    expect(requiredCheckPasses({ ...ok, changes: 'failure' }).ok).toBe(false);
    expect(
      requiredCheckPasses({ ...ok, verify: 'failure', evals: 'skipped', workerEvals: 'false' }).ok,
    ).toBe(false);
  });

  it('fails when any workspace test shard failed, was cancelled or never reported', () => {
    for (const tests of ['failure', 'cancelled', 'skipped', '']) {
      expect(requiredCheckPasses({ ...ok, tests }).ok).toBe(false);
      expect(requiredCheckPasses({ ...ok, tests, evals: 'skipped', workerEvals: 'false' }).ok).toBe(
        false,
      );
    }
    expect(requiredCheckPasses({ ...ok, tests: 'failure' }).reason).toBe('workspace tests failure');
    expect(requiredCheckPasses({ ...ok, tests: '' }).reason).toBe('workspace tests missing');
  });

  const siteLane = {
    ...ok,
    tests: 'skipped',
    evals: 'skipped',
    everyEval: 'skipped',
    workerEvals: 'false',
    siteOnly: 'true',
    siteTests: 'success',
  };

  it('passes a site-only pull request that skipped the shards, the other packages and the evals', () => {
    expect(requiredCheckPasses(siteLane)).toEqual({
      ok: true,
      reason: 'site-only diff; web shards, other packages and evals skipped',
    });
  });

  it('accepts those skips only when the filter said site_only is exactly true', () => {
    for (const siteOnly of ['false', '', undefined, 'TRUE', '1', 'skipped']) {
      expect(requiredCheckPasses({ ...siteLane, siteOnly }).ok).toBe(false);
    }
  });

  it('needs the tests that read the site, on the site-only lane', () => {
    for (const siteTests of ['failure', 'cancelled', 'skipped', '', undefined]) {
      expect(requiredCheckPasses({ ...siteLane, siteTests }).ok).toBe(false);
    }
    expect(requiredCheckPasses({ ...siteLane, siteTests: 'failure' }).reason).toBe(
      'tests that read the site failure',
    );
  });

  it('still fails the site-only lane when a job it may skip ran and did not pass', () => {
    for (const job of ['tests', 'evals', 'everyEval']) {
      for (const result of ['failure', 'cancelled', '', undefined]) {
        expect(requiredCheckPasses({ ...siteLane, [job]: result }).ok).toBe(false);
      }
      expect(requiredCheckPasses({ ...siteLane, [job]: 'success' }).ok).toBe(true);
    }
    expect(requiredCheckPasses({ ...siteLane, verify: 'failure' }).ok).toBe(false);
    expect(requiredCheckPasses({ ...siteLane, changes: 'failure' }).ok).toBe(false);
  });

  it('fails a path filter that calls a diff site-only and asks for worker evals', () => {
    for (const workerEvals of ['true', '', undefined]) {
      expect(requiredCheckPasses({ ...siteLane, workerEvals }).ok).toBe(false);
    }
  });

  it('a normal diff does not need the site-only job', () => {
    expect(requiredCheckPasses({ ...ok, siteOnly: 'false', siteTests: 'skipped' }).ok).toBe(true);
  });

  it('fails when evals fail even if the filter called the diff site-only', () => {
    expect(requiredCheckPasses({ ...ok, evals: 'failure', workerEvals: 'false' }).ok).toBe(false);
  });

  it('fails when the every-eval replay did not succeed, site-only diff or not', () => {
    for (const everyEval of ['failure', 'cancelled', 'skipped', '']) {
      expect(requiredCheckPasses({ ...ok, everyEval }).ok).toBe(false);
      expect(
        requiredCheckPasses({ ...ok, everyEval, evals: 'skipped', workerEvals: 'false' }).ok,
      ).toBe(false);
    }
    expect(requiredCheckPasses({ ...ok, everyEval: 'failure' }).reason).toBe(
      'every eval suite failure',
    );
    expect(requiredCheckPasses({ ...ok, everyEval: '' }).reason).toBe('every eval suite missing');
  });
});

describe('the required check, run with the env the workflow sets', () => {
  const script = fileURLToPath(new URL('./required-check.mjs', import.meta.url));
  const normal = {
    CHANGES_RESULT: 'success',
    VERIFY_RESULT: 'success',
    TEST_RESULT: 'success',
    EVALS_RESULT: 'success',
    WORKER_EVALS: 'true',
    EVERY_EVAL_RESULT: 'success',
    SITE_ONLY: 'false',
    SITE_TESTS_RESULT: 'skipped',
  };
  const lane = {
    ...normal,
    TEST_RESULT: 'skipped',
    EVALS_RESULT: 'skipped',
    WORKER_EVALS: 'false',
    EVERY_EVAL_RESULT: 'skipped',
    SITE_ONLY: 'true',
    SITE_TESTS_RESULT: 'success',
  };
  const exit = (env) =>
    spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, ...env } }).status;

  it('passes a normal green run and a green site-only run', () => {
    expect(exit(normal)).toBe(0);
    expect(exit(lane)).toBe(0);
  });

  it.each(['CHANGES_RESULT', 'VERIFY_RESULT', 'TEST_RESULT', 'EVALS_RESULT', 'EVERY_EVAL_RESULT'])(
    'fails a normal run when %s is failure or skipped',
    (name) => {
      expect(exit({ ...normal, [name]: 'failure' })).toBe(1);
      expect(exit({ ...normal, [name]: 'skipped' })).toBe(1);
    },
  );

  it.each([
    'CHANGES_RESULT',
    'VERIFY_RESULT',
    'TEST_RESULT',
    'EVALS_RESULT',
    'EVERY_EVAL_RESULT',
    'SITE_TESTS_RESULT',
  ])('fails a site-only run when %s is failure', (name) => {
    expect(exit({ ...lane, [name]: 'failure' })).toBe(1);
  });

  it('fails the lane without its own tests, and its skips outside it', () => {
    expect(exit({ ...lane, SITE_TESTS_RESULT: 'skipped' })).toBe(1);
    expect(exit({ ...lane, SITE_ONLY: 'false' })).toBe(1);
    expect(exit({ ...lane, SITE_ONLY: undefined })).toBe(1);
  });
});

describe('pickFailedJob', () => {
  it('classifies the underlying job when the required check also failed', () => {
    const picked = pickFailedJob([
      { name: 'Workspace lint, typecheck, test, build', conclusion: 'success' },
      {
        name: 'Worker evals (cached-only)',
        conclusion: 'failure',
        steps: [{ name: 'Classifier eval (cached-only)', conclusion: 'failure' }],
      },
      {
        name: REQUIRED_CI_JOB,
        conclusion: 'failure',
        steps: [{ name: 'Require', conclusion: 'failure' }],
      },
    ]);
    expect(picked.name).toBe('Worker evals (cached-only)');
  });

  it('keeps the required check when it is the only failure', () => {
    const picked = pickFailedJob([
      { name: REQUIRED_CI_JOB, conclusion: 'failure' },
      { name: 'Path filter', conclusion: 'success' },
    ]);
    expect(picked.name).toBe(REQUIRED_CI_JOB);
  });
});
