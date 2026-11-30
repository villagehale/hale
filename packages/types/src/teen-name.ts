import { isJoinedScript, nameSource, scriptRuns } from './name-in-text.js';

/**
 * VIL-634 · the one teen-name matcher. Every gate that hides a teen's title or
 * text uses {@link namesAny}: NFKD fold, combining marks and format characters
 * dropped, every name part of two or more letters, where it stands as a name
 * ({@link nameSource}).
 *
 * It scans the string it is given. Callers that walk an object decide which
 * strings to pass; {@link namesAnyIn} in memory-context walks values (and, for
 * memory facts, keys) so a nested field cannot hide a name.
 *
 * Over-matching a common word only withholds more, which is the safe direction
 * for rule #1. A child whose stored name equals an enum value is one row in the
 * evasion table: the matcher does not skip enum-shaped strings.
 */

function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .toLowerCase();
}

/**
 * Every way one part of a name is written. A Chinese or Korean name of three or more
 * characters is also written without its family name, which nothing separates from it.
 */
function waysToWrite(part: string): string[] {
  if (part.length < 2) return [];
  const runs = scriptRuns(part);
  if (runs.length > 1) return [nameSource(part), ...runs.flatMap(waysToWrite)];
  if (!isJoinedScript(part)) return [nameSource(part)];
  const characters = [...part.normalize('NFC')];
  // One character is a word of its own or it is in half the words there are.
  if (characters.length < 2) return [`(?<!\\p{L})${part}(?!\\p{L})`];
  const withoutFamilyName = /^[\p{sc=Han}\p{sc=Hangul}]{3,}$/u.test(characters.join(''))
    ? [1, 2].map((n) => characters.slice(n)).filter((given) => given.length > 1)
    : [];
  return [characters, ...withoutFamilyName].map((written) =>
    nameSource(written.join('').normalize('NFKD')),
  );
}

/**
 * Whether `text` names any of `names`, ignoring case, accents and format
 * characters. Each part of a name counts on its own ("Ana Sofia" is named by
 * "Sofia").
 */
export function namesAny(text: string, names: readonly string[]): boolean {
  if (names.length === 0) return false;
  const haystack = fold(text);
  return names.some((name) =>
    fold(name)
      .split(/[^\p{L}\p{N}]+/u)
      .flatMap(waysToWrite)
      .some((written) => new RegExp(written, 'u').test(haystack)),
  );
}
