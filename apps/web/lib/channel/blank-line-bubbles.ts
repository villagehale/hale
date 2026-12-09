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
