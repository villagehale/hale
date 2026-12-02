import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('../app/consent.css', import.meta.url)), 'utf8');
const banner = readFileSync(
  fileURLToPath(new URL('./consent-banner.tsx', import.meta.url)),
  'utf8',
);

describe('consent banner glass', () => {
  it('keeps the desktop floating card and a shorter phone bar', () => {
    expect(css).toContain('width: 440px');
    expect(css).toContain('left: 24px');
    expect(css).toContain('border-radius: 20px');
    expect(css).toContain('border-radius: 14px 14px 0 0');
    expect(css).toContain('bottom: 0;');
    expect(css).toContain('height: 44px');
    expect(css).toContain('min-height: 44px');
    expect(css).toContain('max-height: 68px');
    expect(css).not.toContain('max-height: 56px');
    expect(css).not.toContain('height: 36px');
    expect(css).toContain('min-width: 112px');
    expect(css).toContain('backdrop-filter: var(--cb-blur)');
    expect(css).toContain('blur(24px) saturate(1.8)');
    expect(css).toContain('blur(24px) saturate(1.6)');
    expect(css).toContain('prefers-reduced-transparency: reduce');
    expect(css).toContain('prefers-reduced-motion: no-preference');
    expect(css).toContain('translateY(12px)');
    expect(css).toMatch(/\.consent-inline a \{[^}]*text-decoration: underline/);
    expect(css).not.toContain('is-dark');
    expect(css).not.toContain('is-equal');
  });

  it('names cookies and ads on the phone notice, and gives Privacy a 44px tap', () => {
    const phone = css.slice(css.indexOf('@media (max-width: 767.98px)'));
    expect(phone).toContain('padding-block: 14px');
    expect(phone).toContain('margin-block: -14px');
    expect(phone).toContain('rgb(255 255 255 / 0.88)');
    for (const [file, notice] of [
      ['en.json', "Cookies measure ads. They're on. Turn them off."],
      ['fr.json', 'Des témoins mesurent nos pubs. C’est activé.'],
      ['zh.json', '我们用 Cookie 衡量广告效果，目前已开启，你可以关掉。'],
    ] as const) {
      const messages = readFileSync(
        fileURLToPath(new URL(`../messages/${file}`, import.meta.url)),
        'utf8',
      );
      expect(messages, file).toContain(`"shortNotice": ${JSON.stringify(notice)}`);
      expect(messages, file).toContain('"shortText"');
    }
  });

  it('wraps the Chinese trailing clause and still clears the click cookie on No thanks', () => {
    expect(banner).toContain('什么都不会加载。');
    expect(banner).toContain('consent-nowrap');
    expect(banner).toContain('clearGoogleClickCookies');
    expect(banner).not.toContain('URLSearchParams');
  });
});

describe('cookie bar clearance', () => {
  it('reserves the bar height as a CSS variable and pads CTAs only while it is showing', () => {
    expect(css).toContain('--cookie-bar-space');
    expect(css).toContain('html.cookie-bar-showing body');
    expect(css).toContain('padding-bottom: var(--cookie-bar-space)');
    expect(css).toContain('scroll-padding-bottom: var(--cookie-bar-space)');
    expect(css).toContain('calc(68px + env(safe-area-inset-bottom, 0px))');
    expect(banner).toContain('syncCookieBarSpace');
    expect(banner).toContain('applyCookieBarSpace');
  });
});
