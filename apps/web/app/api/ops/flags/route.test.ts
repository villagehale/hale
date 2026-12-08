import { OPS_FLAG_ENVS } from '@hale/flags';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubFlags(value: string): void {
  for (const name of OPS_FLAG_ENVS) vi.stubEnv(name, value);
}

function authed(): Request {
  return new Request('http://localhost/api/ops/flags', {
    headers: { authorization: 'Bearer ops-test-secret' },
  });
}

describe('GET /api/ops/flags', () => {
  it('stays closed without the cron secret', async () => {
    vi.stubEnv('CRON_SECRET', '');
    const response = await GET(new Request('http://localhost/api/ops/flags'));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'cron_not_configured' });
  });

  it('rejects a wrong bearer and returns only booleans when it matches', async () => {
    vi.stubEnv('CRON_SECRET', 'ops-test-secret');
    vi.stubEnv('LINQ_API_TOKEN', 'secret-value');
    stubFlags('true');

    const denied = await GET(
      new Request('http://localhost/api/ops/flags', {
        headers: { authorization: 'Bearer wrong' },
      }),
    );
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: 'unauthorized' });

    const response = await GET(authed());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(Object.keys(body)).toEqual([...OPS_FLAG_ENVS]);
    for (const value of Object.values(body)) expect(value).toBe(true);
    const text = JSON.stringify(body);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('ops-test-secret');
    expect(text).toMatch(
      /^\{(?:"[A-Z0-9_]+":(?:true|false))(?:,(?:"[A-Z0-9_]+":(?:true|false)))*\}$/,
    );
  });

  it('reads true\\n and TRUE as off', async () => {
    vi.stubEnv('CRON_SECRET', 'ops-test-secret');
    for (const raw of ['true\n', 'TRUE']) {
      stubFlags(raw);
      const response = await GET(authed());
      expect(response.status).toBe(200);
      const body: Record<string, unknown> = await response.json();
      for (const name of OPS_FLAG_ENVS) {
        expect(body[name], `${name} ${JSON.stringify(raw)}`).toBe(false);
      }
      expect(JSON.stringify(body)).not.toContain(raw);
    }
  });
});
