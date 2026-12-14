import { type Database, schema } from '@hale/db';
import { ageInMonths } from '@hale/types';
import { and, eq } from 'drizzle-orm';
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
import { activityKeyFor } from '~/lib/signup/offer-from-facts';
import {
  type PlanReplyFacts,
  type PlanReplyWriter,
  createPlanReplyWriter,
  planReplyBody,
} from '~/lib/signup/plan/writer';
import { recordSignupOffer } from '~/lib/signup/store';
import { ageFitFromRule } from '~/lib/signup/terms/evaluate';
import { foldMessage } from './onboarding-turn';

/** One offer write. A hang past this is an unwritten offer, not a silent wait. */
export const OFFER_WRITE_TIMEOUT_MS = 8_000;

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
  /** An exact birth date already stored. The date is not sent to the model. */
  childBirth?: (
    familyId: string,
    childId: string,
  ) => Promise<{ dateOfBirth: string; dobPrecision: string } | null>;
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

/** Years, and the months left over. The date of birth stays here and is not returned. */
export function spokenChildAge(
  dateOfBirth: string,
  now: Date,
): { years: number; months: number } | null {
  const total = ageInMonths(dateOfBirth, now);
  if (!Number.isFinite(total) || total < 0) return null;
  return { years: Math.floor(total / 12), months: total % 12 };
}

function planFacts(input: {
  activity: ActiveNetActivityFacts | null;
  terms: ActiveNetTermFacts | null;
  url: string;
  childName: string | null;
  language: string | null;
  timeZone: string;
  now: Date;
  parentWords: string;
  child?: { id: string; dateOfBirth: string; dobPrecision: string } | null;
}): PlanReplyFacts {
  const price = input.activity?.priceCents ?? input.terms?.priceCents ?? null;
  const exact =
    input.child?.dobPrecision === 'exact' && input.child.dateOfBirth ? input.child : null;
  const childAge = exact ? spokenChildAge(exact.dateOfBirth, input.now) : null;
  const ageFit =
    exact && input.terms?.ageRule
      ? ageFitFromRule(
          { ...input.terms.ageRule, asOf: input.terms.ageAsOf },
          {
            id: exact.id,
            dateOfBirth: exact.dateOfBirth,
            dobPrecision: exact.dobPrecision,
          },
          { now: input.now, timeZone: input.timeZone },
        )
      : 'unknown';
  const unread: ('page' | 'refund' | 'age' | 'prerequisite' | 'price')[] = [];
  if (!input.activity) unread.push('page');
  if (!input.terms?.refundQuote) unread.push('refund');
  if (!input.terms?.ageBand && ageFit === 'unknown') unread.push('age');
  if (price == null) unread.push('price');
  const sessions = (input.activity?.sessions ?? []).map((session) => ({
    label: session.label,
    startsAt: session.startsAt,
    endsAt: session.endsAt,
    priceCents: session.priceCents,
  }));
  const opensAt = input.activity?.opensAt ? new Date(input.activity.opensAt) : null;
  const alreadyOpen =
    !opensAt || Number.isNaN(opensAt.getTime()) || opensAt.getTime() <= input.now.getTime();
  const venue = input.activity?.venue?.trim() || null;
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
    parentWords: input.parentWords,
    intakeOffer: true,
    activityLabel: input.activity?.name ?? input.terms?.name ?? null,
    ...(venue ? { venue } : {}),
    ...(childAge ? { childAge } : {}),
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
      runsNow: alreadyOpen,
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
  const write = deps.write ?? (deps.recordOffer ? null : defaultWriter());
  if (!write) return { unsent: activity ? 'offer_unwritten' : 'page_unread' };
  const aged =
    child && input.familyId
      ? await (
          deps.childBirth ??
          ((familyId: string, childId: string) =>
            input.database ? exactChild(input.database, familyId, childId) : Promise.resolve(null))
        )(input.familyId, child.id)
      : null;
  const facts = planFacts({
    activity,
    terms,
    url,
    childName: child?.name ?? input.childName,
    language: input.language,
    timeZone: zone,
    now: input.now,
    parentWords: input.parentWords,
    child:
      child && aged
        ? {
            id: child.id,
            dateOfBirth: aged.dateOfBirth,
            dobPrecision: aged.dobPrecision,
          }
        : null,
  });
  const draft = await writeOfferWithin(write, facts);
  if (!draft || draft.trim().length === 0) {
    return { unsent: activity ? 'offer_unwritten' : 'page_unread' };
  }
  if (
    child &&
    input.familyId &&
    input.parentUserId &&
    activity &&
    activity.sessions.length > 0 &&
    input.database &&
    !deps.recordOffer
  ) {
    await rememberOffer(input.database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      childId: child.id,
      now: input.now,
      url,
      activity,
    });
  }
  const sent = planReplyBody(draft.trim(), null);
  const packed = offerBubbles(sent, url);
  return { ...packed, prose: sent, activityName: activity?.name ?? terms?.name ?? null };
}

async function exactChild(
  database: Database,
  familyId: string,
  childId: string,
): Promise<{ id: string; dateOfBirth: string; dobPrecision: string } | null> {
  const [row] = await database
    .select({
      id: schema.children.id,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
    })
    .from(schema.children)
    .where(and(eq(schema.children.id, childId), eq(schema.children.familyId, familyId)))
    .limit(1);
  if (!row?.dateOfBirth) return null;
  return row;
}

function writeOfferWithin(
  write: PlanReplyWriter['write'],
  facts: PlanReplyFacts,
): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      console.error({ reason: 'offer_write_timeout' }, 'intake: offer not written');
      resolve(null);
    }, OFFER_WRITE_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    write(facts).then(
      (text) => {
        clearTimeout(timer);
        resolve(text);
      },
      (err: unknown) => {
        clearTimeout(timer);
        console.error(
          { reason: err instanceof Error ? err.name : 'unknown' },
          'intake: offer not written',
        );
        resolve(null);
      },
    );
  });
}

/** The yes needs a row. A failed store is named and does not hide the text already written. */
async function rememberOffer(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    childId: string;
    now: Date;
    url: string;
    activity: ActiveNetActivityFacts;
  },
): Promise<void> {
  try {
    const opens = input.activity.opensAt ? new Date(input.activity.opensAt) : null;
    const stored = await recordSignupOffer(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      childId: input.childId,
      activityKey: activityKeyFor(input.url),
      activityLabel: input.activity.name,
      registrationUrl: input.url,
      sessions: [...input.activity.sessions],
      approvedPriceCents: null,
      planOpensAt: opens,
      planAlreadyOpen: !opens || opens.getTime() <= input.now.getTime(),
      now: input.now,
    });
    if (!stored.ok) {
      console.error({ reason: stored.reason }, 'intake: offer not recorded');
    }
  } catch (err) {
    console.error(
      { reason: err instanceof Error ? err.name : 'unknown' },
      'intake: offer not recorded',
    );
  }
}
