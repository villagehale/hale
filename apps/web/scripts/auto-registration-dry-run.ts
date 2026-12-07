#!/usr/bin/env tsx
// Operator dry run on the production Browser Use path. Stops before payment.
// A secret flag is refused by name; its value is never read or printed.
//
//   pnpm auto-registration:dry-run -- --dry-cost
//   AUTO_REGISTRATION_DRY_RUN_LIVE=1 pnpm auto-registration:dry-run -- \
//     --url https://… --identity ./example-identity.json
//   AUTO_REGISTRATION_DRY_RUN_LIVE=1 pnpm auto-registration:dry-run -- \
//     --url https://… --identity ./example-identity.json --code 000000 --out result.json

import { readFileSync, writeFileSync } from 'node:fs';
import { loadCronSkill } from '../lib/cron/skill';
import {
  dryCostEstimate,
  liveDryRunRefusal,
  readDryRunCapUsd,
  refusedSecretArg,
  runBrowserUseDryRun,
} from '../lib/signup/auto-registration/browser-use-dry-run';
import { openCaptchaFeed } from '../lib/signup/auto-registration/captcha-watch';
import { parseDryRunIdentity } from '../lib/signup/auto-registration/identity';
import { browserUseApi } from '../lib/signup/browser-use/client';

const argv = process.argv.slice(2);

function flag(name: string): string | null {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return null;
  return value;
}

function refuse(code: string): never {
  console.error(JSON.stringify({ refused: code }));
  process.exit(2);
}

if (argv.includes('--dry-cost')) {
  const estimate = dryCostEstimate(process.env);
  if (!estimate.ok) refuse(estimate.refused);
  console.info(JSON.stringify(estimate));
  process.exit(0);
}

if (refusedSecretArg(argv)) refuse('secret_arg');
if (argv.includes('--family-id') || argv.some((arg) => arg.startsWith('--family-id='))) {
  refuse('family_id');
}

const armed = liveDryRunRefusal(process.env);
if (armed) refuse(`live_${armed}`);

const url = flag('url');
const identityPath = flag('identity');
const runsRaw = flag('runs');
const runs = runsRaw === null ? 1 : Number(runsRaw);
const code = flag('code');
const out = flag('out');

if (!url || !identityPath) refuse('usage');
let parsed: URL;
try {
  parsed = new URL(url);
} catch {
  refuse('url');
}
if (parsed.protocol !== 'https:') refuse('url');
if (!Number.isInteger(runs) || runs < 1 || runs > 30) refuse('runs');

const capUsd = readDryRunCapUsd(process.env);
if (capUsd === null) refuse('cap');

let identityRaw: unknown;
try {
  identityRaw = JSON.parse(readFileSync(identityPath, 'utf8'));
} catch {
  refuse('identity');
}
const identity = parseDryRunIdentity(identityRaw);
if (!identity) refuse('identity');

const apiKey = process.env.BROWSER_USE_API_KEY;
if (!apiKey) refuse('not_configured');

const api = browserUseApi({
  apiKey,
  fetch: (input, init) => fetch(input, init),
  solveCaptchas: true,
});

function readStdinLine(): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const finish = (value: string | null) => {
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const newline = text.indexOf('\n');
      if (newline >= 0) finish(text.slice(0, newline).trim() || null);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString('utf8').trim() || null);
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.resume();
  });
}

const results = [];
for (let i = 0; i < runs; i += 1) {
  results.push(
    await runBrowserUseDryRun(
      { url, identity, capUsd, code },
      {
        api,
        loadTask: async (name) => (await loadCronSkill(name)).instructions,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => new Date(),
        openCaptcha: openCaptchaFeed,
        secrets: [apiKey],
        onPause: (pause) => {
          console.info(
            JSON.stringify({ state: pause.state, sessionId: pause.sessionId, runId: pause.runId }),
          );
        },
        readCode: readStdinLine,
      },
    ),
  );
}

const body = JSON.stringify(runs === 1 ? results[0] : results);
if (out) writeFileSync(out, `${body}\n`);
console.info(body);
