import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SKIP = new Set(['node_modules', '.next', 'dist', '.turbo']);

function sources(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : sources(file);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

function naming(module: string): string[] {
  return ['apps', 'packages']
    .flatMap(sources)
    .filter((file) => !file.includes('.test.'))
    .filter((file) =>
      new RegExp(`['"\`]${module}['"\`]`).test(readFileSync(path.join(ROOT, file), 'utf8')),
    )
    .sort();
}

describe('fonts', () => {
  it('come from this repo, never from Google while building', () => {
    expect(naming('next/font/google')).toEqual([]);
    expect(naming('next/font/local')).toEqual([
      'apps/site/app/[locale]/layout.tsx',
      'apps/site/lib/site/display-fonts.ts',
      'apps/site/vitest.config.ts',
      'apps/web/app/layout.tsx',
    ]);
  });

  // Off Apple devices the phone mocks are drawn in the face this file loads.
  it('keep the family name the stylesheet asks for', () => {
    const css = readFileSync(path.join(ROOT, 'apps/site/app/redesign.css'), 'utf8');
    const faces = readFileSync(path.join(ROOT, 'apps/site/lib/site/display-fonts.ts'), 'utf8');
    expect(/--font-ios:[^;]*,\s*(Inter),/.exec(css)?.[1]).toBe('Inter');
    expect(
      [...faces.matchAll(/prop: 'font-family', value: '([^']+)'/g)].map(([, name]) => name),
    ).toEqual(['Caveat Brush', 'Inter', 'DM Mono']);
  });
});
