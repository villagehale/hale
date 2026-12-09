import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLAG_BY_ENV, paymentEnvEnabled } from './catalog.js';
import { isEnabled } from './evaluate.js';
import { OPS_FLAG_ENVS, type OpsFlagName, readOpsFlags } from './ops.js';

const REQUIRED: readonly OpsFlagName[] = [
  'GOOGLE_DECLINE_KEPT_ENABLED',
  'THREAD_ONBOARDING_V2_ENABLED',
  'EMAIL_HANDLE_INTAKE_ENABLED',
  'LOOP_LIVENESS_ALERT_ENABLED',
  'GOOGLE_CONNECT_CAP_ENABLED',
  'CONNECT_LINK_FAMILY_ENABLED',
  'CONNECT_LINK_CODE_ENABLED',
  'QUEUED_LINE_CONTENT_CLASS_ENABLED',
  'ONE_LINQ_KEY_PER_MESSAGE_ENABLED',
  'PARENT_SEND_RECEIPT_ENABLED',
  'SITE_AGENT_SEARCH_ENABLED',
  'PLAN_V2_ENABLED',
  'PRICING_V2_ENABLED',
  'FAMILY_PLUS_ENABLED',
];

/** Values that look on and are not the exact bytes `true`. */
const INEXACT = ['true\n', 'TRUE', 'True', ' true', 'true ', '1', 'on', 'false', '', 'yes'];

function filled(value: string | undefined): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const name of OPS_FLAG_ENVS) env[name] = value;
  return env;
}

function expectBooleansOnly(body: Record<string, boolean>): void {
  expect(Object.keys(body)).toEqual([...OPS_FLAG_ENVS]);
  const text = JSON.stringify(body);
  expect(text).toMatch(
    /^\{(?:"[A-Z0-9_]+":(?:true|false))(?:,(?:"[A-Z0-9_]+":(?:true|false)))*\}$/,
  );
  JSON.parse(text, (key, value: unknown) => {
    if (key !== '') expect(typeof value).toBe('boolean');
    return value;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('readOpsFlags', () => {
  it('lists the sensitive env flags in one registry', () => {
    expect([...OPS_FLAG_ENVS]).toEqual([...REQUIRED]);
    expect(OPS_FLAG_ENVS).not.toContain('MODEL_HEDGE_ENABLED');
    expect(FLAG_BY_ENV.FAMILY_PLUS_ENABLED).toBeUndefined();
  });

  it('is true only for the exact bytes true, via the catalog readers', () => {
    const env = filled('true');
    const body = readOpsFlags(env);
    expectBooleansOnly(body);
    for (const name of OPS_FLAG_ENVS) {
      const spec = FLAG_BY_ENV[name];
      expect(body[name], name).toBe(true);
      if (spec) {
        expect(body[name], name).toBe(isEnabled(spec.key, undefined, env));
      } else {
        expect(name).toBe('FAMILY_PLUS_ENABLED');
        expect(body[name]).toBe(paymentEnvEnabled('FAMILY_PLUS_ENABLED', undefined, env));
      }
    }
  });

  it.each(INEXACT)('reads %j as off for every listed flag', (raw) => {
    const body = readOpsFlags(filled(raw));
    expectBooleansOnly(body);
    for (const name of OPS_FLAG_ENVS) expect(body[name], name).toBe(false);
  });

  it('leaves an unset flag off and does not fold a companion into the boolean', () => {
    const body = readOpsFlags({
      THREAD_ONBOARDING_V2_ENABLED: 'true',
      CONNECT_LINK_FAMILY_ENABLED: 'true',
      ONE_LINQ_KEY_PER_MESSAGE_ENABLED: 'true',
    });
    expect(body.THREAD_ONBOARDING_V2_ENABLED).toBe(true);
    expect(body.CONNECT_LINK_FAMILY_ENABLED).toBe(true);
    expect(body.ONE_LINQ_KEY_PER_MESSAGE_ENABLED).toBe(true);
    expect(body.CONNECT_LINK_CODE_ENABLED).toBe(false);
    expect(body.PARENT_SEND_RECEIPT_ENABLED).toBe(false);
    expect(body.GOOGLE_DECLINE_KEPT_ENABLED).toBe(false);
  });

  it('reads PLAN_V2_ENABLED from the env and does not call the store', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('store'));
    const env = {
      PLAN_V2_ENABLED: 'true',
      PRICING_V2_ENABLED: 'true',
      GLOBAL_CONFIG: 'https://global-config.vercel.com/ecfg_test?token=test-token',
      STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_secret',
    };
    const body = readOpsFlags(env);
    expect(body.PLAN_V2_ENABLED).toBe(isEnabled('plan-v2', undefined, env));
    expect(body.PLAN_V2_ENABLED).toBe(true);
    expect(body.PRICING_V2_ENABLED).toBe(isEnabled('pricing-v2', undefined, env));
    expect(body.PRICING_V2_ENABLED).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    const text = JSON.stringify(body);
    expect(text).not.toContain('test-token');
    expect(text).not.toContain('price_secret');
    expect(text).not.toContain('ecfg_');
  });

  it('reads the bag it is given, not process.env', () => {
    vi.stubEnv('PLAN_V2_ENABLED', 'true');
    vi.stubEnv('PRICING_V2_ENABLED', 'true');
    vi.stubEnv('FAMILY_PLUS_ENABLED', 'TRUE');
    expect(readOpsFlags({}).PLAN_V2_ENABLED).toBe(false);
    expect(readOpsFlags({}).PRICING_V2_ENABLED).toBe(false);
    expect(readOpsFlags({}).FAMILY_PLUS_ENABLED).toBe(false);
    expect(readOpsFlags().PLAN_V2_ENABLED).toBe(true);
    expect(readOpsFlags().PRICING_V2_ENABLED).toBe(true);
    expect(readOpsFlags().FAMILY_PLUS_ENABLED).toBe(false);
  });
});
