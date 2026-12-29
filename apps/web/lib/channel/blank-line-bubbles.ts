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
 * A sentence past `max`, broken at a pause the model already wrote (a comma, a
 * semicolon, a colon) so every piece stays at most `max`. "so" and "and" stay
 * inside the sentence: splitting there puts the second half of one clause in
 * the next bubble. The sentence itself when no such split exists: the caller
 * then breaks at spaces and keeps every word. A pause split that cannot land
 * under `max` is not used, because dropping the leftover piece is how a turn
 * lost its words.
 */
function clausesUnder(sentence: string, max: number, depth = 0): string[] {
  if (sentence.length <= max) return [sentence];
  if (depth > 8) return [sentence];
  // A semicolon or colon is the clause break. A comma is used only when neither
  // of those lands every piece under the limit, so a bubble does not end on a comma
  // while a stronger pause is already in the sentence.
  const marks = ['; ', ': ', ', '];
  for (const mark of marks) {
    const word = mark.startsWith(' ');
    let from = 0;
    let markBest: { left: string; right: string; gap: number } | null = null;
    while (from < sentence.length) {
      const at = sentence.indexOf(mark, from);
      if (at < 0) break;
      const left = sentence.slice(0, word ? at : at + 1).trim();
      const right = sentence.slice(at + (word ? 1 : mark.length)).trim();
      // ", so" is one clause. A break there is the second bubble starting with "so".
      if (/^(?:so|and)\b/iu.test(right)) {
        from = at + mark.length;
        continue;
      }
      if (left.length > 0 && right.length > 0) {
        const gap = Math.abs(left.length - right.length);
        if (!markBest || gap < markBest.gap) markBest = { left, right, gap };
      }
      from = at + mark.length;
    }
    if (!markBest) continue;
    const parts = [
      ...clausesUnder(markBest.left, max, depth + 1),
      ...clausesUnder(markBest.right, max, depth + 1),
    ];
    if (parts.every((part) => part.length <= max)) return parts;
  }
  return [sentence];
}

/**
 * A sentence past `max`. A pause the model wrote, when every piece stays at
 * most `max`. A sentence with no such pause stays whole up to `holdTo`
 * (Kat's cap). Past `holdTo` it breaks at the last space before `max`, the
 * same short break it always had. A token with no space stays whole: dropping
 * it, or the sentences after it, is how a turn went silent.
 */
function piecesUnder(
  sentence: string,
  max: number,
  holdTo = max,
): { parts: string[]; split: boolean; over: boolean } {
  if (sentence.length <= max) return { parts: [sentence], split: false, over: false };
  const paused = clausesUnder(sentence, max);
  if (paused.length > 0 && paused.every((part) => part.length <= max)) {
    return { parts: paused, split: true, over: false };
  }
  if (sentence.length <= holdTo) return { parts: [sentence], split: false, over: false };
  const width = max;
  const parts: string[] = [];
  let rest = sentence.trim();
  let over = false;
  while (rest.length > width) {
    let cut = rest.lastIndexOf(' ', width);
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
 * The model's own sentences, packed into bubbles of at most `max`, after one
 * shorter rewrite still does not fit. `cap` is the count the rewrite was asked
 * for. `holdTo` defaults to `max`: a sentence with no pause stays whole up to
 * that length, and breaks at a space only past it. Extra bubbles are kept, and
 * a token with no space is kept whole. Nothing is dropped. Null only when the
 * text is empty. A split, an over-long token, or a count past `cap` is logged,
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
 * Keep each sentence whole through `holdTo`. A sentence past that breaks at a
 * space, and a piece does not end on a hyphen. Commas stay inside the sentence:
 * a break there is the mid-sentence bubble the parent reads as a cut-off text.
 * Nothing is added or dropped. Null only when the text is empty.
 */
export function packSentencesWhole(text: string, holdTo: number): string | null {
  const sentences = sentencePieces(text.replace(/\n+/gu, ' '));
  if (sentences.length === 0 || holdTo < 1) return null;
  const pieces: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= holdTo) {
      pieces.push(sentence);
      continue;
    }
    let rest = sentence.trim();
    while (rest.length > holdTo) {
      let cut = rest.lastIndexOf(' ', holdTo);
      while (cut > 0 && /[-–—]$/u.test(rest.slice(0, cut).trim())) {
        cut = rest.lastIndexOf(' ', cut - 1);
      }
      if (cut <= 0) {
        pieces.push(rest);
        rest = '';
        break;
      }
      const piece = rest.slice(0, cut).trim();
      if (piece.length > 0) pieces.push(piece);
      rest = rest.slice(cut + 1).trim();
    }
    if (rest.length > 0) pieces.push(rest);
  }
  if (pieces.length === 0) return null;
  return pieces.join('\n\n');
}

/**
 * A sentence past `max`, broken at a pause the model already wrote, when both
 * sides stay at most `max`. The sentence itself when it has no such pause.
 * No words are added.
 */
export function pausesOf(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence];
  const paused = clausesUnder(sentence, max);
  if (paused.length > 0 && paused.every((part) => part.length <= max)) return paused;
  const pieces = piecesUnder(sentence, max);
  if (pieces.split || pieces.over) {
    console.info(
      {
        event: 'bubbles_kept',
        bubbles: pieces.parts.length,
        cap: 1,
        split: pieces.split,
        over: pieces.over,
      },
      'bubble settle kept the draft',
    );
  }
  return pieces.parts;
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
