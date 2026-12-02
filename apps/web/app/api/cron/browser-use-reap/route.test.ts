import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.fn();
vi.mock('~/lib/db', () => ({ db: () => dbMock() }));
vi.mock('~/lib/cron/heartbeat', () => ({ stampCronHeartbeat: vi.fn() }));

import { GET } from './route';

const req = (auth?: string) =>
  new Request('https://hale.test/api/cron/browser-use-reap', {
    headers: auth ? { authorization: auth } : {},
  });

describe('/api/cron/browser-use-reap', () => {
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'cron-fixture');
    vi.stubEnv('BROWSER_USE_API_KEY', '');
    vi.stubGlobal('fetch', vi.fn());
    dbMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('401s without the cron secret and does nothing', async () => {
    const res = await GET(req());
    expect(res.status).toBe(401);
    expect(dbMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('with no key names not_configured and does not call Browser Use', async () => {
    for (const value of ['', '  ']) {
      vi.stubEnv('BROWSER_USE_API_KEY', value);
      const res = await GET(req('Bearer cron-fixture'));
      expect(await res.json()).toEqual({ ok: true, skipped: 'not_configured', stopped: 0 });
    }
    // cronRoute's dead-man stamp, once per call; the handler itself never opens one.
    expect(dbMock).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });
});
