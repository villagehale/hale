import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/ops/linq-group-flags', () => {
  it('stays closed without the cron secret', async () => {
    vi.stubEnv('CRON_SECRET', '');
    const response = await GET(new Request('http://localhost/api/ops/linq-group-flags'));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'cron_not_configured' });
  });

  it('rejects a wrong bearer and returns only the two booleans when it matches', async () => {
    vi.stubEnv('CRON_SECRET', 'ops-test-secret');
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
    vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'true');
    vi.stubEnv('LINQ_API_TOKEN', 'secret-value');

    const denied = await GET(
      new Request('http://localhost/api/ops/linq-group-flags', {
        headers: { authorization: 'Bearer wrong' },
      }),
    );
    expect(denied.status).toBe(401);

    const response = await GET(
      new Request('http://localhost/api/ops/linq-group-flags', {
        headers: { authorization: 'Bearer ops-test-secret' },
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      LINQ_MULTI_FAMILY_GROUPS_ENABLED: true,
      LINQ_GROUP_TURN_AI_ENABLED: true,
    });
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(JSON.stringify(body)).not.toContain('ops-test-secret');
  });
});
