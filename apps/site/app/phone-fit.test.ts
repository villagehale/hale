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
