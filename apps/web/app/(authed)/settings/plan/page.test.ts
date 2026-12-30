import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const familyIdMock = vi.fn(async () => 'fam-1');
const basicsMock = vi.fn(async () => ({ planTier: 'free' as const }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => 'CA' }),
}));
vi.mock('~/lib/family', () => ({
  currentFamilyId: () => familyIdMock(),
}));
vi.mock('~/lib/dashboard/queries', () => ({
  loadFamilyBasics: () => basicsMock(),
}));

async function renderPlan(): Promise<string> {
  const { default: SettingsPlanPage } = await import('./page');
  return renderToStaticMarkup(await SettingsPlanPage());
}

describe('Plan page offer surface', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.unstubAllEnvs();
    familyIdMock.mockReset();
    familyIdMock.mockResolvedValue('fam-1');
    basicsMock.mockReset();
    basicsMock.mockResolvedValue({ planTier: 'free' });
  });

  it('during the window shows Text, Plus annual, and Max annual, not paid monthly or list annual', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00-05:00'));
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    const html = await renderPlan();
    expect(html).toContain('Text');
    expect(html).toContain('$0/mo');
    expect(html).toContain('Plus');
    expect(html).toContain('Max');
    expect(html).toContain('$59/yr');
    expect(html).toContain('$99/yr');
    expect(html.replaceAll('$0/mo', '')).not.toContain('/mo');
    expect(html).not.toContain('Continue ·');
    // The regular price shows only as what the first-year sale price renews at.
    expect(html).toContain('Then it renews at the regular price, $159/yr.');
    expect(html).not.toContain('Continue · $159/yr');
    expect(html).not.toMatch(/locked in|as long as you keep/);
    expect(html).not.toContain('disabled');
    expect(html).not.toMatch(/\bCAD\b/);
  });

  it('shows the same three options for a listed preview family while the live flag is off', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00-05:00'));
    familyIdMock.mockResolvedValue('fam-preview');
    vi.stubEnv('PROMO_PREVIEW_FAMILY_IDS', 'fam-preview');
    const html = await renderPlan();
    expect(html).toContain('Text');
    expect(html).toContain('$0/mo');
    expect(html).toContain('$59/yr');
    expect(html).toContain('$99/yr');
    expect(html.replaceAll('$0/mo', '')).not.toContain('/mo');
    expect(html).not.toContain('Continue ·');
  });

  it('after the cutoff shows Family monthly and annual', async () => {
    vi.stubEnv('HOLIDAY_PROMO_ENABLED', 'true');
    vi.stubEnv('PROMO_FOUNDING_ENDS_AT', '2020-01-01T00:00:00Z');
    const html = await renderPlan();
    expect(html).toContain('Family');
    expect(html).toContain('Continue · $15/mo');
    expect(html).toContain('Continue · $129/yr');
    expect(html).not.toContain('$19/mo');
    expect(html).not.toContain('$59/yr');
  });
});
