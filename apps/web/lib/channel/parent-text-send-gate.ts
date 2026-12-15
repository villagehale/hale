import { AsyncLocalStorage } from 'node:async_hooks';
import { connectLinkPrefix } from '~/lib/channel/connect/connect-link';
import { GOOGLE_BUNDLE_LINK } from '~/lib/channel/connect/text-connect';
import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';

/**
 * The send gate. Every parent text passes through the outbound seam
 * (sendLinqParts and editLinqMessage in linq/transport.ts) before any provider
 * fetch. A text the gate blocks is replaced by a safe fallback, never dropped,
 * so the parent is never left in silence.
 *
 * (a) Signup progress. Only the signup handler may tell a parent that signup
 *     or page work is underway, and only inside withSignupRunSend(runId), which
 *     it enters after a signup run id exists. A send the handler marked
 *     'signup_progress' without a run id is replaced. An intake reply the model
 *     itself flagged as a signup ask (signupAsk) is marked 'signup_ask' by
 *     intake and replaced unless a run exists. No word list reads the text.
 * (b) Google connect links: Hale's /connect?...&to=google link and the raw
 *     Google consent URL never go to a parent by text.
 */

export type SignupSendMark =
  | { kind: 'signup_progress'; runId: string | null }
  | { kind: 'signup_ask' };

const marks = new AsyncLocalStorage<SignupSendMark>();

/** Run the send as the signup handler's own progress message for this run id. */
export function withSignupRunSend<T>(runId: string | null, send: () => Promise<T>): Promise<T> {
  return marks.run({ kind: 'signup_progress', runId: runId?.trim() ? runId.trim() : null }, send);
}

/** Run the send for an intake reply whose model output flagged a signup ask and no offer went out. */
export function withSignupAskSend<T>(send: () => Promise<T>): Promise<T> {
  return marks.run({ kind: 'signup_ask' }, send);
}

export type ParentTextBlock = 'google_connect' | 'signup_progress' | 'signup_ask';

/** Sent instead of a blocked Google connect link. */
export const GOOGLE_CONNECT_FALLBACK =
  "I can't send the Google connect link by text. You can connect Gmail and calendar later from your Hale account.";

/** Sent instead of a signup-progress claim that no signup run backs. */
export const SIGNUP_PROGRESS_FALLBACK =
  "I haven't started a sign-up for that yet. Tell me which class and I'll send you the registration page.";

function haleGoogleConnectSpan(body: string): { start: number; end: number } | null {
  const prefix = connectLinkPrefix();
  let from = 0;
  while (from < body.length) {
    const start = body.indexOf(prefix, from);
    if (start === -1) return null;
    const rest = body.slice(start + prefix.length);
    const boundary = rest.search(/[\s#]/);
    const raw = boundary === -1 ? rest : rest.slice(0, boundary);
    const query = raw.replace(/[),.;]+$/, '');
    if (new URLSearchParams(query).get('to') === GOOGLE_BUNDLE_LINK) {
      return { start, end: start + prefix.length + query.length };
    }
    from = start + prefix.length;
  }
  return null;
}

/**
 * Sloane-approved exception to the no-phrase-list rule: a text that claims the
 * registration page is open, a sign-up is underway or signing up, or a sign-up is
 * done, is blocked unless the send is the signup handler's and carries a run id.
 */
const SIGNUP_CLAIM_PATTERNS: readonly RegExp[] = [
  /\bpage\b[^.?!\n]{0,40}\bopen\b/i,
  /\bopen\b[^.?!\n]{0,20}\bpage\b/i,
  /\bsign(?:ing)?[\s-]?up\b[^.?!\n]{0,30}\b(?:underway|in progress|started|going)\b/i,
  /\b(?:underway|started|starting)\b[^.?!\n]{0,30}\bsign(?:ing)?[\s-]?up\b/i,
  /\b(?:i'?m|i am|we'?re|we are|hale is)\s+(?:now\s+)?signing\b/i,
  /\bsigning\s+(?:you|them|him|her|\w+)\s+up\b/i,
  /\bsigning[\s-]?up\b(?!\s*\?)/i,
  /\bsign[\s-]?up\b[^.?!\n]{0,30}\b(?:done|complete|completed|finished|confirmed|went through)\b/i,
  /\b(?:done|completed|finished)\b[^.?!\n]{0,20}\bsign(?:ing)?[\s-]?up\b/i,
  /\b(?:you'?re|you are|they'?re|they are|\w+ is|\w+'s)\s+(?:all\s+)?(?:signed up|registered)\b/i,
];

export function claimsSignupProgress(body: string): boolean {
  return SIGNUP_CLAIM_PATTERNS.some((pattern) => pattern.test(body));
}

export function parentTextBlock(body: string): ParentTextBlock | null {
  if (body.includes(GOOGLE_AUTH_ENDPOINT) || haleGoogleConnectSpan(body)) return 'google_connect';
  const mark = marks.getStore();
  const backedByRun = mark?.kind === 'signup_progress' && Boolean(mark.runId);
  if (!backedByRun && claimsSignupProgress(body)) return 'signup_progress';
  if (!mark) return null;
  if (mark.kind === 'signup_progress' && !mark.runId) return 'signup_progress';
  if (mark.kind === 'signup_ask') return 'signup_ask';
  return null;
}

/** The text to send: the same text, or the safe fallback when the gate blocks it. */
export function gateParentText(body: string): string {
  const block = parentTextBlock(body);
  if (!block) return body;
  console.warn({ block }, 'send gate: parent text replaced by the safe fallback');
  return block === 'google_connect' ? GOOGLE_CONNECT_FALLBACK : SIGNUP_PROGRESS_FALLBACK;
}
