import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// VIL-906 / VIL-928. A transaction callback that calls the global db() (or the
// process database) takes a second connection and a second admission slot. The
// callback's own tx is the connection the transaction already holds. This scan
// is the audit: a new call inside a callback fails here.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROOTS = ['apps', 'packages'];

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.next') continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(name) || name.includes('.test.')) continue;
    out.push(full);
  }
}

function callbackBodies(src) {
  const bodies = [];
  const re = /\.transaction\s*(?:<[\s\S]*?>)?\s*\(\s*async\s*\(\s*(\w+)/g;
  let match = re.exec(src);
  while (match) {
    const open = src.indexOf('{', match.index + match[0].length);
    if (open === -1) break;
    let depth = 0;
    let i = open;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    bodies.push({ tx: match[1], body: src.slice(open + 1, i) });
    match = re.exec(src);
  }
  return bodies;
}

function offendingLines(body) {
  return body.split('\n').flatMap((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return [];
    if (/\bdb\(\)/.test(line)) return [trimmed.slice(0, 160)];
    return [];
  });
}

describe('a transaction callback uses its own tx', () => {
  it('does not call db() inside .transaction', () => {
    const files = [];
    for (const root of ROOTS) walk(path.join(repoRoot, root), files);
    const hits = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      if (!src.includes('.transaction')) continue;
      for (const { tx, body } of callbackBodies(src)) {
        for (const line of offendingLines(body)) {
          hits.push(`${path.relative(repoRoot, file)} (${tx}): ${line}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
