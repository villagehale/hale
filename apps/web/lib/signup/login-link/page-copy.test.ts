import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoneScreen } from '~/app/l/[code]/vault';
import { LOGIN_PAGE_COPY, SPENT_LINK_LINE, TAKEOVER_PAGE_COPY, backToHaleHref } from './page-copy';

describe('provider login page copy', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the saved screen wording', () => {
    expect(LOGIN_PAGE_COPY.savedHeading).toBe('saved');
    expect(LOGIN_PAGE_COPY.savedLine('haltonhills.perfectmind.com')).toBe(
      'Hale can sign in to haltonhills.perfectmind.com now',
    );
    expect(LOGIN_PAGE_COPY.backToHale).toBe('back to Hale');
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

  it('the back-to-Hale control is an sms: link when the number is set', () => {
    vi.stubEnv('LINQ_FROM_E164', '+14165550100');
    expect(backToHaleHref()).toBe('sms:+14165550100');
  });
});
