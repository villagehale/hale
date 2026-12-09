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
 * Pack the model's own sentences into at most `cap` bubbles. While more than
 * one bubble is still free, a sentence that would pass `max` starts a new
 * bubble. The last bubble keeps whatever is left, even past `max`, so no
 * sentence is dropped. A sentence past `max` stays whole. No words are added.
 */
export function fitSentencesToBubbles(text: string, max: number, cap: number): string {
  const sentences = sentencePieces(text.replace(/\n+/gu, ' '));
  if (sentences.length === 0 || cap < 1) return text.trim();
  const bubbles: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    const next = current ? `${current} ${sentence}` : sentence;
    const slotsLeft = cap - bubbles.length;
    if (current && next.length > max && slotsLeft > 1) {
      bubbles.push(current);
      current = sentence;
    } else {
      current = next;
    }
  }
  if (current) bubbles.push(current);
  return bubbles.join('\n\n');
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
