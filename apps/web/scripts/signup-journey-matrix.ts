#!/usr/bin/env tsx
// One command for the fake registration portals. Prints pass or fail for
// every portal and variant. Never pays. --paid reports cloud spend and any
// cells that were not run. A missing key is named, never printed.

import { runPaidMatrix } from '../lib/signup/journey/matrix/paid.ts';
import { runMatrix } from '../lib/signup/journey/matrix/run.ts';

const report = await runMatrix();
process.stdout.write(`${report.text}\n`);
let exitCode = report.ok ? 0 : 1;
if (process.argv.includes('--paid')) {
  const paid = await runPaidMatrix();
  process.stdout.write(`${paid.text}\n`);
  if (!paid.ok) exitCode = 1;
}
process.exit(exitCode);
