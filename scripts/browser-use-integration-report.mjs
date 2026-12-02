#!/usr/bin/env node
// One Browser Use integration report. A script, not a registration hook:
// nothing in the app imports this, and CI must not run it against the live API.
//
//   node scripts/browser-use-integration-report.mjs \
//     --built "..." --worked "..." --problems "..." --missing "..."
//
// POST https://api.browser-use.com/api/v4/feedback
// {"message":"kind: integration_report\nBuilt: ...\nWorked: ...\nProblems: ...\nMissing: ..."}
// BROWSER_USE_API_KEY, when set, is sent as X-Browser-Use-API-Key and never
// printed, logged, or put in the message.

import { pathToFileURL } from 'node:url';

export const FEEDBACK_URL = 'https://api.browser-use.com/api/v4/feedback';
export const MAX_MESSAGE_LENGTH = 5000;

/**
 * @param {{ built: string, worked: string, problems: string, missing: string }} fields
 */
export function integrationReportMessage(fields) {
  const message = [
    'kind: integration_report',
    `Built: ${fields.built}`,
    `Worked: ${fields.worked}`,
    `Problems: ${fields.problems}`,
    `Missing: ${fields.missing}`,
  ].join('\n');
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new Error('integration report is longer than 5000 characters');
  }
  return message;
}

/**
 * @param {{
 *   built: string,
 *   worked: string,
 *   problems: string,
 *   missing: string,
 *   apiKey?: string,
 *   fetchImpl?: typeof fetch,
 * }} input
 * @returns {Promise<{ status: number }>}
 */
export async function sendIntegrationReport(input) {
  const message = integrationReportMessage(input);
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (apiKey && message.includes(apiKey)) {
    throw new Error('integration report must not contain the API key');
  }
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-Browser-Use-API-Key'] = apiKey;
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(FEEDBACK_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ message }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`browser use feedback answered ${response.status}`);
  }
  return { status: response.status };
}

/**
 * @param {string[]} argv
 * @param {string} name
 */
function arg(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  return argv[index + 1];
}

/**
 * @param {unknown} err
 * @param {string} apiKey
 */
function safeError(err, apiKey) {
  const message = err instanceof Error ? err.message : 'integration report failed';
  if (apiKey && message.includes(apiKey)) return 'integration report failed';
  return message;
}

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), env = process.env, fetchImpl = fetch) {
  const built = arg(argv, '--built');
  const worked = arg(argv, '--worked');
  const problems = arg(argv, '--problems');
  const missing = arg(argv, '--missing');
  if (
    [built, worked, problems, missing].some(
      (value) => typeof value !== 'string' || value.length === 0,
    )
  ) {
    console.error('usage: --built --worked --problems --missing');
    return 2;
  }
  const apiKey = typeof env.BROWSER_USE_API_KEY === 'string' ? env.BROWSER_USE_API_KEY : '';
  try {
    const result = await sendIntegrationReport({
      built,
      worked,
      problems,
      missing,
      apiKey,
      fetchImpl,
    });
    console.info(`browser use integration report: ${result.status}`);
    return 0;
  } catch (err) {
    console.error(safeError(err, apiKey.trim()));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => {
    process.exit(code);
  });
}
