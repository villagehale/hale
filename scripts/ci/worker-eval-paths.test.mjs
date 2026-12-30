import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REQUIRED_CI_JOB } from './classify.mjs';
import {
  isSiteTreePath,
  lockfileAffectsWorkerEvals,
  packageKeyReferenced,
  parseLockfile,
  pathsFromNameStatus,
  siteOnlyLane,
  splitPackageKey,
  workerEvalsRequired,
} from './worker-eval-paths.mjs';

const LOCKFILE_BEFORE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

overrides:
  react: 19.2.3

importers:

  .:
    devDependencies:
      turbo:
        specifier: ^2.3.3
        version: 2.9.15

  apps/site:
    dependencies:
      uqr:
        specifier: ^0.1.2
        version: 0.1.3

  apps/worker:
    dependencies:
      zod:
        specifier: ^3.24.1
        version: 3.25.76

packages:

  turbo@2.9.15:
    resolution: {integrity: sha512-root}

  uqr@0.1.3:
    resolution: {integrity: sha512-site}

  zod@3.25.76:
    resolution: {integrity: sha512-worker}
`;

function withSiteUqr(version, integrity = 'sha512-site') {
  return LOCKFILE_BEFORE.replaceAll('0.1.3', version).replace('sha512-site', integrity);
}

describe('isSiteTreePath', () => {
  it('matches the site tree only', () => {
    expect(isSiteTreePath('apps/site/app/page.tsx')).toBe(true);
    expect(isSiteTreePath('apps/site/package.json')).toBe(true);
    expect(isSiteTreePath('apps/sitemap.ts')).toBe(false);
    expect(isSiteTreePath('apps/web/app/page.tsx')).toBe(false);
    expect(isSiteTreePath('packages/types/src/index.ts')).toBe(false);
  });
});

describe('pathsFromNameStatus', () => {
  it('counts both sides of a rename', () => {
    expect(pathsFromNameStatus(['R100\tapps/worker/old.ts\tapps/site/new.ts'])).toEqual([
      'apps/worker/old.ts',
      'apps/site/new.ts',
    ]);
  });
});

describe('siteOnlyLane', () => {
  const site = ['apps/site/app/page.tsx', 'apps/site/package.json'];

  it('is open to a pull request whose files are all under apps/site', () => {
    expect(siteOnlyLane('pull_request', site)).toBe(true);
  });

  it('is closed as soon as one file is anywhere else', () => {
    for (const file of [
      'apps/web/app/page.tsx',
      'packages/types/src/index.ts',
      'scripts/ci/worker-eval-paths.mjs',
      '.github/workflows/ci.yml',
      'apps/sitemap.ts',
      'README.md',
    ]) {
      expect(siteOnlyLane('pull_request', [...site, file])).toBe(false);
    }
  });

  it('is closed to a lockfile change, even one that skips the worker evals', () => {
    const files = ['apps/site/package.json', 'pnpm-lock.yaml'];
    expect(workerEvalsRequired(files, LOCKFILE_BEFORE, withSiteUqr('0.1.4'))).toBe(false);
    expect(siteOnlyLane('pull_request', files)).toBe(false);
    expect(siteOnlyLane('pull_request', ['pnpm-lock.yaml'])).toBe(false);
  });

  it('is closed to a file renamed into the site from elsewhere', () => {
    const files = pathsFromNameStatus(['R100\tapps/web/lib/a.ts\tapps/site/lib/a.ts']);
    expect(siteOnlyLane('pull_request', files)).toBe(false);
  });

  it('is never open to a push, a dispatched run or an unknown event', () => {
    for (const event of ['push', 'workflow_dispatch', 'schedule', 'pull_request_target', '']) {
      expect(siteOnlyLane(event, site)).toBe(false);
    }
  });

  it('is closed when the filter could not read the diff', () => {
    for (const files of [[], null, undefined])
      expect(siteOnlyLane('pull_request', files)).toBe(false);
  });
});

describe('workerEvalsRequired', () => {
  it('skips evals for a site-only diff', () => {
    expect(workerEvalsRequired(['apps/site/app/page.tsx', 'apps/site/package.json'])).toBe(false);
  });

  it('keeps evals when web, worker, agent, or a shared package changes', () => {
    expect(workerEvalsRequired(['apps/web/app/page.tsx'])).toBe(true);
    expect(workerEvalsRequired(['apps/worker/src/index.ts'])).toBe(true);
    expect(workerEvalsRequired(['packages/agent/src/skill.ts'])).toBe(true);
    expect(workerEvalsRequired(['packages/types/src/index.ts'])).toBe(true);
    expect(workerEvalsRequired(['packages/db/src/schema.ts'])).toBe(true);
    expect(workerEvalsRequired(['packages/tools-contracts/src/index.ts'])).toBe(true);
  });

  it('keeps evals for an unknown path mixed with site files', () => {
    expect(workerEvalsRequired(['apps/site/app/page.tsx', 'README.md'])).toBe(true);
    expect(workerEvalsRequired(['.github/workflows/ci.yml'])).toBe(true);
  });

  it('keeps evals when the diff is empty or missing', () => {
    expect(workerEvalsRequired([])).toBe(true);
    expect(workerEvalsRequired(null)).toBe(true);
  });

  it('keeps evals when a site rename still touches worker', () => {
    const files = pathsFromNameStatus(['R100\tapps/worker/old.ts\tapps/site/new.ts']);
    expect(workerEvalsRequired(files)).toBe(true);
  });

  it('skips evals when the lockfile change is a site-only dependency', () => {
    const after = withSiteUqr('0.1.4');
    expect(workerEvalsRequired(['pnpm-lock.yaml'], LOCKFILE_BEFORE, after)).toBe(false);
    expect(
      workerEvalsRequired(['apps/site/package.json', 'pnpm-lock.yaml'], LOCKFILE_BEFORE, after),
    ).toBe(false);
  });

  it('keeps evals when the lockfile changes a non-site importer, overrides, or a shared package', () => {
    const workerBump = LOCKFILE_BEFORE.replace('version: 3.25.76', 'version: 3.25.77');
    expect(workerEvalsRequired(['pnpm-lock.yaml'], LOCKFILE_BEFORE, workerBump)).toBe(true);

    const overrideBump = LOCKFILE_BEFORE.replace('react: 19.2.3', 'react: 19.2.4');
    expect(workerEvalsRequired(['pnpm-lock.yaml'], LOCKFILE_BEFORE, overrideBump)).toBe(true);

    const zodIntegrity = LOCKFILE_BEFORE.replace('sha512-worker', 'sha512-changed');
    expect(workerEvalsRequired(['pnpm-lock.yaml'], LOCKFILE_BEFORE, zodIntegrity)).toBe(true);
  });

  it('skips evals when only a site package entry in the catalog changes', () => {
    const integrity = LOCKFILE_BEFORE.replace('sha512-site', 'sha512-site-2');
    expect(lockfileAffectsWorkerEvals(LOCKFILE_BEFORE, integrity)).toBe(false);
  });

  it('keeps evals when the lockfile text is missing', () => {
    expect(workerEvalsRequired(['pnpm-lock.yaml'], '', '')).toBe(true);
  });
});

describe('the committed pnpm-lock.yaml', () => {
  const text = readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8');

  it('parses every importer and ignores an unchanged lockfile', () => {
    const parsed = parseLockfile(text);
    expect(Object.keys(parsed.importers)).toEqual([
      '.',
      'apps/site',
      'apps/web',
      'apps/worker',
      'packages/agent',
      'packages/db',
      'packages/flags',
      'packages/tools-contracts',
      'packages/types',
    ]);
    expect(Object.keys(parsed.snapshots).length).toBeGreaterThan(100);
    expect(lockfileAffectsWorkerEvals(text, text)).toBe(false);
  });

  it('skips a site-only snapshot edit and keeps a shared package edit', () => {
    const site = text.replace('  uqr@0.1.3: {}', '  uqr@0.1.3:\n    optional: true');
    expect(site).not.toBe(text);
    expect(lockfileAffectsWorkerEvals(text, site)).toBe(false);

    const shared = text.replace('  zod@3.25.76: {}', '  zod@3.25.76:\n    optional: true');
    expect(shared).not.toBe(text);
    expect(lockfileAffectsWorkerEvals(text, shared)).toBe(true);
  });
});

describe('package keys', () => {
  it('splits scoped names before the peer suffix', () => {
    expect(splitPackageKey("'@vercel/speed-insights@2.0.0(next@15.5.18)'".slice(1, -1))).toEqual({
      name: '@vercel/speed-insights',
      version: '2.0.0',
    });
    expect(splitPackageKey('vitest@3.2.6(@types/debug@4.1.13)')).toEqual({
      name: 'vitest',
      version: '3.2.6',
    });
  });

  it('matches a direct importer selection and a peer mention', () => {
    const worker = `
      zod:
        specifier: ^3.24.1
        version: 3.25.76
      drizzle-orm:
        version: 0.38.4(react@19.2.3)
    `;
    expect(packageKeyReferenced('zod@3.25.76', worker)).toBe(true);
    expect(packageKeyReferenced('react@19.2.3', worker)).toBe(true);
    expect(packageKeyReferenced('uqr@0.1.3', worker)).toBe(false);
  });
});

describe('ci.yml wiring', () => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const jobNames = [...ci.matchAll(/^ {4}name: (.+)$/gm)].map((match) => match[1]);

  function jobBlock(id) {
    const header = `\n  ${id}:\n`;
    const start = ci.indexOf(header);
    expect(start, id).toBeGreaterThan(-1);
    const rest = ci.slice(start + header.length);
    const next = rest.search(/\n {2}[a-z0-9-]+:\n/);
    return next === -1 ? rest : rest.slice(0, next);
  }

  it('grants a read-only token at the top and widens it in no job', () => {
    const jobsAt = ci.indexOf('\njobs:\n');
    const permissionsKey = /^\s*permissions:/m;
    expect(ci.slice(0, jobsAt).endsWith('\npermissions:\n  contents: read\n')).toBe(true);
    expect(ci.slice(0, jobsAt)).toMatch(permissionsKey);
    expect(ci.slice(jobsAt)).not.toMatch(permissionsKey);
  });

  it('does not path-filter the workflow trigger', () => {
    const onBlock = ci.slice(0, ci.indexOf('\njobs:\n'));
    expect(onBlock).not.toMatch(/^\s+paths:/m);
  });

  it('keeps the required check name on exactly one job', () => {
    expect(jobNames.filter((name) => name === REQUIRED_CI_JOB)).toEqual([REQUIRED_CI_JOB]);
    expect(jobBlock('required')).toContain(`name: ${REQUIRED_CI_JOB}`);
    expect(jobBlock('required')).toContain('node scripts/ci/required-check.mjs');
  });

  it('runs workspace lint, typecheck, test, and build on every diff', () => {
    const verify = jobBlock('verify');
    expect(verify).toContain('pnpm lint');
    expect(verify).toContain('pnpm typecheck');
    expect(verify).toContain('pnpm test');
    expect(verify).toContain('pnpm test:scripts');
    expect(verify).toContain('pnpm build');
    expect(verify).toContain('prompts:check');
    expect(verify).toContain('skills:check');
    expect(verify).not.toContain('eval:');
  });

  it('runs each cached-only worker eval only from the filtered job', () => {
    const evals = jobBlock('worker-evals');
    expect(evals).toContain("needs.changes.outputs.worker_evals == 'true'");
    const buildAt = evals.indexOf('Build workspace packages');
    const firstEval = evals.indexOf('eval:classifier');
    expect(buildAt).toBeGreaterThan(-1);
    expect(firstEval).toBeGreaterThan(buildAt);
    expect(evals).toContain(
      'pnpm --filter @hale/db --filter @hale/types --filter @hale/flags --filter @hale/tools-contracts --filter @hale/agent --filter @hale/worker build',
    );
    const commands = [
      'eval:classifier',
      'eval:drafter',
      'eval:memory',
      'eval:memory-writeback',
      'eval:reviewer',
      'eval:agents',
      'eval:village-search',
      'eval:sentinel',
      'eval:intake',
      'eval:intake-answer',
      'eval:intake-ground',
      'eval:inbound-lane',
      'eval:general-answer',
      'eval:medical-symptom',
      'eval:turn-apology',
      'eval:followup-voice',
      'eval:identity-ask',
      'eval:reminder',
      'eval:intro-voice',
      'eval:reply-resolver',
      'eval:radar',
      'eval:nudge',
      'eval:rsvp',
      'eval:coach-channel',
      'eval:proactive-decider',
      'eval:proactive-writer',
      'eval:weekday-care-ask',
      'eval:coach-plan',
      'eval:registration-verify',
      'eval:activity-verdict',
      'eval:activity-finder',
      'eval:activity-deep',
      'eval:travel-extract',
      'eval:kid-relevance',
      'eval:autonomy-notice',
    ];
    for (const command of commands) {
      expect(evals, command).toContain(command);
      expect(jobBlock('verify'), command).not.toContain(command);
    }
  });

  it('runs the name-takeback eval as a hard cached-only gate', () => {
    const evals = jobBlock('worker-evals');
    const at = evals.indexOf('eval:name-takeback');
    expect(at).toBeGreaterThan(-1);
    expect(evals.slice(Math.max(0, at - 250), at)).not.toContain('continue-on-error');
    expect(jobBlock('verify')).not.toContain('eval:name-takeback');
  });

  it('replays the intake recording suites cached-only with append on and off', () => {
    const evals = jobBlock('worker-evals');
    for (const command of [
      'eval:thread-onboarding-v2',
      'eval:friend-marks',
      'eval:name-takeback',
      'eval:household-group',
    ]) {
      expect(evals, command).toContain(command);
    }
    const scripts = readFileSync(
      new URL('../../apps/worker/package.json', import.meta.url),
      'utf8',
    );
    for (const command of [
      'eval:thread-onboarding-v2',
      'eval:friend-marks',
      'eval:name-takeback',
      'eval:household-group',
    ]) {
      const line = scripts.split('\n').find((row) => row.includes(`"${command}"`));
      expect(line, command).toContain('replay-append-modes.sh');
      expect(line, command).not.toContain('--append-on &&');
    }
    const broken = scripts.split('\n').find((row) => row.includes('"eval:household-group:broken"'));
    expect(broken).toContain('replay-append-modes.sh');
    expect(broken).toContain('--broken');
  });
});

describe('the outputs the workflow reads', () => {
  const script = fileURLToPath(new URL('./worker-eval-paths.mjs', import.meta.url));
  let repo;
  let base;
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
  const commit = (files) => {
    git('checkout', '-q', '--detach', base);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.join(repo, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(repo, file), text);
    }
    git('add', '.');
    git('commit', '-q', '-m', 'change');
  };
  const outputs = (event, baseSha = base) => {
    const out = path.join(repo, '.git', 'github-output');
    writeFileSync(out, '');
    const run = spawnSync(process.execPath, [script], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event,
        BASE_SHA: baseSha,
        BASE_REF: '',
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: '',
      },
    });
    expect(run.status).toBe(0);
    return readFileSync(out, 'utf8').trim().split('\n');
  };

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'worker-eval-paths-'));
    git('init', '-q');
    writeFileSync(path.join(repo, 'pnpm-lock.yaml'), LOCKFILE_BEFORE);
    writeFileSync(path.join(repo, 'README.md'), 'x');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    base = git('rev-parse', 'HEAD');
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('opens the lane for a site-only pull request', () => {
    commit({ 'apps/site/app/page.tsx': 'a' });
    expect(outputs('pull_request')).toEqual(['worker_evals=false', 'site_only=true']);
  });

  it('keeps it closed for the same diff on main or when dispatched', () => {
    commit({ 'apps/site/app/page.tsx': 'b' });
    expect(outputs('push')).toEqual(['worker_evals=false', 'site_only=false']);
    expect(outputs('workflow_dispatch')).toEqual(['worker_evals=true', 'site_only=false']);
  });

  it('keeps it closed for a site dependency bump, which still skips the worker evals', () => {
    commit({ 'apps/site/package.json': '{}', 'pnpm-lock.yaml': withSiteUqr('0.1.4') });
    expect(outputs('pull_request')).toEqual(['worker_evals=false', 'site_only=false']);
  });

  it('keeps it closed for a mixed diff and for a diff it cannot read', () => {
    commit({ 'apps/site/app/page.tsx': 'c', 'apps/web/app/page.tsx': 'c' });
    expect(outputs('pull_request')).toEqual(['worker_evals=true', 'site_only=false']);
    commit({ 'apps/site/app/page.tsx': 'd' });
    expect(outputs('pull_request', '0'.repeat(40))).toEqual([
      'worker_evals=true',
      'site_only=false',
    ]);
  });
});
