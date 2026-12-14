import { namesSource } from '@hale/types';
import { prefixSentencesToBubbles, sentencePieces } from '~/lib/channel/blank-line-bubbles';
import { distinctiveWords, mentionsActivity } from '~/lib/channel/followup/screen';
import { reachesForTheHealthLine } from '~/lib/channel/off-domain/copy';
import { hasLinkShape, withoutLinks } from '~/lib/format/link-shape';
import { CHILD_NAME_GENERIC, resolveChildNameLevel } from '~/lib/loop/prefs';
import { type RefLink, attachLinks } from './activity-links';

/**
 * VIL-221 · C2 — everything that happens to the model's answer between the loop
 * returning it and the carrier taking it.
 *
 * The skill asks for short, plain prose in the parent's language (see
 * coach-channel-sms.md). Accents and other scripts stay. Typographic punctuation
 * is still folded to the plain mark, because one curly quote flips the carrier
 * encoding and none of that fires as a cut: a long answer leaves whole.
 *
 *   MARKDOWN is rendered literally by a phone. "**Two swims**" arrives with the
 *   asterisks, which reads as broken software rather than as emphasis.
 *
 *   ONE typographic character — a curly apostrophe, an em dash, an emoji — flips the
 *   entire body from GSM-7 to UCS-2 and cuts the character budget from 160 to 70, for a
 *   difference nobody reading it on a phone can see (see sms-segments.ts). So they are
 *   transliterated rather than counted: the parent gets more words for the same money.
 *
 *   A TEEN'S NAME is the one leak the tools cannot prevent. The agent context redacts a
 *   13+ child to stage (coach/context.ts), the child-content guard refuses their
 *   profile, and lookup_week reads through the teen-safe projections — but the PARENT
 *   can type the name, and the model can echo it back. This is the deterministic
 *   age-derived floor under all of that (rule #1), applied to the outbound body itself.
 *
 *   A SIREN is the fourth, and the only one that replaces the whole body rather than
 *   editing it. The lane screen in front of this path fails open, so a symptom reaches
 *   the coach whenever the screen could not run — and what a parent standing over a hurt
 *   child is told has to be the reviewed sentence, not the model's approximation of it
 *   (off-domain/copy.ts, skill audit P0 #3).
 */

/** A child of this family, as the redactor needs them: enough to age the gate and to
 * render the replacement identifier at the right level. */
export interface ReplyChild {
  name: string | null;
  gender: string;
  dateOfBirth: string;
}

export interface SmsReplyArgs {
  children: readonly ReplyChild[];
  now?: Date;
  /**
   * The offer sentence this turn registered through `offer_full_plan`, already gated by
   * that tool, or absent when the turn offered nothing.
   *
   * Appended by code after the model's answer. Nothing on this path shortens either
   * half: a long coaching answer goes out whole, and so does the offer.
   */
  planOffer?: string;
  /**
   * The forwardable line plus the family's own link, registered through
   * `share_referral_link` and already gated by it, or absent when the turn shared
   * nothing (referral/share.ts `referralBlock`).
   *
   * Appended by code so the family's real URL is always included. Code never cuts the
   * answer to make room for it.
   */
  referral?: string;
  /**
   * Pages for the finds this turn's tools returned, by ref. A page is appended only when
   * the reply cites its ref; the model never writes a URL (activity-links.ts).
   */
  activityLinks?: readonly RefLink[];
  /**
   * WHAT OTHER FAMILIES NEARBY SAID about ONE of the activities this turn offered, and
   * the offered titles it must not be confused with.
   *
   * HALE-COMPOSED AND NEVER SEEN BY THE MODEL, unlike the two above. That is the whole
   * design: this surface has no fact lint (`findInventedFacts` guards six composers and
   * none of them is the SMS coach), and the skill forbids a count as its own sentence —
   * so a "3" handed to the model can come out as "a few", or attached to the wrong pick
   * when two are listed. It is appended by code so the model cannot reword it.
   *
   * The naming check is HERE so it sees the exact body the parent reads.
   */
  nearby?: { clause: string; title: string; otherTitles: readonly string[] };
}

/**
 * Replace every 13+ child's first name with their generic identifier (rule #1).
 *
 * The gate is `resolveChildNameLevel` — the same age-derived resolver the weekly plan
 * and the reminder templates use — so a child who turned 13 this morning is redacted
 * this afternoon without anything being re-stamped. A younger child is left named,
 * because a reply that will not say "Milo" is a reply the parent has to decode. A sibling
 * named Léana keeps her name when Léa is the teen ({@link namesSource}). All names in one
 * reading: what replaces one is letters, and would hide the name beside it.
 */
export function redactTeenNames(
  text: string,
  children: readonly ReplyChild[],
  now: Date = new Date(),
): string {
  const names = children
    .filter((child) => resolveChildNameLevel(child.dateOfBirth, 'first_name', now) === 'generic')
    .map((child) => child.name?.trim() ?? '')
    .filter((name) => name !== '');
  if (names.length === 0) return text;
  return text.replace(new RegExp(namesSource(names), 'giu'), CHILD_NAME_GENERIC);
}

/** Characters a model reaches for that cost more than twice what their ASCII twin does. */
const GSM7_SUBSTITUTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[‘’‛\u201a\u201e\u2032\u2033\u00b4]/g, "'"],
  [/[“”]/g, '"'],
  [/[–—―\u2010\u2011\u2012\u2212]/g, '-'],
  [/…/g, '...'],
  [/[\u00a0\u2007\u202f\u2009]/g, ' '],
  [/[•·]/g, ''],
  [/\u200b|\u200c|\u200d|\u2060|\ufeff|\u00ad/g, ''],
];

/**
 * Markdown out, one line in. The list markers are dropped rather than rewritten into
 * "1. 2. 3." — the skill's answer shape is prose, and a list that survived the strip
 * would just be prose with stray numbers in it.
 *
 * Exported for the off-domain lane's general answer (boundary v3), which is the second
 * model-composed body Hale texts back. It needs this treatment and none of the rest of
 * `toSmsReply`: it never sees a child to redact. A second copy of the substitution table
 * is the thing to avoid — two readers of "what is safe to send" would disagree the first
 * time one of them is edited.
 */
export function plainText(text: string): string {
  let out = text;
  out = out.replace(/```[\s\S]*?```/g, ' ');
  out = out.replace(/`([^`]*)`/g, '$1');
  out = out.replace(/!?\[([^\]]*)\]\(([^)]*)\)/g, '$1 $2');
  out = out.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  out = out.replace(/^\s{0,3}>\s?/gm, '');
  out = out.replace(/^\s*(?:[-*+]|\d{1,2}[.)])\s+/gm, '');
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1');
  out = out.replace(/\*([^*]+)\*/g, '$1');
  out = out.replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2');
  for (const [pattern, replacement] of GSM7_SUBSTITUTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * The full outbound treatment: flatten to plain prose, redact teen names, then append
 * tool-supplied facts and links. No character or segment cap. Code never truncates what
 * the model wrote, including at an abbreviation such as "St." or "p.m.".
 *
 * An empty body THROWS rather than sending whitespace (rule #8 — no silent no-op).
 * The router treats that throw as a failed turn. The words the parent may then get
 * are composed by the turn-apology model (`apology.ts`); if that composer cannot
 * speak, the turn is deferred and the parent is sent nothing. There is no fixed
 * honesty sentence on this path.
 */
export function toSmsReply(raw: string, args: SmsReplyArgs): string {
  return toSmsBubbles(raw, { ...args, bubbles: false })[0] as string;
}

/**
 * The only bubble boundary inside one reply string (ChannelTurnResult.reply) on a turn
 * whose answer may go out as several iMessage bubbles. A one-text turn never has one.
 */
export const REPLY_BUBBLE_BREAK = '\n';

/**
 * `toSmsReply`, one bubble per paragraph the model wrote (a blank line between them),
 * when `bubbles` is on. Each paragraph is flattened and redacted on its own. The first
 * page a paragraph cites goes out as a bubble of its own right after that paragraph, so
 * iMessage shows a preview card (E6). Default is one or two bubbles of words. A reply
 * with picks stays at most three of them. The offer, the referral and the nearby count
 * stay on the last bubble of words, or are the final bubble when a page follows it. A
 * paragraph that flattens to nothing — a code block — is not a bubble. A ref that
 * stood alone is a page bubble of its own.
 *
 * With `bubbles` off the whole answer is one paragraph, which is exactly `toSmsReply`.
 */
export function toSmsBubbles(raw: string, args: SmsReplyArgs & { bubbles: boolean }): string[] {
  // A model sometimes writes the two characters "\n" between listings. That is a
  // bubble break when bubbles are on, and a real line break otherwise, so the
  // parent never sees the backslash.
  const opened = raw.replace(/\\n/g, args.bubbles ? '\n\n' : '\n');
  const flattened = (args.bubbles ? opened.split(/\n[^\S\n]*\n\s*/) : [opened])
    .map(plainText)
    .filter((paragraph) => paragraph !== '');
  if (flattened.length === 0) {
    throw new Error('channel coach: model answer was empty after post-processing');
  }
  const cited = flattened.map((paragraph) =>
    attachLinks(redactTeenNames(paragraph, args.children, args.now), args.activityLinks),
  );
  const urls = [...new Set(cited.flatMap((paragraph) => paragraph.urls))];
  const bodies = cited.map((paragraph) => paragraph.body).filter((body) => body !== '');
  if (bodies.length === 0 && urls.length === 0) {
    throw new Error('channel coach: model answer was only an uncited link');
  }
  if (reachesForTheHealthLine(bodies.join(' '))) {
    // The model wrote a health-line number in its own words. That is the reply. The
    // log counts the screen miss; the body never reaches it (rule #1).
    console.error('channel coach: model composed a safety referral; sent what it wrote');
  }
  // Tool-accepted offers and links are appended whole. They are joined rather than made
  // exclusive: a turn that registered both is a turn where the parent must see both.
  //
  // Redacted with the answer, not after it: the referral line is composed by the model
  // and is the one piece of outbound text a parent forwards to somebody outside the
  // family, so the age-derived teen floor (rule #1) has to cover it too.
  // One text (bubbles off) still carries every page on that one message. iMessage
  // keeps each pick's page on that pick's bubble.
  const link = args.bubbles ? '' : urls.join(' ');
  // A plan offer or a referral drops the nearby count. An activity URL does not:
  // the count is about that find, and the URL is that find's page, so both go out.
  const protectedTail = redactTeenNames(
    [args.planOffer, args.referral]
      .map((part) => part?.trim() ?? '')
      .filter((part) => part !== '')
      .join(' '),
    args.children,
    args.now,
  );
  // The tools told the model to hand these in rather than write them into the answer;
  // this is the backstop for when it does both, because the visible cost is the same
  // sentence arriving twice. Matched against the end of the last text bubble only.
  const suffix =
    protectedTail === ''
      ? link
      : redactTeenNames(
          [protectedTail, link].filter((part) => part.trim() !== '').join(' '),
          args.children,
          args.now,
        );
  const pieces = args.bubbles ? bubblesWithPage(cited) : bodies;
  // The offer and the nearby count ride the last bubble that has words. A page is a
  // bubble of its own (E6), so when pages follow that bubble the tail goes out as the
  // final bubble rather than sharing one with an address.
  const lastWords = pieces.findLastIndex((piece) => !isPageBubble(piece, urls));
  if (lastWords >= 0) {
    const last = dropDuplicateOffer(pieces[lastWords] as string, suffix);
    if (last === '') pieces.splice(lastWords, 1);
    else pieces[lastWords] = last;
  }
  // PRECEDENCE: a plan offer or a referral drops the nearby count. A count is the least
  // important thing in a message that also carries a promise. The activity URL still
  // goes out, in its pick's own page bubble.
  const said = pieces.filter((piece) => !isPageBubble(piece, urls)).join(' ');
  const nearby = protectedTail === '' ? nearbyClause(said, args.nearby) : null;
  const tail = [nearby ?? '', suffix]
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' ');
  if (tail === '') return pieces;
  // Nothing but the tail left: the model answered with it and nothing else, so it IS
  // the reply. Joining an empty answer to it would send a leading space.
  if (pieces.length === 0) return offerBubbles(tail);
  const tailAt = pieces.length - 1;
  if (isPageBubble(pieces[tailAt] as string, urls)) {
    pieces.push(...offerBubbles(tail));
    return pieces;
  }
  const host = pieces[tailAt] as string;
  const combined = `${host} ${tail}`.trim();
  // One text carries the offer on that same message. Bubbles split a long
  // offer so it is not four lines on the last bubble.
  if (!args.bubbles) {
    pieces[tailAt] = combined;
    return pieces;
  }
  const combinedSentences = sentencePieces(combined);
  // A short offer stays on the last bubble. More than two sentences, or a
  // bubble past two lines, is its own bubbles of at most two sentences.
  if (combinedSentences.length > 2 || combined.length > 160) {
    pieces.push(...offerBubbles(tail));
    return pieces;
  }
  pieces[tailAt] = combined;
  return pieces;
}

/** An offer of several sentences, at most two per bubble. */
function offerBubbles(tail: string): string[] {
  const sentences = sentencePieces(tail);
  if (sentences.length <= 2) return [tail];
  const bubbles: string[] = [];
  for (let index = 0; index < sentences.length; index += 2) {
    bubbles.push(sentences.slice(index, index + 2).join(' '));
  }
  return bubbles;
}

/**
 * Kat style for a text Hale sends on its own (a reminder, a nudge, an alert): the same
 * bubble shape a coach answer gets. One bubble per paragraph the writer left (a blank
 * line between them), and each page in `pages` pulled out of the words into a bubble of
 * its own right after the paragraph that carried it (E6), so iMessage shows its preview
 * card. `pages` are the addresses code put on this text, matched exactly: no link is
 * guessed from the words. A page the words did not carry is not added.
 *
 * Whitespace is folded and nothing is cut: every word the writer wrote goes out.
 */
export function pageBubbles(body: string, pages: readonly string[]): string[] {
  const known = [...new Set(pages.map((page) => page.trim()).filter((page) => page !== ''))]
    // The longer address first, so a page that extends another is taken whole.
    .sort((a, b) => b.length - a.length);
  const cited = body
    .split(/\n[^\S\n]*\n\s*/)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter((paragraph) => paragraph !== '')
    .map((paragraph) => withoutPages(paragraph, known));
  // Every page Hale put on the text goes out: none is dropped for sharing a paragraph.
  return bubblesWithPage(cited, true);
}

/** A paragraph's words with each known page taken out, and the pages in the order read. */
function withoutPages(
  paragraph: string,
  pages: readonly string[],
): { body: string; urls: string[] } {
  const found: { at: number; url: string }[] = [];
  let words = paragraph;
  for (const page of pages) {
    const at = words.indexOf(page);
    if (at < 0) continue;
    found.push({ at, url: page });
    words = words.split(page).join(' ');
  }
  return {
    body: tidyAfterCut(words),
    urls: found.sort((a, b) => a.at - b.at).map((entry) => entry.url),
  };
}

/** Spaces folded, and no space left before a mark or an empty pair of brackets. */
function tidyAfterCut(words: string): string {
  return words
    .replace(/[(<[]\s*[)>\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?。，！？])/g, '$1')
    .replace(/:([.!?。！？])/g, '$1')
    .trim()
    .replace(/:$/, '');
}

/** A bubble that is one page address and nothing else. */
function isPageBubble(piece: string, urls: readonly string[]): boolean {
  return urls.includes(piece);
}

/**
 * One page per bubble, each in a bubble of its own right after the pick that cited it
 * (E6): iMessage previews a link only when the message is just the link. A page the
 * reply already sent is not sent twice, and a paragraph that cites two pages sends the
 * first, so two addresses never share a bubble. `everyPage` sends each of a paragraph's
 * pages instead, one bubble each, for a text whose pages code put there (pageBubbles).
 */
function bubblesWithPage(
  cited: readonly { body: string; urls: readonly string[] }[],
  everyPage = false,
): string[] {
  const pieces: string[] = [];
  const seen = new Set<string>();
  for (const paragraph of cited) {
    const fresh = paragraph.urls.filter((candidate) => !seen.has(candidate));
    const urls = everyPage ? [...new Set(fresh)] : fresh.slice(0, 1);
    for (const url of urls) seen.add(url);
    if (paragraph.body !== '') pieces.push(paragraph.body);
    pieces.push(...urls);
  }
  return pieces;
}

/**
 * One reply string from a set of bubbles: every bubble flattened to one line (a code-
 * appended tail may carry a line break of its own), joined by {@link REPLY_BUBBLE_BREAK}.
 */
export function joinReplyBubbles(bubbles: readonly string[]): string {
  return bubbles
    .map((bubble) => bubble.replace(/\s+/g, ' ').trim())
    .filter((bubble) => bubble !== '')
    .join(REPLY_BUBBLE_BREAK);
}

/** The bubbles inside one reply string, in order, with blank ones dropped. */
export function splitReplyBubbles(reply: string): string[] {
  return reply
    .split(REPLY_BUBBLE_BREAK)
    .map((bubble) => bubble.trim())
    .filter((bubble) => bubble !== '');
}

/**
 * The nearby count, appended only when it is UNAMBIGUOUS — the gate is deterministic and
 * every failure is silence.
 *
 * The fitted body must name the subject of the count and must name no other activity the
 * turn offered — and the two tests are DELIBERATELY ASYMMETRIC, because both fail closed
 * in opposite directions. Naming the target takes EVERY distinctive word of its title;
 * naming another offer takes any one of them (`mentionsActivity`, the follow-up screen's
 * own matcher). Under the any-word rule in both places, "Saturday works, add it" counts
 * as naming "Saturday storytime", and a count about one activity lands on a sentence
 * about another.
 *
 * PRECEDENCE: a turn that also registered a plan offer or a referral drops this
 * altogether (see the caller). A count is the least important thing in any message that
 * also carries a promise. An activity URL does not drop it — the count is about that
 * find, and the page is how the parent opens it.
 */
function nearbyClause(fittedBody: string, nearby: SmsReplyArgs['nearby']): string | null {
  if (!nearby) return null;
  const haystack = [fittedBody.toLowerCase()];
  if (!namesInFull(haystack[0] as string, nearby.title)) return null;
  if (nearby.otherTitles.some((title) => mentionsActivity(haystack, title))) return null;
  return nearby.clause;
}

/** Every distinctive word of the title, and there has to be at least one — a title with
 * none ("Drop-in class") is a title this cannot tell apart from an ordinary sentence. */
function namesInFull(body: string, title: string): boolean {
  const words = distinctiveWords(title);
  return words.length > 0 && words.every((word) => body.includes(word));
}

/**
 * Drop the offer when the model also wrote it into the answer.
 *
 * Matched as a SUFFIX of the whole body rather than sentence by sentence, because the
 * offer is itself two sentences ("Want the full plan? Reply YES and I'll send it.") and
 * a per-sentence walk from the end stops at the first one it does not recognise. Only
 * at the end, so an answer that legitimately uses those words mid-sentence is untouched.
 */
function dropDuplicateOffer(body: string, offer: string): string {
  const needle = offer.trim().toLowerCase();
  if (needle === '') return body;
  const haystack = body.trim();
  if (!haystack.toLowerCase().endsWith(needle)) return haystack;
  return haystack.slice(0, haystack.length - needle.length).trim();
}

/**
 * Kat reply. A single newline is a bubble the model already wrote. `plainText`
 * folds every newline into a space, so those lines were leaving as one bubble.
 * A blank line is already a boundary. A run of newlines stays one boundary.
 */
export function katReplyBreaks(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\n+/g, '\n\n');
}

/** About one phone line. A bubble past this is broken at the model's own pause. */
const KAT_REPLY_SOFT = 80;

function isAddressBubble(bubble: string): boolean {
  const trimmed = bubble.trim();
  return trimmed.length > 0 && hasLinkShape(trimmed) && withoutLinks(trimmed) === '';
}

function bubblesOf(packed: string): string[] {
  return packed
    .split(/\n\n/u)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0);
}

/** A line past this is still broken, even when the 80-character pack cannot. */
const KAT_REPLY_CAP = 120;

/**
 * Kat reply only. A page address stays its own bubble. A bubble past one
 * phone line is broken where the model already broke it: a sentence, then a
 * pause. A single sentence with no pause stays whole up to 120 characters.
 * Past 120 it breaks at a space, into pieces of one phone line. No words are added. A comma stays with the
 * piece it was written on.
 */
export function settleKatReplyBubbles(bubbles: readonly string[]): string[] {
  const out: string[] = [];
  for (const bubble of bubbles) {
    const trimmed = bubble.trim();
    if (trimmed.length === 0) continue;
    if (isAddressBubble(trimmed) || trimmed.length <= KAT_REPLY_SOFT) {
      out.push(trimmed);
      continue;
    }
    const packed = prefixSentencesToBubbles(trimmed, KAT_REPLY_SOFT, 8, KAT_REPLY_CAP) ?? trimmed;
    for (const piece of bubblesOf(packed)) {
      if (piece.length <= KAT_REPLY_CAP) {
        out.push(piece);
        continue;
      }
      const tighter = prefixSentencesToBubbles(piece, KAT_REPLY_CAP, 8) ?? piece;
      out.push(...bubblesOf(tighter));
    }
  }
  const unique: string[] = [];
  for (const bubble of out) {
    if (unique.at(-1) === bubble) continue;
    unique.push(bubble);
  }
  return unique;
}
