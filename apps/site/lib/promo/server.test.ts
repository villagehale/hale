import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestHolidayPromo } from './server';

describe('requestHolidayPromo', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stays off in every locale until the switch is on', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'false');
    vi.stubEnv('VERCEL_ENV', 'development');
    await expect(requestHolidayPromo('en')).resolves.toBeNull();
    await expect(requestHolidayPromo('fr')).resolves.toBeNull();
    await expect(requestHolidayPromo('zh')).resolves.toBeNull();
  });

  it('returns the same offer in French and Chinese once the switch is on', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'development');
    const en = await requestHolidayPromo('en');
    const fr = await requestHolidayPromo('fr');
    const zh = await requestHolidayPromo('zh');
    expect(en?.saleName).toBe('Holiday Sale');
    expect(fr).toMatchObject({ saleName: 'Holiday Sale', currency: en?.currency });
    expect(zh).toMatchObject({ saleName: 'Holiday Sale', currency: en?.currency });
  });
});
