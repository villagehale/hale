/**
 * VIL-877 · one command for the signup journey matrix.
 * Discovers every `matrix.pglite.test.ts` under the journey harness, plus the
 * original auto-signup journey, so another portal can drop its file in.
 * The walker is in-process. It does not call Browser Use, so the spend is $0.00.
 */
import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const web = path.join(root, 'apps', 'web');
const journey = path.join(web, 'lib', 'signup', 'journey');
const outputFile = path.join('/tmp', 'signup-journey-matrix.json');

async function discover(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await discover(full)));
    else if (
      entry.name.endsWith('matrix.pglite.test.ts') ||
      entry.name === 'auto-signup.pglite.test.ts'
    ) {
      found.push(path.relative(web, full));
    }
  }
  return found.sort();
}

function rowsOf(report) {
  const suites = report.testResults ?? report.files ?? [];
  const rows = [];
  for (const suite of suites) {
    const file = suite.name ?? suite.filepath ?? 'unknown';
    const cases = suite.assertionResults ?? suite.tasks ?? [];
    for (const item of cases) {
      const title = item.fullName ?? item.name ?? item.title ?? 'test';
      const status = item.status ?? (item.result?.state === 'pass' ? 'passed' : item.result?.state);
      rows.push({ file, title, status: status === 'pass' ? 'passed' : status });
    }
  }
  return rows;
}

const files = await discover(journey);
if (files.length === 0) {
  console.error('signup journey matrix: no tests found');
  process.exit(1);
}

const child = spawn(
  'pnpm',
  ['exec', 'vitest', 'run', '--reporter=json', `--outputFile=${outputFile}`, ...files],
  { cwd: web, stdio: 'inherit' },
);
const code = await new Promise((resolve) => {
  child.on('exit', (status) => resolve(status ?? 1));
  child.on('error', () => resolve(1));
});

let report = null;
try {
  report = JSON.parse(await readFile(outputFile, 'utf8'));
} catch {
  report = null;
}

console.info('');
console.info('signup journey matrix');
if (report) {
  for (const row of rowsOf(report)) {
    const mark = row.status === 'passed' ? 'pass' : 'fail';
    console.info(`${mark}\t${row.title}\t${row.file}`);
  }
} else {
  console.info(`fail\tvitest report missing\t${outputFile}`);
}
console.info('Browser Use spend: $0.00');
process.exit(report ? code : 1);
