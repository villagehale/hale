import { sentencePieces } from '~/lib/channel/blank-line-bubbles';
import { hasLinkShape } from '~/lib/format/link-shape';

/**
 * Sentences first. A sentence past `max` breaks at a pause the model wrote
 * (a comma, a semicolon, a colon, a dash), then at a word. A break never lands
 * inside a name, a URL, a number, a clock time, or a time range. A token with no safe break stays whole.
 * Nothing is added or dropped.
 */

const CLAUSE_MARKS = [', ', '; ', ': ', ' — ', ' – ', ' - '] as const;

function clausesWithin(sentence: string, max: number, depth = 0): string[] {
  if (sentence.length <= max) return [sentence];
  if (depth > 8) return [sentence];
  let best: { left: string; right: string; gap: number } | null = null;
  for (const mark of CLAUSE_MARKS) {
    let from = 0;
    while (from < sentence.length) {
      const at = sentence.indexOf(mark, from);
      if (at < 0) break;
      if (mark === ', ' && commaInsideNumber(sentence, at)) {
        from = at + mark.length;
        continue;
      }
      if (markJoinsToken(sentence, at, mark)) {
        from = at + mark.length;
        continue;
      }
      const left = sentence.slice(0, at + mark.trimEnd().length).trim();
      const right = sentence.slice(at + mark.length).trim();
      if (/^(?:so|and)\b/iu.test(right)) {
        from = at + mark.length;
        continue;
      }
      if (left.length > 0 && right.length > 0) {
        const gap = Math.abs(left.length - right.length);
        if (!best || gap < best.gap) best = { left, right, gap };
      }
      from = at + mark.length;
    }
  }
  if (!best) return [sentence];
  const parts = [
    ...clausesWithin(best.left, max, depth + 1),
    ...clausesWithin(best.right, max, depth + 1),
  ];
  if (parts.some((part) => part.length > max)) return [sentence];
  return parts;
}

function commaInsideNumber(sentence: string, at: number): boolean {
  const before = sentence[at - 1] ?? '';
  const after = sentence[at + 2] ?? '';
  return /\d/u.test(before) && /\d/u.test(after);
}

function coreLetters(word: string): string {
  return word.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
}

function isNameWord(word: string): boolean {
  const core = coreLetters(word);
  return /^\p{Lu}[\p{L}'’.-]*\p{L}$/u.test(core);
}

function wordBefore(sentence: string, at: number): string {
  const head = sentence.slice(0, at).trimEnd();
  const space = head.lastIndexOf(' ');
  return space < 0 ? head : head.slice(space + 1);
}

function wordAfter(sentence: string, at: number): string {
  const tail = sentence.slice(at).trimStart();
  const space = tail.search(/\s/u);
  return space < 0 ? tail : tail.slice(0, space);
}

/** A hyphen or colon between two capitalized words, or two numbers, is inside the token. */
function markJoinsToken(sentence: string, at: number, mark: string): boolean {
  if (mark !== ' - ' && mark !== ' – ' && mark !== ' — ' && mark !== ': ') return false;
  if (
    (mark === ' - ' || mark === ' – ' || mark === ' — ') &&
    clockBefore(sentence, at) &&
    clockAfter(sentence, at + mark.length)
  ) {
    return true;
  }
  const before = wordBefore(sentence, at);
  const after = wordAfter(sentence, at + mark.length);
  if (isNameWord(before) && isNameWord(after)) return true;
  if (isClockWord(before) && isMeridiem(after)) return true;
  return isNumberWord(before) && isNumberWord(after);
}

/** AM/PM beside a clock. A marker, not a word list. */
function isMeridiem(word: string): boolean {
  const letters = [...word]
    .filter((ch) => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z'))
    .join('')
    .toLowerCase();
  return letters === 'am' || letters === 'pm';
}

function digitsOnly(word: string): string {
  return [...word].filter((ch) => ch >= '0' && ch <= '9').join('');
}

function isClockWord(word: string): boolean {
  if (!isNumberWord(word)) return false;
  const colon = word.indexOf(':');
  if (colon >= 0) {
    const hour = digitsOnly(word.slice(0, colon));
    const minute = digitsOnly(word.slice(colon + 1));
    return hour.length >= 1 && hour.length <= 2 && minute.length === 2;
  }
  const hour = digitsOnly(word);
  return hour.length >= 1 && hour.length <= 2;
}

function clockBefore(sentence: string, at: number): boolean {
  const last = wordBefore(sentence, at);
  const head = sentence.slice(0, at).trimEnd();
  const without = head.slice(0, Math.max(0, head.length - last.length)).trimEnd();
  const prev = without.length > 0 ? wordBefore(without, without.length) : '';
  if (isClockWord(last)) return true;
  return isMeridiem(last) && isClockWord(prev);
}

function clockAfter(sentence: string, at: number): boolean {
  return isClockWord(wordAfter(sentence, at));
}

function isNameJoin(word: string): boolean {
  return word === '-' || word === '–' || word === '—' || word === ':';
}

function isNumberWord(word: string): boolean {
  const core = word.replace(/^[^\p{N}$]+|[^\p{N}%]+$/gu, '');
  if (!/\d/u.test(core)) return false;
  return /^\$?\d[\d,.:]*\d?%?$/u.test(core) || /^\d+(?:[-–]\d+)+$/u.test(core);
}

interface Span {
  start: number;
  end: number;
}

/** A name of two or more words, a URL, or a number. Spaces inside these are not cuts. */
function atomicSpans(text: string): Span[] {
  const spans: Span[] = [];
  const words: { word: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(/\S+/gu)) {
    const word = match[0];
    if (match.index === undefined) continue;
    words.push({ word, start: match.index, end: match.index + word.length });
  }
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (!word) break;
    if (hasLinkShape(word.word)) {
      spans.push({ start: word.start, end: word.end });
      index += 1;
      continue;
    }
    if (isClockWord(word.word)) {
      let next = index + 1;
      const firstMeridiem = words[next];
      if (firstMeridiem && isMeridiem(firstMeridiem.word)) next += 1;
      while (next < words.length) {
        const join = words[next];
        const clock = words[next + 1];
        if (!join || !clock || !isNameJoin(join.word) || !isClockWord(clock.word)) break;
        next += 2;
        const meridiem = words[next];
        if (meridiem && isMeridiem(meridiem.word)) next += 1;
      }
      if (next - index >= 2) {
        const last = words[next - 1];
        if (last) spans.push({ start: word.start, end: last.end });
      }
      index = next;
      continue;
    }
    if (isNameWord(word.word) || isNumberWord(word.word)) {
      const nameRun = isNameWord(word.word);
      let next = index + 1;
      while (next < words.length) {
        const current = words[next];
        if (!current) break;
        const same =
          (nameRun && isNameWord(current.word)) || (!nameRun && isNumberWord(current.word));
        if (same) {
          next += 1;
          continue;
        }
        const followed = words[next + 1];
        const joined =
          followed != null &&
          isNameJoin(current.word) &&
          ((nameRun && isNameWord(followed.word)) || (!nameRun && isNumberWord(followed.word)));
        if (joined) {
          next += 2;
          continue;
        }
        break;
      }
      if (next - index >= 2) {
        const last = words[next - 1];
        if (last) spans.push({ start: word.start, end: last.end });
      }
      index = next;
      continue;
    }
    index += 1;
  }
  return spans;
}

function spaceInsideSpan(spans: readonly Span[], at: number): boolean {
  return spans.some((span) => at > span.start && at < span.end);
}

/**
 * Break `sentence` on spaces so each piece is at most `max`, except a name,
 * URL, number, or other token that has no safe cut, which stays whole.
 */
export function wordsWithin(sentence: string, max: number): string[] {
  const text = sentence.trim();
  if (!text) return [];
  if (text.length <= max) return [text];
  const spans = atomicSpans(text);
  let cut = -1;
  const limit = Math.min(max, text.length - 1);
  for (let index = limit; index > 0; index -= 1) {
    if (text[index] === ' ' && !spaceInsideSpan(spans, index)) {
      cut = index;
      break;
    }
  }
  if (cut <= 0) {
    const lead = spans.find((span) => span.start === 0);
    if (lead && lead.end < text.length) {
      const left = text.slice(0, lead.end).trim();
      const right = text.slice(lead.end).trim();
      if (left && right && left !== text) {
        return [...wordsWithin(left, max), ...wordsWithin(right, max)];
      }
    }
    return [text];
  }
  const left = text.slice(0, cut).trim();
  const right = text.slice(cut).trim();
  if (!left || !right || left === text) return [text];
  return [...(left.length <= max ? [left] : wordsWithin(left, max)), ...wordsWithin(right, max)];
}

function piecesOf(sentence: string, max: number): string[] {
  const clauses = clausesWithin(sentence, max);
  return clauses.flatMap((part) => (part.length <= max ? [part] : wordsWithin(part, max)));
}

/** The model's sentences, packed into bubbles of at most `max`, joined by a blank line. */
export function bubblesWithin(text: string, max: number): string {
  const flat = text
    .replace(/\s*\n+\s*/gu, ' ')
    .replace(/[ \t]+/gu, ' ')
    .trim();
  if (!flat || max < 1) return flat;
  const pieces = sentencePieces(flat).flatMap((sentence) => piecesOf(sentence, max));
  const bubbles: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (!piece) continue;
    if (piece.length > max) {
      if (current) bubbles.push(current);
      bubbles.push(piece);
      current = '';
      continue;
    }
    const next = current ? `${current} ${piece}` : piece;
    if (!current || next.length <= max) {
      current = next;
      continue;
    }
    bubbles.push(current);
    current = piece;
  }
  if (current) bubbles.push(current);
  return bubbles.join('\n\n');
}
