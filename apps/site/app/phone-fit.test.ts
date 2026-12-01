import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('./phone-fit.css', import.meta.url)), 'utf8');

describe('phone fit gutters', () => {
  it('overrides the 24px redesign chrome on phones so the nav matches the 16px content gutter', () => {
    expect(css).toContain('body:has(.rd) > header.sticky');
    expect(css).toContain('body:has(.rd) > footer .shell');
    const phone = css.slice(css.indexOf('@media (max-width: 640px)'));
    const header = phone.slice(0, phone.indexOf('.rd .hs {'));
    expect(header).toContain('padding-inline: 16px');
  });
});

describe('desktop /pricing hero', () => {
  it('puts the hero in a glass panel at the card edges only from 1024px, and leaves the phone fold alone', () => {
    const desktop = css.slice(css.indexOf('Desktop /pricing hero'));
    expect(desktop).toContain('@media (min-width: 1024px)');
    expect(desktop).toContain('clamp(46px, 3.9vw, 56px)');
    expect(desktop).toContain('max-width: 640px');
    expect(desktop).toContain('font-size: 18px');
    expect(desktop).toContain('padding-top: 32px');
    expect(desktop).toContain('var(--glass-bg)');
    expect(desktop).toContain('text-wrap: balance');
    const phone = css.slice(
      css.indexOf('@media (max-width: 640px)'),
      css.indexOf('Desktop /pricing hero'),
    );
    expect(phone).toContain('font-size: 30px');
    expect(phone).not.toContain('clamp(46px, 3.9vw, 56px)');
    expect(phone).not.toContain('padding-top: 32px');
  });
});
