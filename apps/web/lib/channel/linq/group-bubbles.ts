/**
 * A group reply is one text of short bubbles. Aim for 80 characters, never
 * over 160, and at most one question in a bubble. Split at a sentence end.
 * A sentence past the aim breaks at a clause: a comma, semicolon, colon, or a
 * coordinating join. A piece past 160 breaks on a word. A single token longer
 * than 160 stays whole. Nothing the model wrote is dropped.
 */

export const GROUP_BUBBLE_AIM = 80;
export const GROUP_BUBBLE_MAX = 160;

export function splitGroupBubbles(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const chunks = normalized
    .split(/\n\s*\n/)
    .map((chunk) =>
      chunk
        .replace(/\s*\n\s*/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim(),
    )
    .filter((chunk) => chunk.length > 0);
  const bubbles: string[] = [];
  for (const chunk of chunks) bubbles.push(...pack(sentencesOf(chunk)));
  return bubbles;
}

/** One outbound text. Blank line between bubbles, so the chat shows them apart. */
export function joinGroupBubbles(text: string): string {
  return splitGroupBubbles(text).join('\n\n');
}

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function questionsIn(text: string): number {
  return (text.match(/\?/g) ?? []).length;
}

function pack(parts: readonly string[]): string[] {
  const bubbles: string[] = [];
  let current = '';
  const flush = () => {
    if (!current) return;
    bubbles.push(current);
    current = '';
  };
  for (const part of parts.flatMap((part) => explode(part))) {
    if (!current) {
      current = part;
      continue;
    }
    const joined = `${current} ${part}`;
    const separate =
      joined.length > GROUP_BUBBLE_AIM ||
      joined.length > GROUP_BUBBLE_MAX ||
      (questionsIn(current) > 0 && questionsIn(part) > 0);
    if (separate) {
      flush();
      current = part;
      continue;
    }
    current = joined;
  }
  flush();
  return bubbles;
}

function explode(sentence: string): string[] {
  return breakClauses(sentence).flatMap((part) =>
    part.length <= GROUP_BUBBLE_MAX ? [part] : splitWords(part),
  );
}

/**
 * Clause joins only. A sentence already at the aim stays whole. A longer one
 * breaks at the latest join that keeps the left piece at the aim, then the
 * remainder is broken the same way.
 */
function breakClauses(sentence: string): string[] {
  const text = sentence.trim();
  if (text.length <= GROUP_BUBBLE_AIM) return [text];
  const cuts = clauseCuts(text);
  const fit = cuts.filter((cut) => text.slice(0, cut).trim().length <= GROUP_BUBBLE_AIM);
  const cut = fit.length > 0 ? fit[fit.length - 1] : cuts[0];
  if (cut === undefined) return [text];
  const left = text.slice(0, cut).trim();
  const right = text.slice(cut).trim();
  if (!left || !right || left === text) return [text];
  return [...breakClauses(left), ...breakClauses(right)];
}

function clauseCuts(sentence: string): number[] {
  const boundary = /(?<=[,;:])\s+|\s+(?=(?:and|but|so|or|et|mais|donc|ou)\b)/gi;
  const cuts = new Set<number>();
  for (const match of sentence.matchAll(boundary)) {
    const at = (match.index ?? 0) + match[0].length;
    if (at > 0 && at < sentence.length) cuts.add(at);
  }
  return [...cuts].sort((a, b) => a - b);
}

function splitWords(sentence: string): string[] {
  const words = sentence.split(/\s+/).filter((word) => word.length > 0);
  const out: string[] = [];
  let current = '';
  for (const word of words) {
    if (word.length > GROUP_BUBBLE_MAX) {
      if (current) out.push(current);
      out.push(word);
      current = '';
      continue;
    }
    const joined = current ? `${current} ${word}` : word;
    if (current && joined.length > GROUP_BUBBLE_MAX) {
      out.push(current);
      current = word;
    } else {
      current = joined;
    }
  }
  if (current) out.push(current);
  return out;
}
