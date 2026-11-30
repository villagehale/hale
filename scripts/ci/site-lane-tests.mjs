// Runs the tests outside apps/site that read the site's files. A site-only pull
// request skips the web shards and the other packages; without these, it could turn
// main red with a change no skipped test was asked about.
//
// Two kinds count: a test with a string path into apps/site, and a test that walks the
// tree from the repo root. Taking one too many costs a second. Missing one breaks main.
//
//   node scripts/ci/site-lane-tests.mjs          run them, one vitest per package
//   node scripts/ci/site-lane-tests.mjs --list   print them

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEST_FILE = /^((?:apps|packages)\/[^/]+)\/.+\.test\.(?:ts|tsx|mjs)$/;
const PATH_INTO_SITE =
  /['"`](?:\$\{[^}]*\}\/|\/)?(?:\.\.\/)*(?:apps\/site\b|\.\.\/site\b)|['"`]apps['"`]\s*,\s*['"`]site['"`]/;
const WALKS_A_TREE =
  /\b(?:readdir|readdirSync|opendir|opendirSync|glob|globSync)\b|\bls-files\b|['"`]grep['"`]/;
const NAMES_THE_REPO_ROOT = /\bREPO_ROOT\b|(?:\.\.\/){3,}|(?:\.\.\/){2,}\.\.['"`]/;

export function readsTheSite(source) {
  return (
    PATH_INTO_SITE.test(source) || (WALKS_A_TREE.test(source) && NAMES_THE_REPO_ROOT.test(source))
  );
}

/**
 * @param {{ file: string, source: string }[]} files
 * @returns {Map<string, string[]>} package directory to its test files, relative to it
 */
export function siteLaneTests(files) {
  const byPackage = new Map();
  for (const { file, source } of files) {
    const dir = TEST_FILE.exec(file)?.[1];
    if (!dir || dir === 'apps/site' || !readsTheSite(source)) continue;
    byPackage.set(dir, [...(byPackage.get(dir) ?? []), file.slice(dir.length + 1)]);
  }
  return byPackage;
}

function trackedTests() {
  const listed = execFileSync('git', ['ls-files', '*.test.ts', '*.test.tsx', '*.test.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return listed
    .split('\n')
    .filter((file) => TEST_FILE.test(file))
    .map((file) => ({ file, source: readFileSync(path.join(ROOT, file), 'utf8') }));
}

export function main() {
  const tests = siteLaneTests(trackedTests());
  if (tests.size === 0) {
    console.error('found no test that reads the site; the filter is broken');
    process.exit(1);
  }
  if (process.argv.includes('--list')) {
    for (const [dir, files] of tests) for (const file of files) console.info(`${dir}/${file}`);
    return;
  }
  for (const [dir, files] of tests) {
    const run = spawnSync('pnpm', ['--filter', `./${dir}`, 'exec', 'vitest', 'run', ...files], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (run.status !== 0) process.exit(run.status ?? 1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
