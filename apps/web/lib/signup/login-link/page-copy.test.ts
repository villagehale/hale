import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoneScreen, ProviderLoginVault, SavedScreen, loginSaveBody } from '~/app/l/[code]/vault';
import {
  LOGIN_HEADING_NAME_ONE_LINE,
  LOGIN_PAGE_COPY,
  SPENT_LINK_LINE,
  TAKEOVER_PAGE_COPY,
  backToHaleHref,
  loginHeadingProvider,
} from './page-copy';

describe('provider login page copy', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the saved screen wording', () => {
    expect(LOGIN_PAGE_COPY.savedHeading).toBe('Saved');
    expect(LOGIN_PAGE_COPY.savedLine('haltonhills.perfectmind.com')).toBe(
      'Hale can sign in to haltonhills.perfectmind.com now.',
    );
    expect(LOGIN_PAGE_COPY.backToHale).toBe('Back to Hale');
  });

  it('keeps a provider name of 24 characters or fewer on one line', () => {
    expect('City of Toronto'.length).toBeLessThanOrEqual(LOGIN_HEADING_NAME_ONE_LINE);
    expect(loginHeadingProvider('City of Toronto')).toBe('City\u00a0of\u00a0Toronto');
    expect(LOGIN_PAGE_COPY.heading('City of Toronto')).toBe(
      'Hale needs your City\u00a0of\u00a0Toronto login',
    );
    const exact = `Short name ${'x'.repeat(LOGIN_HEADING_NAME_ONE_LINE - 'Short name '.length)}`;
    expect(exact).toHaveLength(LOGIN_HEADING_NAME_ONE_LINE);
    expect(loginHeadingProvider(exact)).toBe(exact.replaceAll(' ', '\u00a0'));
    const over = `${exact}y`;
    expect(over).toHaveLength(LOGIN_HEADING_NAME_ONE_LINE + 1);
    expect(loginHeadingProvider(over)).toBe(over);
    const long = 'Halton Hills Parks, Recreation and Culture';
    expect(long.length).toBeGreaterThan(LOGIN_HEADING_NAME_ONE_LINE);
    expect(loginHeadingProvider(long)).toBe(long);
    expect(LOGIN_PAGE_COPY.heading(long)).toBe(`Hale needs your ${long} login`);
  });

  it('a spent or expired link reads the approved line', () => {
    const html = renderToStaticMarkup(createElement(GoneScreen));
    expect(html).toContain('This link has expired. Text Hale for a fresh one.');
    expect(html).toContain(SPENT_LINK_LINE);
  });

  it('page chrome never says my browser', () => {
    const lines = [LOGIN_PAGE_COPY, TAKEOVER_PAGE_COPY].flatMap((copy) =>
      Object.values(copy).map((value) =>
        typeof value === 'function' ? String(value('register.example.test', 30)) : String(value),
      ),
    );
    expect(lines.join('\n').toLowerCase()).not.toContain('my browser');
  });

  it('names a known organization and keeps the host in the small print', () => {
    const html = renderToStaticMarkup(
      createElement(ProviderLoginVault, {
        code: 'abcdefghij',
        host: 'anc.ca.apm.activecommunities.com',
        providerName: 'City of Toronto',
        purpose: 'to finish signing up for Preschool Swim Sat 9:00',
        retentionDays: 45,
        smsHref: null,
      }),
    );
    expect(html).toContain('Hale needs your City\u00a0of\u00a0Toronto login');
    expect(html).toContain('>2<');
    expect(html).not.toContain('Not now');
    expect(html).toContain('to finish signing up for Preschool Swim Sat 9:00');
    expect(html).not.toContain('Hale needs your login for anc.ca.apm.activecommunities.com');
    expect(html).toContain('Used only to sign in to anc.ca.apm.activecommunities.com for you.');
    expect(html).toContain('Uses a code app?');
    expect(html).not.toContain('2-step code key');
    expect(html).toContain('Found');
    expect(html).toContain('Filled');
    expect(html).toContain('Pay');
    expect(html).toContain('Calendar');
    expect(html).not.toContain('#111');
    expect(html).not.toContain('#e8f5e9');
    expect(html).toContain('overflow-wrap:anywhere');
  });

  it('wraps a long unknown name instead of clipping it', () => {
    const host = 'anc.ca.apm.activecommunities.com';
    const html = renderToStaticMarkup(
      createElement(ProviderLoginVault, {
        code: 'abcdefghij',
        host,
        providerName: null,
        purpose: null,
        retentionDays: 45,
        smsHref: null,
      }),
    );
    expect(html).toContain(LOGIN_PAGE_COPY.fallbackHeading(host));
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toContain('word-break:break-word');
  });

  it('the saved screen uses the same sms link as Text Hale', () => {
    const href = 'sms:+14165550100';
    const saved = renderToStaticMarkup(
      createElement(SavedScreen, { site: 'City of Toronto', smsHref: href }),
    );
    const expired = renderToStaticMarkup(createElement(GoneScreen, { smsHref: href }));
    expect(saved).toContain('Back to Hale');
    expect(saved).toContain(`href="${href}"`);
    expect(expired).toContain('Text Hale');
    expect(expired).toContain(`href="${href}"`);
    expect(expired).not.toContain('>2<');
  });

  it('the saved screen names the organization and wraps', () => {
    const html = renderToStaticMarkup(
      createElement(SavedScreen, { site: 'City of Toronto', smsHref: null }),
    );
    expect(html).toContain('Saved');
    expect(html).toContain('Hale can sign in to City of Toronto now.');
    expect(html).toContain('>2<');
    expect(html).toContain('Found');
    expect(html).toContain('overflow-wrap:anywhere');
  });

  it('a blank or hidden code key saves as null, and a filled key is sent', () => {
    const absent = new FormData();
    absent.set('username', 'parent');
    absent.set('password', 'secret');
    expect(loginSaveBody(absent)).toEqual({
      username: 'parent',
      password: 'secret',
      totpSeed: null,
    });
    const blank = new FormData();
    blank.set('username', 'parent');
    blank.set('password', 'secret');
    blank.set('totpSeed', '');
    expect(loginSaveBody(blank).totpSeed).toBeNull();
    const filled = new FormData();
    filled.set('totpSeed', 'JBSWY3DPEHPK3PXP');
    expect(loginSaveBody(filled).totpSeed).toBe('JBSWY3DPEHPK3PXP');
  });

  it('the back-to-Hale control is an sms: link when the number is set', () => {
    vi.stubEnv('LINQ_FROM_E164', '+14165550100');
    expect(backToHaleHref()).toBe('sms:+14165550100');
  });
});
