import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflow = (file) =>
  readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8');

/** One job's block, from its two-space key to the next one. */
function job(text, name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  if (start === -1) throw new Error(`no job ${name}`);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

const ci = workflow('ci.yml');

describe('CI test shards', () => {
  it('splits web into eight complete shards beside one job for every other package', () => {
    const shards = [...job(ci, 'test').matchAll(/^ {12}web_shard: (.+)$/gm)].map((m) => m[1]);
    expect(shards).toEqual(['1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', '8/8', "''"]);
    const names = [...job(ci, 'test').matchAll(/^ {10}- name: (.+)$/gm)].map((m) => m[1]);
    expect(names).toEqual([...shards.slice(0, 8).map((s) => `web ${s}`), 'other packages']);
  });
});

describe('the site-only lane', () => {
  const skipped = "if: ${{ needs.changes.outputs.site_only != 'true' }}";
  const lane = "if: ${{ needs.changes.outputs.site_only == 'true' }}";

  it.each(['test', 'all-evals'])('skips %s only when the filter said so', (name) => {
    expect(job(ci, name)).toContain(`\n    needs: changes\n    ${skipped}\n`);
  });

  it('runs the tests that read the site instead', () => {
    expect(job(ci, 'site-tests')).toContain(`\n    needs: changes\n    ${lane}\n`);
    expect(job(ci, 'site-tests')).toContain(
      "run: pnpm exec turbo run build --filter='./packages/*'\n",
    );
    expect(job(ci, 'site-tests')).toMatch(
      /- name: Test\n {8}run: node scripts\/ci\/site-lane-tests\.mjs\n/,
    );
  });

  it('checks the site in verify, and everything in verify otherwise', () => {
    const verify = job(ci, 'verify');
    const step = (name) => verify.slice(verify.indexOf(`- name: ${name}\n`)).split('\n\n')[0];
    for (const [name, run] of [
      ['Site typecheck and test', 'pnpm exec turbo run typecheck test --filter=@hale/site...'],
      ['Site build', 'pnpm exec turbo run build --filter=@hale/site...'],
    ]) {
      expect(step(name)).toContain(lane);
      expect(
        step(name)
          .split('\n')
          .map((line) => line.trim()),
      ).toContain(`run: ${run}`);
    }
    for (const name of ['Typecheck', 'Prompt lockfile check', 'Skill lockfile check', 'Build']) {
      expect(step(name)).toContain(skipped);
    }
    for (const name of ['Lint', 'Repo scripts test (ci-heal classifier)']) {
      expect(step(name)).not.toContain('site_only');
    }
    expect(verify).not.toMatch(/^ {4}if:/m);
  });

  it('hands the required check every result it decides on', () => {
    const required = job(ci, 'required');
    expect(required).toContain(
      'needs: [changes, verify, test, site-tests, worker-evals, all-evals]',
    );
    expect(required).toContain('if: ${{ always() && !cancelled() }}');
    expect(required).toMatch(/^ {8}run: node scripts\/ci\/required-check\.mjs$/m);
    for (const line of [
      'CHANGES_RESULT: ${{ needs.changes.result }}',
      'VERIFY_RESULT: ${{ needs.verify.result }}',
      'TEST_RESULT: ${{ needs.test.result }}',
      'EVALS_RESULT: ${{ needs.worker-evals.result }}',
      'WORKER_EVALS: ${{ needs.changes.outputs.worker_evals }}',
      'EVERY_EVAL_RESULT: ${{ needs.all-evals.result }}',
      'SITE_ONLY: ${{ needs.changes.outputs.site_only }}',
      'SITE_TESTS_RESULT: ${{ needs.site-tests.result }}',
    ]) {
      expect(required).toContain(line);
    }
    expect(job(ci, 'changes')).toContain('site_only: ${{ steps.decide.outputs.site_only }}');
  });
});

/** A GitHub expression over `github`, evaluated the way GitHub reads it. */
function evaluate(expression, github) {
  const labels = github.event.pull_request?.labels ?? [];
  return new Function(
    'github',
    'contains',
    'labels',
    `return ${expression
      .replaceAll('github.event.pull_request.labels.*.name', 'labels')
      .replaceAll('==', '===')
      .replaceAll('!=', '!==')}`,
  )(github, (list, name) => list.includes(name), labels);
}

function event(
  event_name,
  {
    action = '',
    labels = [],
    label = '',
    ref = 'refs/pull/1/merge',
    sha = 'main-sha',
    branchRef,
  } = {},
) {
  return {
    event_name,
    ref: branchRef ?? (event_name === 'pull_request' ? ref : 'refs/heads/main'),
    sha,
    run_id: 'this-run',
    event: { action, label: { name: label }, pull_request: { labels } },
  };
}

describe('flags-on on a pull request', () => {
  const text = workflow('flags-on.yml');
  const condition = /^ {4}if: \$\{\{ (.+) \}\}$/m.exec(job(text, 'flags-on'))[1];
  const runs = (name, options) => evaluate(condition, event(name, options));

  it('does not run without the flags-on label', () => {
    for (const action of ['opened', 'reopened', 'synchronize']) {
      expect(runs('pull_request', { action })).toBe(false);
      expect(runs('pull_request', { action, labels: ['bug'] })).toBe(false);
    }
    expect(runs('pull_request', { action: 'labeled', labels: ['bug'], label: 'bug' })).toBe(false);
  });

  it('runs with it: when it is added, and on every push after', () => {
    const labels = ['bug', 'flags-on'];
    expect(runs('pull_request', { action: 'labeled', labels, label: 'flags-on' })).toBe(true);
    for (const action of ['opened', 'reopened', 'synchronize']) {
      expect(runs('pull_request', { action, labels })).toBe(true);
    }
  });

  it('does not start again when some other label is added', () => {
    const labels = ['flags-on', 'bug'];
    expect(runs('pull_request', { action: 'labeled', labels, label: 'bug' })).toBe(false);
  });

  it('runs on main, nightly and by hand', () => {
    for (const name of ['push', 'schedule', 'workflow_dispatch']) expect(runs(name)).toBe(true);
  });

  const group = /^ {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ (.+) \}\}$/m.exec(text)[1];
  const groupOf = (name, options) => evaluate(group, event(name, options));

  it('shares one group per pull request, and one group per commit on main', () => {
    for (const action of ['opened', 'synchronize', 'reopened']) {
      expect(groupOf('pull_request', { action })).toBe('refs/pull/1/merge');
    }
    expect(groupOf('pull_request', { action: 'labeled', label: 'flags-on' })).toBe(
      'refs/pull/1/merge',
    );
    expect(groupOf('push')).toBe('main-sha');
    expect(groupOf('push', { sha: 'later-sha' })).toBe('later-sha');
    expect(groupOf('push', { branchRef: 'refs/heads/production', sha: 'prod-sha' })).toBe(
      'refs/heads/production',
    );
    expect(groupOf('workflow_dispatch')).toBe('refs/heads/main');
  });

  it('keeps the nightly run and an unrelated label out of both', () => {
    expect(groupOf('schedule')).toBe('this-run');
    expect(groupOf('pull_request', { action: 'labeled', label: 'bug' })).toBe('this-run');
  });
});

describe('flags-on pages #ops only after a failure on main', () => {
  const text = workflow('flags-on.yml');

  it('stays advisory and skips the post when the webhook secret is absent', () => {
    expect(job(text, 'flags-on')).toContain('continue-on-error: true');
    expect(text).toContain('Skipping #ops post: Actions secret OPS_SLACK_WEBHOOK_URL is unset.');
    expect(text).toContain(
      "if: ${{ failure() && github.ref == 'refs/heads/main' && steps.ops-webhook.outputs.configured == 'true' }}",
    );
    expect(text).toContain('Hale: Flags-on tests failed on main');
    expect(text).not.toContain('echo "$OPS_SLACK_WEBHOOK_URL"');
    expect(text).not.toContain('echo ${OPS_SLACK_WEBHOOK_URL}');
  });
});

describe('the required check blocks a held pull request into main', () => {
  const required = job(ci, 'required');

  it('re-runs when the title, body, or labels change', () => {
    expect(ci).toContain('types: [opened, synchronize, reopened, edited, labeled, unlabeled]');
  });

  it('reads the title and body from the environment, not the shell', () => {
    expect(required).toContain(
      "if: ${{ github.event_name == 'pull_request' && github.base_ref == 'main' }}",
    );
    expect(required).toContain("PR_TITLE: ${{ github.event.pull_request.title || '' }}");
    expect(required).toContain("PR_BODY: ${{ github.event.pull_request.body || '' }}");
    expect(required).toContain('run: node scripts/ci/do-not-merge-guard.mjs\n');
    expect(required).not.toMatch(/run:.*github\.event\.pull_request\.body/);
    expect(required).toContain('name: Lint, typecheck, test, build');
  });
});

describe('a newer push cancels the older run, except on main', () => {
  it.each(['ci.yml', 'flags-on.yml', 'web-smoke.yml'])('%s', (file) => {
    const text = workflow(file);
    expect(text).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}\n");
    expect(text).toMatch(/^ {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ .*github\.ref \}\}$/m);
  });
});

describe('cc site visuals is visible and not required', () => {
  const guard = job(ci, 'cc-site-visuals');
  const required = job(ci, 'required');

  it('runs on pull requests, outside the required aggregator', () => {
    expect(guard).toContain('name: cc site visuals');
    expect(guard).toContain("if: ${{ github.event_name == 'pull_request' }}");
    expect(required).toContain(
      'needs: [changes, verify, test, site-tests, worker-evals, all-evals]',
    );
    expect(required).not.toContain('cc-site-visuals');
  });

  it('reads the title and body from the environment, not the shell', () => {
    expect(guard).toContain("PR_HEAD_REF: ${{ github.event.pull_request.head.ref || '' }}");
    expect(guard).toContain("PR_TITLE: ${{ github.event.pull_request.title || '' }}");
    expect(guard).toContain("PR_BODY: ${{ github.event.pull_request.body || '' }}");
    expect(guard).toContain('run: node scripts/ci/cc-site-visuals-guard.mjs');
    expect(guard).not.toMatch(/run:.*github\.event\.pull_request\.body/);
  });
});
