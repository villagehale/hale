import { afterEach, describe, expect, it, vi } from 'vitest';
import { readPlanV2, resetPlanV2ForTests, setPlanV2EdgeReaderForTests } from './plan-v2-read.js';
import { PLAN_V2_FETCH_CACHE, PLAN_V2_PRICE_ENV_NAMES } from './plan-v2.js';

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

  it('arms from a store that says true while every price id is blank', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => jsonResponse('true'));
    vi.stubGlobal('fetch', fetchImpl);
    const env = { GLOBAL_CONFIG: CONNECTION, STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: 'price_secret' };
    const first = await readPlanV2(env);
    const second = await readPlanV2(env);
    expect(first).toEqual({ enabled: true, source: 'edge', edge: 'read' });
    expect(second).toEqual(first);
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.stringify(first)).not.toContain('price_secret');
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('arms from exact true with no price ids and no store', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const read = await readPlanV2({
      PLAN_V2_ENABLED: 'true',
      FAMILY_PLUS_ENABLED: 'true',
    });
    expect(read).toEqual({ enabled: true, source: 'env', edge: 'absent' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stays on when a price id is blank', async () => {
    const read = await readPlanV2({
      PLAN_V2_ENABLED: 'true',
      STRIPE_PRICE_V2_FAMILY_MONTHLY_CAD: '   ',
    });
    expect(read).toEqual({ enabled: true, source: 'env', edge: 'absent' });
    expect(JSON.stringify(read)).not.toContain('price');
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
