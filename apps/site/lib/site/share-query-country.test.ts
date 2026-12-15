import { afterEach, describe, expect, it, vi } from 'vitest';
import { shareQueryForRequest } from './share-cards';

const geo = vi.hoisted(() => ({ country: null as string | null }));

vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) => (name === 'x-vercel-ip-country' ? geo.country : null),
  }),
}));

describe('shareQueryForRequest region', () => {
  afterEach(() => {
    geo.country = null;
    vi.unstubAllEnvs();
  });

  it('paints USD for a US viewer and CAD for Canada or an unknown country', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'production');
    geo.country = 'US';
    expect((await shareQueryForRequest('en')).currency).toBe('USD');
    geo.country = 'CA';
    expect((await shareQueryForRequest('en')).currency).toBe('CAD');
    geo.country = null;
    expect((await shareQueryForRequest('en')).currency).toBe('CAD');
  });

  it('lets a preview promo_cc override the edge country', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    geo.country = 'CA';
    expect((await shareQueryForRequest('en', { promo_cc: 'US' })).currency).toBe('USD');
  });
});
