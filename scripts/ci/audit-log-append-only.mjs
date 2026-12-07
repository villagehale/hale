// audit_log is append-only. Production code does not update or delete it.
// Tests may clear rows. PIPEDA access depends on the production trail.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const UPDATE_CALL = /\b(?:update|delete)\s*\(\s*auditLog\b/;
const UPDATE_SQL = /\bUPDATE\s+"?audit_log"?\b/i;
const DELETE_SQL = /\bDELETE\s+FROM\s+"?audit_log"?\b/i;

/**
 * @param {string} line
 * @returns {boolean}
 */
export function isAuditMutation(line) {
  return UPDATE_CALL.test(line) || UPDATE_SQL.test(line) || DELETE_SQL.test(line);
}

/**
 * @param {string} path
 * @returns {boolean}
 */
export function isProductionPath(path) {
  const normalized = path.replaceAll('\\', '/');
  if (normalized.includes('.test.') || normalized.includes('.spec.')) return false;
  if (normalized.startsWith('scripts/ci/audit-log-append-only')) return false;
  if (normalized.startsWith('apps/worker/evals/cache/')) return false;
  return /\.(ts|tsx|js|mjs|sql)$/.test(normalized);
}

/**
 * Tracked production lines that update or delete audit_log.
 * `git grep` exit 1 means no hits.
 * @param {string} [root]
 * @returns {string[]}
 */
export function auditMutationHits(root = REPO_ROOT) {
  let out = '';
  try {
    out = execFileSync(
      'git',
      ['grep', '-n', '-I', '-e', 'auditLog', '-e', 'audit_log', '--', ':!apps/worker/evals/cache'],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      },
    );
  } catch (error) {
    if (error && error.status === 1) return [];
    throw error;
  }
  const hits = [];
  for (const line of out.split('\n')) {
    if (line.length === 0) continue;
    const split = line.indexOf(':');
    if (split === -1) continue;
    const path = line.slice(0, split);
    const rest = line.slice(split + 1);
    if (!isProductionPath(path)) continue;
    if (isAuditMutation(rest)) hits.push(line);
  }
  return hits;
}
