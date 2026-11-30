/**
 * VIL-841 · where a name starts and ends in text. The one boundary for everything that
 * withholds, redacts or scrubs a child's name (rule #1).
 *
 * "Not a letter or a digit on either side" holds for English and lets a name out of every
 * sentence whose language writes it joined to the words around it: 带Emma去游泳, Emmaちゃん,
 * 陈美玲钢琴演奏会, 민지가, לEmma. A name ends where its own alphabet does. A digit does not
 * lengthen it (Leo5岁), unless it is one letter (the K of a postal code).
 *
 * Around a name of two letters or more every boundary is a letter, so nothing that a boundary
 * of letters, or of letters and digits, found is lost.
 */

/** Scripts written with no space around words. ー and the half-width voicing marks have no
 * script of their own and belong to kana. */
const UNSPACED_CHARACTERS =
  '[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}]|(?=\\p{L})[\\p{scx=Hiragana}\\p{scx=Katakana}]';
const UNSPACED_LETTER = `(?=\\p{L})(?:${UNSPACED_CHARACTERS})`;
const UNSPACED = new RegExp(UNSPACED_CHARACTERS, 'u');

const letterOf = (script: string) => `(?=\\p{L})\\p{sc=${script}}`;

/**
 * Alphabets written with spaces that attach a particle before a name: "and", "to", "from",
 * "when". Only those a person's name takes, so the article (הגל, النور) and "like" in Hebrew
 * (כדור) are not here. With two letters only "and" and "to", or the name is in כבר and שלי.
 */
const PARTICLES: Record<string, { two: string; more: string }> = {
  Hebrew: { two: 'ו?ל?', more: 'ו?(?:כש|ש)?[לבמ]?' },
  Arabic: { two: 'و?ل?', more: '[وف]?[بلك]?' },
};

const SPACED = [
  ...['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Georgian', 'Ethiopic', 'Devanagari', 'Bengali'],
  ...['Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala'],
  ...Object.keys(PARTICLES),
].map((script) => ({ script, letter: letterOf(script), has: new RegExp(letterOf(script), 'u') }));

const OTHER_LETTER = `(?!${UNSPACED_LETTER})\\p{L}`;
/** What ends a syllable of Korean text in decomposed form: 민지 is not the start of 민진. */
const FINAL_JAMO = '[\\u11A8-\\u11FF\\uD7CB-\\uD7FB]';

const literal = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const lettersIn = (name: string) => name.normalize('NFC').match(/\p{L}/gu)?.length ?? 0;

/** The alphabet the name begins or ends with, and what beside it makes a longer word. */
function edge(character: string, letters: number): { script?: string; longer: string | null } {
  if (UNSPACED.test(character)) return { longer: letters > 1 ? null : UNSPACED_LETTER };
  const spaced = SPACED.find(({ has }) => has.test(character));
  // A point or a digit ends a name by itself (J.D.). After one initial not (A. in a.m.).
  if (!spaced && letters > 1 && !/\p{L}/u.test(character)) return { longer: null };
  const longer = spaced?.letter ?? OTHER_LETTER;
  return { script: spaced?.script, longer: letters > 1 ? longer : `(?:${longer}|\\p{N})` };
}

/**
 * The source of a RegExp that finds `name` where it stands as a name. The `u` flag is
 * required. The caller trims the name and passes none that is empty.
 *
 * A name in a script with no spaces, or with one such letter in it, stands wherever it is
 * written, except a single letter: 明 and 준 are in half the words there are.
 */
export function nameSource(name: string): string {
  const letters = lettersIn(name);
  if (UNSPACED.test(name) && letters > 1) return `${literal(name)}(?!${FINAL_JAMO})`;
  const first = edge(/\P{M}/u.exec(name)?.[0] ?? name, letters);
  const last = edge(/\P{M}(?=\p{M}*$)/u.exec(name)?.[0] ?? name, letters);
  const particles = PARTICLES[first.script ?? ''];
  const allowed = particles && (letters > 2 ? particles.more : letters > 1 ? particles.two : '');
  const before = particles
    ? `(?<=(?<!${first.longer})${allowed})`
    : first.longer && `(?<!${first.longer})`;
  return `${before ?? ''}${literal(name)}${last.longer ? `(?!${last.longer})` : ''}`;
}

/**
 * {@link nameSource} for a caller that would rather lose a word than say a name: a search
 * query, or a title with one known child on it. One letter of a script with no spaces
 * counts wherever it is written too.
 */
export function nameAnywhereSource(name: string): string {
  return UNSPACED.test(name) ? literal(name) : nameSource(name);
}

/** {@link nameSource} of every name, in one reading, so that what replaces one cannot hide the
 * name beside it. Longest first, or はる would take the start of はるか. */
export function namesSource(names: readonly string[]): string {
  return [...names]
    .sort((a, b) => b.length - a.length)
    .map(nameSource)
    .join('|');
}

/**
 * Names of two letters or more where no ASCII letter, digit or underscore lengthens them: one
 * pattern, or none when no name is that long. A second reading beside {@link nameSource}, for
 * the redactor, the gates behind it and the stamps, which would rather lose a word: it finds a
 * name with an ending or an elided word joined to it when either has an accent (Zoés, dÉmile,
 * Davidův). It is the reading they had before, so nothing they found is lost. A pattern of its
 * own because the u flag would make ſ and K word characters.
 */
export function asciiWords(names: readonly string[], flags: 'gi' | 'i'): RegExp[] {
  const words = names.filter((name) => lettersIn(name) > 1).sort((a, b) => b.length - a.length);
  if (words.length === 0) return [];
  return [new RegExp(`\\b(?:${words.map(literal).join('|')})\\b`, flags)];
}

/** Whether `text` names `name`, by either reading. */
export function holdsName(text: string, name: string): boolean {
  return [new RegExp(nameSource(name), 'iu'), ...asciiWords([name], 'i')].some((reading) =>
    reading.test(text),
  );
}

/**
 * `text` less all that any of `readings` finds in it. Each reads the text as it was, and what
 * two of them find of the same letters goes as one: taking out what one found (Roy) would hide
 * what another would find (dÉmile Roy).
 */
export function replaceFound(
  text: string,
  readings: readonly RegExp[],
  replacement: (found: string) => string,
): string {
  const spans: { start: number; end: number }[] = [];
  for (const { index, 0: found } of readings
    .flatMap((reading) => [...text.matchAll(reading)])
    .sort((a, b) => a.index - b.index)) {
    const last = spans.at(-1);
    const end = index + found.length;
    if (last && index < last.end) last.end = Math.max(last.end, end);
    else spans.push({ start: index, end });
  }
  let read = '';
  let at = 0;
  for (const { start, end } of spans) {
    read += text.slice(at, start) + replacement(text.slice(start, end));
    at = end;
  }
  return read + text.slice(at);
}

/** A name's runs of one kind of writing: "Mia美玲" is written "Mia" and "美玲". */
const KINDS = [UNSPACED_LETTER, ...Object.keys(PARTICLES).map(letterOf)];
const RUN = new RegExp(
  [...KINDS.map((kind) => `(?:${kind})+`), `(?:(?!${KINDS.join('|')})\\S)+`].join('|'),
  'gu',
);

export function scriptRuns(word: string): string[] {
  return word.match(RUN) ?? [];
}
