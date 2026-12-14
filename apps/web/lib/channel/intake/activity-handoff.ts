import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { splitSentencesToBubbles } from '~/lib/channel/blank-line-bubbles';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { hasLinkShape, linkHostname, wordsAsHandsetReads } from '~/lib/format/link-shape';
import {
  type ActiveNetActivityFacts,
  type ActiveNetTermFacts,
  activeNetDetailRef,
  readActiveNetActivity,
  readActiveNetTermFacts,
} from '~/lib/signup/activenet-detail';
import { offerSignupFromFacts } from '~/lib/signup/offer-from-facts';
import {
  type PlanReplyFacts,
  type PlanReplyWriter,
  createPlanReplyWriter,
  planReplyBody,
} from '~/lib/signup/plan/writer';
import { foldMessage } from './onboarding-turn';

/**
 * Aged children provision as themselves. An expecting parent has answered ages
 * and still provisions, with no child row and no invented birth date.
 */
export function childrenForProvision<T>(
  aged: readonly T[] | null,
  agesAnswered: boolean,
): T[] | null {
  if (aged && aged.length > 0) return [...aged];
  if (agesAnswered) return [];
  return null;
}

function stripLinkTail(value: string): string {
  return value.replace(/[),.;!?]+$/gu, '');
}

/** The host the parser reads is the start of the slice, not a name buried after other words. */
function opensAtStart(slice: string): boolean {
  const host = linkHostname(slice);
  if (!host) return false;
  const bare = slice.replace(/^https?:\/\//iu, '');
  return bare.toLowerCase().startsWith(host);
}

/** The link a handset would open inside one word, including a URL glued to the words before it. */
function linkSlice(word: string): string | null {
  const cleaned = word.replace(/^[<(["'`“‘]+|[>)\]"'`”’]+$/gu, '');
  const scheme = /https?:\/\//iu.exec(cleaned);
  if (scheme) {
    const slice = stripLinkTail(cleaned.slice(scheme.index));
    if (opensAtStart(slice)) return slice;
  }
  const www = /www\./iu.exec(cleaned);
  if (www) {
    const slice = stripLinkTail(cleaned.slice(www.index));
    if (opensAtStart(slice)) return slice;
  }
  if (/^[A-Za-z0-9]/u.test(cleaned) && hasLinkShape(cleaned) && opensAtStart(cleaned)) {
    return stripLinkTail(cleaned);
  }
  for (let i = 0; i < cleaned.length; i += 1) {
    if (!/[A-Za-z0-9]/u.test(cleaned[i] ?? '')) continue;
    const slice = stripLinkTail(cleaned.slice(i));
    if (slice.length < 12 || !hasLinkShape(slice) || !opensAtStart(slice)) continue;
    return slice;
  }
  return null;
}

function httpsFromSlice(slice: string): string | null {
  const withScheme = /^https?:\/\//iu.test(slice) ? slice : `https://${slice}`;
  const https = withScheme.toLowerCase().startsWith('http://')
    ? `https://${withScheme.slice('http://'.length)}`
    : withScheme;
  return absoluteHttpsUrl(https);
}

/**
 * https pages in the text. A word is what the handset reads, so a link glued
 * to the words before it, or written without https://, still counts. Not a
 * split on spaces, and not a list of words.
 */
export function httpsUrlsIn(text: string): string[] {
  const found: string[] = [];
  for (const word of wordsAsHandsetReads(text)) {
    if (!hasLinkShape(word)) continue;
    const slice = linkSlice(word);
    if (!slice) continue;
    const url = httpsFromSlice(slice);
    if (url && !found.includes(url)) found.push(url);
  }
  return found;
}

function pickActivityUrl(urls: readonly string[], signupAsk: boolean): string | null {
  const active = urls.find((url) => activeNetDetailRef(url));
  if (active) return active;
  if (signupAsk) return urls[0] ?? null;
  return null;
}

function sameHttpsPage(left: string, right: string): boolean {
  const a = absoluteHttpsUrl(left);
  const b = absoluteHttpsUrl(right);
  if (!a || !b) return false;
  try {
    const leftUrl = new URL(a);
    const rightUrl = new URL(b);
    leftUrl.hash = '';
    rightUrl.hash = '';
    return leftUrl.toString() === rightUrl.toString();
  } catch {
    return a === b;
  }
}

/**
 * A page the model copied, only when it is one of the pages already offered.
 * A URL the model invented is not a page.
 */
function offeredSignupPage(
  signupPage: string | null | undefined,
  offered: readonly string[] | undefined,
): string | null {
  const raw = signupPage?.trim() ?? '';
  if (!raw) return null;
  const page =
    absoluteHttpsUrl(raw) ?? absoluteHttpsUrl(`https://${raw.replace(/^https?:\/\//iu, '')}`);
  if (!page) return null;
  return (offered ?? []).some((item) => sameHttpsPage(item, page)) ? page : null;
}

/**
 * The page this intake turn is about. A link in this turn wins. A link from
 * the same burst counts only when this turn asks to sign up and has no link
 * of its own. A signup ask with no link uses the page the model copied from
 * the activities just offered. An older turn's link does not.
 */
export function intakeActivityUrl(input: {
  parentWords: string;
  /** The same burst, not older turns. */
  earlier?: readonly string[];
  signupAsk: boolean;
  signupPage?: string | null;
  offeredPages?: readonly string[];
}): string | null {
  const own = pickActivityUrl(httpsUrlsIn(input.parentWords), input.signupAsk);
  if (own) return own;
  if (!input.signupAsk) return null;
  const burst = (input.earlier ?? []).flatMap((text) => httpsUrlsIn(text));
  const fromBurst = pickActivityUrl(burst, true);
  if (fromBurst) return fromBurst;
  return offeredSignupPage(input.signupPage, input.offeredPages);
}

export interface IntakeActivityOffer {
  body: string;
  prose: string;
  bubbles: string[];
  activityName: string | null;
}

export interface IntakeActivityDeps {
  readActivity?: (pageUrl: string) => Promise<ActiveNetActivityFacts | null>;
  readTerms?: (pageUrl: string) => Promise<ActiveNetTermFacts | null>;
  write?: PlanReplyWriter['write'];
  recordOffer?: (input: {
    url: string;
    activity: ActiveNetActivityFacts;
    terms: ActiveNetTermFacts | null;
    childId: string;
    childName: string | null;
  }) => Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  childFor?: (
    familyId: string,
    nameHint: string | null,
  ) => Promise<{ id: string; name: string | null } | null>;
}

function offerBubbles(prose: string, url: string): { body: string; bubbles: string[] } {
  const packed = splitSentencesToBubbles(prose, 160);
  const bubbles = packed
    .split(/\n\n/u)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0);
  bubbles.push(url);
  return { body: bubbles.join('\n\n'), bubbles };
}

function planFacts(input: {
  activity: ActiveNetActivityFacts | null;
  terms: ActiveNetTermFacts | null;
  url: string;
  childName: string | null;
  language: string | null;
  timeZone: string;
  now: Date;
}): PlanReplyFacts {
  const price = input.activity?.priceCents ?? input.terms?.priceCents ?? null;
  const unread: ('page' | 'refund' | 'age' | 'prerequisite' | 'price')[] = [];
  if (!input.activity) unread.push('page');
  if (!input.terms?.refundQuote) unread.push('refund');
  if (!input.terms?.ageBand) unread.push('age');
  if (price == null) unread.push('price');
  const sessions = (input.activity?.sessions ?? []).map((session) => ({
    label: session.label,
    startsAt: session.startsAt,
    endsAt: session.endsAt,
    priceCents: session.priceCents,
  }));
  return {
    moment: 'offer',
    mode: 'assisted',
    childFirstName: input.childName,
    opensAt: {
      local: input.activity?.opensAt ?? input.now.toISOString(),
      timeZone: input.timeZone,
    },
    sessions,
    maxPriceCents: price,
    waiverAccepted: null,
    question: null,
    refusal: null,
    run: null,
    language: input.language,
    activityLabel: input.activity?.name ?? input.terms?.name ?? null,
    terms: {
      free: price === 0,
      rates: price != null && price > 0 ? [{ rate: 'resident', cents: price }] : [],
      residency: 'unknown',
      tax: input.terms?.tax ?? 'unknown',
      refund: input.terms?.refundQuote ?? null,
      ageFit: 'unknown',
      ageBand: input.terms?.ageBand ?? null,
      prerequisite: input.terms?.prerequisite ?? { required: 'unknown', quote: null },
      priorChargeUnknown: false,
      unread,
      hold: 'age_unconfirmed',
    },
  };
}

function defaultWriter(): PlanReplyWriter['write'] {
  const writer = createPlanReplyWriter(() => resolveReplyClient(undefined));
  return (facts) => writer.write(facts);
}

async function defaultChild(
  database: Database,
  familyId: string,
  nameHint: string | null,
): Promise<{ id: string; name: string | null } | null> {
  const rows = await database
    .select({ id: schema.children.id, name: schema.children.name })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  if (rows.length === 1) return rows[0] ?? null;
  if (!nameHint) return null;
  const folded = foldMessage(nameHint);
  return rows.find((row) => row.name != null && foldMessage(row.name) === folded) ?? null;
}

/**
 * The linked activity, read and offered. Null when this turn is not that ask.
 * The walk's draft is not returned: a denial of a real feature does not go out.
 * Nothing here registers or pays.
 */
export async function intakeActivityReply(
  input: {
    parentWords: string;
    earlier?: readonly string[];
    signupAsk: boolean;
    signupPage?: string | null;
    offeredPages?: readonly string[];
    childName: string | null;
    language: string | null;
    now: Date;
    timeZone: string | null;
    familyId: string | null;
    parentUserId: string | null;
    database?: Database | null;
  },
  deps: IntakeActivityDeps = {},
): Promise<IntakeActivityOffer | { unsent: 'page_unread' | 'offer_unwritten' } | null> {
  const url = intakeActivityUrl(input);
  if (!url) return null;
  const readActivity = deps.readActivity ?? readActiveNetActivity;
  const readTerms = deps.readTerms ?? readActiveNetTermFacts;
  const [activity, terms] = await Promise.all([
    readActivity(url).catch(() => null),
    readTerms(url).catch(() => null),
  ]);
  const zone = input.timeZone ?? 'America/Toronto';
  const child = input.familyId
    ? await (
        deps.childFor ??
        ((familyId: string, nameHint: string | null) =>
          input.database ? defaultChild(input.database, familyId, nameHint) : Promise.resolve(null))
      )(input.familyId, input.childName)
    : null;
  if (
    child &&
    input.familyId &&
    input.parentUserId &&
    activity &&
    activity.sessions.length > 0 &&
    deps.recordOffer
  ) {
    const recorded = await deps.recordOffer({
      url,
      activity,
      terms,
      childId: child.id,
      childName: child.name,
    });
    if (recorded.ok && recorded.text.trim().length > 0) {
      const prose = recorded.text.includes(url)
        ? recorded.text.replace(url, '').trim()
        : recorded.text.trim();
      const packed = offerBubbles(prose, url);
      return { ...packed, prose, activityName: activity.name };
    }
  }
  if (
    child &&
    input.familyId &&
    input.parentUserId &&
    activity &&
    activity.sessions.length > 0 &&
    input.database &&
    !deps.recordOffer &&
    !deps.write
  ) {
    const recorded = await offerSignupFromFacts(input.database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      childId: child.id,
      now: input.now,
      activityLabel: activity.name,
      planOpensAt: activity.opensAt ? new Date(activity.opensAt) : null,
      facts: {
        source: 'chat',
        evidence: JSON.stringify({
          name: activity.name,
          priceCents: activity.priceCents,
          refund: terms?.refundQuote ?? null,
          ageBand: terms?.ageBand ?? null,
          sessions: activity.sessions.map((session) => session.label),
        }),
        registrationUrl: url,
        sessions: activity.sessions,
        approvedPriceCents: null,
        childFirstName: child.name,
        language: input.language,
      },
    });
    if (recorded.ok) {
      const prose = recorded.text.includes(url)
        ? recorded.text.replace(url, '').trim()
        : recorded.text.trim();
      const packed = offerBubbles(prose, url);
      return { ...packed, prose, activityName: activity.name };
    }
  }
  const write = deps.write ?? (deps.recordOffer ? null : defaultWriter());
  if (!write) return { unsent: activity ? 'offer_unwritten' : 'page_unread' };
  const facts = planFacts({
    activity,
    terms,
    url,
    childName: child?.name ?? input.childName,
    language: input.language,
    timeZone: zone,
    now: input.now,
  });
  const draft = await write(facts);
  if (!draft || draft.trim().length === 0) {
    return { unsent: activity ? 'offer_unwritten' : 'page_unread' };
  }
  const sent = planReplyBody(draft.trim(), null);
  const packed = offerBubbles(sent, url);
  return { ...packed, prose: sent, activityName: activity?.name ?? terms?.name ?? null };
}
