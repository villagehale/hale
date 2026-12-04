import { hasLinkShape } from '~/lib/format/link-shape';

/**
 * Kat length, measured. One phone line is 80 characters. Two lines is 160.
 * A link-only bubble is the page card, not a sentence, so it is not measured.
 * The note is for the model on the next attempt. It is not a parent text.
 */
export const ONE_PHONE_LINE = 80;
export const TWO_PHONE_LINES = 160;

export interface BubbleLengthViolation {
  /** Past two phone lines. That bubble cannot be sent. */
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
 * Empty when the reply can go out. A single bubble has to fit on one line,
 * because that is the whole reply. With several, most have to, and none may
 * run past two.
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
  if (onOneLine * 2 <= bubbles.length) {
    out.push({
      hard: false,
      note: `${onOneLine} of ${bubbles.length} bubbles fit on one phone line (${ONE_PHONE_LINE} characters). Most have to. Write it again, shorter, with the same facts and nothing added.`,
    });
  }
  return out;
}
