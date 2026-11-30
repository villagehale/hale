/**
 * PII redaction (rule #1) for the classifier's input (web pipeline/classify.ts, worker
 * agents/classifier.ts), the Google sync payload it enqueues (web integrations/sync.ts),
 * and the shadow eval. Strips family PII from an input
 * before a prompt sees it, and assertNoPII fails CLOSED — if any PII pattern
 * survives, it throws, so the caller drops the input rather than leak it.
 *
 * Over-redacts free text: a false positive (a redacted non-PII token) costs a
 * word; a false negative (leaked PII) violates rule #1. When in doubt, redact.
 */

import { asciiWords, holdsName, namesSource, placeTokensIn, scrubPlaceTokens } from '@hale/types';

/**
 * An address. A match starts at the first character of a run of address characters, or at
 * a + straight after an address, because a domain cannot hold a + and the last match
 * stopped there. Any other start in the run would rescan it (quadratic) and find nothing
 * the first start did not.
 */
export const EMAIL_RE = /(?:(?<![\w.+-])|(?=\+)(?<=@[\w.-]+))[\w.+-]+@[\w-]+\.[\w.-]+/g;
/** What makes the name before it the start of an address, when EMAIL_RE does not know its
 * letters (Éva@…). */
const REST_OF_ADDRESS = '(?:@[\\w-]+\\.[\\w.-]+)*';
// ISO-ish date: YYYY-MM-DD.
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
// NANP phone: optional +1, 3-3-4 with common separators.
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;

function trimmed(names: readonly string[]): string[] {
  return names.map((name) => name?.trim()).filter(Boolean);
}

/**
 * Names and addresses in one reading, whichever starts first: a name in the middle of an
 * address must not break it, and an address must not take half a name ("Mary Ann@…"). Then
 * the names that stand there as words of ASCII letters ({@link asciiWords}).
 */
function redactNames(text: string, names: readonly string[]): string {
  if (names.length === 0) return text;
  const part = new RegExp(`${EMAIL_RE.source}|(?:${namesSource(names)})${REST_OF_ADDRESS}`, 'giu');
  const read = text.replace(part, (found) => (found.includes('@') ? '[EMAIL]' : '[CHILD]'));
  const words = asciiWords(names, 'gi');
  return words ? read.replace(words, '[CHILD]') : read;
}

function redactOnce(text: string, names: readonly string[]): string {
  let out = redactNames(text, names);
  // Email before phone (an email can contain digit runs a phone regex would grab).
  out = out.replace(EMAIL_RE, '[EMAIL]');
  out = out.replace(DATE_RE, '[DATE]');
  out = out.replace(PHONE_RE, '[PHONE]');
  // A postal code or a ZIP by the matcher every search shares, last, so a phone's or a
  // date's digits are already gone.
  return scrubPlaceTokens(out, '[POSTAL]');
}

/** Redact known child names + dates/postal/ZIP/email/phone from free text. */
export function redactText(text: string, knownChildNames: readonly string[]): string {
  const names = trimmed(knownChildNames);
  let out = redactOnce(text, names);
  // Again, because what was taken out may be all that stood against the name beside it.
  for (const _ of names) {
    const again = redactOnce(out, names);
    if (again === out) break;
    out = again;
  }
  return out;
}

/** Deep-redact every string value in a payload, under every key; non-strings pass through.
 * A caller that must keep a provider's own id sets it aside itself (integrations/sync.ts). */
export function redactEventPayload<T>(payload: T, knownChildNames: readonly string[]): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactText(v, knownChildNames);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, walk(val)]));
    }
    return v;
  };
  return walk(payload) as T;
}

/**
 * Fail-closed gate: throws if ANY PII pattern (known name / date / postal / email
 * / phone) survives in `text`. The shadow eval calls this after redaction and
 * DROPS the input on throw, so raw PII can never reach a prompt.
 */
export function assertNoPII(text: string, knownChildNames: readonly string[] = []): void {
  const hits: string[] = [];
  const named = trimmed(knownChildNames).some((name) => holdsName(text, name));
  if (named) hits.push('name');
  if (EMAIL_RE.test(text)) hits.push('email');
  if (placeTokensIn(text).length > 0) hits.push('postal');
  if (DATE_RE.test(text)) hits.push('date');
  if (PHONE_RE.test(text)) hits.push('phone');
  // RegExp with /g is stateful (lastIndex) — reset so a reused instance is clean.
  for (const re of [EMAIL_RE, DATE_RE, PHONE_RE]) re.lastIndex = 0;
  if (hits.length) {
    throw new Error(
      `PII leak — redaction left ${hits.join(', ')} in the input; dropping (rule #1)`,
    );
  }
}
