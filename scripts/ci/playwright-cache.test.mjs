import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  playwrightCacheKey,
  playwrightTestVersion,
} from '../../.github/actions/playwright-chromium/resolve-version.mjs';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const resolver = new URL(
  '../../.github/actions/playwright-chromium/resolve-version.mjs',
  import.meta.url,
);

const fixture = `
      '@playwright/test':
        specifier: ^1.51.1
        version: 9.9.9
  '@playwright/test@9.9.9':
    dependencies:
      playwright: 9.9.9
`;

describe('Playwright version from the lockfile', () => {
  it('reads the one resolved @playwright/test version', () => {
    const lock = read('pnpm-lock.yaml');
    const version = playwrightTestVersion(lock);
    expect(version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    expect(lock).toContain(`'@playwright/test@${version}':`);
    expect(playwrightCacheKey('Linux', version)).toBe(`Linux-playwright-${version}-chromium`);
  });

  it('builds the cache key from the runner OS and that version', () => {
    expect(playwrightTestVersion(fixture)).toBe('9.9.9');
    expect(playwrightCacheKey('Linux', '9.9.9')).toBe('Linux-playwright-9.9.9-chromium');
  });

  it('refuses two resolved versions or a browser package that disagrees', () => {
    const two = fixture.replace(
      'version: 9.9.9\n',
      "version: 9.9.9\n      '@playwright/test':\n        specifier: ^1.0.0\n        version: 1.0.0\n",
    );
    expect(() => playwrightTestVersion(two)).toThrow(/one resolved @playwright\/test version/);
    expect(() =>
      playwrightTestVersion(fixture.replace('playwright: 9.9.9', 'playwright: 9.9.8')),
    ).toThrow(/playwright@9.9.8/);
    expect(() => playwrightTestVersion('no playwright here\n')).toThrow(/found none/);
    expect(() => playwrightCacheKey('Linux', 'latest')).toThrow(/refusing Playwright version/);
  });

  it('prints the key for the action', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pw-cache-'));
    const lock = join(dir, 'lock.yaml');
    writeFileSync(lock, fixture);
    const result = spawnSync(process.execPath, [fileURLToPath(resolver), lock], {
      encoding: 'utf8',
      env: { PLAYWRIGHT_CACHE_OS: 'Linux' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('version=9.9.9\nkey=Linux-playwright-9.9.9-chromium\n');
    expect(result.stderr).toContain('playwright-cache-key=Linux-playwright-9.9.9-chromium');
  });
});

describe('Playwright cache wiring', () => {
  const action = read('.github/actions/playwright-chromium/action.yml');
  const install = read('.github/actions/playwright-chromium/install.sh');
  const workflows = ['ci.yml', 'flags-on.yml', 'web-smoke.yml'].map((file) => ({
    file,
    text: read(`.github/workflows/${file}`),
  }));

  it('restores and saves on the lockfile version, and does not hash the lockfile', () => {
    expect(action).toContain('actions/cache/restore@v4');
    expect(action).toContain('actions/cache/save@v4');
    expect(action).not.toContain('actions/cache@v4');
    expect(action).not.toContain('restore-keys');
    expect(action).not.toContain('hashFiles');
    expect(action).toContain('key: ${{ steps.playwright-version.outputs.key }}');
    expect(action).toContain(
      "if: ${{ inputs.save == 'true' && steps.playwright-cache.outputs.cache-hit != 'true' }}",
    );
    expect(action).toContain('path: ~/.cache/ms-playwright');
    for (const { text } of workflows) {
      expect(text).not.toContain('hashFiles');
      expect(text).not.toContain('actions/cache@v4');
      expect(text).toContain('uses: ./.github/actions/playwright-chromium');
    }
  });

  it('lets one web shard save, and the other workflows only restore', () => {
    const ci = workflows.find((workflow) => workflow.file === 'ci.yml').text;
    expect(ci).toContain("save: ${{ matrix.web_shard == '1/8' && 'true' || 'false' }}");
    expect(ci).toContain(
      "if: ${{ needs.changes.outputs.docs_only != 'true' && matrix.web_shard != '' }}",
    );
    expect(ci.match(/playwright-chromium/g)).toHaveLength(1);
    for (const file of ['flags-on.yml', 'web-smoke.yml']) {
      const text = workflows.find((workflow) => workflow.file === file).text;
      expect(text).toContain("save: 'false'");
      expect(text).not.toContain("save: 'true'");
    }
  });

  it('skips the browser install on a hit and installs Chromium only', () => {
    expect(install).toContain('Cache hit: skipping playwright install');
    expect(install).toContain('pnpm --filter @hale/web exec playwright install chromium');
    expect(install).toContain('playwright install-deps chromium');
    expect(install).toContain('OS deps already present');
    expect(install).not.toContain('--with-deps');
    expect(install).not.toContain('firefox');
    expect(install).not.toContain('webkit');
    expect(install).toContain('playwright-cache-key=${CACHE_KEY}');
    expect(install).toContain('playwright-install-seconds=');
  });

  it('leaves the required check name and the eight web shards alone', () => {
    const ci = workflows.find((workflow) => workflow.file === 'ci.yml').text;
    expect(ci).toContain('name: Lint, typecheck, test, build');
    const shards = [...ci.matchAll(/^ {12}web_shard: (.+)$/gm)].map((match) => match[1]);
    expect(shards).toEqual(['1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', '8/8', "''"]);
  });
});
