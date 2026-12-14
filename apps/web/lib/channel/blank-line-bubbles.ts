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
 * A sentence stays whole. A comma, a colon, or a space would cut a name
 * ("Agincourt Cmty Rec Centre") or the middle of the sentence.
 */
function piecesUnder(
  sentence: string,
  max: number,
  holdTo = max,
): { parts: string[]; split: boolean; over: boolean } {
  const text = sentence.trim();
  if (text.length === 0) return { parts: [], split: false, over: false };
  if (text.length <= max) return { parts: [text], split: false, over: false };
  const over = text.length > holdTo;
  if (over) {
    console.info(
      { event: 'bubbles_kept', bubbles: 1, cap: 1, split: false, over: true },
      'bubble settle kept the draft',
    );
  }
  return { parts: [text], split: false, over };
}

/**
 * The model's own sentences, packed into bubbles of at most `max`, after one
 * shorter rewrite still does not fit. `cap` is the count the rewrite was asked
 * for. A sentence stays whole past `max` and past `holdTo`. Extra bubbles are
 * kept. Nothing is dropped. Null only when the text is empty. An over-long
 * sentence or a count past `cap` is logged, with no parent words.
 */
export function prefixSentencesToBubbles(
  text: string,
  max: number,
  cap: number,
  holdTo = max,
): string | null {
  const sentences = sentencePieces(text.replace(/\n+/gu, ' '));
  if (sentences.length === 0 || max < 1) return null;
  const pieces: string[] = [];
  let split = false;
  let over = false;
  for (const sentence of sentences) {
    const piece = piecesUnder(sentence, max, holdTo);
    pieces.push(...piece.parts);
    split = split || piece.split;
    over = over || piece.over;
  }
  const bubbles: string[] = [];
  let current = '';
  for (const piece of pieces) {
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
  if (bubbles.length === 0) return null;
  if (split || over || bubbles.length > cap) {
    console.info(
      { event: 'bubbles_kept', bubbles: bubbles.length, cap, split, over },
      'bubble settle kept the draft',
    );
  }
  return bubbles.join('\n\n');
}

/** A sentence stays whole, including one past `max`. No words are added or cut. */
export function pausesOf(sentence: string, max: number): string[] {
  const text = sentence.trim();
  if (text.length === 0) return [];
  if (text.length > max) {
    console.info(
      { event: 'bubbles_kept', bubbles: 1, cap: 1, split: false, over: true },
      'bubble settle kept the draft',
    );
  }
  return [text];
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
