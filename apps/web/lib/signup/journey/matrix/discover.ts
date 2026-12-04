import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import type { JourneyPortal } from './types';

/**
 * Load every `portals/<id>/index.ts` that exports `portal`. ActiveNet and
 * PerfectMind show up on their own when those directories land. This file
 * does not name them.
 */
let loaded: Promise<JourneyPortal[]> | null = null;

/** Portals are read once. Importing them again after a server has listened deadlocks the loader. */
export function loadPortals(): Promise<JourneyPortal[]> {
  loaded ??= readPortals();
  return loaded;
}

async function readPortals(): Promise<JourneyPortal[]> {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../portals');
  const entries = await readdir(root, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const portals: JourneyPortal[] = [];
  for (const name of names) {
    const href = pathToFileURL(join(root, name, 'index.ts')).href;
    let mod: unknown;
    try {
      mod = await tsImport(href, import.meta.url);
    } catch (err) {
      if (isMissing(err)) continue;
      throw err;
    }
    const portal = asPortal(mod);
    if (portal) portals.push(portal);
  }
  return portals;
}

function asPortal(loaded: unknown): JourneyPortal | null {
  if (!loaded || typeof loaded !== 'object') return null;
  const record = loaded as { portal?: JourneyPortal; default?: JourneyPortal };
  const candidate = record.portal ?? record.default;
  if (!candidate || typeof candidate.start !== 'function' || !candidate.id) return null;
  return candidate;
}

function isMissing(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String(err.code) : '';
  if (code === 'ENOENT' || code === 'ERR_MODULE_NOT_FOUND') return true;
  const message = err instanceof Error ? err.message : '';
  return message.includes('ENOENT') || message.includes('Cannot find module');
}
