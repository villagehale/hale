// No new migration may drop a table or column, truncate, or delete rows.
//
// Historical drops already shipped. They are listed below and nowhere else.
// A later destructive change needs a feature flag and a deprecation cycle,
// and then this list grows in the same change. Rollback notes in `--` comments
// are not migrations.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DRIZZLE_DIR = fileURLToPath(new URL('../../packages/db/drizzle/', import.meta.url));

/** Files that already drop or delete, and are not a new violation. */
export const GRANDFATHERED_DESTRUCTIVE_MIGRATIONS = [
  '0102_legacy_table_drops.sql',
  '0162_drop_voice_relay_claims.sql',
  '0163_drop_retired_auth_tables.sql',
  '0172_activity_history_only.sql',
  '0232_drop_civic_catalog.sql',
];

const DESTRUCTIVE =
  /\bDROP\s+TABLE\b|\bDROP\s+COLUMN\b|\bTRUNCATE(?:\s+TABLE)?\b|\bDELETE\s+FROM\b/i;

/**
 * SQL with block comments and `--` line comments removed.
 * @param {string} source
 */
export function stripSqlComments(source) {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return withoutBlock
    .split('\n')
    .map((line) => {
      const mark = line.indexOf('--');
      return mark === -1 ? line : line.slice(0, mark);
    })
    .join('\n');
}

/**
 * @param {string} source
 * @returns {boolean}
 */
export function isDestructiveMigration(source) {
  return DESTRUCTIVE.test(stripSqlComments(source));
}

/**
 * Migration file names that drop or delete and are not grandfathered.
 * @param {string} [dir]
 * @returns {string[]}
 */
export function newDestructiveMigrations(dir = DRIZZLE_DIR) {
  const allowed = new Set(GRANDFATHERED_DESTRUCTIVE_MIGRATIONS);
  const hits = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.sql')) continue;
    const source = readFileSync(join(dir, name), 'utf8');
    if (!isDestructiveMigration(source)) continue;
    if (!allowed.has(name)) hits.push(name);
  }
  return hits.sort();
}
