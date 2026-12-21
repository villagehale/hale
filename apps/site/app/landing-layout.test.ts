import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The homepage layout contract. Playwright in e2e/landing-layout.mjs measures
 * the rendered pages; this file is what `pnpm test` runs, and it pins the CSS
 * that keeps the hero, the four steps, and the pricing cards from colliding.
 */

const css = readFileSync(fileURLToPath(new URL('./redesign.css', import.meta.url)), 'utf8');

describe('landing layout', () => {
  it('keeps each hero line on one row, at the approved size when the column fits', () => {
    expect(css).toContain('.rd .hero h1 .h1-lead { font-size: 66px; }');
    expect(css).toContain('font-size: 74px;');
    expect(css).toContain('.rd .hero h1 .h1-lead { font-size: 42px; }');
    expect(css).toContain('font-size: 48px;');
    expect(css).toContain('white-space: nowrap;');
    expect(css).toContain('--h1-lead-em: 8.45; --h1-name-em: 6;');
    expect(css).toContain('--h1-lead-em: 8.7; --h1-name-em: 7.55;');
    expect(css).toContain('--h1-lead-em: 8.05; --h1-name-em: 7.25;');
    expect(css).toContain('min(66px, calc((100cqi - 4px) / var(--h1-lead-em, 9)))');
    expect(css).toContain('min(74px, calc((100cqi - 4px) / var(--h1-name-em, 8)))');
    expect(css).toContain('min(42px, calc((100cqi - 4px) / var(--h1-lead-em, 9)))');
    expect(css).toContain('min(48px, calc((100cqi - 4px) / var(--h1-name-em, 8)))');
  });

  it('stacks the hero below 1200, where the 588px art no longer fits beside the copy', () => {
    expect(css).toContain('@media (min-width: 641px) and (max-width: 1199.98px)');
    expect(css).toContain('.rd .copy { display: contents; }');
    expect(css).toContain('.rd .visual-col {');
    expect(css).toContain('.rd .loop { order: 2; width: 100%; }');
  });

  it('keeps the steps, the year cards, and the pricing lines inside their boxes', () => {
    expect(css).toContain('.rd .loop small { display: block; width: 100%; min-width: 0;');
    expect(css).toContain('word-break: normal; text-wrap: balance;');
    expect(css).toMatch(/\.rd \.hs-tier \{[^}]*min-width: 0/);
    expect(css).toContain(
      '.rd .hs-checks li > span { min-width: 0; word-break: normal; overflow-wrap: break-word; }',
    );
    expect(css).toContain('.rd .hs-beat { display: grid; grid-template-columns: minmax(0, 1fr);');
    expect(css).toContain('@media (min-width: 641px) and (max-width: 1024px)');
    expect(css).toContain('.rd .hs-h2 {');
    expect(css).toContain('word-break: normal; }');
  });
});
