// Aggregator for the CI check named "Lint, typecheck, test, build".
//
// That name stays the required status check. It passes when workspace
// lint/typecheck/build passed, every workspace test shard passed, AND worker
// evals either passed or were skipped because the path filter said the diff
// was site-only. A skip is not success when the filter asked for the job — that
// is a failed closed gate.
//
// A site-only pull request (`site_only`, worker-eval-paths.mjs) skips the test
// shards and the every-eval replay. Only then is their skip accepted, and only
// when the web tests that read the site's files (site-lane-tests.mjs) passed.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function requiredCheckPasses({
  changes,
  verify,
  tests,
  evals,
  workerEvals,
  everyEval,
  siteOnly,
  siteTests,
}) {
  if (changes !== 'success') {
    return { ok: false, reason: `path filter ${changes || 'missing'}` };
  }
  if (verify !== 'success') {
    return { ok: false, reason: `workspace lint, typecheck, test, build ${verify || 'missing'}` };
  }
  if (siteOnly === 'true') {
    return siteOnlyPasses({ tests, evals, workerEvals, everyEval, siteTests });
  }
  if (tests !== 'success') {
    return { ok: false, reason: `workspace tests ${tests || 'missing'}` };
  }
  if (everyEval !== 'success') {
    return { ok: false, reason: `every eval suite ${everyEval || 'missing'}` };
  }
  if (workerEvals === 'false') {
    if (evals === 'skipped' || evals === 'success') {
      return { ok: true, reason: 'site-only diff; worker evals skipped' };
    }
    return { ok: false, reason: `worker evals ${evals || 'missing'} on a site-only diff` };
  }
  if (evals !== 'success') {
    return { ok: false, reason: `worker evals ${evals || 'missing'}` };
  }
  return { ok: true, reason: 'workspace checks passed and worker evals passed' };
}

function siteOnlyPasses({ tests, evals, workerEvals, everyEval, siteTests }) {
  if (workerEvals !== 'false') {
    return { ok: false, reason: 'path filter contradicts itself: site-only with worker evals on' };
  }
  if (siteTests !== 'success') {
    return { ok: false, reason: `tests that read the site ${siteTests || 'missing'}` };
  }
  const skippable = [
    ['workspace tests', tests],
    ['every eval suite', everyEval],
    ['worker evals', evals],
  ];
  for (const [name, result] of skippable) {
    if (result !== 'skipped' && result !== 'success') {
      return { ok: false, reason: `${name} ${result || 'missing'} on a site-only diff` };
    }
  }
  return { ok: true, reason: 'site-only diff; web shards, other packages and evals skipped' };
}

function readEnv(name) {
  return process.env[name] ?? '';
}

export function main() {
  const result = requiredCheckPasses({
    changes: readEnv('CHANGES_RESULT'),
    verify: readEnv('VERIFY_RESULT'),
    tests: readEnv('TEST_RESULT'),
    evals: readEnv('EVALS_RESULT'),
    workerEvals: readEnv('WORKER_EVALS'),
    everyEval: readEnv('EVERY_EVAL_RESULT'),
    siteOnly: readEnv('SITE_ONLY'),
    siteTests: readEnv('SITE_TESTS_RESULT'),
  });
  console.info(result.reason);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Lint, typecheck, test, build\n\n${result.reason}\n`,
    );
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
