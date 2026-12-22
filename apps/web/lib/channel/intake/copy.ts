import { SOURCE_VENUES, type SourceVenue } from '@hale/types';
import { isJoinCode } from '~/lib/channel/join/code';
import { isReferralCode } from '~/lib/channel/referral/code';
import { parseViaTag } from '~/lib/text-start/grammar';

export type { SourceVenue };
export { SOURCE_VENUES };

/**
 * VIL-237 · M2 — every word Hale texts during intake, in one file.
 *
 * This is the SPEC, not a template layer: the eval suites and the state-machine
 * tests assert against these exact strings, so a copy change is a deliberate,
 * reviewable diff rather than a silent drift in what a stranger's first contact with
 * Hale sounds like.
 *
 * The split is DECISIONS vs RENDERING (the charisma/intelligence split). What Hale
 * DECIDES — which turn comes next, what it will not invent, what a consent record says —
 * is deterministic here, and so is every compliance string (the keyword replies, the
 * blocked and region lines, the consent ask): those are promises, and a promise a model
 * paraphrased is a promise nobody made. #868 moved every onboarding turn to the
 * friend voice (model-written); the fixed follow-up, watch, assent, connector-offer,
 * identity and cold-start lines that used to live here are gone.
 *
 * Rule #1: no message ever carries a child's health detail, a precise location, or
 * anything the parent did not just tell us in this conversation.
 *
 * IT NOW HAS A FRENCH HALF. Hale already replied in French wherever a MODEL wrote the
 * words; everything in this file was English, so a francophone parent got the composed
 * turns in their language and every promise — the introduction, the consent ask, the
 * acknowledgment, the region boundary — in someone else's. The French twin of each fixed
 * line sits beside it in a `Record<CopyLanguage, string>` whose `en` half IS the
 * exported constant, so an English copy edit cannot be half-applied, and `replyLanguage`
 * (lib/channel/language.ts) picks between them from the message that just arrived.
 *
 * THE FRENCH IS GSM-7, which is a constraint on the WORDS and not a fold applied after
 * them. The alphabet carries é è à ù and not â ê î ô û ç, so the copy below is written
 * around the characters it cannot have — and where the language leaves no way around one
 * (`age`, which has no accent-free synonym in this register), the circumflex is dropped
 * to its base letter exactly as `gsmSafe` folds a family's own name. Each such word is
 * named at its constant. The alternative is a UCS-2 message at 70 characters a segment:
 * triple the carrier bill on Hale's first sentence to a stranger, forever.
 */

/**
 * The prefilled-body conventions. Two forms, both venue-in-the-message (one number,
 * many posters — the venue rides IN the first text rather than in a per-venue phone
 * number or a link the parent would have to open):
 *   1. `HALE <CODE>` — the whole body is the tag (original QR cards).
 *   2. `Hi (via <code>)` — the /text entry page's convention (VIL-240): a human first
 *      message with the tag at the end of a line. It may be the first line of a longer
 *      text. A "(via …)" in the middle of a line matches only when the tag is
 *      one known code, so an ordinary "(via the highway)" still does not. A text-start
 *      token (VIL-918) may sit in that same suffix as a second word, `t_` plus ten
 *      letters. It is not a source code. A second word that does not start with `t_`
 *      is not the tag, so the source is not claimed from an ordinary sentence.
 *
 * A `<code>` is either a QR VENUE (`SOURCE_VENUES`) or a per-family REFERRAL tag
 * (`friend-…`, lib/channel/referral/code.ts) forwarded by a parent. Both ride the same
 * `?s=` funnel and the same suffix; they differ only in what they resolve to, which is
 * `resolveCode`'s job.
 */
const SOURCE_TAG = /^hale[\s:-]+([a-z0-9-]{2,48})$/i;

/**
 * The canonical registry key for a raw tag, matched case-insensitively.
 *
 * A REFERRAL tag is recognised by its shape rather than by the registry. The registry
 * exists because a venue's NAME is read back to the parent in the greeting, so an
 * unrecognised venue would have Hale claiming to know a place it has never heard of. A
 * referral tag is echoed nowhere and selects nothing — `venueForCode` returns null for
 * it, so the arrival gets the ordinary no-venue greeting and is still asked for a postal
 * code, which is correct: a friend of a Toronto family may live anywhere.
 *
 * A JOIN tag (`join-…`, lib/channel/join/code.ts) is recognised the same way and for the
 * same reason, but what happens to it afterwards is the opposite: the machine DIVERTS on
 * it before a session is ever created, because it names a household that already exists.
 * It is passed through here rather than resolved here because the answer lives in a
 * table and this function is pure — and because a token that buys nothing must still be
 * recognised, so the arrival can be greeted normally rather than told it is too late.
 */
function resolveCode(raw: string): string | null {
  if (isJoinCode(raw)) return raw.toLowerCase();
  if (isReferralCode(raw)) return raw.toLowerCase();
  if (raw in SOURCE_VENUES) return raw;
  const upper = raw.toUpperCase();
  if (upper in SOURCE_VENUES) return upper;
  const lower = raw.toLowerCase();
  if (lower in SOURCE_VENUES) return lower;
  return null;
}

/** The venue CODE (registry key) for a prefilled first body, or null when the body
 * carries no tag or a tag we don't recognise. */
export function sourceCodeFromBody(body: string): string | null {
  const trimmed = body.trim();
  const full = SOURCE_TAG.exec(trimmed);
  if (full) return resolveCode(full[1] as string);
  const suffix = parseViaTag(trimmed);
  if (suffix.source) return resolveCode(suffix.source);
  return knownMidlineVia(trimmed);
}

/** One-word `(via <code>)` anywhere in the text, and only when the code is known. */
function knownMidlineVia(body: string): string | null {
  for (const match of body.matchAll(/\(via\s+([^)]+)\)/gi)) {
    const parts = (match[1] ?? '')
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0);
    if (parts.length !== 1 || !parts[0]) continue;
    const code = resolveCode(parts[0]);
    if (code) return code;
  }
  return null;
}

/** The registry entry for a stored source code, or null. */
export function venueForCode(code: string | null): SourceVenue | null {
  if (!code) return null;
  return SOURCE_VENUES[code] ?? null;
}

/** The PLACE a stored source code's poster hangs in, or null when the code is not one of
 * the founder's own posters. The whole trigger for the founder-welcome ping — see
 * {@link SourceVenue.poster}. */
export function posterLocation(code: string | null): string | null {
  return venueForCode(code)?.poster ?? null;
}

/**
 * What intake still needs before a family can be set up. Both are hard requirements
 * and for the same reason: Hale will not invent either one. A postal code it cannot
 * place is a compliance boundary (rule #1); an age it was never given would be a
 * fabricated date of birth, which every stage, checkpoint and registration band is
 * computed from afterwards.
 */
export type IntakeGap = 'ages' | 'location';

/**
 * The calendar card, its own text, after the call-name.
 *
 * One ask: the link. The bubble is short. The link unfurls as its own card
 * (title + the trust line). The kids-year payoff is the text after it connects,
 * not a second ask here. GSM-7.
 */
export const INTAKE_CALENDAR_CARD_TEMPLATE_KEY = 'intake:calendar_card';

/**
 * The Gmail card, its own text, after the calendar card.
 *
 * One ask: the link. Ignoring it is the skip. Same trust line as the calendar
 * card, with this connector's disconnect words. GSM-7.
 */
export const INTAKE_GMAIL_CARD_TEMPLATE_KEY = 'intake:gmail_card';

/**
 * Last ask of intake on SMS, its own text, after the Gmail card.
 *
 * The SMS door still needs a number before it can text the invite, so this door
 * keeps the number ask. Linq does not use it: the iMessage ask is
 * `linqCoParentAsk` (Sloane, 2026-09-25) and does not collect a phone.
 * This ask does not claim an invite already left. "add my partner" still
 * mints a forwardable link when a parent types that phrase later.
 */
export const INTAKE_COPARENT_ASK_TEMPLATE_KEY = 'intake:coparent_ask';

/**
 * The in-thread co-parent step's replies while it offers only the join link. Not the
 * ladder ask's key: with ADD_COMMAND_NO_COLD_TEXT_ENABLED off, a row with that key lets a
 * number be texted.
 */
export const COPARENT_STEP_TEMPLATE_KEY = 'intake:coparent_step';

/** The same ask, sent by Hale after a Google connect (connected-notice.ts). */
export const RECEIPT_COPARENT_ASK_TEMPLATE_KEY = 'onboarding:coparent_ask';
