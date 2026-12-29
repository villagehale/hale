/**
 * Which bubbles of one reply a like or a love may answer (VIL-932).
 *
 * The bubble that first delivers an offer's registration link replaces that
 * offer's anchors. The coach may rewrite the prose; the link is the offer's
 * identity on the wire. A registration link that went out as its own bubble is
 * part of that delivery. Every later bubble that is not only a link appends, so
 * a tapback on any line of the ask counts. A link-only bubble never does: the
 * preview is not an approval.
 *
 * An offer whose recorded text has no registration link still delivers when the
 * reply carries that text, folded for whitespace.
 */

import { plainTextWithoutLinks } from '~/lib/channel/outbound-transport';
import { carriesLink } from '~/lib/format/link-shape';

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
 * The registration link `planReplyBody` appends on its own last line. The coach
 * path stamps by this link, not by matching the writer's prose.
 */
export function offerRegistrationLink(offerText: string): string | null {
  const line = offerText.trim().split('\n').at(-1)?.trim() ?? '';
  if (!line.startsWith('https://') || line.includes(' ') || line.includes('\t')) return null;
  return line;
}

function replyCarriesLink(reply: string, link: string): boolean {
  return carriesLink(reply, link) || foldAskText(reply).includes(foldAskText(link));
}

/**
 * The delivered reply presented this offer: its registration link went out, or,
 * when the recorded text has no link, the reply carries that text.
 */
export function offerAskDelivered(reply: string, offerText: string): boolean {
  const link = offerRegistrationLink(offerText);
  if (link !== null) return replyCarriesLink(reply, link);
  const needle = foldAskText(offerText);
  return needle.length > 0 && foldAskText(reply).includes(needle);
}

/**
 * The turn that recorded an offer must show that offer's registration link.
 * A coach rewrite that dropped the link gets the recorded offer text appended,
 * so a later yes cannot bind to an offer the parent was never shown, and a
 * rewrite that kept the ask is not left unstamped.
 */
export function presentSignupOfferLinks(
  bubbles: readonly string[],
  offers: readonly AskBubbleOffer[],
  asBubbles: boolean,
): string[] {
  const next = [...bubbles];
  for (const offer of offers) {
    const link = offerRegistrationLink(offer.text);
    if (link === null) continue;
    const joined = next.join('\n');
    if (replyCarriesLink(joined, link)) continue;
    const addition = offer.text.trim();
    if (addition.length === 0) continue;
    if (!asBubbles || next.length <= 1) {
      const base = next[0] ?? '';
      next.splice(0, next.length, base.trim().length === 0 ? addition : `${base}\n${addition}`);
      continue;
    }
    for (const line of addition.split('\n')) {
      const bubble = line.trim();
      if (bubble.length > 0) next.push(bubble);
    }
  }
  return next;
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
