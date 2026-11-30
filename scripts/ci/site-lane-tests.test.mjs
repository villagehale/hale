import { spawnSync } from 'node:child_process';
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
