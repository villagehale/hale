import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readPlanV2,
  reportPlanV2ReadinessAtBoot,
  resetPlanV2ForTests,
  setPlanV2EdgeReaderForTests,
} from './plan-v2-read.js';
import { PLAN_V2_FETCH_CACHE, PLAN_V2_PRICE_ENV_NAMES, planV2Missing } from './plan-v2.js';

function priceEnv(): Record<string, string> {
  return Object.fromEntries(PLAN_V2_PRICE_ENV_NAMES.map((name) => [name, 'price_test']));
}

const TOKEN = 'test-token';
const CONNECTION = `https://global-config.vercel.com/ecfg_test?token=${TOKEN}`;

function jsonResponse(body: string, status = 200, headers?: HeadersInit): Response {
  return new Response(body, { status, headers });
}

afterEach(() => {
  resetPlanV2ForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('readPlanV2', () => {
  it('does not call the store when no connection string is set', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({});
    expect(read).toEqual({ enabled: false, source: 'default', edge: 'absent' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads the plan-v2 item and does not put the token on the URL', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('true'));
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({ GLOBAL_CONFIG: ` ${CONNECTION} `, ...priceEnv() });
    expect(read).toEqual({ enabled: true, source: 'edge', edge: 'read' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://global-config.vercel.com/ecfg_test/item/plan-v2?version=1');
    expect(url).not.toContain('token');
    expect(init.cache).toBe(PLAN_V2_FETCH_CACHE);
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('accepts the edge-config scheme and a false item', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('false'));
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({
      EDGE_CONFIG: `edge-config:id=ecfg_preview&token=${TOKEN}`,
    });
    expect(read).toEqual({ enabled: false, source: 'edge', edge: 'read' });
    const [url] = fetchImpl.mock.calls[0] as [string];
    expect(url).toBe('https://edge-config.vercel.com/ecfg_preview/item/plan-v2?version=1');
  });

  it('uses an injected reader and does not open the store', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    setPlanV2EdgeReaderForTests(async () => false);
    const read = await readPlanV2({ GLOBAL_CONFIG: CONNECTION, PLAN_V2_ENABLED: 'true' });
    expect(read).toEqual({ enabled: false, source: 'edge', edge: 'read' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('lets a trimmed false kill a store that says true', async () => {
    setPlanV2EdgeReaderForTests(async () => true);
    const read = await readPlanV2({ PLAN_V2_ENABLED: 'false\n' });
    expect(read).toEqual({ enabled: false, source: 'env-kill', edge: 'read' });
  });

  it('treats a missing item as off, including when the env fallback is true', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse('', 404, { 'x-edge-config-digest': 'abc' }));
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({ GLOBAL_CONFIG: CONNECTION, PLAN_V2_ENABLED: 'true' });
    expect(read).toEqual({ enabled: false, source: 'default', edge: 'missing-key' });
  });

  it('does not fetch an id that is not an edge-config id', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({
      GLOBAL_CONFIG: `https://global-config.vercel.com/not-an-id?token=${TOKEN}`,
    });
    expect(read).toEqual({ enabled: false, source: 'default', edge: 'unreadable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not send the token to any other host', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({
      GLOBAL_CONFIG: `https://evil.example/ecfg_test?token=${TOKEN}`,
    });
    expect(read.edge).toBe('unreadable');
    expect(read.enabled).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('logs a miss once, without the token or the raw item', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => {
      throw new Error(`down ${CONNECTION} value=do-not-log-this`);
    });
    vi.stubGlobal('fetch', fetchImpl);
    const env = { GLOBAL_CONFIG: CONNECTION, PLAN_V2_ENABLED: 'true\n' };
    const first = await readPlanV2(env);
    const second = await readPlanV2(env);
    expect(first).toEqual({ enabled: false, source: 'default', edge: 'unreadable' });
    expect(second.edge).toBe('unreadable');
    const lines = warn.mock.calls.map((call) => call.map(String).join(' '));
    expect(lines).toEqual(['plan-v2 edge unreadable', 'plan-v2 env inexact']);
    const text = lines.join('\n');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('token=');
    expect(text).not.toContain('do-not-log-this');
    expect(text).not.toContain('true');
  });

  it('refuses a store that says true while a price id is blank', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => jsonResponse('true'));
    vi.stubGlobal('fetch', fetchImpl);
    const env = { GLOBAL_CONFIG: CONNECTION, STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_secret' };
    const first = await readPlanV2(env);
    const second = await readPlanV2(env);
    expect(first.enabled).toBe(false);
    expect(first.source).toBe('refused');
    expect(first.edge).toBe('read');
    expect(first.missing).toEqual(
      PLAN_V2_PRICE_ENV_NAMES.filter(
        (name) => name !== 'STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD' && !name.includes('FAMILY_PLUS'),
      ),
    );
    expect(second.source).toBe('refused');
    const lines = warn.mock.calls.map((call) => call.map(String).join(' '));
    expect(lines).toEqual([`plan-v2 refused ${first.missing?.join(' ')}`]);
    const text = lines.join('\n');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('token=');
    expect(text).not.toContain('price_secret');
    expect(text).not.toContain('STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('arms from exact true on the six prices when there is no store and Family+ is off', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const six = Object.fromEntries(
      PLAN_V2_PRICE_ENV_NAMES.filter((name) => !name.includes('FAMILY_PLUS')).map((name) => [
        name,
        'price_test',
      ]),
    );
    const read = await readPlanV2({ PLAN_V2_ENABLED: 'true', ...six });
    expect(read).toEqual({ enabled: true, source: 'env', edge: 'absent' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses exact true when Family+ is on and its price ids are missing', async () => {
    const six = Object.fromEntries(
      PLAN_V2_PRICE_ENV_NAMES.filter((name) => !name.includes('FAMILY_PLUS')).map((name) => [
        name,
        'price_test',
      ]),
    );
    const read = await readPlanV2({
      PLAN_V2_ENABLED: 'true',
      FAMILY_PLUS_ENABLED: 'true',
      ...six,
    });
    expect(read.enabled).toBe(false);
    expect(read.source).toBe('refused');
    expect(read.missing).toEqual(
      PLAN_V2_PRICE_ENV_NAMES.filter((name) => name.includes('FAMILY_PLUS')),
    );
  });

  it('refuses exact true when a required price id is blank', async () => {
    const six = Object.fromEntries(
      PLAN_V2_PRICE_ENV_NAMES.filter((name) => !name.includes('FAMILY_PLUS')).map((name) => [
        name,
        'price_test',
      ]),
    );
    const read = await readPlanV2({
      PLAN_V2_ENABLED: 'true',
      ...six,
      STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: '   ',
    });
    expect(read.enabled).toBe(false);
    expect(read.source).toBe('refused');
    expect(read.missing).toEqual(['STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD']);
    expect(JSON.stringify(read)).not.toContain('price_test');
  });

  it('reports the same refusal once at boot and stays quiet when ready', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing = reportPlanV2ReadinessAtBoot({});
    reportPlanV2ReadinessAtBoot({});
    expect(missing.ready).toBe(false);
    expect(missing.globalConfig).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toBe(`plan-v2 refused ${planV2Missing({}).join(' ')}`);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('token=');
    resetPlanV2ForTests();
    warn.mockClear();
    const ready = reportPlanV2ReadinessAtBoot({
      GLOBAL_CONFIG: CONNECTION,
      ...priceEnv(),
    });
    expect(ready.ready).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.stringify(ready)).not.toContain(TOKEN);
    expect(JSON.stringify(ready)).not.toContain('price_test');
  });

  it('logs the type of a non-boolean item and not the value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => jsonResponse('"do-not-log-this"'));
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({ GLOBAL_CONFIG: CONNECTION });
    expect(read).toEqual({ enabled: false, source: 'default', edge: 'not-boolean' });
    expect(warn.mock.calls.map((call) => call.join(' '))).toEqual([
      'plan-v2 edge not-boolean string',
    ]);
    expect(warn.mock.calls.join('\n')).not.toContain('do-not-log-this');
  });
});
