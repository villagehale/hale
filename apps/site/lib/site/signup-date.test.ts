import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Barton, 2026-11-30: signup promises do not name Dec 1.
 * The holiday promo's phase switch stays. That calendar is a sale date,
 * not a promise that Hale signs a child up on Dec 1.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));

const DEC = 'Dec 1';
const FR_DATE = ['1er décembre', '1er déc', 'Dès le 1er'];
const ZH_DATE = /12\s*月\s*1\s*日/;

/** Sale-phase lines. None of these promise a signup. */
const PROMO_PHASE = [
  `holiday from ${DEC}`,
  `the ${DEC} phase switch`,
  `the ${DEC} switch happens`,
  `Cyber Monday through ${DEC}`,
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(tsx?|json|mjs|md|txt)$/.test(name) && !name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

function isPromoPhase(line: string): boolean {
  return PROMO_PHASE.some((snippet) => line.includes(snippet));
}

describe('signup promises do not name Dec 1', () => {
  const files = walk(root);

  it('scans the site tree', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('keeps the fr and zh date forms out of the site', () => {
    const hits: string[] = [];
    for (const path of files) {
      const rel = relative(root, path);
      const text = readFileSync(path, 'utf8');
      for (const phrase of FR_DATE) {
        if (text.toLowerCase().includes(phrase.toLowerCase())) hits.push(`${rel}: ${phrase}`);
      }
      if (ZH_DATE.test(text)) hits.push(`${rel}: 12月1日`);
    }
    expect(hits).toEqual([]);
  });

  it('leaves Dec 1 only on the holiday phase switch', () => {
    const hits: string[] = [];
    const word = new RegExp(`\\b${DEC}\\b`);
    for (const path of files) {
      const rel = relative(root, path);
      const lines = readFileSync(path, 'utf8').split('\n');
      for (const [index, line] of lines.entries()) {
        if (!word.test(line)) continue;
        if (isPromoPhase(line) && !/sign them up|signs them up|inscrit|报名/.test(line)) continue;
        hits.push(`${rel}:${index + 1}: ${line.trim()}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
