import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const script = path.join(HERE, 'ignore-build.sh');
const SKIP = 0;
const BUILD = 1;
const BRANCH_POINT = 'b'.repeat(40);

let bin;
beforeEach(() => {
  bin = mkdtempSync(path.join(tmpdir(), 'ignore-build-'));
});
afterEach(() => {
  rmSync(bin, { recursive: true, force: true });
});

function fake(name, body) {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Runs the script with a fake npx (turbo-ignore) and a fake git. */
function run(pkg, env, { turboIgnore = BUILD, fetch = 0, mergeBase = BRANCH_POINT } = {}) {
  const log = path.join(bin, 'calls.log');
  writeFileSync(log, '');
  fake(
    'npx',
    `echo "npx $* | message=$VERCEL_GIT_COMMIT_MESSAGE" >> "${log}"\nexit ${turboIgnore}`,
  );
  fake(
    'git',
    `echo "git $*" >> "${log}"\ncase "$1" in\n  fetch) exit ${fetch} ;;\n  merge-base) ${
      mergeBase ? `echo ${mergeBase}; exit 0` : 'exit 1'
    } ;;\nesac\nexit 0`,
  );
  const result = spawnSync('/bin/bash', [script, ...(pkg ? [pkg] : [])], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      VERCEL: '1',
      VERCEL_GIT_REPO_OWNER: 'owner',
      VERCEL_GIT_REPO_SLUG: 'repo',
      ...env,
    },
  });
  return { status: result.status, calls: readFileSync(log, 'utf8'), stderr: result.stderr };
}

const preview = { VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_MESSAGE: 'fix: a thing' };
const production = { VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_MESSAGE: 'fix: a thing' };

describe('Production', () => {
  it('always builds hale-web, without asking turbo-ignore', () => {
    for (const message of ['fix: a thing', 'docs [skip vercel]', 'x [skip ci]', '']) {
      const result = run(
        '@hale/web',
        { ...production, VERCEL_GIT_COMMIT_MESSAGE: message },
        { turboIgnore: SKIP },
      );
      expect(result.status).toBe(BUILD);
      expect(result.calls).toBe('');
    }
  });

  it('lets turbo-ignore decide the site, with no fallback ref', () => {
    const skipped = run('@hale/site', production, { turboIgnore: SKIP });
    expect(skipped.status).toBe(SKIP);
    expect(skipped.calls).toContain('turbo-ignore@2.9.15 @hale/site |');
    expect(skipped.calls).not.toContain('--fallback');
    expect(run('@hale/site', production, { turboIgnore: BUILD }).status).toBe(BUILD);
  });

  it('never lets a skip marker carried in by a squash merge skip the site', () => {
    const message = 'fix(site): a real change (#1)\n\n* docs: note [skip vercel]\n* x [skip ci]';
    const result = run('@hale/site', { ...production, VERCEL_GIT_COMMIT_MESSAGE: message });
    expect(result.status).toBe(BUILD);
    expect(result.calls).toContain('message=marker already checked');
    expect(result.calls).not.toContain('[skip');
  });
});

describe('Preview', () => {
  it('skips on [skip vercel], for either project, without asking turbo-ignore', () => {
    for (const pkg of ['@hale/web', '@hale/site']) {
      const result = run(pkg, {
        ...preview,
        VERCEL_GIT_COMMIT_MESSAGE: 'docs: note\n\n[skip vercel]',
      });
      expect(result.status).toBe(SKIP);
      expect(result.calls).toBe('');
    }
  });

  it('does not skip on a message without the marker', () => {
    for (const message of ['docs: skip vercel', '[skip ci] docs', '']) {
      const result = run('@hale/web', { ...preview, VERCEL_GIT_COMMIT_MESSAGE: message });
      expect(result.status).toBe(BUILD);
      expect(result.calls).toContain('message=marker already checked');
    }
  });

  it('builds an affected project and skips an unaffected one', () => {
    expect(run('@hale/web', preview, { turboIgnore: BUILD }).status).toBe(BUILD);
    expect(run('@hale/web', preview, { turboIgnore: SKIP }).status).toBe(SKIP);
    expect(run('@hale/site', preview, { turboIgnore: SKIP }).status).toBe(SKIP);
  });

  it('compares a first push with the commit the branch left main at, not with HEAD^', () => {
    const result = run('@hale/web', preview, { turboIgnore: SKIP });
    expect(result.calls).toContain(
      'git fetch --quiet --no-tags --depth=200 https://github.com/owner/repo.git main',
    );
    expect(result.calls).toContain(`@hale/web --fallback=${BRANCH_POINT} |`);
    expect(result.calls).not.toContain('HEAD^');
  });

  it('gives turbo-ignore no fallback when the branch point cannot be found', () => {
    for (const broken of [{ fetch: 1 }, { mergeBase: '' }]) {
      const result = run('@hale/web', preview, { ...broken, turboIgnore: BUILD });
      expect(result.status).toBe(BUILD);
      expect(result.calls).not.toContain('--fallback');
    }
  });
});

describe('anything it cannot decide builds', () => {
  it.each([2, 3, 126, 127])('turbo-ignore exit %i', (turboIgnore) => {
    expect(run('@hale/web', preview, { turboIgnore }).status).toBe(BUILD);
    expect(run('@hale/site', production, { turboIgnore }).status).toBe(BUILD);
  });

  it('no VERCEL_ENV', () => {
    expect(run('@hale/web', {}, { turboIgnore: BUILD }).status).toBe(BUILD);
  });

  it('a missing package name is an error, not a skip', () => {
    const result = run('', preview, { turboIgnore: SKIP });
    expect(result.status).not.toBe(SKIP);
    expect(result.stderr).toContain('usage: ignore-build.sh <package>');
  });
});

describe('both projects call it', () => {
  const config = (app) => JSON.parse(readFileSync(path.join(ROOT, `apps/${app}/vercel.json`)));

  it.each([
    ['web', '@hale/web'],
    ['site', '@hale/site'],
  ])('apps/%s', (app, pkg) => {
    expect(config(app).ignoreCommand).toBe(`bash ../../scripts/vercel/ignore-build.sh ${pkg}`);
    const name = JSON.parse(readFileSync(path.join(ROOT, `apps/${app}/package.json`))).name;
    expect(name).toBe(pkg);
  });

  it.each([
    ['production', '--force'],
    ['preview', ''],
    ['', '--force'],
    ['development', '--force'],
  ])('hale-web build on VERCEL_ENV=%j passes %j to turbo', (env, flag) => {
    fake('pnpm', 'echo "pnpm $*"');
    fake('rm', 'echo "rm $*"');
    const result = spawnSync('/bin/sh', ['-c', config('web').buildCommand], {
      encoding: 'utf8',
      cwd: path.join(ROOT, 'apps/web'),
      env: { PATH: `${bin}:/usr/bin:/bin`, VERCEL_ENV: env },
    });
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split('\n');
    expect(lines[0]).toBe('pnpm --filter @hale/db exec node scripts/vercel-production-migrate.mjs');
    expect(lines[1]).toMatch(/^rm -rf packages\//);
    expect(lines[2].trim()).toBe(`pnpm turbo build --filter=@hale/web ${flag}`.trim());
  });
});
