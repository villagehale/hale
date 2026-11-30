import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  changedFiles,
  docsCiLane,
  docsLanePasses,
  isDocsOrCiPath,
  isWorkflowTreePath,
  parseWorkflowTree,
  redact,
} from './lane.mjs';
import { parseYaml } from './yaml.mjs';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const workflowText = (name) => readFileSync(path.join(repoRoot, '.github/workflows', name), 'utf8');

function job(text, name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, name);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('isDocsOrCiPath', () => {
  it('accepts docs, root markdown, and the workflow trees', () => {
    for (const file of [
      'docs/deployment.md',
      'docs/deploy/README.md',
      'docs',
      'README.md',
      'CLAUDE.md',
      'docs.md',
      '.github/workflows/ci.yml',
      '.github/workflows/subdir/extra.yml',
      '.github/actions/docs-ci-lane/lane.mjs',
      '.github/actions/docs-ci-lane/action.yml',
    ]) {
      assert.equal(isDocsOrCiPath(file), true, file);
    }
  });

  it('rejects product code, scripts, lockfiles, and other github files', () => {
    for (const file of [
      'apps/site/app/page.tsx',
      'apps/site/README.md',
      'apps/web/DEPLOY.md',
      'packages/types/src/index.ts',
      'packages/agent/skills/activity-deep.md',
      'scripts/ci/worker-eval-paths.mjs',
      'scripts/ci/do-not-merge-guard.mjs',
      'pnpm-lock.yaml',
      'package.json',
      'biome.json',
      '.github/CODEOWNERS',
      '.github/workflows.md',
      '.github/workflows-old/ci.yml',
      'docs/../apps/web/a.ts',
      '/etc/passwd',
      '',
    ]) {
      assert.equal(isDocsOrCiPath(file), false, file);
    }
  });

  it('treats only the workflow trees as workflow files', () => {
    assert.equal(isWorkflowTreePath('.github/workflows/ci.yml'), true);
    assert.equal(isWorkflowTreePath('.github/actions/docs-ci-lane/lane.test.mjs'), true);
    assert.equal(isWorkflowTreePath('docs/deployment.md'), false);
    assert.equal(isWorkflowTreePath('README.md'), false);
  });
});

describe('docsCiLane', () => {
  const docs = ['docs/deployment.md', 'README.md', '.github/workflows/ci.yml'];

  it('opens for a pull request whose files are all docs or CI', () => {
    assert.equal(docsCiLane('pull_request', docs), true);
    assert.equal(docsCiLane('pull_request', ['docs/a.md']), true);
    assert.equal(docsCiLane('pull_request', ['.github/actions/docs-ci-lane/lane.mjs']), true);
  });

  it('closes when any other path is present', () => {
    for (const file of [
      'apps/web/app/page.tsx',
      'packages/db/src/schema.ts',
      'scripts/ci/heal.mjs',
      'pnpm-lock.yaml',
      'apps/site/README.md',
    ]) {
      assert.equal(docsCiLane('pull_request', [...docs, file]), false, file);
    }
  });

  it('closes for a rename that still touches product code', () => {
    const files = ['apps/web/lib/a.ts', 'docs/a.md'];
    assert.equal(docsCiLane('pull_request', files), false);
  });

  it('never opens for a push, a dispatch, an empty diff, or a missing diff', () => {
    for (const event of ['push', 'workflow_dispatch', 'schedule', 'pull_request_target', '']) {
      assert.equal(docsCiLane(event, docs), false, event);
    }
    for (const files of [[], null, undefined]) {
      assert.equal(docsCiLane('pull_request', files), false);
    }
  });
});

describe('docsLanePasses', () => {
  const lane = {
    changes: 'success',
    verify: 'success',
    tests: 'success',
    evals: 'skipped',
    everyEval: 'success',
    siteTests: 'skipped',
    docsOnly: 'true',
  };

  it('passes when the heavy jobs were skipped or returned without failing', () => {
    assert.deepEqual(docsLanePasses(lane), {
      ok: true,
      reason: 'docs/ci fast lane; full pipeline skipped',
    });
    assert.equal(docsLanePasses({ ...lane, tests: 'skipped', everyEval: 'skipped' }).ok, true);
  });

  it('accepts the lane only when docs_only is exactly true', () => {
    for (const docsOnly of ['false', '', undefined, 'TRUE', '1']) {
      assert.equal(docsLanePasses({ ...lane, docsOnly }).ok, false);
    }
  });

  it('fails when a job the lane depends on did not pass', () => {
    for (const [key, label] of [
      ['changes', 'path filter'],
      ['verify', 'workspace lint, typecheck, test, build'],
      ['tests', 'workspace tests'],
      ['evals', 'worker evals'],
      ['everyEval', 'every eval suite'],
      ['siteTests', 'tests that read the site'],
    ]) {
      assert.equal(docsLanePasses({ ...lane, [key]: 'failure' }).ok, false, key);
      assert.match(docsLanePasses({ ...lane, [key]: '' }).reason, new RegExp(label));
    }
  });
});

describe('workflow YAML', () => {
  it('parses every workflow file', () => {
    const parsed = parseWorkflowTree(repoRoot);
    assert.ok(parsed.includes('.github/workflows/ci.yml'));
    assert.ok(parsed.length >= 8);
  });

  it('reads the CI workflow jobs the lane depends on', () => {
    const doc = parseYaml(workflowText('ci.yml'));
    assert.equal(doc.name, 'CI');
    assert.equal(doc.jobs.required.name, 'Lint, typecheck, test, build');
    assert.equal(doc.jobs.test.strategy.matrix.include.length, 9);
    assert.equal(doc.jobs['web-smoke'], undefined);
  });

  it('rejects tab indentation and an unclosed quote', () => {
    assert.throws(() => parseYaml('a:\n\tb: 1\n'), /tab indentation/);
    assert.throws(() => parseYaml('a: "unterminated\n'), /unclosed/);
  });
});

describe('the workflow keeps the fast lane and the guards', () => {
  const ci = workflowText('ci.yml');
  const required = job(ci, 'required');
  const verify = job(ci, 'verify');

  it('does not path-filter the workflow itself', () => {
    const onBlock = ci.slice(0, ci.indexOf('\njobs:\n'));
    assert.doesNotMatch(onBlock, /^\s+paths:/m);
  });

  it('publishes the lane from the path filter', () => {
    const changes = job(ci, 'changes');
    assert.match(changes, /docs_only: \$\{\{ steps\.decide\.outputs\.docs_only \}\}/);
    assert.match(changes, /workflow_files: \$\{\{ steps\.decide\.outputs\.workflow_files \}\}/);
    assert.match(changes, /node scripts\/ci\/worker-eval-paths\.mjs/);
    assert.match(changes, /node \.github\/actions\/docs-ci-lane\/decide\.mjs/);
  });

  it('still runs the do-not-merge guard on the fast lane', () => {
    assert.match(required, /name: Lint, typecheck, test, build/);
    assert.match(required, /if: \$\{\{ always\(\) && !cancelled\(\) \}\}/);
    const guardAt = required.indexOf('name: Block a held pull request into main');
    const docsAt = required.indexOf('name: Docs and CI lane');
    assert.ok(guardAt > -1 && docsAt > guardAt);
    const guard = required.slice(guardAt, docsAt);
    assert.match(guard, /github\.event_name == 'pull_request' && github\.base_ref == 'main'/);
    assert.doesNotMatch(guard, /docs_only/);
    assert.match(guard, /run: node scripts\/ci\/do-not-merge-guard\.mjs\n/);
  });

  it('uses the docs gate only on that lane and the old gate otherwise', () => {
    assert.match(
      required,
      /name: Docs and CI lane\n {8}if: \$\{\{ needs\.changes\.outputs\.docs_only == 'true' \}\}/,
    );
    assert.match(required, /node --test \.github\/actions\/docs-ci-lane\/lane\.test\.mjs/);
    assert.match(required, /node \.github\/actions\/docs-ci-lane\/required\.mjs/);
    assert.match(
      required,
      /name: Require workspace checks, worker evals and every eval suite\n {8}if: \$\{\{ needs\.changes\.outputs\.docs_only != 'true' \}\}/,
    );
    assert.match(required, /^ {8}run: node scripts\/ci\/required-check\.mjs$/m);
  });

  it('skips worker evals on the lane and leaves the site-only job gates in place', () => {
    const skipped = "if: ${{ needs.changes.outputs.site_only != 'true' }}";
    for (const name of ['test', 'all-evals']) {
      assert.ok(job(ci, name).includes(`\n    needs: changes\n    ${skipped}\n`), name);
    }
    assert.match(
      job(ci, 'worker-evals'),
      /worker_evals == 'true' && needs\.changes\.outputs\.docs_only != 'true'/,
    );
    assert.match(job(ci, 'site-tests'), /needs\.changes\.outputs\.site_only == 'true'/);
    assert.doesNotMatch(verify, /^ {4}if:/m);
  });

  it('does not change when the production build is skipped', () => {
    const build = verify.slice(verify.indexOf('- name: Build\n')).split('\n\n')[0];
    assert.match(build, /if: \$\{\{ needs\.changes\.outputs\.site_only != 'true' \}\}/);
    assert.match(build, /NODE_ENV: production/);
    assert.match(build, /pnpm build/);
    const site = verify.slice(verify.indexOf('- name: Site build\n')).split('\n\n')[0];
    assert.match(site, /if: \$\{\{ needs\.changes\.outputs\.site_only == 'true' \}\}/);
    assert.match(site, /run: pnpm exec turbo run build --filter=@hale\/site\.\.\./);
  });

  it('no-ops the heavy steps on the lane', () => {
    assert.match(verify, /docs\/ci lane: typecheck skipped/);
    assert.match(verify, /docs\/ci lane: build skipped/);
    assert.match(job(ci, 'test'), /needs\.changes\.outputs\.docs_only != 'true'/);
    assert.match(job(ci, 'all-evals'), /needs\.changes\.outputs\.docs_only != 'true'/);
  });
});

describe('redact', () => {
  it('strips credential-shaped text from git errors', () => {
    const cleaned = redact('fetch failed https://x-access-token:secret@github.com/a/b ghp_abc');
    assert.equal(cleaned.includes('secret'), false);
    assert.equal(cleaned.includes('ghp_abc'), false);
    assert.match(cleaned, /\[url\]/);
  });
});

describe('the outputs the workflow reads', () => {
  let repo;
  let base;
  let outputFile;
  const lanePath = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
  const commit = (files) => {
    git('checkout', '-q', '--detach', base);
    for (const [file, text] of Object.entries(files)) {
      execFileSync('mkdir', ['-p', path.join(repo, path.dirname(file))]);
      writeFileSync(path.join(repo, file), text);
    }
    git('add', '.');
    git('commit', '-q', '-m', 'change');
  };
  const spawnLane = (script, env) =>
    spawnSync(process.execPath, [script], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: lanePath, HOME: process.env.HOME, ...env },
    });
  const run = (script, event, baseSha = base) => {
    writeFileSync(outputFile, '');
    const result = spawnLane(script, {
      GITHUB_EVENT_NAME: event,
      BASE_SHA: baseSha,
      BASE_REF: '',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: '',
    });
    return { status: result.status, stderr: result.stderr, out: readFileSync(outputFile, 'utf8') };
  };

  before(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'docs-ci-lane-'));
    outputFile = path.join(tmpdir(), `docs-ci-lane-out-${process.pid}`);
    git('init', '-q');
    writeFileSync(path.join(repo, 'README.md'), 'x');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    base = git('rev-parse', 'HEAD');
  });

  after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outputFile, { force: true });
  });

  it('opens the lane for a docs and workflow pull request', () => {
    commit({
      'docs/deployment.md': 'a',
      'README.md': 'b',
      '.github/workflows/ci.yml': 'name: CI\n',
    });
    const decide = fileURLToPath(new URL('./decide.mjs', import.meta.url));
    const result = run(decide, 'pull_request');
    assert.equal(result.status, 0);
    assert.match(result.out, /docs_only=true/);
    assert.match(result.out, /workflow_files=true/);
    assert.equal(result.stderr.includes('secret'), false);
  });

  it('keeps a docs diff on main and a product diff on the full pipeline', () => {
    commit({ 'docs/only.md': 'a' });
    const decide = fileURLToPath(new URL('./decide.mjs', import.meta.url));
    assert.match(run(decide, 'push').out, /docs_only=false/);
    assert.match(run(decide, 'workflow_dispatch').out, /docs_only=false/);
    commit({ 'scripts/ci/heal.mjs': 'a', 'docs/only.md': 'b' });
    const full = run(decide, 'pull_request');
    assert.match(full.out, /docs_only=false/);
    assert.match(full.out, /workflow_files=false/);
  });

  it('fails closed when the base is missing', () => {
    commit({ 'README.md': 'c' });
    const decide = fileURLToPath(new URL('./decide.mjs', import.meta.url));
    const result = run(decide, 'pull_request', '0'.repeat(40));
    assert.equal(result.status, 0);
    assert.match(result.out, /docs_only=false/);
  });

  it('does not drop the site-only outputs when both filters run', () => {
    commit({ '.github/actions/docs-ci-lane/lane.mjs': 'export {}\n' });
    writeFileSync(outputFile, '');
    const env = {
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      BASE_REF: '',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: '',
    };
    const paths = fileURLToPath(
      new URL('../../../scripts/ci/worker-eval-paths.mjs', import.meta.url),
    );
    const decide = fileURLToPath(new URL('./decide.mjs', import.meta.url));
    assert.equal(spawnLane(paths, env).status, 0);
    assert.equal(spawnLane(decide, env).status, 0);
    const text = readFileSync(outputFile, 'utf8');
    assert.match(text, /worker_evals=true/);
    assert.match(text, /site_only=false/);
    assert.match(text, /docs_only=true/);
    assert.match(text, /workflow_files=true/);
  });

  it('refuses the lane in the required check when the diff is not docs or CI', () => {
    commit({ 'apps/web/app/page.tsx': 'a' });
    const required = fileURLToPath(new URL('./required.mjs', import.meta.url));
    const result = spawnLane(required, {
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      BASE_REF: '',
      DOCS_ONLY: 'true',
      CHANGES_RESULT: 'success',
      VERIFY_RESULT: 'success',
      TEST_RESULT: 'success',
      EVALS_RESULT: 'skipped',
      EVERY_EVAL_RESULT: 'success',
      SITE_TESTS_RESULT: 'skipped',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /diff is not/);
  });

  it('passes the required check for a workflow diff whose jobs were skipped', () => {
    commit({ '.github/workflows/ci.yml': 'name: CI\non: {}\njobs: {}\n' });
    const required = fileURLToPath(new URL('./required.mjs', import.meta.url));
    const result = spawnLane(required, {
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      BASE_REF: '',
      DOCS_ONLY: 'true',
      CHANGES_RESULT: 'success',
      VERIFY_RESULT: 'success',
      TEST_RESULT: 'skipped',
      EVALS_RESULT: 'skipped',
      EVERY_EVAL_RESULT: 'skipped',
      SITE_TESTS_RESULT: 'skipped',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /docs\/ci fast lane; full pipeline skipped/);
    assert.match(result.stdout, /parsed \d+ workflow file/);
  });
});

describe('changedFiles counts both sides of a rename', () => {
  it('uses the shared name-status reader', () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'docs-ci-rename-'));
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
        cwd: repo,
        encoding: 'utf8',
      });
    try {
      git('init', '-q');
      writeFileSync(path.join(repo, 'README.md'), 'a');
      git('add', '.');
      git('commit', '-q', '-m', 'base');
      const base = git('rev-parse', 'HEAD').trim();
      git('mv', 'README.md', 'docs-note.md');
      execFileSync('mkdir', ['-p', path.join(repo, 'docs')]);
      git('commit', '-q', '-m', 'rename');
      const files = changedFiles(base, repo);
      assert.deepEqual(files.sort(), ['README.md', 'docs-note.md'].sort());
      assert.equal(docsCiLane('pull_request', files), true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
