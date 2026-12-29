/**
 * Which bubbles of one reply a like or a love may answer (VIL-932).
 *
 * The bubble that first delivers an offer's whole text replaces that offer's
 * anchors. Delivery folds whitespace, so a line break the coach flattened, or
 * words split across bubbles, still count. A registration link that went out as
 * its own bubble is part of that delivery. Every later bubble that is not only
 * a link appends, so a tapback on any line of the ask counts. A link-only
 * bubble never does: the preview is not an approval.
 *
 * The coach path presents a recorded offer by sending the writer's own offer
 * text, the way intake replaces the spoken reply with the offer. The stamp then
 * follows that delivered text, by offer id.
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

/** Whitespace folded, so a newline and a space are the same break. */
export function foldAskText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The registration link `planReplyBody` appends on its own last line. A coach reply that
 * keeps that link delivered the offer even when it rewrote the prose around it.
 */
function offerRegistrationLink(offerText: string): string | null {
  const line = offerText.trim().split('\n').at(-1)?.trim() ?? '';
  if (!line.startsWith('https://') || line.includes(' ') || line.includes('\t')) return null;
  return line;
}

/** The delivered reply carries this offer's text, or the registration link that text owes. */
export function offerAskDelivered(reply: string, offerText: string): boolean {
  const folded = foldAskText(reply);
  const needle = foldAskText(offerText);
  if (needle.length > 0 && folded.includes(needle)) return true;
  const link = offerRegistrationLink(offerText);
  return link !== null && folded.includes(foldAskText(link));
}

/**
 * A cut may keep the stamp only while the offer text itself is still in the reply.
 * A leftover registration link is not the ask the parent was shown.
 */
export function offerAskTextSurvived(reply: string, offerText: string): boolean {
  const needle = foldAskText(offerText);
  return needle.length > 0 && foldAskText(reply).includes(needle);
}

/**
 * The turn that recorded an offer sends the writer's offer text as the reply.
 * A coach rewrite is not sent beside it, so the parent sees the offer once.
 * Empty recorded texts present nothing and are dropped from the stamp list.
 */
export function presentCoachSignupOffer<
  T extends { reply: string; signupOffers?: readonly AskBubbleOffer[] },
>(result: T): T {
  const offers = result.signupOffers ?? [];
  if (offers.length === 0) return result;
  const presented = offers.map((offer) => offer.text.trim()).filter((text) => text.length > 0);
  if (presented.length === 0) return { ...result, signupOffers: [] };
  return { ...result, reply: presented.join('\n') };
}

/** Through this bubble, plus any link-only bubbles that follow it. */
function deliveryEnd(bubbles: readonly string[], index: number): number {
  let end = index;
  while (end + 1 < bubbles.length && isLinkOnlyBubble(bubbles[end + 1] ?? '')) end += 1;
  return end;
}

export function signupAskBubbleAnchors(
  bubbles: readonly string[],
  offers: readonly AskBubbleOffer[],
  breakWith = '\n',
): (AskBubbleAnchor | null)[] {
  const anchored: string[] = [];
  return bubbles.map((bubble, index) => {
    if (isLinkOnlyBubble(bubble)) return null;
    const through = bubbles.slice(0, deliveryEnd(bubbles, index) + 1).join(breakWith);
    const before =
      index === 0 ? '' : bubbles.slice(0, deliveryEnd(bubbles, index - 1) + 1).join(breakWith);
    const completing = offers
      .filter(
        (offer) => offerAskDelivered(through, offer.text) && !offerAskDelivered(before, offer.text),
      )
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
