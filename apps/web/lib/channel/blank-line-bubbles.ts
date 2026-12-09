/**
 * A blank line starts a new bubble. A single newline stays inside the bubble.
 * Same break as toSmsBubbles. Do not split on one newline.
 */
const BLANK_LINE = /\n[^\S\n]*\n\s*/u;

export function splitBlankLineBubbles(text: string): string[] {
  return text
    .split(BLANK_LINE)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** "Village Hale Technologies Inc. made Hale" stays one sentence. */
const SENTENCE_BREAK =
  /(?<!\b(?:Inc|Ltd|Co|Corp|Mr|Mrs|Ms|Dr|St|Jr|Sr|vs|e\.g|i\.e)\.)(?<=[.!?])\s+|\n+/u;

export function sentencePieces(text: string): string[] {
  return text
    .split(SENTENCE_BREAK)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Pack the model's own sentences into at most `cap` bubbles, each at most `max`.
 * A sentence that would pass `max` starts a new bubble. Null when a sentence is
 * itself past `max`, or the sentences need more than `cap` bubbles: nothing is
 * dropped into a long last bubble, and no words are added.
 */
export function fitSentencesToBubbles(text: string, max: number, cap: number): string | null {
  const sentences = sentencePieces(text.replace(/\n+/gu, ' '));
  if (sentences.length === 0 || cap < 1) return null;
  if (sentences.some((sentence) => sentence.length > max)) return null;
  const bubbles: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    const next = current ? `${current} ${sentence}` : sentence;
    if (!current || next.length <= max) {
      current = next;
      continue;
    }
    bubbles.push(current);
    if (bubbles.length >= cap) return null;
    current = sentence;
  }
  if (current) {
    if (current.length > max || bubbles.length >= cap) return null;
    bubbles.push(current);
  }
  if (bubbles.length === 0 || bubbles.length > cap) return null;
  if (bubbles.some((bubble) => bubble.length > max)) return null;
  return bubbles.join('\n\n');
}

/**
 * A sentence past `max`, broken once at a pause the model already wrote (a comma,
 * a colon, "and", "so") so both parts stay at most `max`. Empty when it has no
 * such pause: that sentence is left out, and later ones are kept. No words added.
 */
function clausesUnder(sentence: string, max: number, depth = 0): string[] {
  if (sentence.length <= max) return [sentence];
  if (depth > 2) return [];
  const marks = [', ', '; ', ': ', ' so ', ' and '];
  let best: { left: string; right: string; gap: number } | null = null;
  for (const mark of marks) {
    const word = mark.startsWith(' ');
    let from = 0;
    while (from < sentence.length) {
      const at = sentence.indexOf(mark, from);
      if (at < 0) break;
      const left = sentence.slice(0, word ? at : at + 1).trim();
      const right = sentence.slice(at + (word ? 1 : mark.length)).trim();
      if (left.length > 0 && right.length > 0) {
        const gap = Math.abs(left.length - right.length);
        if (!best || gap < best.gap) best = { left, right, gap };
      }
      from = at + mark.length;
    }
  }
  if (!best) return [];
  return [
    ...clausesUnder(best.left, max, depth + 1),
    ...clausesUnder(best.right, max, depth + 1),
  ];
}

/**
 * The model's own sentences, packed into at most `cap` bubbles of at most `max`.
 * Used after one shorter rewrite still does not fit, so the turn is sent. A
 * sentence past `max` is split at a pause the model wrote, or left out. Later
 * sentences are kept. No words are added, and no bubble runs past `max`. Null
 * when nothing fits.
 */
export function prefixSentencesToBubbles(text: string, max: number, cap: number): string | null {
  const sentences = sentencePieces(text.replace(/\n+/gu, ' ')).flatMap((sentence) =>
    clausesUnder(sentence, max),
  );
  if (sentences.length === 0 || cap < 1 || max < 1) return null;
  const bubbles: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > max) continue;
    const next = current ? `${current} ${sentence}` : sentence;
    if (!current || next.length <= max) {
      current = next;
      continue;
    }
    if (bubbles.length + 1 >= cap) break;
    bubbles.push(current);
    current = sentence;
  }
  if (current && bubbles.length < cap && current.length <= max) bubbles.push(current);
  if (bubbles.length === 0 || bubbles.some((bubble) => bubble.length > max)) return null;
  return bubbles.join('\n\n');
}

/**
 * A sentence past `max`, broken at a pause the model already wrote, when both
 * sides stay at most `max`. The sentence itself when it has no such pause.
 * No words are added.
 */
export function pausesOf(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence];
  const parts = clausesUnder(sentence, max);
  if (parts.length > 0 && parts.every((part) => part.length <= max)) return parts;
  return [sentence];
}

/**
 * Pack the model's own sentences into lines of at most `max`. A blank line
 * between lines. A sentence past `max` stays whole. No words are added or dropped.
 */
export function splitSentencesToBubbles(text: string, max: number): string {
  return text
    .split(/(\n+)/u)
    .map((part, index) => {
      if (index % 2 === 1 || part.trim().length <= max) return part;
      const pieces: string[] = [];
      let current = '';
      for (const sentence of sentencePieces(part)) {
        const next = current ? `${current} ${sentence}` : sentence;
        if (current && next.length > max) {
          pieces.push(current);
          current = sentence;
        } else {
          current = next;
        }
      }
      if (current) pieces.push(current);
      return pieces.join('\n\n');
    })
    .join('');
}
