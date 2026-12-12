import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Production code does not read ANTHROPIC_API_KEY, does not call the Anthropic
 * API host, and does not name a Claude model for the AI Gateway. A sample in
 * this file is the positive control, so a scanner that matches nothing fails.
 */

const ROOT = join(import.meta.dirname, '../../../..');

const ROOTS = [
  'apps/web/app',
  'apps/web/lib',
  'apps/web/components',
  'apps/web/scripts',
  'apps/worker/src',
  'packages/agent/src',
  'packages/db/src',
];

const READ =
  /(?:process\.env|config|env)\.ANTHROPIC_API_KEY|read\(\s*(?:env|process\.env)\s*,\s*['"]ANTHROPIC_API_KEY['"]\s*\)/;
const HOST = /api\.anthropic\.com/;
const GATEWAY_CLAUDE = /anthropic\/claude|gateway:anthropic/;

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist') continue;
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) {
      walk(path, out);
      continue;
    }
    if (!/\.(?:ts|tsx|mjs|js|cjs)$/.test(name)) continue;
    if (/\.(?:test|spec)\./.test(name)) continue;
    out.push(path);
  }
}

function hits(source: string): string[] {
  const found: string[] = [];
  if (READ.test(source)) found.push('reads ANTHROPIC_API_KEY');
  if (HOST.test(source)) found.push('names the Anthropic API host');
  if (GATEWAY_CLAUDE.test(source)) found.push('sends Claude through the gateway');
  return found;
}

describe('no direct Anthropic and no gateway Claude', () => {
  it('flags a sample that reads the key, names the host, or sends Claude through the gateway', () => {
    expect(hits('const key = process.env.ANTHROPIC_API_KEY')).toEqual(['reads ANTHROPIC_API_KEY']);
    expect(hits("read(env, 'ANTHROPIC_API_KEY')")).toEqual(['reads ANTHROPIC_API_KEY']);
    expect(hits('https://api.anthropic.com/v1/messages')).toEqual(['names the Anthropic API host']);
    expect(hits('gateway:anthropic/claude-haiku-5.5')).toEqual([
      'sends Claude through the gateway',
    ]);
  });

  it('finds none of those in production source', () => {
    const files: string[] = [];
    for (const root of ROOTS) walk(join(ROOT, root), files);
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.flatMap((file) => {
      const found = hits(readFileSync(file, 'utf8'));
      return found.length === 0 ? [] : [`${file.slice(ROOT.length + 1)}: ${found.join(', ')}`];
    });
    expect(offenders).toEqual([]);
  });
});
