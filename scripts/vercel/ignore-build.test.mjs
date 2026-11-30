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
const THIS_COMMIT = 'c'.repeat(40);
const LAST_DEPLOY = 'd'.repeat(40);
const APPS = ['@hale/web', '@hale/site'];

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

/**
 * Runs the script with a fake npx (turbo-ignore) and a fake git, which knows no local
 * main: it answers merge-base only for HEAD and FETCH_HEAD, as a Vercel clone would.
 */
function run(pkg, env, { turboIgnore = SKIP, fetch = 0, mergeBase = BRANCH_POINT } = {}) {
  const log = path.join(bin, 'calls.log');
  writeFileSync(log, '');
  fake(
    'npx',
    `echo "npx $* | message=$VERCEL_GIT_COMMIT_MESSAGE" >> "${log}"\nexit ${turboIgnore}`,
  );
  fake(
    'git',
    [
      `echo "git $*" >> "${log}"`,
      'case "$*" in',
      `  fetch*) exit ${fetch} ;;`,
      `  "merge-base HEAD FETCH_HEAD") ${mergeBase ? `echo ${mergeBase}` : ':'}; exit 0 ;;`,
      'esac',
      'exit 128',
    ].join('\n'),
  );
  const result = spawnSync('/bin/bash', [script, ...(pkg ? [pkg] : [])], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      VERCEL: '1',
      VERCEL_GIT_REPO_OWNER: 'owner',
      VERCEL_GIT_REPO_SLUG: 'repo',
      VERCEL_GIT_COMMIT_SHA: THIS_COMMIT,
      VERCEL_GIT_COMMIT_MESSAGE: 'fix: a thing',
      ...env,
    },
  });
  return { status: result.status, calls: readFileSync(log, 'utf8'), stderr: result.stderr };
}

const preview = { VERCEL_ENV: 'preview' };

describe('only a Preview is ever skipped', () => {
  const always = [
    ['production', 'fix: a thing', undefined],
    ['production', 'fix(site): real (#1)\n\n* docs [skip vercel]\n* x [skip ci]', undefined],
    ['production', 'revert: the last one', LAST_DEPLOY],
    ['production', 'fix: redeployed for a changed env value', THIS_COMMIT],
    ['development', 'docs [skip vercel]', undefined],
    ['', 'docs [skip vercel]', undefined],
    [undefined, 'docs [skip vercel]', undefined],
  ];
  it.each(always)('VERCEL_ENV=%j message=%j previous=%j builds both', (env, message, previous) => {
    for (const pkg of APPS) {
      const result = run(pkg, {
        ...(env === undefined ? {} : { VERCEL_ENV: env }),
        ...(previous === undefined ? {} : { VERCEL_GIT_PREVIOUS_SHA: previous }),
        VERCEL_GIT_COMMIT_MESSAGE: message,
      });
      expect(result.status).toBe(BUILD);
      expect(result.calls).toBe('');
    }
  });
});

describe('Preview', () => {
  it('builds an affected project and skips an unaffected one', () => {
    for (const pkg of APPS) {
      expect(run(pkg, preview, { turboIgnore: BUILD }).status).toBe(BUILD);
      expect(run(pkg, preview, { turboIgnore: SKIP }).status).toBe(SKIP);
    }
  });

  it('skips on [skip vercel], without asking turbo-ignore', () => {
    for (const pkg of APPS) {
      const result = run(pkg, {
        ...preview,
        VERCEL_GIT_COMMIT_MESSAGE: 'docs: note\n\n[skip vercel]',
      });
      expect(result.status).toBe(SKIP);
      expect(result.calls).toBe('');
    }
  });

  it('does not skip on any other marker, and hides them from turbo-ignore', () => {
    for (const message of ['docs: skip vercel', '[skip ci] docs', '[vercel skip @hale/web]', '']) {
      const result = run(
        '@hale/web',
        { ...preview, VERCEL_GIT_COMMIT_MESSAGE: message },
        { turboIgnore: BUILD },
      );
      expect(result.status).toBe(BUILD);
      expect(result.calls).toContain('| message=marker already checked');
    }
  });

  it('builds a redeploy of the same commit, even one whose message has the marker', () => {
    for (const message of ['fix: a thing', 'docs [skip vercel]']) {
      const result = run('@hale/web', {
        ...preview,
        VERCEL_GIT_PREVIOUS_SHA: THIS_COMMIT,
        VERCEL_GIT_COMMIT_MESSAGE: message,
      });
      expect(result.status).toBe(BUILD);
      expect(result.calls).toBe('');
    }
  });

  it('compares a first push with the commit the branch left main at, not with HEAD^', () => {
    const result = run('@hale/web', preview);
    expect(result.status).toBe(SKIP);
    expect(result.calls).toContain(
      'git fetch --quiet --no-tags --depth=200 https://github.com/owner/repo.git main',
    );
    expect(result.calls).toContain(
      `npx --yes turbo-ignore@2.9.15 @hale/web --turbo-version=2.9.15 --max-buffer=65536 --fallback=${BRANCH_POINT} |`,
    );
    expect(result.calls).not.toContain('HEAD^');
  });

  it('gives no fallback when the branch point cannot be found, so turbo-ignore builds', () => {
    for (const broken of [{ fetch: 1 }, { mergeBase: '' }]) {
      const result = run('@hale/web', preview, { ...broken, turboIgnore: BUILD });
      expect(result.status).toBe(BUILD);
      expect(result.calls).toContain('npx --yes');
      expect(result.calls).not.toContain('--fallback');
    }
  });

  it('gives no fallback on a later push: a last deployment a force-push removed must build', () => {
    const result = run('@hale/web', { ...preview, VERCEL_GIT_PREVIOUS_SHA: LAST_DEPLOY });
    expect(result.calls).toContain('npx --yes');
    expect(result.calls).not.toContain('--fallback');
    expect(result.calls).not.toContain('git ');
  });

  it.each([2, 3, 126, 127])('builds when turbo-ignore exits %i', (turboIgnore) => {
    expect(run('@hale/web', preview, { turboIgnore }).status).toBe(BUILD);
  });

  it('still decides when the repo variables are missing', () => {
    const result = run('@hale/web', {
      ...preview,
      VERCEL_GIT_REPO_OWNER: undefined,
      VERCEL_GIT_REPO_SLUG: undefined,
    });
    expect(result.calls).toContain('npx --yes');
    expect(result.calls).not.toContain('--fallback');
  });
});

it('a missing package name is an error, not a skip', () => {
  const result = run('', preview);
  expect(result.status).not.toBe(SKIP);
  expect(result.stderr).toContain('usage: ignore-build.sh <package>');
});

describe('what it needs from the repo', () => {
  const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
  const config = (app) => JSON.parse(read(`apps/${app}/vercel.json`));

  it.each([
    ['web', '@hale/web'],
    ['site', '@hale/site'],
  ])('apps/%s calls it with its own package', (app, pkg) => {
    expect(config(app).ignoreCommand).toBe(`bash ../../scripts/vercel/ignore-build.sh ${pkg}`);
    expect(JSON.parse(read(`apps/${app}/package.json`)).name).toBe(pkg);
  });

  it('.vercelignore keeps .git: Vercel deletes what it lists before this script runs', () => {
    expect(read('.vercelignore').split('\n')).not.toContain('.git');
    expect(read('.vercelignore').split('\n')).toContain('.loop');
  });

  it("pins the lockfile's own turbo", () => {
    const locked = /^ {2}turbo@(\d+\.\d+\.\d+):$/m.exec(read('pnpm-lock.yaml'))[1];
    expect(read('scripts/vercel/ignore-build.sh')).toContain(`TURBO="${locked}"`);
  });

  it.each([
    ['production', '--force'],
    ['preview', ''],
    ['', '--force'],
    ['development', '--force'],
  ])('the hale-web build on VERCEL_ENV=%j passes %j to turbo', (env, flag) => {
    fake('pnpm', 'echo "pnpm $*"');
    fake('rm', 'echo "rm $*"');
    const command = config('web').buildCommand;
    expect(command.length).toBeLessThanOrEqual(256);
    for (const shell of ['/bin/sh', '/bin/bash']) {
      const result = spawnSync(shell, ['-c', command], {
        encoding: 'utf8',
        cwd: path.join(ROOT, 'apps/web'),
        env: { PATH: `${bin}:/usr/bin:/bin`, VERCEL_ENV: env },
      });
      expect(result.status).toBe(0);
      const lines = result.stdout.trim().split('\n');
      expect(lines[0]).toBe(
        'pnpm --filter @hale/db exec node scripts/vercel-production-migrate.mjs',
      );
      expect(lines[1]).toMatch(/^rm -rf packages\//);
      expect(lines[2].trim()).toBe(`pnpm turbo build --filter=@hale/web ${flag}`.trim());
    }
  });
});
