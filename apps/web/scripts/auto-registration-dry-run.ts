#!/usr/bin/env tsx
// Operator dry run. Stops before submit or pay. The family row supplies the
// address. A secret flag is refused by name; its value is never read or printed.
//
//   pnpm auto-registration:dry-run -- --url https://… --town town-a --kind real_site --family-id <uuid>

import { writeFileSync } from 'node:fs';
import { createDb } from '@hale/db';
import { classifyAddressControls } from '../lib/signup/auto-registration/address-read';
import {
  liveDryRunRefusal,
  loopbackUrl,
  refusedSecretArg,
  runDryRun,
} from '../lib/signup/auto-registration/dry-run';
import { usRealTownSet } from '../lib/signup/auto-registration/flag';
import { openLiveDryRun } from '../lib/signup/auto-registration/live-browser';
import { readParentAddress } from '../lib/signup/auto-registration/profile';
import { proposeDryRunStep } from '../lib/signup/auto-registration/proposer';
import { renderReport } from '../lib/signup/auto-registration/report';
import type {
  DryRunRecord,
  ParentAddress,
  ParentCountry,
} from '../lib/signup/auto-registration/types';

const argv = process.argv.slice(2);

function flag(name: string): string | null {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return null;
  return value;
}

function repeat(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== `--${name}`) continue;
    const value = argv[i + 1];
    if (value && !value.startsWith('--')) out.push(value);
  }
  return out;
}

function refuse(code: string): never {
  console.error(JSON.stringify({ refused: code }));
  process.exit(2);
}

if (refusedSecretArg(argv)) refuse('secret_arg');

const url = flag('url');
const town = flag('town');
const kind = flag('kind');
const runsRaw = flag('runs');
const runs = runsRaw === null ? 1 : Number(runsRaw);
const countryFlag = flag('country');
const familyId = flag('family-id');
const storageState = flag('storage-state');
const out = flag('out');
const priceRaw = flag('expect-price-cents');
const dates = repeat('expect-date');

if (!url || !town || (kind !== 'real_site' && kind !== 'guest_browse' && kind !== 'fake_portal')) {
  refuse('usage');
}
if (!Number.isInteger(runs) || runs < 1 || runs > 30) refuse('runs');
if (storageState && kind !== 'real_site') refuse('storage_state_kind');

const live =
  kind === 'fake_portal'
    ? loopbackUrl(url)
      ? null
      : 'fake_portal_host'
    : liveDryRunRefusal(process.env);
if (live) refuse(live.startsWith('live_') || live === 'fake_portal_host' ? live : `live_${live}`);

if (kind === 'guest_browse' && (priceRaw === null || dates.length === 0))
  refuse('expectations_missing');
const priceCents = priceRaw === null ? null : Number(priceRaw);
if (priceRaw !== null && !Number.isInteger(priceCents)) refuse('expectations_missing');

let profile: ParentAddress = { country: null, region: null, city: null, postalCode: null };
let country: ParentCountry | null =
  countryFlag === 'US' || countryFlag === 'CA' ? countryFlag : null;
if (kind !== 'guest_browse' || familyId) {
  if (!familyId) refuse('family_id');
  if (!/^[0-9a-f-]{36}$/i.test(familyId)) refuse('family_id');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) refuse('database_unset');
  try {
    const database = createDb({ connectionString: databaseUrl });
    profile = await readParentAddress(database, familyId);
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : 'unknown';
    refuse(code);
  }
  if (!profile.country) refuse('address_incomplete');
  country = profile.country;
}
if (!country) refuse('country');

if (!process.env.ANTHROPIC_API_KEY) refuse('proposer_unavailable');

const expect = priceCents === null ? undefined : { priceCents, dates };
const records: DryRunRecord[] = [];
for (let i = 0; i < runs; i += 1) {
  records.push(
    await runDryRun(
      {
        url,
        town,
        country,
        kind,
        profile,
        ...(expect ? { expect } : {}),
        transport: 'live',
      },
      {
        open: () =>
          openLiveDryRun({
            url,
            kind,
            profile,
            env: process.env,
            storageStatePath: storageState,
          }),
        proposer: proposeDryRunStep,
        classifyAddress: classifyAddressControls,
        env: process.env,
      },
    ),
  );
}

const report = renderReport(records, usRealTownSet(process.env));
if (out) writeFileSync(out, report.markdown);
const last = records[records.length - 1];
console.info(
  JSON.stringify({
    passed: records.every((record) => record.passed),
    reason: last?.reason ?? 'browser_unavailable',
    platform: last?.platform ?? 'unknown',
    handoffUrl: records.find((record) => record.handoffUrl)?.handoffUrl ?? null,
    report: report.reports,
  }),
);
