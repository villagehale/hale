import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FLAGS, PAYMENT_ENV_ONLY, envEnabled } from '../../packages/flags/src/catalog.ts';
import {
  forcedOnEnv,
  formatEnv,
  isDefaultOff,
  launchSetEnv,
  onValue,
  onlyEnv,
} from './all-flags-on.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'all-flags-on.mjs');

const HELD_OFF_AT_LAUNCH = [
  'HOLIDAY_PROMO_ENABLED',
  'PROMO_NEW_VISITOR_CHECKOUT_ENABLED',
  'META_CAPI_ENABLED',
  'CONVERSIONS_API_ENABLED',
  'CHECKOUT_SERVER_CURRENCY_ENABLED',
  'STRIPE_BILLING_REVOKE_ENABLED',
  'LINQ_APP_CLIP_PAY_ENABLED',
  'PROACTIVE_SENDS_PAUSED',
  'PROD_PROBE_DOOR_ENABLED',
];
// Held off by name whether or not the catalog declares it yet, so not asserted in the full output.
const HELD_OFF_ONCE_DECLARED = ['PROACTIVE_WEEKLY_CAP_ENABLED'];
// A job timeout at or under this cuts the run off before the web suite reports.
const SLOWEST_MEASURED_RUN_MINUTES = 35;

function printedEnv(args) {
  const printed = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  expect(printed.status).toBe(0);
  return Object.fromEntries(
    printed.stdout
      .trim()
      .split('\n')
      .map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );
}

describe('launchSetEnv with a held flag the catalog has not declared', () => {
  it('still unsets it, so a value in the shell cannot turn it on', () => {
    const { env, unset } = launchSetEnv([], []);
    expect(env).toEqual({});
    expect(unset).toContain('PROACTIVE_WEEKLY_CAP_ENABLED');
  });
});

describe('onlyEnv', () => {
  const off = (env, parser = 'exact-true') => ({
    key: env,
    env,
    type: 'boolean',
    parser,
    default: false,
  });
  const flags = [
    off('A_ENABLED'),
    off('B_ENABLED', 'trimmed-on'),
    off('C_ENABLED'),
    { ...off('ON_ENABLED', 'trimmed-not-false'), default: true },
  ];
  const payment = [{ env: 'PAY_ENABLED' }, { env: 'CARD_ENABLED' }];

  it('turns on exactly the named flags and removes every other default-off one', () => {
    expect(onlyEnv(flags, payment, 'A_ENABLED, B_ENABLED,PAY_ENABLED,RAW_ENABLED=true')).toEqual({
      env: { A_ENABLED: 'true', B_ENABLED: 'on', PAY_ENABLED: 'true', RAW_ENABLED: 'true' },
      unset: ['C_ENABLED', 'ON_ENABLED', 'CARD_ENABLED'],
    });
  });

  it('turns a flag on the way its reader needs: its allowlist, and the env it also asks for', () => {
    const listed = { ...off('LISTED'), allowlistEnv: 'LISTED_FAMILIES', allowlistMode: 'both' };
    const armed = { ...off('ARMED'), allowlistEnv: 'ARMED_FAMILIES', allowlistMode: 'arm' };
    const also = { ...off('ALSO'), envAlso: { env: 'VERCEL_ENV', value: 'preview' } };
    const { env, unset } = onlyEnv([listed, armed, also], [], 'LISTED,ALSO');

    expect(env).toEqual({
      LISTED: 'true',
      LISTED_FAMILIES: 'forced-on',
      ALSO: 'true',
      VERCEL_ENV: 'preview',
    });
    expect(envEnabled(listed, undefined, env)).toBe(true);
    expect(unset).toEqual(['ARMED', 'ARMED_FAMILIES']);
  });

  it("removes a payment flag's family list too, named or not, so the shell cannot narrow it", () => {
    const listed = [{ env: 'PAY_ENABLED', allowlistEnv: 'PAY_FAMILIES' }];
    expect(onlyEnv(flags, listed, 'A_ENABLED').unset).toEqual(
      expect.arrayContaining(['PAY_ENABLED', 'PAY_FAMILIES']),
    );
    const named = onlyEnv(flags, listed, 'PAY_ENABLED');
    expect(named.env).toEqual({ PAY_ENABLED: 'true' });
    expect(named.unset).toContain('PAY_FAMILIES');
  });

  it('takes the instant a flag is armed from', () => {
    const since = 'BILLING_THREAD_NOTICES_SINCE=2026-11-01T00:00:00.000Z';
    expect(onlyEnv(flags, payment, `A_ENABLED,${since}`).env).toEqual({
      A_ENABLED: 'true',
      BILLING_THREAD_NOTICES_SINCE: '2026-11-01T00:00:00.000Z',
    });
  });

  it('refuses a name the catalog does not know, unless it comes with its value', () => {
    expect(() => onlyEnv(flags, payment, 'A_ENABLED,NOPE_ENABLED')).toThrow('NOPE_ENABLED');
    expect(() => onlyEnv(flags, payment, '')).toThrow('the catalog has no flag');
  });

  it.each([
    'NODE_OPTIONS=--require=/tmp/x.js',
    'PATH=/tmp',
    'npm_config_script_shell=sh',
    'X_ENABLED=$(id)',
    'X_ENABLED=',
    'X_ENABLED=true=1',
    'X_SINCE=$(id)',
    'X_SINCE=2026-11-01T00:00:00.000Z;id',
    ' NODE_OPTIONS=x',
  ])('sets nothing but a flag: %s', (entry) => {
    expect(() => onlyEnv(flags, payment, `A_ENABLED,${entry}`)).toThrow('is not a flag assignment');
  });

  it('is what the command runs with, even when the shell exports another flag', () => {
    const run = spawnSync(
      process.execPath,
      [
        script,
        '--only=LINQ_STICKERS_ENABLED,RAW_ENABLED=1',
        '--',
        process.execPath,
        '-e',
        'console.log(JSON.stringify([process.env.LINQ_STICKERS_ENABLED, process.env.RAW_ENABLED, process.env.LINQ_EXPERIENCES_ENABLED]))',
      ],
      { encoding: 'utf8', env: { ...process.env, LINQ_EXPERIENCES_ENABLED: 'true' } },
    );
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['true', '1', null]);
  });
});

describe('forcedOnEnv', () => {
  it('sets an on value per parser and leaves default-on flags unset', () => {
    const flags = [
      { key: 'off', env: 'OFF_ENABLED', type: 'boolean', parser: 'exact-true', default: false },
      { key: 'on-flag', env: 'ON_ENABLED', type: 'boolean', parser: 'trimmed-on', default: false },
      {
        key: 'already',
        env: 'ALREADY_ENABLED',
        type: 'boolean',
        parser: 'trimmed-not-false',
        default: true,
      },
      {
        key: 'cadence',
        env: 'CADENCE',
        type: 'multivariate',
        parser: 'multivariate',
        default: 'off',
        onVariant: 'live',
      },
      {
        key: 'reader',
        env: 'READER',
        type: 'multivariate',
        parser: 'multivariate',
        default: 'enforce',
        onVariant: 'enforce',
      },
      {
        key: 'digest',
        env: 'DIGEST',
        type: 'boolean',
        parser: 'exact-true',
        default: false,
        allowlistMode: 'both',
        allowlistEnv: 'DIGEST_ALLOWLIST',
      },
      {
        key: 'narrow',
        env: 'NARROW',
        type: 'boolean',
        parser: 'exact-true',
        default: false,
        allowlistMode: 'narrow',
        allowlistEnv: 'NARROW_ALLOWLIST',
      },
    ];
    expect(forcedOnEnv(flags, [{ env: 'PAY_ENABLED' }])).toEqual({
      OFF_ENABLED: 'true',
      ON_ENABLED: 'on',
      CADENCE: 'live',
      DIGEST: 'true',
      DIGEST_ALLOWLIST: 'forced-on',
      NARROW: 'true',
      PAY_ENABLED: 'true',
    });
    expect(onValue(flags[1])).toBe('on');
    expect(isDefaultOff(flags[2])).toBe(false);
  });

  it('turns every default-off catalog flag on, including payment flags', () => {
    const env = forcedOnEnv(FLAGS, PAYMENT_ENV_ONLY);
    for (const spec of FLAGS) {
      if (!isDefaultOff(spec)) {
        expect(env[spec.env]).toBeUndefined();
        continue;
      }
      expect(envEnabled(spec, undefined, env)).toBe(true);
      if (spec.allowlistMode === 'both') {
        // A named family is on only when its id is on the list. The sentinel
        // opens the process-wide read; it does not open every fixture family.
        expect(envEnabled(spec, 'fam-1', env)).toBe(false);
        expect(envEnabled(spec, 'forced-on', env)).toBe(true);
      } else {
        expect(envEnabled(spec, 'fam-1', env)).toBe(true);
      }
    }
    for (const row of PAYMENT_ENV_ONLY) expect(env[row.env]).toBe('true');
    expect(env.F14_ENABLED).toBe('true');
    expect(env.AUTHORIZED_SIGNUP_ENABLED).toBe('on');
    expect(env.SOCIAL_WATCHLIST).toBe('on');
    expect(env.PROACTIVE_CADENCE).toBe('live');
    expect(env.REGISTRATION_DATE_CHECK).toBe('enforce');
    expect(env.CLAIM_READER_MODE).toBeUndefined();
    expect(env.COACH_BUBBLES_ENABLED).toBeUndefined();
    expect(env.VOICE_DISABLED).toBeUndefined();
    expect(env.MEMORY_DIGEST_APPLY).toBe('true');
    expect(env.MEMORY_DIGEST_FAMILY_ALLOWLIST).toBe('forced-on');
    expect(env.TRAVEL_BRIEF_ENABLED).toBe('true');
    expect(env.TRAVEL_BRIEF_FAMILY_ALLOWLIST).toBeUndefined();
    expect(env.BROWSER_USE_SIGNUP_PAYMENT_ENABLED).toBe('true');
  });
});

describe('all-flags-on CLI', () => {
  it('prints the forced env and applies it to a command', () => {
    const printed = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(printed.status).toBe(0);
    expect(printed.stdout).toBe(`${formatEnv(forcedOnEnv(FLAGS, PAYMENT_ENV_ONLY))}\n`);

    const child = spawnSync(
      process.execPath,
      [
        script,
        '--',
        process.execPath,
        '-e',
        'process.stdout.write(process.env.F14_ENABLED ?? "missing")',
      ],
      { encoding: 'utf8' },
    );
    expect(child.status).toBe(0);
    expect(child.stdout).toBe('true');
  });
});

describe('--launch-set', () => {
  it('holds promo, payment and pause flags off and forces every other flag as before', () => {
    const full = printedEnv([]);
    const launch = printedEnv(['--launch-set']);
    const expected = { ...full };
    for (const name of HELD_OFF_AT_LAUNCH) {
      expect(full[name]).toBe('true');
      delete expected[name];
    }
    for (const name of HELD_OFF_ONCE_DECLARED) delete expected[name];
    // From the catalog, so a payment row another PR adds does not fail this test.
    for (const { env } of PAYMENT_ENV_ONLY) {
      if (env !== 'BROWSER_USE_SIGNUP_PAYMENT_ENABLED') delete expected[env];
    }
    expect(launch).toEqual(expected);
    expect(launch.BROWSER_USE_SIGNUP_PAYMENT_ENABLED).toBe('true');
    expect(launch.LOOP_SEND_ENABLED).toBe('true');
  });

  it('holds off the pause switch, the weekly cap and a payment flag added to the catalog later', () => {
    const boolean = { type: 'boolean', parser: 'exact-true', default: false };
    const { env, unset } = launchSetEnv(
      [
        { ...boolean, key: 'proactive-sends-paused', env: 'PROACTIVE_SENDS_PAUSED' },
        { ...boolean, key: 'proactive-weekly-cap', env: 'PROACTIVE_WEEKLY_CAP_ENABLED' },
        { ...boolean, key: 'loop-send', env: 'LOOP_SEND_ENABLED' },
      ],
      [{ env: 'BROWSER_USE_SIGNUP_PAYMENT_ENABLED' }, { env: 'NEW_PAYMENT_ENABLED' }],
    );
    expect(env).toEqual({ LOOP_SEND_ENABLED: 'true', BROWSER_USE_SIGNUP_PAYMENT_ENABLED: 'true' });
    expect(unset).toEqual([
      'PROACTIVE_SENDS_PAUSED',
      'PROACTIVE_WEEKLY_CAP_ENABLED',
      'PROD_PROBE_DOOR_ENABLED',
      'NEW_PAYMENT_ENABLED',
    ]);
  });

  it('counts --launch-set only before the -- separator', () => {
    const probe = 'process.stdout.write(process.env.HOLIDAY_PROMO_ENABLED ?? "unset")';
    const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

    const afterSeparator = run(['--', process.execPath, '-e', probe, '--', '--launch-set']);
    expect(afterSeparator.status).toBe(0);
    expect(afterSeparator.stdout).toBe('true');

    const beforeSeparator = run(['--launch-set', '--', process.execPath, '-e', probe]);
    expect(beforeSeparator.status).toBe(0);
    expect(beforeSeparator.stdout).toBe('unset');
  });

  it('removes a held-off flag the caller exported and keeps the rest of the env', () => {
    const read =
      'process.stdout.write(JSON.stringify([process.env.HOLIDAY_PROMO_ENABLED ?? "unset", process.env.PROACTIVE_SENDS_PAUSED ?? "unset", process.env.INHERITED_PROBE, process.env.LOOP_SEND_ENABLED]))';
    const env = {
      ...process.env,
      HOLIDAY_PROMO_ENABLED: 'true',
      PROACTIVE_SENDS_PAUSED: 'true',
      INHERITED_PROBE: 'kept',
    };

    const launch = spawnSync(
      process.execPath,
      [script, '--launch-set', '--', process.execPath, '-e', read],
      { encoding: 'utf8', env },
    );
    expect(launch.status).toBe(0);
    expect(JSON.parse(launch.stdout)).toEqual(['unset', 'unset', 'kept', 'true']);

    const full = spawnSync(process.execPath, [script, '--', process.execPath, '-e', read], {
      encoding: 'utf8',
      env,
    });
    expect(full.status).toBe(0);
    expect(JSON.parse(full.stdout)).toEqual(['true', 'true', 'kept', 'true']);
  });
});

describe('flags-on CI job', () => {
  const workflow = (file) =>
    readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8');

  it('runs the launch set past a failed package, advisory, in its own workflow', () => {
    const flagsOn = workflow('flags-on.yml');
    expect(flagsOn.match(/^name: (.+)$/m)[1]).toBe('Flags-on tests');
    expect(flagsOn).toContain(
      "\non:\n  push:\n    branches: [main, production]\n  schedule:\n    - cron: '17 8 * * *'\n  pull_request:\n    branches: [main, production]\n    types: [opened, reopened, synchronize, labeled]\n",
    );
    expect(flagsOn).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(flagsOn).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}\n");
    expect(Number(flagsOn.match(/timeout-minutes: (\d+)/)[1])).toBeGreaterThan(
      SLOWEST_MEASURED_RUN_MINUTES,
    );
    expect(flagsOn).toContain('\npermissions:\n  contents: read\n');
    expect(flagsOn).toContain('name: Unit tests (default-off flags on)');
    expect(flagsOn).toContain('continue-on-error: true');
    expect(flagsOn).toContain(
      [
        '          ONLY: ${{ inputs.only }}',
        '        run: |',
        '          set_to_run="--launch-set"',
        '          if [ -n "$ONLY" ]; then set_to_run="--only=$ONLY"; fi',
        '          node scripts/ci/all-flags-on.mjs "$set_to_run" -- pnpm exec turbo run test --env-mode=loose --force --continue',
      ].join('\n'),
    );

    const ci = workflow('ci.yml');
    expect(ci).not.toContain('all-flags-on.mjs');
    const required = ci.slice(ci.indexOf('\n  required:\n'));
    const needs = required.match(/needs: \[(.+)\]/)[1].split(', ');
    expect(needs).toContain('verify');
    expect(needs).not.toContain('flags-on');
  });
});
