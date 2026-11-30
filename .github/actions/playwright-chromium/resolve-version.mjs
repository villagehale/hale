import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// The importers block is the version the workspace installs. The packages
// block `'@playwright/test@x.y.z':` is a different line and must not match.
const IMPORTER = /^([ \t]*)'@playwright\/test':[ \t]*$/gm;

/**
 * Resolved `@playwright/test` version in a pnpm lockfile.
 * Throws when the lockfile does not pin exactly one version, or when that
 * version's `playwright` package (the browser binary) disagrees.
 */
export function playwrightTestVersion(lockfile) {
  const versions = new Set();
  for (const match of lockfile.matchAll(IMPORTER)) {
    const indent = match[1].length;
    const rest = lockfile.slice(match.index + match[0].length);
    const lines = [];
    for (const line of rest.split(/\r?\n/).slice(1)) {
      if (line.trim() === '') continue;
      const lineIndent = line.match(/^[ \t]*/)[0].length;
      if (lineIndent <= indent) break;
      lines.push(line);
    }
    const version = lines.join('\n').match(/^[ \t]+version:[ \t]*['"]?([0-9]+\.[0-9]+\.[0-9]+)/m);
    // A peer stub is `optional: true` and has no resolution. The importers
    // entry is the one with `version:`.
    if (!version) continue;
    versions.add(version[1]);
  }
  if (versions.size !== 1) {
    const found = [...versions].join(', ') || 'none';
    throw new Error(`expected one resolved @playwright/test version, found ${found}`);
  }
  const version = [...versions][0];
  const marker = `'@playwright/test@${version}':`;
  let dep = null;
  let from = 0;
  while (from < lockfile.length) {
    const at = lockfile.indexOf(marker, from);
    if (at === -1) break;
    // The resolution block and the dependency block share this key. Read one
    // package entry, then the next top-level key.
    const rest = lockfile.slice(at + marker.length);
    const next = rest.search(/\n {0,2}\S/);
    const block = rest.slice(0, next === -1 ? rest.length : next);
    dep = block.match(/\n[ \t]+playwright:[ \t]*([0-9]+\.[0-9]+\.[0-9]+)/);
    if (dep) break;
    from = at + marker.length;
  }
  if (!dep) {
    throw new Error(`pnpm-lock.yaml does not pin playwright for @playwright/test@${version}`);
  }
  if (dep[1] !== version) {
    throw new Error(
      `@playwright/test@${version} depends on playwright@${dep[1]}; the browser cache key would not match the binary`,
    );
  }
  return version;
}

/** Cache key shared by every job and shard on this OS and Playwright version. */
export function playwrightCacheKey(os, version) {
  if (!/^[A-Za-z0-9]+$/.test(os ?? '')) throw new Error(`refusing runner os ${os}`);
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version ?? '')) {
    throw new Error(`refusing Playwright version ${version}`);
  }
  return `${os}-playwright-${version}-chromium`;
}

function runningAsScript() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (runningAsScript()) {
  const file = process.argv[2] ?? 'pnpm-lock.yaml';
  const version = playwrightTestVersion(readFileSync(file, 'utf8'));
  const key = playwrightCacheKey(process.env.PLAYWRIGHT_CACHE_OS, version);
  process.stderr.write(`playwright-cache-key=${key}\n`);
  process.stdout.write(`version=${version}\nkey=${key}\n`);
}
