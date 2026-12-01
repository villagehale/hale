// Fails a visible, non-required CI job when a Claude Code (cc) pull request
// changes marketing-site visuals or copy under apps/site.
//
// cc pull requests are recognized by a head branch that starts with `cc/`
// (the current Claude Code convention). Author and other prefixes are ignored,
// so Noah's noah/ and cursor/ site pull requests are never flagged.
//
// Blocked paths: pages and layouts, components, CSS/Tailwind/PostCSS,
// messages/*.json copy, and public or in-app static assets.
// Allowlisted event wiring (apps/site/lib/analytics/**, app/api/analytics/**,
// and analytics components) may land on a cc/ branch only when the pull
// request names a VIL ticket or carries the `site-event-wiring` label
// (set by Noah or Sloane). Tests and other non-visual site files are left
// alone. This file never reads a shell interpolation of the pull request body.

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseLabelNames } from './do-not-merge-guard.mjs';
import { pathsFromNameStatus } from './worker-eval-paths.mjs';

export const ESCAPE_LABEL = 'site-event-wiring';
const TICKET = /\bVIL-\d+\b/i;
const CC_BRANCH = /^(refs\/heads\/)?cc\//i;
const PAGE_FILE =
  /(^|\/)(page|layout|not-found|template|loading|error|default|opengraph-image|twitter-image|icon|apple-icon)\.(tsx|ts|jsx|js)$/;
const STYLE_FILE = /\.(css|scss)$/;
const STYLE_CONFIG = /\/(tailwind|postcss)\.config\.(js|mjs|cjs|ts)$/;
const TEST_FILE = /\.(test|spec)\.(ts|tsx|js|mjs|cjs)$/;
const ASSET_FILE = /\.(png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf|avif)$/;

/**
 * @param {string | undefined} file
 * @returns {string}
 */
export function normalizeRepoPath(file) {
  return String(file ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

/**
 * @param {string | undefined} headRef
 * @returns {boolean}
 */
export function isCcHeadRef(headRef) {
  return CC_BRANCH.test(String(headRef ?? '').trim());
}

/**
 * @param {string | undefined} file
 * @returns {boolean}
 */
export function isEventWiringPath(file) {
  const path = normalizeRepoPath(file);
  if (path.startsWith('apps/site/lib/analytics/')) return true;
  if (path.startsWith('apps/site/app/api/analytics/')) return true;
  if (!path.startsWith('apps/site/components/')) return false;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return /analytics/i.test(base);
}

/**
 * Visible marketing-site UI, layout, CSS, copy, or assets. Event-wiring
 * paths are classified separately and are not visible for this check.
 *
 * @param {string | undefined} file
 * @returns {boolean}
 */
export function isVisibleSitePath(file) {
  const path = normalizeRepoPath(file);
  if (!path.startsWith('apps/site/')) return false;
  if (TEST_FILE.test(path)) return false;
  if (isEventWiringPath(path)) return false;
  if (path.startsWith('apps/site/messages/') && path.endsWith('.json')) return true;
  if (path.startsWith('apps/site/public/')) return true;
  if (STYLE_FILE.test(path) || STYLE_CONFIG.test(path)) return true;
  if (path.startsWith('apps/site/components/')) return true;
  if (path.startsWith('apps/site/app/')) {
    if (path.startsWith('apps/site/app/api/')) return false;
    if (PAGE_FILE.test(path) || ASSET_FILE.test(path)) return true;
    if (path.includes('/og/')) return true;
    if (/\.(tsx|jsx)$/.test(path)) return true;
  }
  return false;
}

/**
 * @param {{ title?: string, body?: string, labels?: string[] }} input
 * @returns {boolean}
 */
export function hasEventWiringEscape({ title = '', body = '', labels = [] } = {}) {
  const labeled = labels.some((name) => String(name).trim().toLowerCase() === ESCAPE_LABEL);
  return labeled || TICKET.test(title) || TICKET.test(body);
}

/**
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export function parseFileList(raw) {
  if (raw == null || raw === '') return [];
  return raw
    .split('\n')
    .map((line) => normalizeRepoPath(line.trim()))
    .filter(Boolean);
}

/**
 * @param {{
 *   eventName?: string,
 *   headRef?: string,
 *   title?: string,
 *   body?: string,
 *   labels?: string[],
 *   files?: string[],
 *   filesRead?: boolean,
 * }} input
 * @returns {string | null} One line, or null when the pull request may proceed.
 */
export function ccSiteVisualsReason({
  eventName = '',
  headRef = '',
  title = '',
  body = '',
  labels = [],
  files = [],
  filesRead = true,
} = {}) {
  if (eventName !== 'pull_request') return null;
  if (!isCcHeadRef(headRef)) return null;
  if (!filesRead) {
    return 'cc site visuals: could not read the pull request file list.';
  }
  const visible = files.filter(isVisibleSitePath);
  const wiring = files.filter(isEventWiringPath);
  if (visible.length > 0) {
    const listed = visible.slice(0, 12).join(', ');
    const more = visible.length > 12 ? ` (+${visible.length - 12} more)` : '';
    return `cc site visuals: marketing-site visuals and copy are owned by Noah and Sloane (Barton rule, Dec 1). cc PRs may not change: ${listed}${more}.`;
  }
  if (wiring.length > 0 && !hasEventWiringEscape({ title, body, labels })) {
    return 'cc site visuals: event wiring under apps/site needs a VIL ticket in the title or body, or the site-event-wiring label.';
  }
  return null;
}

function commitExists(sha) {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function ensureCommit(sha, ref) {
  if (!sha || /^0+$/.test(sha)) return false;
  if (commitExists(sha)) return true;
  if (ref) {
    try {
      execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', ref], { stdio: 'inherit' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`could not fetch ${ref}: ${message}`);
    }
    if (commitExists(sha)) return true;
  }
  try {
    execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', sha], { stdio: 'inherit' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`could not fetch ${sha}: ${message}`);
    return false;
  }
  return commitExists(sha);
}

/**
 * @param {string} base
 * @returns {string[]}
 */
export function listChangedFiles(base) {
  const status = execFileSync('git', ['diff', '--name-status', '--find-renames', base, 'HEAD'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = status.trim() ? status.trim().split('\n') : [];
  return pathsFromNameStatus(lines);
}

function readFilesFromEnv() {
  if (process.env.PR_FILES != null) {
    return { files: parseFileList(process.env.PR_FILES), filesRead: true };
  }
  const base = process.env.BASE_SHA ?? '';
  if (!ensureCommit(base, process.env.BASE_REF ?? '')) {
    return { files: [], filesRead: false };
  }
  try {
    return { files: listChangedFiles(base), filesRead: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`could not diff against ${base}: ${message}`);
    return { files: [], filesRead: false };
  }
}

export function main() {
  let labels;
  try {
    labels = parseLabelNames(process.env.PR_LABELS);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not read pull request labels.';
    console.error(message);
    process.exit(1);
  }
  const { files, filesRead } = readFilesFromEnv();
  const reason = ccSiteVisualsReason({
    eventName: process.env.GITHUB_EVENT_NAME ?? '',
    headRef: process.env.PR_HEAD_REF ?? '',
    title: process.env.PR_TITLE ?? '',
    body: process.env.PR_BODY ?? '',
    labels,
    files,
    filesRead,
  });
  if (!reason) return;
  console.error(`::error::${reason}`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
