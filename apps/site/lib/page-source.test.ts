import { describe, expect, it } from 'vitest';
import { pageSource } from './page-source';

describe('pageSource', () => {
  it('reads ?s= first, then the poster QR ?src=', async () => {
    expect(await pageSource(Promise.resolve({ s: 'ossington', src: 'poster-kensington' }))).toBe(
      'ossington',
    );
    expect(await pageSource(Promise.resolve({ src: 'poster-kensington' }))).toBe(
      'poster-kensington',
    );
  });
  it('falls back to utm_campaign on poster links only', async () => {
    expect(
      await pageSource(
        Promise.resolve({ utm_source: 'poster', utm_campaign: 'poster-grange-park' }),
      ),
    ).toBe('poster-grange-park');
    expect(
      await pageSource(Promise.resolve({ utm_source: 'google', utm_campaign: 'spring' })),
    ).toBeNull();
  });
  it('reads ?code= after s and src, and folds case', async () => {
    expect(await pageSource(Promise.resolve({ s: 'CR02' }))).toBe('cr02');
    expect(await pageSource(Promise.resolve({ code: 'eemf' }))).toBe('eemf');
    expect(await pageSource(Promise.resolve({ code: 'nicole' }))).toBe('nicole');
    expect(await pageSource(Promise.resolve({ code: 'familyfun' }))).toBe('familyfun');
    expect(await pageSource(Promise.resolve({ code: 'CR02' }))).toBe('cr02');
    expect(await pageSource(Promise.resolve({ s: 'eemf', code: 'nicole' }))).toBe('eemf');
    expect(await pageSource(Promise.resolve({ src: 'poster-kensington', code: 'eemf' }))).toBe(
      'poster-kensington',
    );
  });
  it('drops anything that is not a code', async () => {
    expect(await pageSource(Promise.resolve({ src: 'Maya Smith' }))).toBeNull();
    expect(await pageSource(Promise.resolve({ code: 'a1b2c3d4e5f6g7h8i9j0' }))).toBeNull();
    expect(await pageSource(Promise.resolve({ code: 'a1b2c3d4e5f6'.repeat(3) }))).toBeNull();
    expect(await pageSource(Promise.resolve({ code: 'constructor' }))).toBeNull();
    expect(await pageSource(Promise.resolve({ code: '__proto__' }))).toBeNull();
    expect(await pageSource()).toBeNull();
  });
});
