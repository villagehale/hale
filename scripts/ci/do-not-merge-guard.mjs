// Fails the required CI check for a pull request into main that is marked held.
// The workflow passes the title, body, and label names through the environment.
// This file never reads a shell interpolation of the pull request body.

import { pathToFileURL } from 'node:url';

const MARKER = /do[- ]+not[- ]+merge/i;
const LABEL = 'do-not-merge';

/**
 * @param {string | undefined} raw JSON from `toJson` of the label names, or empty.
 * @returns {string[]}
 */
export function parseLabelNames(raw) {
  if (raw == null || raw === '' || raw === 'null') return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Could not read pull request labels.');
  }
  if (typeof parsed === 'string') return [parsed];
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => {
    if (typeof entry === 'string') return [entry];
    if (entry && typeof entry === 'object' && typeof entry.name === 'string') return [entry.name];
    return [];
  });
}

/**
 * @param {{
 *   eventName?: string,
 *   base?: string,
 *   title?: string,
 *   body?: string,
 *   labels?: string[],
 * }} input
 * @returns {string | null} One line, or null when the pull request may proceed.
 */
export function doNotMergeReason({
  eventName = '',
  base = '',
  title = '',
  body = '',
  labels = [],
} = {}) {
  if (eventName !== 'pull_request' || base !== 'main') return null;
  /** @type {string[]} */
  const hits = [];
  if (MARKER.test(title)) hits.push('title');
  if (MARKER.test(body)) hits.push('body');
  const labeled = labels.some((name) => String(name).trim().toLowerCase() === LABEL);
  if (labeled) hits.push('label');
  if (hits.length === 0) return null;
  return `DO NOT MERGE: pull request into main is blocked (${hits.join(', ')}).`;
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
  const reason = doNotMergeReason({
    eventName: process.env.GITHUB_EVENT_NAME ?? '',
    base: process.env.PR_BASE ?? '',
    title: process.env.PR_TITLE ?? '',
    body: process.env.PR_BODY ?? '',
    labels,
  });
  if (!reason) return;
  console.error(`::error::${reason}`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
