/**
 * Which bubbles of one reply a like or a love may answer (VIL-932).
 *
 * The bubble that first contains an offer's whole text replaces that offer's
 * anchors. Every later bubble that is not only a link appends, so a tapback on
 * any line of the ask counts. A link-only bubble never does: the preview is not
 * an approval.
 */

import { plainTextWithoutLinks } from '~/lib/channel/outbound-transport';

export function isLinkOnlyBubble(bubble: string): boolean {
  const text = bubble.trim();
  if (text.length === 0) return false;
  return plainTextWithoutLinks(text).length === 0;
}

export interface AskBubbleOffer {
  offerId: string;
  text: string;
}

export type AskBubbleAnchor = { mode: 'replace' | 'append'; offerIds: readonly string[] };

export function signupAskBubbleAnchors(
  bubbles: readonly string[],
  offers: readonly AskBubbleOffer[],
  breakWith = '\n',
): (AskBubbleAnchor | null)[] {
  const anchored: string[] = [];
  return bubbles.map((bubble, index) => {
    if (isLinkOnlyBubble(bubble)) return null;
    const through = bubbles.slice(0, index + 1).join(breakWith);
    const before = index === 0 ? '' : bubbles.slice(0, index).join(breakWith);
    const completing = offers
      .filter((offer) => {
        const text = offer.text.trim();
        return text.length > 0 && through.includes(text) && !before.includes(text);
      })
      .map((offer) => offer.offerId);
    if (completing.length > 0) {
      for (const id of completing) {
        if (!anchored.includes(id)) anchored.push(id);
      }
      return { mode: 'replace', offerIds: completing };
    }
    if (anchored.length === 0) return null;
    return { mode: 'append', offerIds: [...anchored] };
  });
}
