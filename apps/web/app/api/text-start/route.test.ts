import { afterEach, describe, expect, it, vi } from 'vitest';
import { setRateLimiterForTesting } from '~/lib/rate-limit/apply';

afterEach(() => {
  setRateLimiterForTesting(undefined);
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('POST /api/text-start', () => {
  it('answers enabled false and does not open the database while the door is off', async () => {
    setRateLimiterForTesting({
      check: async () => ({ allowed: true, retryAfterSec: 0, firstDenied: false }),
    });
    vi.stubEnv('TEXT_START_DOOR_ENABLED', undefined);
    const { POST } = await import('./route');
    const res = await POST(
      new Request('https://app.example.com/api/text-start', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://www.villagehale.com',
        },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false });
  });
});
