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
  /**
   * This offer closed an earlier ask for a different program. The coach may say
   * so in a few words before the offer.
   */
  replacedDifferentProgram?: true;
}

export type AskBubbleAnchor = { mode: 'replace' | 'append'; offerIds: readonly string[] };

/** Side effects that rode on the coach reply this turn discarded. */
export const DISCARDED_SIGNUP_REPLY_FIELDS = [
  'planOffer',
  'activityPromise',
  'spotWatch',
  'capabilityNotes',
  'experienceCard',
  'promiseOnlyWithFinds',
  'photoDate.offer',
] as const;

export type DiscardedSignupReplyField = (typeof DISCARDED_SIGNUP_REPLY_FIELDS)[number];

export interface CoachSignupOfferTurn {
  reply: string;
  signupOffers?: readonly AskBubbleOffer[];
  groupLeave?: unknown;
  planOffer?: unknown;
  activityPromise?: unknown;
  spotWatch?: unknown;
  capabilityNotes?: unknown;
  experienceCard?: unknown;
  promiseOnlyWithFinds?: true;
  emailRead?: boolean;
  photoDate?: { offer: unknown };
}

export type CoachSignupOfferLog = (event: {
  outcome: string;
  field?: DiscardedSignupReplyField;
}) => void;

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
 * After presentation, a remaining recorded offer means the reply is that offer
 * text. Asking the coach again cannot change it.
 */
export function signupOfferReplyFixed(result: {
  signupOffers?: readonly { text: string }[];
}): boolean {
  return (result.signupOffers ?? []).some((offer) => offer.text.trim().length > 0);
}

/** Folded reply plus the original index of each folded character. */
function foldWithOrigin(text: string): { folded: string; origin: number[] } {
  const origin: number[] = [];
  let folded = '';
  let pendingSpace = false;
  let started = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) continue;
    if (/\s/.test(ch)) {
      if (started) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      folded += ' ';
      origin.push(i);
      pendingSpace = false;
    }
    folded += ch;
    origin.push(i);
    started = true;
  }
  return { folded, origin };
}

/** Where this offer text starts in the reply, or null when the reply does not carry it. */
export function offerTextStart(reply: string, offerText: string): number | null {
  return offerTextSpan(reply, offerText)?.start ?? null;
}

function offerTextSpan(reply: string, offerText: string): { start: number; end: number } | null {
  const needle = foldAskText(offerText);
  if (needle.length === 0) return null;
  const { folded, origin } = foldWithOrigin(reply);
  const at = folded.indexOf(needle);
  if (at < 0) return null;
  const start = origin[at];
  if (start === undefined) return null;
  const endIndex = at + needle.length;
  const end = endIndex < origin.length ? (origin[endIndex] ?? reply.length) : reply.length;
  return { start, end };
}

/**
 * The coach-written words left after the recorded offer texts are taken out.
 * A kept prefix stays. The writer's offer text does not.
 */
export function withoutRecordedOfferTexts(
  reply: string,
  offers: readonly { text: string }[],
): string {
  let next = reply;
  for (const offer of offers) {
    const span = offerTextSpan(next, offer.text);
    if (!span) continue;
    next = `${next.slice(0, span.start)}${next.slice(span.end)}`;
  }
  return next.trim();
}

/** Put stripped coach words back in front of the recorded offer texts. */
export function replyWithRecordedOffers(
  coachWords: string,
  offers: readonly { text: string }[],
): string {
  const offerReply = offers
    .map((offer) => offer.text.trim())
    .filter((text) => text.length > 0)
    .join('\n');
  if (coachWords.length === 0) return offerReply;
  if (offerReply.length === 0) return coachWords;
  return `${coachWords}\n${offerReply}`;
}

function earliestOfferStart(reply: string, texts: readonly string[]): number | null {
  let earliest: number | null = null;
  for (const text of texts) {
    const start = offerTextStart(reply, text);
    if (start === null) return null;
    if (earliest === null || start < earliest) earliest = start;
  }
  return earliest;
}

function dropDiscardedReplySideEffects<T extends CoachSignupOfferTurn>(
  result: T,
  log?: CoachSignupOfferLog,
): T {
  const next = { ...result };
  if (next.planOffer != null) {
    log?.({ outcome: 'signup_offer_side_effect_dropped', field: 'planOffer' });
    next.planOffer = null;
  }
  if (next.activityPromise != null) {
    log?.({ outcome: 'signup_offer_side_effect_dropped', field: 'activityPromise' });
    next.activityPromise = null;
  }
  if (next.spotWatch != null) {
    log?.({ outcome: 'signup_offer_side_effect_dropped', field: 'spotWatch' });
    next.spotWatch = null;
  }
  if (next.capabilityNotes != null) {
    log?.({ outcome: 'signup_offer_side_effect_dropped', field: 'capabilityNotes' });
    next.capabilityNotes = null;
  }
  if (next.promiseOnlyWithFinds === true) {
    log?.({ outcome: 'signup_offer_side_effect_dropped', field: 'promiseOnlyWithFinds' });
    next.promiseOnlyWithFinds = undefined;
  }
  if (next.photoDate != null && next.photoDate.offer != null) {
    log?.({ outcome: 'signup_offer_side_effect_dropped', field: 'photoDate.offer' });
    next.photoDate = { ...next.photoDate, offer: null };
  }
  return next;
}

/**
 * The turn that recorded an offer sends the writer's offer text as the reply.
 * A coach rewrite is not sent beside it, so the parent sees the offer once.
 * Empty recorded texts present nothing and are dropped from the stamp list.
 *
 * An empty coach reply, or a goodbye that leaves the group, is left as written
 * and the offer is not stamped. When an earlier ask for a different program was
 * replaced and the coach reply already carries the offer text, the coach's words
 * before that text stay in front of the recorded offer. Side effects that
 * belonged to a discarded reply are dropped. `emailRead` and `photoDate` stay,
 * so the thread source stays marked.
 */
export function presentCoachSignupOffer<T extends CoachSignupOfferTurn>(
  result: T,
  log?: CoachSignupOfferLog,
): T {
  const offers = result.signupOffers ?? [];
  if (offers.length === 0) return result;
  const presented = offers.map((offer) => offer.text.trim()).filter((text) => text.length > 0);
  if (presented.length === 0) return { ...result, signupOffers: [] };
  if (result.groupLeave || result.reply.trim().length === 0) {
    log?.({ outcome: 'signup_offer_not_presented' });
    return { ...result, signupOffers: [] };
  }

  const offerReply = presented.join('\n');
  const replaced = offers.some((offer) => offer.replacedDifferentProgram === true);
  let reply = offerReply;
  if (replaced) {
    const start = earliestOfferStart(result.reply, presented);
    if (start !== null) {
      const prefix = result.reply.slice(0, start).trimEnd();
      reply = prefix.length > 0 ? `${prefix}\n${offerReply}` : offerReply;
    } else {
      log?.({ outcome: 'signup_replaced_note_unseparated' });
    }
  }

  let next: T = { ...result, reply };
  if (reply !== result.reply) next = dropDiscardedReplySideEffects(next, log);
  // A card can lift the registration link out of the text, so it does not ride
  // with a presented offer even when the coach already wrote that offer.
  if (next.experienceCard != null) {
    log?.({ outcome: 'signup_offer_side_effect_dropped', field: 'experienceCard' });
    next = { ...next, experienceCard: null };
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
