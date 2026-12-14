import { sentencePieces } from '~/lib/channel/blank-line-bubbles';
import { hasLinkShape } from '~/lib/format/link-shape';

/**
 * Sentences first. A sentence past `max` breaks at a pause the model wrote
 * (a comma, a semicolon, a colon, a dash), then at a word. A break never lands
 * inside a name, a URL, or a number. A token with no safe break stays whole.
 * Nothing is added or dropped.
 */

const CLAUSE_MARKS = [', ', '; ', ': ', ' — ', ' – ', ' - '] as const;

function clausesWithin(sentence: string, max: number, depth = 0): string[] {
  if (sentence.length <= max) return [sentence];
  if (depth > 8) return [sentence];
  const spans = atomicSpans(sentence);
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
      // A dash or comma inside a program name, a time, or a place is not a clause.
      if (markBreaksAtomic(spans, at, mark)) {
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

function isNumberWord(word: string): boolean {
  const core = word.replace(/^[^\p{N}$]+|[^\p{N}%]+$/gu, '');
  if (!/\d/u.test(core)) return false;
  return (
    /^\$?\d[\d,.:]*\d?%?$/u.test(core) ||
    /^\d+(?:[-–]\d+)+$/u.test(core) ||
    /^\d{1,2}:\d{2}(?:[-–]\d{1,2}:\d{2})?$/u.test(core)
  );
}

function isMeridiem(word: string): boolean {
  return /^(?:AM|PM)$/iu.test(coreLetters(word));
}

function isDashToken(word: string): boolean {
  return /^[-–—]$/u.test(word);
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
    if (hasLinkShape(word.word) || isNumberWord(word.word)) {
      let end = word.end;
      let consumed = index + 1;
      const next = words[index + 1];
      if (next && isMeridiem(next.word) && text.slice(word.end, next.start).trim() === '') {
        end = next.end;
        consumed = index + 2;
      }
      spans.push({ start: word.start, end });
      index = consumed;
      continue;
    }
    if (isNameWord(word.word)) {
      let next = index + 1;
      while (next < words.length) {
        const prev = words[next - 1];
        const current = words[next];
        if (!prev || !current) break;
        if (isDashToken(current.word)) {
          const after = words[next + 1];
          if (after && isNameWord(after.word)) {
            next += 2;
            continue;
          }
          break;
        }
        const gap = text.slice(prev.end, current.start);
        if (isNameWord(current.word) && (gap.trim() === '' || /^[ \t]*[-–—][ \t]*$/u.test(gap))) {
          next += 1;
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

/** A clause mark that lands inside a name, a URL, a time, or just before a place name. */
function markBreaksAtomic(spans: readonly Span[], at: number, mark: string): boolean {
  const end = at + mark.length;
  if (spans.some((span) => at < span.end && end > span.start)) return true;
  if (!mark.startsWith(',')) return false;
  return spans.some((span) => span.start === end);
}

/** The space before a place name that the previous bubble would leave behind a comma. */
function spaceBeforeListedName(text: string, cut: number, spans: readonly Span[]): boolean {
  if (text[cut] !== ' ') return false;
  if (!spans.some((span) => span.start === cut + 1)) return false;
  return /,\s*$/u.test(text.slice(0, cut));
}

/** The cut would leave a single word as its own bubble ("swim" | "lessons."). */
function oneWordTail(text: string, cut: number): boolean {
  const right = text.slice(cut + 1).trim();
  return right.length > 0 && !/\s/u.test(right);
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
  let onlyTail = -1;
  const limit = Math.min(max, text.length - 1);
  for (let index = limit; index > 0; index -= 1) {
    if (
      text[index] === ' ' &&
      !spaceInsideSpan(spans, index) &&
      !spaceBeforeListedName(text, index, spans)
    ) {
      if (oneWordTail(text, index)) {
        if (onlyTail < 0) onlyTail = index;
        continue;
      }
      cut = index;
      break;
    }
  }
  if (cut <= 0) cut = onlyTail;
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
