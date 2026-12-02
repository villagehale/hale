/**
 * ONE MATCHER FOR A POSTAL CODE OR A ZIP IN FREE TEXT (VIL-592), for every place that
 * takes one out before text leaves Hale: the search queries (intake, medical, general
 * answer, activity), the trace mask, and the reply check that refuses an invented place.
 * Each of those once carried its own copy, every copy held the Canadian shapes, and none
 * held a bare US ZIP, so "swim near 98101" went to the search provider as typed.
 *
 * WHAT IT HOLDS: a Canadian postal code, whole or as its first three characters (the
 * forward sortation area), and a US ZIP, as five digits or ZIP+4.
 *
 * A BARE FIVE DIGITS IS A ZIP unless it reads as money: after a currency sign, before a
 * currency word, or as part of a decimal or a comma-grouped figure ("12,345"). Rule #1
 * sets the direction: an unseparated five-digit count ("10000 steps") loses its figure in
 * a search query, which costs a search term, and the other way costs a family's ZIP. A
 * figure grouped by spaces with five digits in one group ("123 456 78901", "99999 0000")
 * goes whole, never cut in two.
 *
 * A COMMA BETWEEN TWO FIVE-DIGIT RUNS IS A LIST ("98101,98102"), not a figure: a decimal
 * comma has at most four digits after it, and a thousands group has three on each side.
 *
 * EVERY PATTERN READS ONE SHAPE OF THE TEXT ({@link oneShape}): a full-width or other
 * script's digit is the digit, an accented letter is the letter, any space is a space,
 * any dash is a hyphen, and a zero-width character is not there at all. A ZIP typed one
 * digit at a time with one space, dot or dash between ("9 8 1 0 1") is still a ZIP, so
 * is one split once by a space into three and two or two and three ("981 01"; one and
 * four is a date, "March 3 2027"), and so is one glued to a word ("near98101"). A whole
 * Canadian code is the same: glued to a word on either side ("nearK7L 3N6",
 * "K7L3N6please") or typed one character at a time ("K 7 L 3 N 6"). A bare forward
 * sortation area is three characters, which ordinary words and ids hold, so it is read
 * only standing alone. What is handed on is the text as it was typed, less what a
 * pattern took out.
 *
 * An email address and a phone number are read the same way ({@link CONTACT_TOKENS}).
 *
 * Here and not in apps/web, so the worker's redactor uses the same matcher.
 */

const CURRENCY_BEFORE = '(?<![$€£¥¢]\\s?)';
const NOT_A_FIGURE_BEFORE = '(?<!\\d)(?<!(?<!\\d)\\d{1,4}[.,])';
const NOT_A_FIGURE_AFTER = '(?!\\d)(?![.,]\\d{1,4}(?!\\d))';
const CURRENCY_AFTER = '(?!\\s*(?:dollars?|bucks|usd|cad)\\b)';
/**
 * Never start at the third or later group of a space-separated digit run. A match from
 * there is also a match from the group before it, which the guards always let start, so
 * this changes no match. Without it each group rescans the rest of the run (quadratic).
 */
const NOT_THIRD_GROUP = '(?<!\\d \\d+ )';
const ONE_DIGIT_GAP = '[ .-]';

const CHARACTER_GAP = '[ .-]?';

export const CANADIAN_POSTAL = new RegExp(
  `(?<!\\p{N}${CHARACTER_GAP})[a-z]${CHARACTER_GAP}\\d${CHARACTER_GAP}[a-z]${CHARACTER_GAP}\\d${CHARACTER_GAP}[a-z]${CHARACTER_GAP}\\d(?!${CHARACTER_GAP}\\p{N})`,
  'giu',
);

export const PLACE_TOKENS: readonly RegExp[] = [
  CANADIAN_POSTAL,
  /(?<![\p{L}\p{N}])[a-z]\d[a-z](?![\p{L}\p{N}])/giu, // Canadian FSA
  new RegExp(
    `${NOT_THIRD_GROUP}${CURRENCY_BEFORE}${NOT_A_FIGURE_BEFORE}(?:\\d+ )*\\d{5}(?:-\\d{4})?(?: \\d+)*${NOT_A_FIGURE_AFTER}${CURRENCY_AFTER}`,
    'gi',
  ), // US ZIP or ZIP+4, digits together, with any figure grouped around it by spaces
  new RegExp(
    `${CURRENCY_BEFORE}(?<!\\d${ONE_DIGIT_GAP}?)\\d(?:${ONE_DIGIT_GAP}\\d){4}(?!${ONE_DIGIT_GAP}?\\d)${CURRENCY_AFTER}`,
    'gi',
  ), // US ZIP, one digit at a time
  new RegExp(
    `${CURRENCY_BEFORE}(?<!\\d${ONE_DIGIT_GAP}?)(?:\\d{3} \\d{2}|\\d{2} \\d{3})(?!${ONE_DIGIT_GAP}?\\d)${CURRENCY_AFTER}`,
    'gi',
  ), // US ZIP split once by a space, three and two or two and three
];

/**
 * An email address, and a phone number or any long run of digits (an account or a health
 * card number), on the same shape as a place: a full-width @ is an @, and a digit of any
 * script is a digit.
 */
export const CONTACT_TOKENS: readonly RegExp[] = [
  /[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,
  /\+?\d[\d\s.-]{7,}\d/g,
  /(?<!\d)\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g, // North American, area code in brackets
];

const ANY_DASH = /[\p{Dash_Punctuation}−]/gu;
const ANY_DIGIT = /\p{Decimal_Number}/gu;
const ANY_SPACE = /\s/gu;
const NOT_SEEN = /[\p{Format}\p{Mark}]/gu;

/**
 * A decimal digit of any script as the ordinary one. Unicode lays each script's digits out
 * as ten code points in a row, zero first, so a digit's value is how far it stands from
 * the start of its row.
 */
function ordinaryDigit(digit: string): string {
  let below = 0;
  let point = (digit.codePointAt(0) as number) - 1;
  while (point >= 0 && String.fromCodePoint(point).match(ANY_DIGIT) !== null) {
    below += 1;
    point -= 1;
  }
  return String(below % 10);
}

/**
 * One character as every pattern reads it: its compatibility form without its accents
 * (Unicode NFKD less every mark, so a full-width digit is the digit, Ź is Z, and a keycap
 * 9 is 9), with any space as a space, any dash or minus sign as a hyphen, and a digit of
 * any script as the ordinary one. A character that is never seen (a zero-width space or
 * joiner, a soft hyphen, a combining accent typed on its own) has no shape at all, so one
 * typed inside a code does not split it. Case is left as typed: every place and contact
 * pattern reads either case.
 */
function oneShape(char: string): string {
  return char
    .normalize('NFKD')
    .replace(NOT_SEEN, '')
    .replace(ANY_SPACE, ' ')
    .replace(ANY_DASH, '-')
    .replace(ANY_DIGIT, ordinaryDigit);
}

interface ShapedChar {
  char: string;
  /** Where the shape of this character starts in the joined shape. */
  at: number;
  shape: string;
}

function shaped(text: string): ShapedChar[] {
  let at = 0;
  return Array.from(text, (char) => {
    const shape = oneShape(char);
    const entry = { char, at, shape };
    at += shape.length;
    return entry;
  });
}

/** `text` as every pattern here reads it ({@link oneShape}), for a caller with its own
 * pattern over the same reading (format/contact-shape.ts reads phones on it). */
export function inShape(text: string): string {
  return shaped(text)
    .map((c) => c.shape)
    .join('');
}

/** The spans of a shape, in order, as the runs of typed characters they were read from. */
function typedRuns(
  chars: readonly ShapedChar[],
  spans: Iterable<readonly [start: number, end: number]>,
): ShapedChar[][] {
  const runs: ShapedChar[][] = [];
  // Spans arrive in order and a character's end never moves back, so one forward walk
  // finds every run.
  let first = 0;
  for (const [start, end] of spans) {
    while (
      first < chars.length &&
      (chars[first] as ShapedChar).at + (chars[first] as ShapedChar).shape.length <= start
    ) {
      first += 1;
    }
    const run: ShapedChar[] = [];
    for (let i = first; i < chars.length && (chars[i] as ShapedChar).at < end; i += 1) {
      run.push(chars[i] as ShapedChar);
    }
    runs.push(run);
  }
  return runs;
}

const joinedShape = (chars: readonly ShapedChar[]) => chars.map((c) => c.shape).join('');

function* matchedSpans(shape: string, pattern: RegExp): Iterable<readonly [number, number]> {
  for (const match of shape.matchAll(pattern)) yield [match.index, match.index + match[0].length];
}

/** Each match of `pattern` on the shape, as the run of typed characters it was read from. */
function matchedRuns(chars: readonly ShapedChar[], pattern: RegExp): ShapedChar[][] {
  return typedRuns(chars, matchedSpans(joinedShape(chars), pattern));
}

/**
 * `text` less what `pattern` matches on its shape, each match replaced by `replacement`
 * once. Every character any part of a match was read from goes with it.
 */
export function redactInShape(text: string, pattern: RegExp, replacement: string): string {
  return redactSpans(text, (shape) => matchedSpans(shape, pattern), replacement);
}

/** {@link redactInShape} for a reader that is not one pattern: the spans it finds, in order. */
export function redactSpans(
  text: string,
  spansOf: (shape: string) => Iterable<readonly [start: number, end: number]>,
  replacement: string,
): string {
  const chars = shaped(text);
  // A character two matches share belongs to the first.
  const owner = new Map<ShapedChar, ShapedChar[]>();
  for (const run of typedRuns(chars, spansOf(joinedShape(chars)))) {
    for (const c of run) if (!owner.has(c)) owner.set(c, run);
  }
  let scrubbed = '';
  let inside: ShapedChar[] | undefined;
  for (const c of chars) {
    const run = owner.get(c);
    if (run === undefined) scrubbed += c.char;
    else if (run !== inside) scrubbed += replacement;
    inside = run;
  }
  return scrubbed;
}

/** `text` with every postal code and ZIP replaced by `replacement`. */
export function scrubPlaceTokens(text: string, replacement: string): string {
  return PLACE_TOKENS.reduce((acc, pattern) => redactInShape(acc, pattern, replacement), text);
}

/** `text` with every email address and phone number replaced by `replacement`. */
export function scrubContactTokens(text: string, replacement: string): string {
  return CONTACT_TOKENS.reduce((acc, pattern) => redactInShape(acc, pattern, replacement), text);
}

/** Every postal code and ZIP in `text`, as it was typed, in the order typed. */
export function placeTokensIn(text: string): string[] {
  const chars = shaped(text);
  return PLACE_TOKENS.flatMap((pattern) => matchedRuns(chars, pattern))
    .sort((a, b) => (a[0] as ShapedChar).at - (b[0] as ShapedChar).at)
    .map((run) => run.map((c) => c.char).join(''));
}
