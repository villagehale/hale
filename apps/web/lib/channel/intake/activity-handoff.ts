import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { bubblesWithin } from '~/lib/channel/within-limit';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { httpsPagesIn } from '~/lib/format/link-shape';
import {
  type ActiveNetActivityFacts,
  type ActiveNetTermFacts,
  activeNetDetailRef,
  readActiveNetActivity,
  readActiveNetTermFacts,
} from '~/lib/signup/activenet-detail';
import { authorizedSignupEnabled } from '~/lib/signup/flag';
import { offerSignupFromFacts } from '~/lib/signup/offer-from-facts';
import type { SignupOfferWriter } from '~/lib/signup/offer-writer';
import {
  type PlanReplyFacts,
  type PlanReplyWriter,
  createPlanReplyWriter,
  planReplyBody,
} from '~/lib/signup/plan/writer';
import { askStamp } from '~/lib/signup/store';
import { ageFitFromRule } from '~/lib/signup/terms/evaluate';
import type { SignupSession } from '~/lib/signup/types';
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

/**
 * https pages in the text. The shared reader handles a link glued to the words
 * before it, and a host written with no scheme.
 */
export function httpsUrlsIn(text: string): string[] {
  return httpsPagesIn(text);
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
  const page = httpsPagesIn(raw)[0] ?? null;
  if (!page) return null;
  return (offered ?? []).some((item) => sameHttpsPage(item, page)) ? page : null;
}

/**
 * The page this intake turn is about. A link in this turn wins. A link from
 * the same burst counts only when this turn asks to sign up and has no link
 * of its own. A signup ask with no link of its own uses an earlier ActiveNet
 * activity page, then the page the model copied from the activities just offered.
 */
export function intakeActivityUrl(input: {
  parentWords: string;
  /** The same burst, not older turns. */
  earlier?: readonly string[];
  /** An ActiveNet activity page already sent, used only when this turn asks to sign up. */
  remembered?: string | null;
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
  const carried = input.remembered ? activeNetDetailRef(input.remembered) : null;
  if (carried) return carried.pageUrl;
  return offeredSignupPage(input.signupPage, input.offeredPages);
}

/** The first ActiveNet activity page in these texts, or null. A connect link is not one. */
export function rememberedActivityUrl(bodies: readonly string[]): string | null {
  for (const body of bodies) {
    for (const url of httpsUrlsIn(body)) {
      const ref = activeNetDetailRef(url);
      if (ref) return ref.pageUrl;
    }
  }
  return null;
}

/** ActiveNet activity pages a parent already sent, for a later signup offer. */
export function activityLinksInTranscript(
  messages: readonly { role: string; content: string }[],
): string[] {
  const found: string[] = [];
  const add = (url: string) => {
    if (!found.includes(url)) found.push(url);
  };
  for (const message of messages) {
    if (message.role !== 'user') continue;
    for (const url of httpsUrlsIn(message.content)) {
      const ref = activeNetDetailRef(url);
      if (!ref) continue;
      add(url);
      add(ref.pageUrl);
    }
  }
  return found;
}

export interface IntakeActivityOffer {
  body: string;
  prose: string;
  bubbles: string[];
  activityName: string | null;
  /** Set when an ask was recorded. The send stamps this id. */
  offerId?: string;
}

interface IntakeChild {
  id: string;
  name: string | null;
  dateOfBirth?: string | null;
  dobPrecision?: string | null;
}

export interface IntakeActivityDeps {
  readActivity?: (pageUrl: string) => Promise<ActiveNetActivityFacts | null>;
  readTerms?: (pageUrl: string) => Promise<ActiveNetTermFacts | null>;
  write?: PlanReplyWriter['write'];
  /** The plan writer. Tests inject one. Production uses the reply model. */
  planWriter?: PlanReplyWriter;
  /** The one-shot offer writer. Tests inject one. Production uses the reply model. */
  offerWriter?: SignupOfferWriter;
  recordOffer?: (input: {
    url: string;
    activity: ActiveNetActivityFacts;
    terms: ActiveNetTermFacts | null;
    childId: string;
    childName: string | null;
  }) => Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  childFor?: (familyId: string, nameHint: string | null) => Promise<IntakeChild | null>;
}

function offerBubbles(prose: string, url: string): { body: string; bubbles: string[] } {
  const packed = bubblesWithin(prose, 160);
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
  ageFit?: 'in_band' | 'outside_band' | 'unknown';
}): PlanReplyFacts {
  const price = input.activity?.priceCents ?? input.terms?.priceCents ?? null;
  const ageFit = input.ageFit ?? 'unknown';
  const unread: ('page' | 'refund' | 'age' | 'prerequisite' | 'price')[] = [];
  if (!input.activity) unread.push('page');
  if (!input.terms?.refundQuote) unread.push('refund');
  if (ageFit === 'unknown') unread.push('age');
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
      ageFit,
      ageBand: input.terms?.ageBand ?? null,
      prerequisite: input.terms?.prerequisite ?? { required: 'unknown', quote: null },
      priorChargeUnknown: false,
      unread,
      hold: ageFit === 'unknown' ? 'age_unconfirmed' : null,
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
): Promise<IntakeChild | null> {
  const rows = await database
    .select({
      id: schema.children.id,
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
  if (rows.length === 1) return rows[0] ?? null;
  if (!nameHint) return null;
  const folded = foldMessage(nameHint);
  return rows.find((row) => row.name != null && foldMessage(row.name) === folded) ?? null;
}

function signupOpenFor(familyId: string | null): boolean {
  return familyId !== null && authorizedSignupEnabled(familyId);
}

/** An enroll link is one session. Chat does not open it. The harness names the path. */
function isEnrollPage(url: string): boolean {
  return activeNetDetailRef(url)?.enroll === true;
}

function parentLinkSession(url: string, parentWords: string): SignupSession {
  const parts = new URL(url).pathname.split('/').filter((part) => part.length > 0);
  const numeric = [...parts].reverse().find((part) => /^\d+$/.test(part)) ?? null;
  const id = `link${numeric ?? 'page'}`.slice(0, 80);
  const rest = parentWords.split(url).join(' ').replace(/\s+/g, ' ').trim();
  // A follow-up with no link ("So can you sign Leo up for the class I sent?") leaves the
  // whole sentence here. The offer writer refuses a class named by the parent's own
  // sentence, so the session is then named by its activity id, as the enroll link names it.
  const sentence = rest.split(' ').filter(Boolean).length >= 4;
  const label = (rest.length > 0 && !sentence ? rest : (numeric ?? 'registration')).slice(0, 80);
  return { id, label, startsAt: '', endsAt: '', full: false, priceCents: null };
}

async function ageFitFor(
  child: IntakeChild | null,
  terms: ActiveNetTermFacts | null,
  now: Date,
  timeZone: string,
): Promise<'in_band' | 'outside_band' | 'unknown'> {
  const rule = terms?.ageRule;
  const dob = child?.dateOfBirth;
  if (!rule || !dob || !child) return 'unknown';
  return ageFitFromRule(
    { ...rule, asOf: terms.ageAsOf },
    { id: child.id, dateOfBirth: dob, dobPrecision: child.dobPrecision ?? 'exact' },
    { now, timeZone },
  );
}

/**
 * The intake offer's text went out on this channel row, so a later yes can bind it.
 * An offer whose text never went stays unasked.
 */
export async function keepIntakeActivityOffer(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    offerId: string | null;
    channelMessageId: string | null;
  },
): Promise<void> {
  if (!input.offerId || !input.channelMessageId) return;
  const keep = await askStamp(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    offerIds: [input.offerId],
  })();
  await keep(input.channelMessageId);
}

/**
 * The linked activity, read and offered. Null when this turn is not that ask.
 * The walk's draft is not returned: a denial of a real feature does not go out.
 * Nothing here registers or pays.
 */
/**
 * The parent already named the page. Store one session for that URL so a yes
 * reaches the signup handler. The handler's browser opens the page.
 */
async function offerParentLink(
  input: {
    parentWords: string;
    childName: string | null;
    language: string | null;
    now: Date;
    familyId: string | null;
    parentUserId: string | null;
    database?: Database | null;
  },
  url: string,
  deps: IntakeActivityDeps,
): Promise<IntakeActivityOffer | { unsent: 'offer_unwritten' } | null> {
  const child = input.familyId
    ? await (
        deps.childFor ??
        ((familyId: string, nameHint: string | null) =>
          input.database ? defaultChild(input.database, familyId, nameHint) : Promise.resolve(null))
      )(input.familyId, input.childName)
    : null;
  if (!signupOpenFor(input.familyId) || !child || !input.familyId || !input.parentUserId) {
    return null;
  }
  if (!input.database || deps.recordOffer || deps.write) return null;
  const session = parentLinkSession(url, input.parentWords);
  const activityId = activeNetDetailRef(url)?.activityId ?? null;
  const recorded = await offerSignupFromFacts(
    input.database,
    {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      childId: child.id,
      now: input.now,
      activityLabel: session.label === activityId ? null : session.label,
      planOpensAt: null,
      skipPageRead: true,
      parentWords: input.parentWords,
      facts: {
        source: 'chat',
        evidence: JSON.stringify({ registrationUrl: url, label: session.label }),
        registrationUrl: url,
        sessions: [session],
        approvedPriceCents: null,
        childFirstName: child.name,
        language: input.language,
      },
    },
    {
      ...(deps.planWriter ? { planWriter: deps.planWriter } : {}),
      ...(deps.offerWriter ? { writer: deps.offerWriter } : {}),
    },
  );
  if (!recorded.ok) return { unsent: 'offer_unwritten' };
  const prose = recorded.text.includes(url)
    ? recorded.text.replace(url, '').trim()
    : recorded.text.trim();
  const packed = offerBubbles(prose, url);
  return { ...packed, prose, activityName: session.label, offerId: recorded.offerId };
}

export async function intakeActivityReply(
  input: {
    parentWords: string;
    earlier?: readonly string[];
    /** An ActiveNet activity page from an earlier inbound, when this turn asks to sign up. */
    remembered?: string | null;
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
  if (isEnrollPage(url)) return offerParentLink(input, url, deps);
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
  const open = signupOpenFor(input.familyId);
  const ageFit = await ageFitFor(child, terms, input.now, zone);
  if (
    open &&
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
    open &&
    child &&
    input.familyId &&
    input.parentUserId &&
    activity &&
    activity.sessions.length > 0 &&
    input.database &&
    !deps.recordOffer &&
    !deps.write
  ) {
    const recorded = await offerSignupFromFacts(
      input.database,
      {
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
      },
      deps.planWriter ? { planWriter: deps.planWriter } : {},
    );
    if (recorded.ok) {
      const prose = recorded.text.includes(url)
        ? recorded.text.replace(url, '').trim()
        : recorded.text.trim();
      const packed = offerBubbles(prose, url);
      return { ...packed, prose, activityName: activity.name, offerId: recorded.offerId };
    }
  }
  const planWriter = deps.planWriter;
  const write =
    deps.write ??
    (planWriter ? (facts: PlanReplyFacts) => planWriter.write(facts) : null) ??
    (deps.recordOffer ? null : defaultWriter());
  if (!write) return { unsent: activity ? 'offer_unwritten' : 'page_unread' };
  const facts = planFacts({
    activity,
    terms,
    url,
    childName: child?.name ?? input.childName,
    language: input.language,
    timeZone: zone,
    now: input.now,
    ageFit,
  });
  const draft = await write(open ? facts : { ...facts, signupLater: true });
  if (!draft || draft.trim().length === 0) {
    return { unsent: activity ? 'offer_unwritten' : 'page_unread' };
  }
  const sent = planReplyBody(draft.trim(), null);
  const packed = offerBubbles(sent, url);
  return { ...packed, prose: sent, activityName: activity?.name ?? terms?.name ?? null };
}
