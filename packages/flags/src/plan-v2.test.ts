import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { getFlag } from './catalog.js';
import { isEnabled, setFlagEvaluatorForTests } from './evaluate.js';
import {
  PLAN_V2_EDGE_KEY,
  PLAN_V2_PRICE_ENV_NAMES,
  PLAN_V2_SURFACES,
  type PlanV2EdgeState,
  type PlanV2Surface,
  classifyPlanV2Edge,
  closePlanV2UnlessReady,
  isPlanV2Marker,
  planV2ConnectionString,
  planV2Missing,
  planV2Readiness,
  planV2Surface,
  resolvePlanV2,
} from './plan-v2.js';
import { syncFlags } from './sync.js';

const SMS_TODAY = readFileSync(
  new URL('../../../packages/agent/skills/signup-plan-reply.md', import.meta.url),
  'utf8',
);

function todayFor(surface: PlanV2Surface): unknown {
  if (surface === 'sms-plan') return SMS_TODAY;
  return { surface, prod: 'today' as const };
}

describe('plan-v2 catalog', () => {
  it('is env-only, default off, exact true, and the store key', () => {
    const spec = getFlag('plan-v2');
    expect(spec).toMatchObject({
      key: 'plan-v2',
      env: 'PLAN_V2_ENABLED',
      posthogKey: 'plan-v2',
      parser: 'exact-true',
      default: false,
      envOnly: true,
    });
    expect(PLAN_V2_EDGE_KEY).toBe(spec.key);
  });

  it('isEnabled ignores PostHog in both directions', () => {
    const asked = vi.fn(() => true);
    setFlagEvaluatorForTests(asked);
    try {
      const path = { POSTHOG_FLAGS_ENABLED: 'true', POSTHOG_ID_SALT: 'salt' };
      expect(isEnabled('plan-v2', 'fam', path)).toBe(false);
      expect(isEnabled('plan-v2', 'fam', { ...path, PLAN_V2_ENABLED: 'true' })).toBe(true);
      setFlagEvaluatorForTests(() => false);
      expect(isEnabled('plan-v2', 'fam', { ...path, PLAN_V2_ENABLED: 'true' })).toBe(true);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      setFlagEvaluatorForTests(null);
    }
  });

  it('sync does not create it, even when the env is exactly true', async () => {
    const fetchImpl = vi.fn();
    const result = await syncFlags({
      dry: true,
      env: {
        POSTHOG_PERSONAL_API_KEY: 'phx',
        POSTHOG_PROJECT_ID: '1',
        PLAN_V2_ENABLED: 'true',
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.flags.some((row) => row.key === 'plan-v2' || row.env === 'PLAN_V2_ENABLED')).toBe(
      false,
    );
  });
});

describe('plan-v2 decision', () => {
  const absent: PlanV2EdgeState = { status: 'absent' };

  it('stays off when nothing is set', () => {
    expect(resolvePlanV2({}, absent)).toEqual({
      enabled: false,
      source: 'default',
      edge: 'absent',
    });
  });

  it('arms from the env only for the exact bytes true, and only with no store', () => {
    expect(resolvePlanV2({ PLAN_V2_ENABLED: 'true' }, absent).enabled).toBe(true);
    expect(resolvePlanV2({ PLAN_V2_ENABLED: 'true' }, absent).source).toBe('env');
    for (const raw of ['true\n', 'TRUE', 'True', ' true', '1', 'on', 'yes']) {
      expect(resolvePlanV2({ PLAN_V2_ENABLED: raw }, absent).enabled, JSON.stringify(raw)).toBe(
        false,
      );
    }
  });

  it('a boolean from the store beats the env fallback', () => {
    expect(resolvePlanV2({}, { status: 'read', value: true })).toEqual({
      enabled: true,
      source: 'edge',
      edge: 'read',
    });
    expect(resolvePlanV2({ PLAN_V2_ENABLED: 'true' }, { status: 'read', value: false })).toEqual({
      enabled: false,
      source: 'edge',
      edge: 'read',
    });
  });

  it('a trimmed false of any case kills the store', () => {
    for (const raw of ['false', 'FALSE', 'False', 'false\n', ' false ']) {
      expect(
        resolvePlanV2({ PLAN_V2_ENABLED: raw }, { status: 'read', value: true }),
        JSON.stringify(raw),
      ).toEqual({ enabled: false, source: 'env-kill', edge: 'read' });
    }
  });

  it('fails closed when the store is connected but the item is missing, mistyped, or down', () => {
    const env = { PLAN_V2_ENABLED: 'true' };
    expect(resolvePlanV2(env, { status: 'missing-key' }).enabled).toBe(false);
    expect(resolvePlanV2(env, { status: 'not-boolean', valueType: 'string' }).enabled).toBe(false);
    expect(resolvePlanV2(env, { status: 'unreadable' })).toEqual({
      enabled: false,
      source: 'default',
      edge: 'unreadable',
    });
  });

  it('does not read family_plus, entitlements, promo, or signup flags', () => {
    const env = {
      FAMILY_PLUS_ENABLED: 'true',
      MAX_ENTITLEMENTS_ENABLED: 'true',
      HOLIDAY_PROMO_ENABLED: 'true',
      BROWSER_USE_SIGNUP_ENABLED: 'true',
      BROWSER_USE_SIGNUP_PAYMENT_ENABLED: 'true',
    };
    expect(resolvePlanV2(env, absent).enabled).toBe(false);
  });

  it('classifies only a JSON boolean as the item', () => {
    expect(classifyPlanV2Edge(true)).toEqual({ status: 'read', value: true });
    expect(classifyPlanV2Edge(false)).toEqual({ status: 'read', value: false });
    expect(classifyPlanV2Edge(undefined).status).toBe('missing-key');
    expect(classifyPlanV2Edge(null).status).toBe('missing-key');
    expect(classifyPlanV2Edge('true')).toEqual({ status: 'not-boolean', valueType: 'string' });
    expect(classifyPlanV2Edge(1)).toEqual({ status: 'not-boolean', valueType: 'number' });
  });

  it('prefers GLOBAL_CONFIG and treats a blank connection as no store', () => {
    expect(
      planV2ConnectionString({
        GLOBAL_CONFIG: ' https://global.example/a ',
        EDGE_CONFIG: 'https://edge.example/b',
      }),
    ).toBe('https://global.example/a');
    expect(planV2ConnectionString({ EDGE_CONFIG: 'https://edge.example/b' })).toBe(
      'https://edge.example/b',
    );
    expect(planV2ConnectionString({ GLOBAL_CONFIG: '  ', EDGE_CONFIG: '' })).toBeUndefined();
  });
});

describe('text-start door', () => {
  it('is env-only, default off, and exact true', () => {
    expect(getFlag('text-start-door')).toMatchObject({
      key: 'text-start-door',
      env: 'TEXT_START_DOOR_ENABLED',
      parser: 'exact-true',
      default: false,
      envOnly: true,
    });
  });

  it('sync does not create it', async () => {
    const fetchImpl = vi.fn();
    const result = await syncFlags({
      dry: true,
      env: {
        POSTHOG_PERSONAL_API_KEY: 'phx',
        POSTHOG_PROJECT_ID: '1',
        TEXT_START_DOOR_ENABLED: 'true',
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(
      result.flags.some(
        (row) => row.key === 'text-start-door' || row.env === 'TEXT_START_DOOR_ENABLED',
      ),
    ).toBe(false);
  });
});

const REQUIRED_PRICE_ENV_NAMES = [
  'STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD',
  'STRIPE_PRICE_V2_FAMILY_MONTHLY_USD',
  'STRIPE_PRICE_V2_FAMILY_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FAMILY_ANNUAL_USD',
  'STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_USD',
] as const;

const FAMILY_PLUS_PRICE_ENV_NAMES = [
  'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_USD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_CAD',
  'STRIPE_PRICE_V2_FAMILY_PLUS_ANNUAL_USD',
] as const;

function priceEnv(value = 'price_test'): Record<string, string> {
  return Object.fromEntries(PLAN_V2_PRICE_ENV_NAMES.map((name) => [name, value]));
}

function sixPrices(value = 'price_test'): Record<string, string> {
  return Object.fromEntries(REQUIRED_PRICE_ENV_NAMES.map((name) => [name, value]));
}

describe('plan-v2 readiness', () => {
  it('is not ready while a required price id is blank', () => {
    expect(planV2Readiness({}).ready).toBe(false);
    expect(planV2Readiness({}).globalConfig).toBe(false);
    expect(planV2Missing({})).toEqual([...REQUIRED_PRICE_ENV_NAMES]);
    const almost = {
      GLOBAL_CONFIG: ' https://global-config.vercel.com/ecfg_x?token=t ',
      ...priceEnv(),
      STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: '  ',
    };
    expect(planV2Readiness(almost).ready).toBe(false);
    expect(planV2Readiness(almost).globalConfig).toBe(true);
    expect(planV2Readiness(almost).prices.STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD).toBe(false);
    expect(planV2Readiness({ EDGE_CONFIG: 'edge', ...priceEnv() }).ready).toBe(true);
    expect(planV2Readiness({ EDGE_CONFIG: 'edge', ...priceEnv() }).globalConfig).toBe(true);
  });

  it('is ready on the six prices while Family+ is off, with no store', () => {
    const env = sixPrices();
    const ready = planV2Readiness(env);
    expect(ready.ready).toBe(true);
    expect(ready.globalConfig).toBe(false);
    expect(ready.prices.STRIPE_PRICE_V2_FAMILY_PLUS_MONTHLY_CAD).toBe(false);
    expect(planV2Missing(env)).toEqual([]);
    const on = closePlanV2UnlessReady(
      resolvePlanV2({ PLAN_V2_ENABLED: 'true' }, { status: 'absent' }),
      { PLAN_V2_ENABLED: 'true', ...env },
    );
    expect(on).toEqual({ enabled: true, source: 'env', edge: 'absent' });
    expect(planV2Readiness({ ...env, FAMILY_PLUS_ENABLED: 'true\n' }).ready).toBe(true);
    expect(planV2Readiness({ ...env, FAMILY_PLUS_ENABLED: 'TRUE' }).ready).toBe(true);
  });

  it('is not ready when Family+ is on and its price ids are missing', () => {
    const env = { ...sixPrices(), FAMILY_PLUS_ENABLED: 'true' };
    expect(planV2Readiness(env).ready).toBe(false);
    expect(planV2Missing(env)).toEqual([...FAMILY_PLUS_PRICE_ENV_NAMES]);
    const refused = closePlanV2UnlessReady({ enabled: true, source: 'env', edge: 'absent' }, env);
    expect(refused.enabled).toBe(false);
    expect(refused.source).toBe('refused');
    expect(refused.missing).toEqual([...FAMILY_PLUS_PRICE_ENV_NAMES]);
  });

  it('treats a blank price id as missing', () => {
    const env = { ...sixPrices(), STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD: ' \n ' };
    expect(planV2Readiness(env).ready).toBe(false);
    expect(planV2Readiness(env).prices.STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD).toBe(false);
    expect(planV2Missing(env)).toEqual(['STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD']);
    const refused = closePlanV2UnlessReady({ enabled: true, source: 'edge', edge: 'read' }, env);
    expect(refused.missing).toEqual(['STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_CAD']);
    expect(JSON.stringify(refused)).not.toContain('price_');
  });

  it('refuses an on decision while anything is missing and leaves an off decision alone', () => {
    const on = resolvePlanV2({ PLAN_V2_ENABLED: 'true' }, { status: 'absent' });
    const refused = closePlanV2UnlessReady(on, {});
    expect(refused.enabled).toBe(false);
    expect(refused.source).toBe('refused');
    expect(refused.edge).toBe('absent');
    expect(refused.missing?.[0]).toBe('STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD');
    const kill = resolvePlanV2({ PLAN_V2_ENABLED: 'false' }, { status: 'read', value: true });
    expect(closePlanV2UnlessReady(kill, {})).toEqual(kill);
    const ready = closePlanV2UnlessReady(resolvePlanV2({}, { status: 'read', value: true }), {
      GLOBAL_CONFIG: 'https://global-config.vercel.com/ecfg_x?token=t',
      ...priceEnv(),
    });
    expect(ready).toEqual({ enabled: true, source: 'edge', edge: 'read' });
  });

  it('names a missing price and does not return the connection string or a price id', () => {
    const refused = closePlanV2UnlessReady(
      { enabled: true, source: 'edge', edge: 'read' },
      {
        FAMILY_PLUS_ENABLED: 'true',
        BROWSER_USE_SIGNUP_ENABLED: 'true',
        GLOBAL_CONFIG: 'https://global-config.vercel.com/ecfg_x?token=secret',
        ...priceEnv('price_secret'),
        STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_USD: undefined,
      },
    );
    expect(refused.missing).toEqual(['STRIPE_PRICE_V2_FOUNDING_FAMILY_ANNUAL_USD']);
    const text = JSON.stringify(refused);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('price_secret');
    expect(
      JSON.stringify(planV2Readiness({ GLOBAL_CONFIG: 'https://x?token=secret' })),
    ).not.toContain('secret');
  });
});

describe('plan-v2 surfaces', () => {
  it.each(PLAN_V2_SURFACES)(
    '%s is today while the switch is off and a v2 marker while it is on',
    (surface) => {
      const today = todayFor(surface);
      expect(planV2Surface(surface, today, false)).toBe(today);
      const on = planV2Surface(surface, today, true);
      expect(on).toEqual({ plan: 'v2', surface });
      expect(isPlanV2Marker(on)).toBe(true);
      expect(on).not.toBe(today);
    },
  );

  it('rejects a marker for an unknown surface', () => {
    expect(isPlanV2Marker({ plan: 'v2', surface: 'sms-plan' })).toBe(true);
    expect(isPlanV2Marker({ plan: 'v2', surface: 'not-a-surface' })).toBe(false);
    expect(isPlanV2Marker({ plan: 'today', surface: 'pricing' })).toBe(false);
    expect(isPlanV2Marker('v2')).toBe(false);
    expect(isPlanV2Marker(null)).toBe(false);
  });
});
