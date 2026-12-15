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
 * A sentence. It stays whole, including one past `max`: a comma, a semicolon,
 * or a colon is not a break. `holdTo` above `max` is the only wider bound.
 * Past that, the sentence breaks at the last space before `max`, and that
 * space is not one that would end the piece on a colon. "so" and "and" stay
 * with the words before them. A token with no space stays whole: dropping it,
 * or the sentences after it, is how a turn went silent.
 */
function piecesUnder(
  sentence: string,
  max: number,
  holdTo = max,
): { parts: string[]; split: boolean; over: boolean } {
  if (sentence.length <= max) return { parts: [sentence], split: false, over: false };
  if (sentence.length <= holdTo || holdTo <= max) {
    return { parts: [sentence], split: false, over: sentence.length > holdTo };
  }
  const width = max;
  const parts: string[] = [];
  let rest = sentence.trim();
  let over = false;
  while (rest.length > width) {
    let cut = rest.lastIndexOf(' ', width);
    while (cut > 0 && rest.slice(0, cut).trimEnd().endsWith(':')) {
      cut = rest.lastIndexOf(' ', cut - 1);
    }
    if (cut > 0) {
      const next = rest.slice(cut + 1);
      const gap = next.indexOf(' ');
      const word = (gap < 0 ? next : next.slice(0, gap)).toLowerCase();
      // Same clause. An earlier space keeps "so" and "and" with the words before them.
      if ((word === 'so' || word === 'and') && rest.lastIndexOf(' ', cut - 1) > 0) {
        cut = rest.lastIndexOf(' ', cut - 1);
      }
    }
    if (cut <= 0) {
      parts.push(rest);
      over = true;
      rest = '';
      break;
    }
    const piece = rest.slice(0, cut).trim();
    if (piece.length > 0) parts.push(piece);
    rest = rest.slice(cut + 1).trim();
  }
  if (rest.length > 0) parts.push(rest);
  return { parts, split: true, over };
}

/**
 * The model's own sentences, packed into bubbles. A sentence stays whole,
 * including one past `max`: a comma, a semicolon, or a colon is not a break.
 * `holdTo` defaults to `max`. A caller that passes a higher `holdTo` breaks a
 * sentence past that bound at a space. Extra bubbles are kept, and a token
 * with no space is kept whole. Nothing is dropped. Null only when the text is
 * empty. A split, an over-long sentence, or a count past `cap` is logged,
 * with no parent words.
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
