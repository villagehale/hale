import { describe, expect, it } from 'vitest';
import en from '../messages/en.json';
import fr from '../messages/fr.json';
import zh from '../messages/zh.json';
import { assertLocale } from '~/i18n/known-locale';

function keys(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    keys(v, prefix ? `${prefix}.${k}` : k),
  );
}

describe('the [locale] segment', () => {
  it('accepts the three site locales', () => {
    for (const locale of ['en', 'fr', 'zh']) expect(() => assertLocale(locale)).not.toThrow();
  });

  it('404s the paths the middleware skips instead of reading copy for them', () => {
    for (const segment of [
      'meta.json',
      'favicon.ico',
      'api',
      '.well-known',
      '_vercel',
      'apple-touch-icon.png',
    ]) {
      expect(() => assertLocale(segment)).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    }
  });
});

describe('message key parity', () => {
  // English copy is the key for the redesign's Rd strings, so en carries no Rd.
  const withoutRd = (m: Record<string, unknown>) =>
    keys({ ...m, Rd: undefined }).filter((k) => !k.startsWith('Rd'));

  it('every locale has the same keys outside Rd', () => {
    const want = withoutRd(en).sort();
    expect(withoutRd(fr).sort()).toEqual(want);
    expect(withoutRd(zh).sort()).toEqual(want);
  });

  it('French and Chinese carry the same Rd strings', () => {
    expect(Object.keys(fr.Rd).sort()).toEqual(Object.keys(zh.Rd).sort());
  });
});
