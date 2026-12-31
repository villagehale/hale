import { type AgentClient, hasGarbledText, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate, withoutLinks } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import type { PlanCharged } from '~/lib/signup/browser-use/plan-engine';
import { SITE_CHOICE_LABEL_MAX_CHARS } from '~/lib/signup/site-choices';
import { moneyCentsWritten } from '~/lib/signup/terms/money';
import {
  MAX_PAGE_QUOTE_CHARS,
  MAX_PREREQUISITE_QUOTE_CHARS,
  untrustedPageWords,
} from '~/lib/signup/terms/page-words';
import type { CartDifference, SignupTermsHold, SignupTermsShown } from '~/lib/signup/terms/types';

/**
 * VIL-558 · EVERY TEXT ABOUT A REGISTRATION PLAN.
 *
 * The offer, the confirmation, a take-back, a question and the notice after the run are
 * all model-written from these facts. There is no fixed line here. The model never writes
 * a link: when the parent needs one, code appends it after the text, so a live-view link
 * never reaches a model and a draft cannot point anywhere else.
 *
 * A missing client, skill or a failed draft returns null and names why. Nothing falls
 * back to stock copy.
 */

export type PlanReplyMoment =
  | 'offer'
  | 'approved'
  | 'cancelled'
  | 'declined'
  | 'clarify'
  | 'refused'
  | 'run_finished'
  | 'pending_approval'
  | 'pending_approval_closed';

export interface PlanReplySession {
  label: string;
  startsAt: string;
  endsAt: string;
  priceCents: number | null;
}

export interface PlanRunFacts {
  outcome: string;
  detail: string;
  confirmed: boolean;
  sessionLabel: string | null;
  cartTotalCents: number | null;
  amountChargedCents: number | null;
  /** What Hale's run charged, from the engine: `nothing`, `unknown`, or the cents read. */
  charged: PlanCharged;
  liveBrowser: boolean;
  holdMinutes: number | null;
  /** VIL-715 · what differed from the approval, on a `cart_mismatch`. Absent otherwise. */
  cartDifferences?: CartDifference[];
}

/**
 * VIL-715 · what Hale read on the program's page, for the text that asks and the texts after
 * it. Absent on an ask without terms, so the writer's request stays what it was.
 */
export interface PlanReplyTerms {
  free: boolean;
  /** The prices this family may be charged. */
  rates: SignupTermsShown['sessions'][number]['rates'];
  residency: SignupTermsShown['residency'];
  tax: SignupTermsShown['sessions'][number]['tax'];
  refund: string | null;
  ageFit: SignupTermsShown['age']['fit'];
  ageBand: string | null;
  prerequisite: SignupTermsShown['prerequisite'];
  priorChargeUnknown: boolean;
  /** What Hale could not confirm on the page, by name. */
  unread: ('page' | 'refund' | 'age' | 'prerequisite' | 'price')[];
  /** The approval's ack: Hale starts now and will text when it is done. */
  runsNow?: boolean;
  /** The approval's ack: Hale will stop at checkout for the parent to finish. */
  hold?: SignupTermsHold | null;
}

export interface PlanReplyFacts {
  moment: PlanReplyMoment;
  /**
   * `auto`: Hale fills the registration. When `paymentEnabled` is true, Hale also pays with
   * the card saved on the city account. `assisted` (ActiveNet): Hale fills the registration
   * and the parent submits and pays on the live browser.
   */
  mode: 'auto' | 'assisted';
  /**
   * True only when Hale may pay. False or absent: the parent pays at the handoff, and a
   * yes means Hale fills the registration and stops at payment.
   */
  paymentEnabled?: boolean;
  childFirstName: string | null;
  /**
   * When registration opens. Absent or null when it is already open, so the writer
   * is given no opening time.
   */
  opensAt?: { local: string; timeZone: string } | null;
  /**
   * True when registration is already open, so Hale starts now. Also set on
   * `terms.runsNow` when the ask has terms.
   */
  runsNow?: boolean;
  sessions: readonly PlanReplySession[];
  maxPriceCents: number | null;
  waiverAccepted: boolean | null;
  question: string | null;
  refusal: string | null;
  run: PlanRunFacts | null;
  language: string | null;
  /**
   * The parent's latest words. When set, the text is written in their language and
   * `language` is not a stored tag that can override them.
   */
  parentWords?: string | null;
  terms?: PlanReplyTerms;
  /** VIL-715 · the labels of the site's options, for a question about them. A page wrote them. */
  siteOptions?: readonly string[];
  /** VIL-715 · this offer has a terms row, so a page wrote its session labels. */
  labelsFromPage?: boolean;
  /**
   * The class or program name, when Hale has one (the offer's activity label).
   * Session labels are sometimes only a day and time; this is the name a reply can use.
   */
  activityLabel?: string | null;
  /**
   * False when Hale adds no link after this text. Absent: the skills above still
   * say Hale adds any link. Set only on a text others may read, so the cached
   * plan-reply recordings stay byte-identical.
   */
  linkFollows?: boolean;
}

/** Include the class name when one was stored, so the writer can say it. */
export function withActivityLabel<T extends object>(
  facts: T,
  activityLabel: string | null | undefined,
): T {
  const name = activityLabel?.trim();
  return name ? { ...facts, activityLabel: name } : facts;
}

export interface PlanReplyWriter {
  write(facts: PlanReplyFacts): Promise<string | null>;
}

export const SIGNUP_PLAN_REPLY_SKILL = 'signup-plan-reply';
/** VIL-715 · the addendum for a text that states terms. Loaded only when they are present. */
export const SIGNUP_PLAN_TERMS_SKILL = 'signup-plan-terms';
/** VIL-825 · the addendum for a run stopped off the payee's site. Loaded only on that detail. */
export const SIGNUP_PLAN_HARDENING_SKILL = 'signup-plan-hardening';
/**
 * The addendum for an auto run that stopped at sign-in, or a run that stopped because
 * Hale is not paying. Loaded only on those outcomes: every other request is unchanged.
 * Hale adds the page after the text, and the writer is told that page follows.
 */
export const SIGNUP_PLAN_HANDOFF_SKILL = 'signup-plan-handoff';
/** Staff-approval wait and its follow-up. Loaded only for those two moments. */
export const SIGNUP_PENDING_APPROVAL_REPLY_SKILL = 'signup-pending-approval-reply';
/**
 * Loaded last, and only for a turn the cached plan-reply and terms recordings do not
 * send. The plan-reply eval builds the same system the runtime builds, and these
 * fixtures still do not select this addendum, so those requests stay byte-identical.
 * This file is where this turn's language, the yes-or-no offer, and the first-person
 * stops live.
 */
export const SIGNUP_PLAN_THIS_TURN_SKILL = 'signup-plan-this-turn';
/**
 * Loaded last, and only when Hale adds no link after the text. The plan-reply eval
 * builds the same system the runtime builds, and those fixtures do not select this
 * addendum, so those requests stay byte-identical.
 */
export const SIGNUP_PLAN_NO_LINK_SKILL = 'signup-plan-no-link';
export const SIGNUP_PLAN_REPLY_TOOL = 'signup_plan_reply';
export const SIGNUP_PLAN_REPLY_TOOL_DESCRIPTION =
  'Write the one text the parent sees about this registration plan.';
export const SIGNUP_PLAN_REPLY_MAX_TOKENS = 800;
export const signupPlanReplySchema = z.object({ text: z.string() }).strict();
export const SIGNUP_PLAN_REPLY_TOOL_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
} as const;

/** Moments where the parent is told about queueing on their own phone as well. */
const QUEUE_MOMENTS: ReadonlySet<PlanReplyMoment> = new Set(['offer', 'approved']);

/** Registration is already open: Hale starts now, and there is no future open to join. */
function registrationRunsNow(facts: PlanReplyFacts): boolean {
  return facts.runsNow === true || facts.terms?.runsNow === true;
}

/**
 * The facts flag for an offer that is already open. A single later session is a yes or
 * no too, but that stays in the skill: putting it on the facts would change the request
 * the cached terms recordings send.
 */
function openNowOffer(facts: PlanReplyFacts): boolean {
  return facts.moment === 'offer' && registrationRunsNow(facts);
}

/** The latest words that still say something. A link-only text does not choose a language. */
export function latestParentWords(candidates: readonly (string | null | undefined)[]): string {
  for (const raw of candidates) {
    if (!raw) continue;
    const words = withoutLinks(raw).replace(/\s+/g, ' ').trim();
    if (words.length > 0) return words.slice(0, 1600);
  }
  return '';
}

const MONEY =
  /(?:\$\s*(\d+)(?:\.(\d{2}))?|(\d+)(?:\.(\d{2}))?\s*\$|(\d+)\s*(?:dollars|cad|usd|加元))/gi;
const CLOCK =
  /\b(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?)?\b|\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)\b|\b(\d{1,2})(a\.?m\.?|p\.?m\.?)\b|\b(\d{1,2})h(\d{2})\b/gi;

export function moneyCentsIn(text: string): number[] {
  const out: number[] = [];
  for (const match of text.matchAll(MONEY)) {
    const dollars = Number(match[1] ?? match[3] ?? match[5]);
    const fraction = match[2] ?? match[4];
    if (!Number.isFinite(dollars)) continue;
    out.push(dollars * 100 + (fraction ? Number(fraction) : 0));
  }
  return out;
}

function knownCents(facts: PlanReplyFacts): Set<number> {
  const known = new Set<number>();
  const add = (value: number | null | undefined) => {
    if (value == null || !Number.isFinite(value)) return;
    known.add(value);
  };
  add(facts.maxPriceCents);
  for (const session of facts.sessions) add(session.priceCents);
  add(facts.run?.cartTotalCents);
  add(facts.run?.amountChargedCents);
  if (typeof facts.run?.charged === 'object') add(facts.run.charged.cents);
  for (const rate of facts.terms?.rates ?? []) add(rate.cents);
  return known;
}

function clockMinutes(hour: number, minute: number, mer: string | undefined): number | null {
  if (hour > 23 || minute > 59) return null;
  const ap = mer?.replace(/\./g, '').toLowerCase();
  let h = hour;
  if (ap === 'am' || ap === 'pm') {
    if (hour > 12) return null;
    if (ap === 'am') h = hour === 12 ? 0 : hour;
    else h = hour === 12 ? 12 : hour + 12;
  }
  return h * 60 + minute;
}

type ClockHit = {
  start: number;
  end: number;
  hour: number;
  minute: number;
  mer: string | undefined;
};

function meridiemToken(mer: string | undefined): 'am' | 'pm' | undefined {
  const ap = mer?.replace(/\./g, '').toLowerCase();
  return ap === 'am' || ap === 'pm' ? ap : undefined;
}

function clockHits(text: string): ClockHit[] {
  const hits: ClockHit[] = [];
  for (const match of text.matchAll(CLOCK)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (match[1] !== undefined) {
      hits.push({
        start,
        end,
        hour: Number(match[1]),
        minute: Number(match[2]),
        mer: match[3],
      });
      continue;
    }
    if (match[4] !== undefined) {
      hits.push({ start, end, hour: Number(match[4]), minute: 0, mer: match[5] });
      continue;
    }
    if (match[6] !== undefined) {
      hits.push({ start, end, hour: Number(match[6]), minute: 0, mer: match[7] });
      continue;
    }
    if (match[8] !== undefined) {
      hits.push({
        start,
        end,
        hour: Number(match[8]),
        minute: Number(match[9]),
        mer: undefined,
      });
    }
  }
  return hits;
}

/** Hyphen, en dash, or em dash, with optional spaces: the range marks session labels use. */
const RANGE_GAP = /^\s*[-–—]\s*$/;

/**
 * A trailing am/pm on a range applies to the start too, unless the start already
 * has its own meridiem. When that shared reading would put the start after the
 * end (`11:30-12:30pm`), the start takes the other half of the day.
 */
function applyRangeMeridiem(hits: ClockHit[], text: string): void {
  for (let i = 0; i < hits.length - 1; i += 1) {
    const start = hits[i];
    const end = hits[i + 1];
    if (!start || !end) continue;
    if (meridiemToken(start.mer) || !meridiemToken(end.mer) || start.hour > 12) continue;
    if (!RANGE_GAP.test(text.slice(start.end, end.start))) continue;
    const trailing = meridiemToken(end.mer);
    if (!trailing) continue;
    let mer: 'am' | 'pm' = trailing;
    const applied = clockMinutes(start.hour, start.minute, mer);
    const endMins = clockMinutes(end.hour, end.minute, end.mer);
    if (applied !== null && endMins !== null && applied > endMins) {
      mer = mer === 'pm' ? 'am' : 'pm';
    }
    start.mer = mer;
  }
}

export function clocksIn(text: string): number[] {
  const hits = clockHits(text);
  applyRangeMeridiem(hits, text);
  const out: number[] = [];
  for (const hit of hits) {
    const mins = clockMinutes(hit.hour, hit.minute, hit.mer);
    if (mins !== null) out.push(mins);
  }
  return out;
}

function knownClocks(facts: PlanReplyFacts): Set<number> {
  const blobs = [
    registrationRunsNow(facts) || facts.opensAt == null ? '' : facts.opensAt.local,
    ...facts.sessions.map((session) => session.label),
    ...(facts.terms?.refund ? [facts.terms.refund] : []),
  ];
  const known = new Set<number>();
  for (const blob of blobs) {
    for (const value of clocksIn(blob)) known.add(value);
  }
  return known;
}

/** Why a draft cannot leave. Empty means it can. */
export function planReplyViolations(text: string, facts?: PlanReplyFacts): string[] {
  const out: string[] = [];
  const tidy = text.trim();
  if (!tidy) out.push('empty');
  if (hasLinkShape(tidy)) {
    noteLinkGate('signup-plan', 'redraft');
    out.push('contains a link: Hale adds any link after the text');
  }
  if (hasGarbledText(tidy)) {
    out.push('garbled characters: an accented letter came out as two or three other characters');
  }
  if (facts) {
    const allowedMoney = knownCents(facts);
    // A text that states terms reads its figures with the parser that knows every form a
    // price takes. Without terms, the gate reads the text as it always has.
    const written = facts.terms ? moneyCentsWritten(tidy) : moneyCentsIn(tidy);
    if (
      allowedMoney.size === 0
        ? written.length > 0
        : written.some((cents) => !allowedMoney.has(cents))
    ) {
      out.push('invented figure: a price or limit that is not in the facts');
    }
    if (
      facts.terms &&
      !facts.terms.free &&
      facts.moment === 'offer' &&
      facts.terms.rates.some((rate) => rate.cents > 0 && !written.includes(rate.cents))
    ) {
      out.push('missing price: every price in terms.rates has to be in the text');
    }
    const allowedClocks = knownClocks(facts);
    if (clocksIn(tidy).some((mins) => !allowedClocks.has(mins))) {
      out.push('invented figure: a time that is not in the facts');
    }
    if (facts.moment === 'pending_approval' || facts.moment === 'pending_approval_closed') {
      const bubbles = tidy
        .split(/\n\s*\n/)
        .map((bubble) => bubble.trim())
        .filter((bubble) => bubble.length > 0);
      if (
        bubbles.length === 0 ||
        bubbles.some((bubble) => bubble.length > 80 || bubble.includes('\n'))
      ) {
        out.push('a bubble is longer than 80 characters');
      }
    }
  }
  return out;
}

const CJK = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}`;
const CJK_BEFORE_LATIN = new RegExp(`([${CJK}\u3002])(?=[A-Za-z])`, 'gu');
const LATIN_BEFORE_CJK = new RegExp(`([A-Za-z])(?=[${CJK}])`, 'gu');

/**
 * The draft as it is sent: whitespace collapsed, and a space wherever a Latin word touches
 * Chinese or Japanese. A phone reads "名额。Hale" or "Ada报上名。链接" as a host, so the link
 * gate rightly refuses them, and these drafts name the child and Hale in Latin letters. A
 * space only makes text less link-like, and the gate reads exactly what is sent.
 */
export function planReplyText(raw: string): string {
  return raw
    .replace(CJK_BEFORE_LATIN, '$1 ')
    .replace(LATIN_BEFORE_CJK, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Blank lines stay, so each bubble can be checked on its own. Other moments collapse. */
export function pendingApprovalReplyText(raw: string): string {
  return raw
    .replace(CJK_BEFORE_LATIN, '$1 ')
    .replace(LATIN_BEFORE_CJK, '$1 ')
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((bubble) =>
      bubble
        .replace(/[ \t]*\n[ \t]*/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim(),
    )
    .filter((bubble) => bubble.length > 0)
    .join('\n\n');
}

/** Labels and the question come from a page or a model: no link in them reaches the writer. */
function linkFree(facts: PlanReplyFacts): PlanReplyFacts {
  return {
    ...facts,
    sessions: facts.sessions.map((session) => ({ ...session, label: withoutLinks(session.label) })),
    question: facts.question === null ? null : withoutLinks(facts.question),
    run:
      facts.run === null
        ? null
        : {
            ...facts.run,
            sessionLabel:
              facts.run.sessionLabel === null ? null : withoutLinks(facts.run.sessionLabel),
          },
    ...(facts.activityLabel != null && facts.activityLabel !== ''
      ? { activityLabel: withoutLinks(facts.activityLabel) }
      : {}),
  };
}

/** What a page wrote, as the writer sees it: cleaned, and marked as never an instruction. */
function markedTerms({
  refund,
  ageBand,
  prerequisite: { quote, ...prerequisite },
  ...terms
}: PlanReplyTerms) {
  return {
    ...terms,
    untrusted_refund_quote: untrustedPageWords(refund, MAX_PAGE_QUOTE_CHARS),
    untrusted_age_band: untrustedPageWords(ageBand, MAX_PAGE_QUOTE_CHARS),
    prerequisite: {
      ...prerequisite,
      untrusted_quote: untrustedPageWords(quote, MAX_PREREQUISITE_QUOTE_CHARS),
    },
  };
}

/** A session's label on these texts can be a site option's: a page wrote it. */
function markedLabels<T extends Pick<PlanReplyFacts, 'sessions' | 'run'>>(facts: T) {
  const label = (raw: string | null) => untrustedPageWords(raw, SITE_CHOICE_LABEL_MAX_CHARS);
  let run = null;
  if (facts.run !== null) {
    const { sessionLabel, ...rest } = facts.run;
    run = { ...rest, untrusted_session_label: label(sessionLabel) };
  }
  return {
    ...facts,
    sessions: facts.sessions.map(({ label: raw, ...session }) => ({
      ...session,
      untrusted_label: label(raw),
    })),
    run,
  };
}

function markedSiteOptions(labels: readonly string[]): string[] {
  return labels.flatMap((label) => untrustedPageWords(label, SITE_CHOICE_LABEL_MAX_CHARS) ?? []);
}

/**
 * Queue and open-day notes only when registration still has a future open. An
 * already-open class is a start-now, not a join-the-open.
 */
function planReplyQueues(facts: PlanReplyFacts): boolean {
  if (!QUEUE_MOMENTS.has(facts.moment)) return false;
  return !registrationRunsNow(facts);
}

/** The user turn: the facts, and why the last draft could not leave. */
export function planReplyUserMessage(facts: PlanReplyFacts, violation: string | null): string {
  const {
    terms,
    siteOptions,
    labelsFromPage: _labelsFromPage,
    parentWords: rawWords,
    ...rest
  } = linkFree(facts);
  const words = latestParentWords([rawWords]);
  const openNow = registrationRunsNow(facts);
  const labeled = planReplyUsesTermsSkill(facts) ? markedLabels(rest) : rest;
  // Already open: drop the opening clock in place, so a future-open request keeps
  // the same key order the cached recordings send.
  if (openNow || labeled.opensAt == null) {
    labeled.opensAt = undefined;
  }
  if (labeled.runsNow !== true) {
    labeled.runsNow = undefined;
  }
  const clean = {
    ...labeled,
    ...(words ? { parentWords: words, language: null } : {}),
    ...(terms ? { terms: markedTerms(terms) } : {}),
    ...(siteOptions ? { untrusted_site_options: markedSiteOptions(siteOptions) } : {}),
  };
  const asked = openNowOffer(facts) ? { ...clean, signupAsk: 'yes_no' as const } : clean;
  return JSON.stringify({
    facts: planReplyQueues(facts) ? { ...asked, alsoQueueing: true } : asked,
    violation,
  });
}

/** Terms, page options or page-written labels bring the addendum that says how to treat them. */
export function planReplyUsesTermsSkill(facts: PlanReplyFacts): boolean {
  return (
    facts.terms !== undefined || facts.siteOptions !== undefined || facts.labelsFromPage === true
  );
}

/** Only a run stopped off the payee's site brings its addendum: every other request is unchanged. */
export function planReplyUsesHardeningSkill(facts: PlanReplyFacts): boolean {
  return facts.run?.detail === 'payee_mismatch';
}

/**
 * An auto sign-in stop, or a stop because Hale is not paying, brings the handoff
 * addendum. An assisted sign-in stop stays on the recorded reply. Every other request
 * is unchanged.
 */
export function planReplyUsesHandoffSkill(facts: PlanReplyFacts): boolean {
  if (facts.moment !== 'run_finished' || facts.run === null) return false;
  if (facts.run.detail === 'payment_off') return true;
  return facts.run.outcome === 'needs_login' && facts.mode === 'auto';
}

/** The staff-approval moments bring their own addendum. Every other request is unchanged. */
export function planReplyUsesPendingSkill(facts: PlanReplyFacts): boolean {
  return facts.moment === 'pending_approval' || facts.moment === 'pending_approval_closed';
}

const FIRST_PERSON_STOPS: ReadonlySet<string> = new Set([
  'cart_mismatch',
  'age_unconfirmed',
  'site_option',
  'prior_charge_unknown',
  'price_unstated',
  'prerequisite_unconfirmed',
  'terms_unreadable',
]);

/**
 * This turn's words, a yes-or-no offer, an already-open approval, or a first-person stop.
 * A later multi-session offer, and a staff-approval text, do not: their cached requests
 * stay the base skills alone.
 */
export function planReplyUsesThisTurnSkill(facts: PlanReplyFacts): boolean {
  if (latestParentWords([facts.parentWords])) return true;
  if (openNowOffer(facts)) return true;
  if (facts.moment === 'offer' && facts.sessions.length <= 1) return true;
  if (facts.moment === 'approved' && registrationRunsNow(facts)) return true;
  if (registrationRunsNow(facts)) return true;
  if (facts.refusal === 'season_cap') return true;
  return FIRST_PERSON_STOPS.has(facts.run?.detail ?? '');
}

/** A text others may read attaches no link, so the writer is told none follows. */
export function planReplyUsesNoLinkSkill(facts: PlanReplyFacts): boolean {
  return facts.linkFollows === false;
}

/** The runtime system prompt: the base skill, then only the addenda this moment needs. */
export async function planReplySystem(
  baseInstructions: string,
  facts: PlanReplyFacts,
): Promise<string> {
  let system = baseInstructions;
  if (planReplyUsesTermsSkill(facts)) {
    system = `${system}\n\n${(await loadCronSkill(SIGNUP_PLAN_TERMS_SKILL)).instructions}`;
  }
  if (planReplyUsesHardeningSkill(facts)) {
    system = `${system}\n\n${(await loadCronSkill(SIGNUP_PLAN_HARDENING_SKILL)).instructions}`;
  }
  if (planReplyUsesHandoffSkill(facts)) {
    system = `${system}\n\n${(await loadCronSkill(SIGNUP_PLAN_HANDOFF_SKILL)).instructions}`;
  }
  if (planReplyUsesPendingSkill(facts)) {
    system = `${system}\n\n${(await loadCronSkill(SIGNUP_PENDING_APPROVAL_REPLY_SKILL)).instructions}`;
  }
  if (planReplyUsesThisTurnSkill(facts)) {
    system = `${system}\n\n${(await loadCronSkill(SIGNUP_PLAN_THIS_TURN_SKILL)).instructions}`;
  }
  if (planReplyUsesNoLinkSkill(facts)) {
    system = `${system}\n\n${(await loadCronSkill(SIGNUP_PLAN_NO_LINK_SKILL)).instructions}`;
  }
  return system;
}

/** The text as sent: the model's words, then the one link code chose, on its own line. */
export function planReplyBody(text: string, link: string | null): string {
  return link ? `${text}\n${link}` : text;
}

function unwritten(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'signup plan reply: not sent');
  return null;
}

function className(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

/** `client` is a resolver: a missing key is unwritten, never a throw. */
export function createPlanReplyWriter(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): PlanReplyWriter {
  return {
    async write(facts) {
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch (err) {
        return unwritten('client_unavailable', className(err));
      }
      if (!resolved) return unwritten('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      let system: string;
      try {
        skill = await loadCronSkill(SIGNUP_PLAN_REPLY_SKILL);
        system = await planReplySystem(skill.instructions, facts);
      } catch (err) {
        return unwritten('skill_unavailable', className(err));
      }
      let note: string | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const { value } = await forceToolJson({
            client: resolved,
            lane: pickLane(skill.meta.task),
            system,
            userMessage: planReplyUserMessage(facts, note),
            toolName: SIGNUP_PLAN_REPLY_TOOL,
            toolDescription: SIGNUP_PLAN_REPLY_TOOL_DESCRIPTION,
            inputJsonSchema: SIGNUP_PLAN_REPLY_TOOL_SCHEMA,
            schema: signupPlanReplySchema,
            maxTokens: SIGNUP_PLAN_REPLY_MAX_TOKENS,
          });
          const text = planReplyUsesPendingSkill(facts)
            ? pendingApprovalReplyText(value.text)
            : planReplyText(value.text);
          const violations = planReplyViolations(text, facts);
          if (violations.length === 0) return text;
          note = violations.join('; ');
        } catch (err) {
          return unwritten('model_failed', className(err));
        }
      }
      return unwritten('violations', note ?? '');
    },
  };
}
