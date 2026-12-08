import { hasLinkShape } from '../../format/link-shape';
import { attachLinks } from './activity-links';
import { COACH_BUBBLE_MAX, plainText, toSmsBubbles } from './reply';

/**
 * VIL-952 · the first bubble early.
 *
 * A lit 1:1 iMessage answer is several bubbles, and the parent reads the first while the
 * model writes the rest. The coach streams its answer step (runAgent `answerStream`), and
 * the first paragraph it finishes is offered to the router once, as the bubble the full
 * answer would send first. A step that ends as one paragraph, with no blank line, is
 * that bubble too: it is offered when the step ends, before the rest of the turn's
 * checks. The router's own claim checks decide whether it goes.
 *
 * Only a bubble the post-processor would send unchanged as the answer's first one is
 * offered: no page address of its own, no mark copied from a read, under the Kat ceiling
 * (so it is not split into sentences later), and on a find turn it names a find this
 * turn returned (so the find gate that reads the whole draft has nothing to withhold).
 * Anything else waits for the whole answer, as every turn did before.
 */

/** The model's first finished paragraph: the text before its first blank line. */
export function firstFinishedParagraph(textSoFar: string): string | null {
  const brk = /\n[^\S\n]*\n/.exec(textSoFar);
  if (!brk) return null;
  const paragraph = textSoFar.slice(0, brk.index);
  return paragraph.trim() === '' ? null : paragraph;
}

export interface EarlyBubbleShape {
  children: Parameters<typeof toSmsBubbles>[1]['children'];
  now: Date;
  activityLinks: readonly { ref: string; url: string }[];
  /** The finds this turn handed over, on a find turn. Null on any other turn. */
  findPages: readonly { ref: string; url: string }[] | null;
}

/** The bubble the answer would send first, or null when it must wait for the whole answer. */
export function earlyBubbleFrom(paragraph: string, shape: EarlyBubbleShape): string | null {
  if (/(?:<|&lt;)\s*\/?\s*untrusted/i.test(paragraph)) return null;
  if (plainText(paragraph).length > COACH_BUBBLE_MAX) return null;
  if (shape.findPages !== null && attachLinks(paragraph, shape.findPages).urls.length === 0) {
    return null;
  }
  let bubbles: string[];
  try {
    bubbles = toSmsBubbles(paragraph, {
      children: shape.children,
      now: shape.now,
      activityLinks: [...shape.activityLinks],
      bubbles: true,
    });
  } catch {
    return null;
  }
  const first = bubbles[0];
  // A bubble that carries a page address waits. The shared link check is the one
  // place a link shape is recognized (link-shape.ts).
  if (first === undefined || first.trim() === '' || hasLinkShape(first)) return null;
  return first;
}

export interface EarlyBubbleStream {
  hooks: {
    onText: (textSoFar: string) => void;
    onReset: () => void;
    onAnswer: (text: string) => void;
  };
  /** A bubble was handed to the router (sent or still sending). Nothing retries after it. */
  started: () => boolean;
  /** The bubble the router sent, once its send settled. Null when none went. */
  settle: () => Promise<string | null>;
  /**
   * The step's whole answer text was that one bubble: the early bubble already answered,
   * with nothing left to write. False while the answer is still being written.
   */
  wholeAnswer: () => boolean;
}

/**
 * Offers at most one bubble per turn. `blocked` is read at each offer: a turn whose tools
 * chose a voice memo, a card, a tapback or the like waits for the whole answer. A step the
 * model reset (it called tools, or was re-asked) may offer again only if nothing was
 * handed over yet.
 */
export function earlyBubbleStream(args: {
  send: (bubble: string) => Promise<boolean>;
  candidate: (paragraph: string) => string | null;
  blocked: () => boolean;
  onDiverged?: () => void;
}): EarlyBubbleStream {
  let handed = false;
  let stepTried = false;
  let sent: string | null = null;
  let answerText: string | null = null;
  let pending: Promise<void> = Promise.resolve();
  const offer = (paragraph: string) => {
    if (handed || stepTried) return;
    stepTried = true;
    if (args.blocked()) return;
    const bubble = args.candidate(paragraph);
    if (bubble === null) return;
    handed = true;
    pending = args.send(bubble).then(
      (ok) => {
        if (ok) sent = bubble;
      },
      () => {},
    );
  };
  return {
    hooks: {
      onText(textSoFar) {
        const paragraph = firstFinishedParagraph(textSoFar);
        if (paragraph === null) return;
        offer(paragraph);
      },
      // A one-paragraph answer never writes the blank line the stream waits on. When
      // the step's text is the answer, that paragraph is bubble 1.
      onAnswer(text) {
        answerText = text;
        const paragraph = firstFinishedParagraph(text) ?? text;
        if (paragraph.trim() === '') return;
        offer(paragraph);
      },
      onReset() {
        if (handed) args.onDiverged?.();
        stepTried = false;
      },
    },
    started: () => handed,
    wholeAnswer: () => sent !== null && answerText !== null && answerText.trim() === sent.trim(),
    async settle() {
      await pending;
      return sent;
    },
  };
}
