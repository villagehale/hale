import { hasLinkShape } from '~/lib/format/link-shape';

/**
 * Kat length, measured. One phone line is 80 characters. Two lines is 160.
 * A link-only bubble is the page card, not a sentence, so it is not measured.
 * The note is for the model on the next attempt. It is not a parent text.
 */
export const ONE_PHONE_LINE = 80;
export const TWO_PHONE_LINES = 160;

export interface BubbleLengthViolation {
  /** Past two phone lines. Another attempt, then the model's own sentences go out. */
  hard: boolean;
  note: string;
}

function wordBubbles(text: string): string[] {
  return text
    .split(/\n[^\S\n]*\n\s*/)
    .map((bubble) => bubble.replace(/\s+/g, ' ').trim())
    .filter((bubble) => bubble !== '')
    .filter((bubble) => {
      const words = bubble.split(' ').filter((word) => word !== '');
      return !(words.length > 0 && words.every((word) => hasLinkShape(word)));
    });
}

/**
 * Empty when the reply can go out. At least four in five word bubbles have to
 * fit on one line, and none may run past two. A single bubble is the whole
 * reply, so it has to fit on one line.
 */
export function bubbleLengthViolations(text: string): BubbleLengthViolation[] {
  const bubbles = wordBubbles(text);
  if (bubbles.length === 0) return [];
  const out: BubbleLengthViolation[] = [];
  const tooLong = bubbles.filter((bubble) => bubble.length > TWO_PHONE_LINES);
  if (tooLong.length > 0) {
    const longest = tooLong.reduce((a, b) => (a.length >= b.length ? a : b));
    out.push({
      hard: true,
      note: `A bubble is ${longest.length} characters. Two phone lines is ${TWO_PHONE_LINES}. Write it again so none runs past that. Keep the facts. Add none.`,
    });
  }
  const onOneLine = bubbles.filter((bubble) => bubble.length <= ONE_PHONE_LINE).length;
  if (onOneLine * 5 < bubbles.length * 4) {
    out.push({
      hard: false,
      note: `${onOneLine} of ${bubbles.length} bubbles fit on one phone line (${ONE_PHONE_LINE} characters). At least four in five have to. Write it again, shorter, with the same facts and nothing added.`,
    });
  }
  return out;
}

const ABBREVIATION = /(?:^|\s)(?:a\.m|p\.m|e\.g|i\.e|mrs|mr|ms|st|dr|jr|sr)\.$/i;

/** Sentences, without a break after "a.m.", "p.m.", or "St.". */
function sentencesOf(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '。' && ch !== '！' && ch !== '？') {
      continue;
    }
    const next = text[i + 1];
    if (next !== undefined && !/\s/.test(next)) continue;
    if (ch === '.' && ABBREVIATION.test(text.slice(start, i + 1))) continue;
    const sentence = text.slice(start, i + 1).trim();
    if (sentence !== '') out.push(sentence);
    start = i + 1;
    while (start < text.length && /\s/.test(text[start] ?? '')) start += 1;
    i = start - 1;
  }
  const tail = text.slice(start).trim();
  if (tail !== '') out.push(tail);
  return out;
}

/**
 * Where a long sentence can break so both sides stay the model's words.
 * A clause boundary wins. A word boundary is the last resort. -1 means the
 * sentence cannot be broken, and it goes out whole.
 */
function splitPoint(sentence: string): number {
  const points: number[] = [];
  for (let i = 0; i < sentence.length - 1; i += 1) {
    const ch = sentence[i];
    if ((ch === ',' || ch === ';' || ch === ':') && sentence[i + 1] === ' ') points.push(i + 2);
  }
  const lower = sentence.toLowerCase();
  for (const marker of [' and ', ' but ', ' so ', ' et ', ' mais ', ' donc ']) {
    let from = 0;
    while (from < lower.length) {
      const at = lower.indexOf(marker, from);
      if (at < 0) break;
      points.push(at + 1);
      from = at + marker.length;
    }
  }
  const usable = points.filter((at) => {
    const left = sentence.slice(0, at).trim();
    const right = sentence.slice(at).trim();
    return left.length >= 12 && left.length <= TWO_PHONE_LINES && right.length >= 12;
  });
  const clause = usable[usable.length - 1];
  if (clause !== undefined) return clause;
  let space = sentence.lastIndexOf(' ', TWO_PHONE_LINES);
  while (space >= 12) {
    const right = sentence.slice(space + 1).trim();
    if (right.length >= 12) return space + 1;
    space = sentence.lastIndexOf(' ', space - 1);
  }
  return -1;
}

function withinTwoLines(sentence: string): string[] {
  const piece = sentence.trim();
  if (piece === '') return [];
  if (piece.length <= TWO_PHONE_LINES) return [piece];
  const at = splitPoint(piece);
  if (at <= 0) return [piece];
  const left = piece.slice(0, at).trim();
  const right = piece.slice(at).trim();
  if (left === '' || right === '') return [piece];
  return [...withinTwoLines(left), ...withinTwoLines(right)];
}

/**
 * The model's words, broken into bubbles of at most two phone lines, joined
 * with a blank line so the bubble sender keeps them apart. A sentence stays
 * whole when it already fits. A longer one breaks at a clause, then at a word.
 * A single token with nowhere to break is returned whole: sending it is the
 * point, and nothing here invents a word or drops one.
 */
export function fitToTwoPhoneLines(text: string): string {
  const bubbles: string[] = [];
  for (const paragraph of text.split(/\n[^\S\n]*\n\s*/)) {
    const flat = paragraph.replace(/\s+/g, ' ').trim();
    if (flat === '') continue;
    const words = flat.split(' ').filter((word) => word !== '');
    if (words.length > 0 && words.every((word) => hasLinkShape(word))) {
      bubbles.push(flat);
      continue;
    }
    for (const sentence of sentencesOf(flat)) bubbles.push(...withinTwoLines(sentence));
  }
  return bubbles.join('\n\n');
}
