/**
 * VIL-918 · the composer tag shared with `sourceCodeFromBody` and the portal
 * `sms:` href. The locked sentence stays byte-identical. A token, when one was
 * minted, rides inside the existing suffix:
 *
 *   `Hey Hale, what's going on?`
 *   `Hey Hale, what's going on? (via earlyon-richmondhill)`
 *   `Hey Hale, what's going on? (via earlyon-richmondhill t_k7m2p9qx4n)`
 *   `Hey Hale, what's going on? (via t_k7m2p9qx4n)`
 *
 * A second word that does not start with `t_` is not this tag. The suffix then
 * does not match, which is what a one-word `(via <code>)` parser already did
 * with a trailing extra word. A `t_` word that is the wrong shape is a tampered
 * token: the source is kept and the token is ignored.
 */

/** Locked English hello. Byte-locked to apps/site `INTAKE_PREFILL`. */
export const TEXT_START_PREFILL_EN = "Hey Hale, what's going on?";

/** Locked French hello. Byte-locked to apps/site `INTAKE_PREFILL_FR`. */
export const TEXT_START_PREFILL_FR = "Salut Hale, qu'est-ce qui se passe?";

export const TEXT_START_PREFILLS = [TEXT_START_PREFILL_EN, TEXT_START_PREFILL_FR] as const;

/** 31 characters. `t_` plus ten of these cannot be read as a source code. */
export const TEXT_START_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const SOURCE_PART = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SOURCE_MAX = 48;
const TOKEN_PART = new RegExp(`^t_[${TEXT_START_ALPHABET}]{10}$`);
/** `(via <code>)` at the end of any line. A tag in the middle of a line does not match. */
const VIA_SUFFIX = /[ \t]*\(via\s+([^)]+)\)[ \t]*\r?$/im;

export function isTextStartPrefill(value: string): boolean {
  return (TEXT_START_PREFILLS as readonly string[]).includes(value);
}

export function isTextStartToken(value: string): boolean {
  return TOKEN_PART.test(value);
}

/** Same shape `parsePortalSourceCode` keeps. The registry check is separate. */
export function isTextStartSource(value: string): boolean {
  return value.length <= SOURCE_MAX && SOURCE_PART.test(value);
}

export interface ViaTag {
  /** The first word, in the case the parent sent, when it has source shape. */
  source: string | null;
  /** Lowercase `t_` token, only when the tag is exactly source-plus-token or token alone. */
  token: string | null;
}

function sourceWord(word: string): string | null {
  return isTextStartSource(word.toLowerCase()) ? word : null;
}

function tokenWord(word: string): string | null {
  const lower = word.toLowerCase();
  return TOKEN_PART.test(lower) ? lower : null;
}

/** A word that was trying to be a token, including one a parent edited. */
function tokenAttempt(word: string): boolean {
  return word.toLowerCase().startsWith('t_');
}

/**
 * The trailing `(via …)` tag, or empty when this is not one.
 * One word: a source, or a token by itself. Two or more words count only when
 * the second starts with `t_`, so an ordinary `(via the park)` still misses.
 */
export function parseViaTag(body: string): ViaTag {
  const match = VIA_SUFFIX.exec(body.trim());
  if (!match) return { source: null, token: null };
  const parts = (match[1] ?? '')
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  const first = parts[0];
  if (!first) return { source: null, token: null };
  if (parts.length === 1) {
    const token = tokenWord(first);
    if (token) return { source: null, token };
    return { source: sourceWord(first), token: null };
  }
  const second = parts[1];
  if (!second || !tokenAttempt(second)) return { source: null, token: null };
  const source = sourceWord(first);
  const token = parts.length === 2 && source ? tokenWord(second) : null;
  return { source, token };
}

export function textStartTokenFromBody(body: string): string | null {
  return parseViaTag(body).token;
}

/**
 * The body the model hears. A lone `t_` tag is removed. A source plus a `t_`
 * word becomes the source tag the parent would have sent with no token. Any
 * other sentence is returned unchanged.
 */
export function bodyWithoutTextStartToken(body: string): string {
  const match = VIA_SUFFIX.exec(body);
  if (!match || match.index === undefined) return body;
  const parts = (match[1] ?? '')
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  const first = parts[0];
  const second = parts[1];
  if (parts.length === 1 && first && tokenAttempt(first)) {
    return `${body.slice(0, match.index).replace(/\s+$/, '')}${body.slice(match.index + match[0].length)}`;
  }
  const parsed = parseViaTag(body);
  if (second && tokenAttempt(second) && parsed.source) {
    return `${body.slice(0, match.index)} (via ${parsed.source})${body.slice(match.index + match[0].length)}`;
  }
  return body;
}

/** The composer sentence plus the tag. A bad source or token is left out. */
export function buildTextStartBody(
  prefill: string,
  source: string | null,
  token: string | null,
): string {
  const parts: string[] = [];
  if (source && isTextStartSource(source)) parts.push(source);
  if (token && isTextStartToken(token)) parts.push(token);
  if (parts.length === 0) return prefill;
  return `${prefill} (via ${parts.join(' ')})`;
}
