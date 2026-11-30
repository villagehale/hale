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
  { action = '', labels = [], label = '', ref = 'refs/pull/1/merge' } = {},
) {
  return {
    event_name,
    ref: event_name === 'pull_request' ? ref : 'refs/heads/main',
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

  it('shares one group per pull request and one for main', () => {
    for (const action of ['opened', 'synchronize', 'reopened']) {
      expect(groupOf('pull_request', { action })).toBe('refs/pull/1/merge');
    }
    expect(groupOf('pull_request', { action: 'labeled', label: 'flags-on' })).toBe(
      'refs/pull/1/merge',
    );
    expect(groupOf('push')).toBe('refs/heads/main');
    expect(groupOf('workflow_dispatch')).toBe('refs/heads/main');
  });

  it('keeps the nightly run and an unrelated label out of both', () => {
    expect(groupOf('schedule')).toBe('this-run');
    expect(groupOf('pull_request', { action: 'labeled', label: 'bug' })).toBe('this-run');
  });
});

describe('a newer push cancels the older run, except on main', () => {
  it.each(['ci.yml', 'flags-on.yml', 'web-smoke.yml'])('%s', (file) => {
    const text = workflow(file);
    expect(text).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}\n");
    expect(text).toMatch(/^ {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ .*github\.ref \}\}$/m);
  });
});
