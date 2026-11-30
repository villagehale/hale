import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readsTheSite, siteLaneTests } from './site-lane-tests.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'site-lane-tests.mjs');

describe('readsTheSite', () => {
  it('catches a string path into the site, whatever the quotes', () => {
    expect(readsTheSite("readFileSync(new URL('../../site/lib/text-entry.ts', x))")).toBe(true);
    expect(readsTheSite('new URL(`../../site/app/[locale]/${page}/page.tsx`, x)')).toBe(true);
    expect(readsTheSite('new URL(\n  "../../../../site/lib/contact-card.ts",\n  x,\n)')).toBe(true);
    expect(readsTheSite("join(ROOT, 'apps/site/messages/en.json')")).toBe(true);
    expect(readsTheSite('readFileSync(`${REPO}/apps/site/lib/text-entry.ts`)')).toBe(true);
    expect(readsTheSite("join(ROOT, 'apps', 'site', 'lib')")).toBe(true);
    expect(readsTheSite("join(process.cwd(), '../site', 'lib')")).toBe(true);
    expect(readsTheSite("resolve(__dirname, '../../../../apps/site')")).toBe(true);
  });

  it('catches a walk or a git grep that starts at the repo root', () => {
    expect(readsTheSite("const REPO_ROOT = x;\nreaddirSync(join(REPO_ROOT, 'apps'))")).toBe(true);
    expect(
      readsTheSite(
        "const root = new URL('../../../../../', x);\nexecFileSync('git', ['grep', p], { cwd: root })",
      ),
    ).toBe(true);
    expect(
      readsTheSite("const REPO_ROOT = x;\nexecFileSync('git', ['ls-files'], { cwd: REPO_ROOT })"),
    ).toBe(true);
    expect(readsTheSite("readdirSync(new URL('../../..', import.meta.url))")).toBe(true);
    expect(readsTheSite("await readdir(new URL('../../../', x), { recursive: true })")).toBe(true);
    expect(readsTheSite("globSync('**/*.ts', { cwd: REPO_ROOT })")).toBe(true);
  });

  it('ignores a comment about the site, and a walk inside one package', () => {
    expect(readsTheSite('// apps/site/lib/text-entry.ts has the same pattern')).toBe(false);
    expect(readsTheSite("const WEB = new URL('../..', x);\nreaddirSync(WEB)")).toBe(false);
    expect(readsTheSite("expect(url).toBe('https://example.test/site/map')")).toBe(false);
    expect(readsTheSite('const REPO_ROOT = x; readFileSync(join(REPO_ROOT, name))')).toBe(false);
  });
});

describe('siteLaneTests', () => {
  const source = "new URL('../../site/app/page.tsx', import.meta.url)";

  it('groups by package and leaves out the site, scripts and files that are not tests', () => {
    expect(
      siteLaneTests([
        { file: 'apps/web/lib/a.test.ts', source },
        { file: 'apps/web/lib/b.test.tsx', source },
        { file: 'packages/flags/src/c.test.ts', source },
        { file: 'apps/worker/evals/d.test.mjs', source },
        { file: 'apps/site/lib/e.test.ts', source },
        { file: 'scripts/ci/f.test.mjs', source },
        { file: 'apps/web/lib/g.ts', source },
        { file: 'apps/web/lib/h.test.ts', source: 'nothing' },
      ]),
    ).toEqual(
      new Map([
        ['apps/web', ['lib/a.test.ts', 'lib/b.test.tsx']],
        ['packages/flags', ['src/c.test.ts']],
        ['apps/worker', ['evals/d.test.mjs']],
      ]),
    );
  });

  it('finds the real ones on this tree', () => {
    const run = spawnSync(process.execPath, [script, '--list'], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    const listed = run.stdout.trim().split('\n');
    for (const file of [
      'apps/web/lib/analytics/posthog-provider.test.ts',
      'apps/web/lib/channel/intake/golden-conversation.test.ts',
      'apps/web/lib/channel/intake/welcome-card.test.ts',
      'apps/web/lib/consent.test.ts',
      'apps/web/lib/text-hale-target.test.ts',
      'apps/web/lib/channel/no-copy-files.guard.test.ts',
      'apps/web/lib/format/word-list.guard.test.ts',
      'apps/web/lib/channel/linq/secret-santa-pairings.test.ts',
      'apps/web/lib/loop/weekly-plan-retired.test.ts',
      'packages/flags/src/direct-env.guard.test.ts',
    ]) {
      expect(listed).toContain(file);
    }
    expect(listed.filter((file) => file.startsWith('apps/site/'))).toEqual([]);
  });
});

describe('the runner', () => {
  /** Runs it with a fake pnpm that logs its arguments and fails for one package. */
  function run(failFor = '') {
    const bin = mkdtempSync(path.join(tmpdir(), 'site-lane-'));
    const log = path.join(bin, 'calls.log');
    writeFileSync(log, '');
    writeFileSync(
      path.join(bin, 'pnpm'),
      `#!/bin/bash\necho "$*" >> "${log}"\n[ "$2" = "${failFor}" ] && exit 1\nexit 0\n`,
    );
    chmodSync(path.join(bin, 'pnpm'), 0o755);
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    rmSync(bin, { recursive: true, force: true });
    return { status: result.status, calls };
  }

  it('runs every chosen file of every package, and passes when they pass', () => {
    const listed = spawnSync(process.execPath, [script, '--list'], { encoding: 'utf8' })
      .stdout.trim()
      .split('\n');
    const { status, calls } = run();
    expect(status).toBe(0);
    const ran = calls.flatMap((call) => {
      const [filter, dir, exec, vitest, mode, ...files] = call.split(' ');
      expect([filter, exec, vitest, mode]).toEqual(['--filter', 'exec', 'vitest', 'run']);
      return files.map((file) => `${dir.slice(2)}/${file}`);
    });
    expect(ran.sort()).toEqual(listed.sort());
    expect(ran.length).toBeGreaterThan(20);
  });

  it.each(['./apps/web', './packages/flags'])('fails when the tests of %s fail', (dir) => {
    expect(run(dir).status).toBe(1);
  });
});
