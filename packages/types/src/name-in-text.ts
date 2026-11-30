/**
 * VIL-841 · where a name starts and ends in text. The one boundary for everything that
 * withholds, redacts or scrubs a child's name (rule #1).
 *
 * "Not a letter or a digit on either side" holds for English and lets a name out of every
 * sentence whose language writes it joined to the words around it: 带Emma去游泳, Emmaちゃん,
 * 陈美玲钢琴演奏会, 민지가, לEmma. A name ends where its own alphabet does, and in a script
 * that joins a name to other words it stands wherever it is written. A digit does not
 * lengthen a name either (Leo5岁).
 */

/** Scripts that write a name joined to its neighbours: no spaces, or a particle or a prefix
 * with none. */
const JOINED =
  '[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}\\p{sc=Arabic}\\p{sc=Hebrew}]';
const JOINED_CHARACTER = new RegExp(JOINED, 'u');
const LATIN_CHARACTER = /\p{sc=Latin}/u;

/** What must not stand beside a name that begins or ends with this character. */
function longerWord(edge: string): string | null {
  if (JOINED_CHARACTER.test(edge)) return null;
  return LATIN_CHARACTER.test(edge) ? '\\p{sc=Latin}' : `(?!${JOINED})\\p{L}`;
}

/**
 * The source of a RegExp that finds `name` where it stands as a name. The `u` flag is
 * required. The caller trims the name and passes none that is empty.
 */
export function nameSource(name: string): string {
  const characters = [...name];
  const before = longerWord(characters[0] as string);
  const after = longerWord(characters.at(-1) as string);
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `${before ? `(?<!${before})` : ''}${literal}${after ? `(?!${after})` : ''}`;
}

/** A name's runs of one kind of writing: "Mia美玲" is written "Mia" and "美玲". */
const RUN = new RegExp(`${JOINED}+|(?:(?!${JOINED})\\S)+`, 'gu');

export function scriptRuns(word: string): string[] {
  return word.match(RUN) ?? [];
}

export function isJoinedScript(run: string): boolean {
  return JOINED_CHARACTER.test(run);
}
