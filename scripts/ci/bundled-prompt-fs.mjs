// A server bundle rewrites import.meta.url to the build machine. A prompt read
// from that path looks for /vercel/build/... and misses the file at /var/task.
// Fail when bundled code still does that.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const ROOTS = ['packages/agent/src', 'apps/web', 'apps/worker/src'];
const SKIP_DIR = new Set([
  'node_modules',
  'dist',
  '.next',
  'coverage',
  'evals',
  '__recordings__',
  '.turbo',
]);

/**
 * @param {string} source
 * @returns {boolean}
 */
export function isBundledPromptFsRead(source) {
  if (!/readFile(?:Sync)?\s*\(/.test(source)) return false;
  const marker = /import\.meta\.url/g;
  for (let match = marker.exec(source); match !== null; match = marker.exec(source)) {
    const start = Math.max(0, match.index - 250);
    const end = Math.min(source.length, match.index + 250);
    const window = source.slice(start, end);
    if (/(?:skills|prompts)[/'"`,\s]|short-bubble\.md|\.md['"`]/.test(window)) return true;
  }
  return false;
}

/**
 * @param {string} [root]
 * @returns {string[]}
 */
export function bundledPromptFsReads(root = ROOT) {
  /** @type {string[]} */
  const hits = [];
  for (const rel of ROOTS) walk(join(root, rel), hits, root);
  return hits;
}

/**
 * @param {string} dir
 * @param {string[]} hits
 * @param {string} root
 */
function walk(dir, hits, root) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (SKIP_DIR.has(name)) continue;
    const path = join(dir, name);
    let info;
    try {
      info = statSync(path);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      walk(path, hits, root);
      continue;
    }
    if (!/\.(?:mjs|cjs|js|ts|tsx)$/.test(name)) continue;
    if (/\.test\.(?:mjs|cjs|js|ts|tsx)$/.test(name)) continue;
    if (name.endsWith('.d.ts')) continue;
    const source = readFileSync(path, 'utf8');
    if (isBundledPromptFsRead(source)) hits.push(relative(root, path));
  }
}

/**
 * @param {string} [root]
 * @returns {string | null}
 */
export async function shortBubbleDrift(root = ROOT) {
  const raw = readFileSync(join(root, 'packages/agent/skills/short-bubble.md'), 'utf8');
  const mod = await import(
    pathToFileURL(join(root, 'packages/agent/src/short-bubble-skill.mjs')).href
  );
  if (mod.SHORT_BUBBLE_SKILL !== raw) {
    return 'packages/agent/src/short-bubble-skill.mjs is not the skill file';
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const hits = bundledPromptFsReads();
  const drift = await shortBubbleDrift();
  if (drift) console.error(drift);
  if (hits.length > 0) {
    console.error('import.meta.url prompt reads in bundled code:');
    for (const hit of hits) console.error(`  ${hit}`);
  }
  if (drift || hits.length > 0) process.exit(1);
}
