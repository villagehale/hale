import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.fn();
const reconcileMock = vi.fn();
vi.mock('~/lib/db', () => ({ db: () => dbMock() }));
vi.mock('~/lib/cron/heartbeat', () => ({ stampCronHeartbeat: vi.fn() }));
vi.mock('~/lib/monitoring/spend', () => ({
  checkMonthlySpend: async () => ({
    totalUsd: 1,
    threshold: null,
    alert: 'threshold_not_configured',
  }),
}));
vi.mock('~/lib/monitoring/run-failure-spike', () => ({
  checkRunFailureSpike: async () => ({ outcome: 'quiet' }),
}));
vi.mock('~/lib/monitoring/anthropic-credit', () => ({
  checkAnthropicCredit: async () => ({ alert: 'flag_off' }),
}));
vi.mock('~/lib/signup/store', () => ({
  reconcileBrowserUseSpend: (...a: unknown[]) => reconcileMock(...a),
}));

import { GET } from './route';

const req = () =>
  new Request('https://hale.test/api/cron/spend-alert', {
    headers: { authorization: 'Bearer cron-fixture' },
  });
const CHECKS = {
  ok: true,
  totalUsd: 1,
  threshold: null,
  alert: 'threshold_not_configured',
  runs: { outcome: 'quiet' },
  anthropicCredit: { alert: 'flag_off' },
};

describe('/api/cron/spend-alert: the Browser Use month cap (VIL-870)', () => {
  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', 'cron-fixture');
    vi.stubEnv('BROWSER_USE_API_KEY', '');
    vi.stubEnv('REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', '');
    dbMock.mockReset().mockReturnValue({ tag: 'db' });
    reconcileMock.mockReset().mockResolvedValue({ skipped: null, settled: 1, unread: 0 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('off, reads no Browser Use cost and answers as it did', async () => {
    for (const value of ['', 'TRUE', 'true\n', '1']) {
      vi.stubEnv('REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', value);
      expect(await (await GET(req())).json()).toEqual(CHECKS);
    }
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  it('lit, reads the costs of ended runs through the Browser Use API, and says what it did', async () => {
    vi.stubEnv('REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', 'true');
    vi.stubEnv('BROWSER_USE_API_KEY', 'test-key');
    expect(await (await GET(req())).json()).toEqual({
      ...CHECKS,
      browserUse: { skipped: null, settled: 1, unread: 0 },
    });
    expect(reconcileMock).toHaveBeenCalledWith(
      { tag: 'db' },
      {
        api: expect.objectContaining({ getSessionCost: expect.any(Function) }),
        now: expect.any(Date),
      },
    );
  });

  it('lit with no API key, hands over no API so the reconcile names it', async () => {
    vi.stubEnv('REGISTRATION_MONTHLY_SPEND_CAP_ENABLED', 'true');
    await GET(req());
    expect(reconcileMock).toHaveBeenCalledWith({ tag: 'db' }, { api: null, now: expect.any(Date) });
  });
});
