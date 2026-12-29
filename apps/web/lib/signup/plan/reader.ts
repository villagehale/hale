import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate, withoutLinks } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { foldWords, namesFacts, quotesParentWords } from '../parent-quote';
import { SITE_CHOICE_LABEL_MAX_CHARS } from '../site-choices';
import { untrustedPageWords } from '../terms/page-words';
import type { SignupSession } from '../types';
import { MAX_PLAN_CHOICES } from './store';

/**
 * VIL-558 · WHETHER THE PARENT APPROVED THE PLAN, OR TOOK IT BACK.
 *
 * A model reads the message beside the plan Hale offered (or the one the parent already
 * approved). There is no word list. The answer is a strict schema; code then checks every
 * id against the offer's own sessions, so a reading can only name sessions Hale saw.
 *
 * The offer's activity name came from a web page or the coach model, so it is untrusted:
 * it reaches the model marked as such, cleaned and cut short, and nothing in it can carry
 * an approval. An approval holds only on the parent's own words, copied whole (`said`); its
 * maximum only on a price Hale's offer stated or an amount of money they wrote (on an ask
 * with terms, a yes takes the stated price the model read, tax acceptance is the model's
 * `taxAccepted`, and a class with no stated price binds no amount at all); the waiver
 * only on a plan whose waiver question Hale sent, and only on their own words, whole, that
 * are no part of the go-ahead (`waiverSaid`), or on a reply that is only the go-ahead to an
 * offer that asked the signup and the waiver as one yes. A plan is named only by their own
 * words, whole, that carry a whole word of its program's name or its site. Anything else
 * fails closed.
 *
 * A missing client, a missing skill, a model failure or an unreadable result is null, and
 * the log names which. The caller treats null as no plan: it claims nothing.
 */

export interface PlanReadOffer {
  status: 'pending' | 'planned';
  /**
   * The program's public name, or null for an offer recorded before names were kept.
   * Untrusted: a page or the coach model wrote it ({@link untrustedActivityLabel}).
   */
  activity: string | null;
  /** The registration site's host. */
  host: string;
  opensAt: Date;
  sessions: readonly SignupSession[];
  approvedPriceCents: number | null;
  plan: { choiceIds: readonly string[]; maxPriceCents: number; waiverAccepted: boolean } | null;
  /**
   * Hale sent the parent a text asking whether it may tick this plan's waiver (a recorded
   * `ask_waiver` notice). Until one did, no answer of theirs ticks it, and a waiver on the
   * site hands the registration back to them at checkout. Code only: never shown to the
   * model.
   */
  asksWaiver: boolean;
  /**
   * The offer itself put the signup and the waiver in one yes: a pending plan that
   * already has terms, before any separate `ask_waiver` notice. Code only, never shown
   * to the model. A reply that is only the go-ahead accepts the waiver. A later notice
   * keeps the rule that the waiver needs words of its own.
   */
  bundledWaiver?: boolean;
  /** VIL-715 · the terms the ask stated. Absent on an ask without them. */
  terms?: PlanReadTerms;
  /** VIL-715 · this offer has a terms row, so a page wrote its session labels. Code only. */
  labelsFromPage?: boolean;
}

/** VIL-715 · what the ask told the parent, for reading their yes against it. */
export interface PlanReadTerms {
  /** The prices the text stated for each session, in cents. Empty: it stated none. */
  sessionPrices: { sessionId: string; cents: number[] }[];
  /** Sessions that cost nothing: a yes to only these has a $0 maximum. */
  freeSessionIds: string[];
  /**
   * Whether tax is added to those prices. `unknown`: Hale could not tell. Absent on an
   * older ask recorded before the reader was told.
   */
  tax?: 'included' | 'plus_tax' | 'unknown';
}

/**
 * How the parent's own words (`named`, copied whole from their message) name this plan: by
 * a whole word of its program's name or its site (`tokens`), checked in code. A plan other
 * than the parent's newest is only ever moved, or asked about, on words that name it.
 */
export type PlanNaming = 'tokens';

export type PlanReading =
  | {
      verdict: 'approve';
      choiceIds: string[];
      maxPriceCents: number;
      waiverAccepted: boolean;
      named: PlanNaming | null;
      /** The model read that the parent accepted the stated price plus any tax. */
      taxAccepted?: boolean;
      /** Production reader only: the model's verdict beside the bound one. Never shown to a model. */
      readAudit?: PlanReadAudit;
    }
  | { verdict: 'take_back'; named: PlanNaming | null; readAudit?: PlanReadAudit }
  | { verdict: 'unclear'; question: string; named: PlanNaming | null; readAudit?: PlanReadAudit }
  | { verdict: 'unrelated'; readAudit?: PlanReadAudit };

/** Safe audit of a plan read: verdicts, tax, max, choices. No parent words and no question. */
export interface PlanReadAudit {
  modelVerdict: 'approve' | 'take_back' | 'unclear' | 'unrelated';
  verdict: 'approve' | 'take_back' | 'unclear' | 'unrelated';
  taxAccepted: boolean | null;
  maxPriceCents: number | null;
  choiceIds: string[];
  rewritten: boolean;
}

export interface PlanReader {
  read(input: { text: string; offer: PlanReadOffer }): Promise<PlanReading | null>;
}

const MAX_TEXT_CHARS = 1600;
const MAX_QUESTION_CHARS = 320;
/** A program's name, not a paragraph: the longest activity label a reader is shown. */
export const MAX_ACTIVITY_LABEL_CHARS = 80;
export const SIGNUP_PLAN_READ_SKILL = 'signup-plan-read';
/** VIL-715 · the addendum for an ask with terms. Loaded only when they are present. */
export const SIGNUP_PLAN_READ_TERMS_SKILL = 'signup-plan-read-terms';
export const SIGNUP_PLAN_READ_TOOL = 'signup_plan_read';
export const SIGNUP_PLAN_READ_TOOL_DESCRIPTION =
  'Decide whether the parent approved the registration plan, took it back, or neither.';
export const SIGNUP_PLAN_READ_MAX_TOKENS = 2048;
/** A fact for the writer, who words it. Asked when the model's maximum is not the stated price. */
const TERMS_STATED_PRICE_QUESTION =
  'The maximum is not the stated price. May Hale go ahead at the stated price?';
/** A fact for the writer, who words it. Asked when tax is unknown and the yes did not cover it. */
const TERMS_TAX_UNKNOWN_QUESTION =
  'Tax on the stated price is unknown. May Hale go ahead at that price plus any tax?';

const VERDICTS = ['approve', 'take_back', 'unclear', 'unrelated'] as const;

export const signupPlanReadSchema = z
  .object({
    reason: z.string(),
    said: z.string().nullable(),
    named: z.string().nullable(),
    verdict: z.enum(VERDICTS),
    choiceIds: z.array(z.string()),
    maxPriceCents: z.number().int().nullable(),
    waiverSaid: z.string().nullable(),
    waiverAccepted: z.boolean(),
    question: z.string().nullable(),
    /** Terms asks only: the parent accepted the stated price plus any tax. */
    taxAccepted: z.boolean().optional(),
  })
  .strict();

export const SIGNUP_PLAN_READ_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    said: { type: ['string', 'null'] },
    named: { type: ['string', 'null'] },
    verdict: { type: 'string', enum: [...VERDICTS] },
    choiceIds: { type: 'array', items: { type: 'string' } },
    maxPriceCents: { type: ['integer', 'null'] },
    waiverSaid: { type: ['string', 'null'] },
    waiverAccepted: { type: 'boolean' },
    question: { type: ['string', 'null'] },
  },
  required: [
    'reason',
    'said',
    'named',
    'verdict',
    'choiceIds',
    'maxPriceCents',
    'waiverSaid',
    'waiverAccepted',
    'question',
  ],
  additionalProperties: false,
} as const;

/** Terms asks: the same read, plus whether the parent accepted the stated price plus any tax. */
export const signupPlanReadTermsSchema = signupPlanReadSchema.extend({
  taxAccepted: z.boolean(),
});

export const SIGNUP_PLAN_READ_TERMS_TOOL_SCHEMA = {
  ...SIGNUP_PLAN_READ_TOOL_SCHEMA,
  properties: {
    ...SIGNUP_PLAN_READ_TOOL_SCHEMA.properties,
    taxAccepted: { type: 'boolean' },
  },
  required: [...SIGNUP_PLAN_READ_TOOL_SCHEMA.required, 'taxAccepted'],
} as const;

/** An offer's activity name as a reader may see it: a page or the coach model wrote it. */
export function untrustedActivityLabel(raw: string | null): string | null {
  return untrustedPageWords(raw, MAX_ACTIVITY_LABEL_CHARS);
}

/** Terms on the ask, or a terms row behind it: a page wrote its session labels. */
export function planReadUsesTermsSkill(offer: PlanReadOffer): boolean {
  return offer.terms !== undefined || offer.labelsFromPage === true;
}

/** The user turn: the plan the parent is answering, then their words. No child data. */
export function signupPlanReadUserMessage(input: { text: string; offer: PlanReadOffer }): string {
  return JSON.stringify({
    offer: {
      status: input.offer.status,
      untrusted_activity_label: untrustedActivityLabel(input.offer.activity),
      host: input.offer.host,
      opensAt: input.offer.opensAt.toISOString(),
      approvedPriceCents: input.offer.approvedPriceCents,
      sessions: input.offer.sessions.map((session) => ({
        id: session.id,
        ...(planReadUsesTermsSkill(input.offer)
          ? { untrusted_label: untrustedPageWords(session.label, SITE_CHOICE_LABEL_MAX_CHARS) }
          : { label: withoutLinks(session.label) }),
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        full: session.full,
        priceCents: session.priceCents,
      })),
      plan: input.offer.plan,
      ...(input.offer.terms ? { terms: input.offer.terms } : {}),
    },
    text: input.text.slice(0, MAX_TEXT_CHARS),
  });
}

function cleanQuestion(value: string | null): string | null {
  const text = value?.replace(/\s+/g, ' ').trim() ?? '';
  if (text && hasLinkShape(text)) noteLinkGate('signup-plan-reader', 'refused');
  if (!text || text.length > MAX_QUESTION_CHARS || hasLinkShape(text)) return null;
  return text;
}

// Digit runs only, thousands commas allowed, up to two decimals. Never a word list.
const AMOUNT = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?`;
const BARE = new RegExp(AMOUNT, 'g');
// An amount of money: a currency sign or word on either side of it. A sign right before
// another number is that number's, so "the 2027 $98 session" is $98 and never $2027.
const SIGN_FIRST = new RegExp(String.raw`(?:[$€£¥]|\b(?:cad|usd)\b)\s*(${AMOUNT})(?!\d)`, 'giu');
const SIGN_AFTER = new RegExp(
  String.raw`(?<![\d.,])(${AMOUNT})\s*(?:[$€£¥](?!\s*\d)|加元|美元|元|块|(?:dollars?|bucks|cad|usd)\b)`,
  'giu',
);

function cents(run: string): number {
  return Math.round(Number(run.replace(/,/g, '')) * 100);
}

/** Every amount of money in the parent's words, in cents (full-width digits included). */
export function moneyWritten(text: string): number[] {
  const normal = text.normalize('NFKC');
  return [...normal.matchAll(SIGN_FIRST), ...normal.matchAll(SIGN_AFTER)].flatMap((match) =>
    match[1] === undefined ? [] : [cents(match[1])],
  );
}

/**
 * A maximum holds on Hale's own stored facts — the highest price stated for the sessions
 * the parent chose, or a price they already accepted — on an amount of money they wrote,
 * or on a bare number they wrote that is a price Hale's offer stated. Never on the activity
 * label, and never on any other number (an address, a year).
 */
function maxSupported(
  maxPriceCents: number,
  chosen: readonly SignupSession[],
  offer: PlanReadOffer,
  text: string,
): boolean {
  const stated = chosen.flatMap((session) =>
    session.priceCents === null ? [] : [session.priceCents],
  );
  if (stated.length > 0 && maxPriceCents === Math.max(...stated)) return true;
  if (offer.approvedPriceCents !== null && maxPriceCents === offer.approvedPriceCents) return true;
  if (moneyWritten(text).includes(maxPriceCents)) return true;
  const offered = [
    offer.approvedPriceCents,
    ...offer.sessions.map((session) => session.priceCents),
  ];
  const bare = (text.normalize('NFKC').match(BARE) ?? []).map(cents);
  return offered.includes(maxPriceCents) && bare.includes(maxPriceCents);
}

/** One span holds the other, case and spacing aside. */
function nested(a: string, b: string): boolean {
  const [x, y] = [foldWords(a), foldWords(b)];
  return x.includes(y) || y.includes(x);
}

/**
 * The waiver answer holds only on a plan whose waiver question Hale sent, and only on the
 * parent's own words that are no part of the go-ahead: the go-ahead, any span of it, or
 * words that hold it whole are still the go-ahead.
 */
/** The reply is nothing but the go-ahead the model copied. */
function wholeGoAhead(text: string, said: string | null): boolean {
  return said !== null && quotesParentWords(text, said) && foldWords(text) === foldWords(said);
}

function waiverGranted(
  raw: z.infer<typeof signupPlanReadSchema>,
  offer: PlanReadOffer,
  text: string,
): boolean {
  const { waiverSaid, said } = raw;
  // One yes to an offer that asked the signup and the waiver together. A separate
  // refusal of the waiver still wins. The go-ahead span is the waiver only in this case.
  if (
    offer.bundledWaiver === true &&
    raw.verdict === 'approve' &&
    wholeGoAhead(text, said) &&
    !(
      raw.waiverAccepted === false &&
      waiverSaid !== null &&
      quotesParentWords(text, waiverSaid) &&
      !nested(said ?? '', waiverSaid)
    )
  ) {
    return true;
  }
  return (
    offer.asksWaiver &&
    raw.waiverAccepted &&
    waiverSaid !== null &&
    quotesParentWords(text, waiverSaid) &&
    (said === null || !nested(said, waiverSaid))
  );
}

/**
 * The words the model read as naming this plan are whole words of the parent's, never part
 * of one, and carry a whole word of its program's name or its site. The model's reading
 * alone names nothing: words in another language than the label (游泳那个 for "Preschool
 * Swim") do not name it, and the turn fails closed.
 */
function planNaming(
  raw: z.infer<typeof signupPlanReadSchema>,
  offer: PlanReadOffer,
  text: string,
): PlanNaming | null {
  if (raw.named === null || !quotesParentWords(text, raw.named)) return null;
  const facts = { activity: untrustedActivityLabel(offer.activity), host: offer.host };
  return namesFacts(raw.named, facts) ? 'tokens' : null;
}

/**
 * Structural checks, and the bindings above. An approval of a plan already approved
 * changes nothing. An approval naming a session outside the offer or repeating one, with
 * no usable or supported price, or with no go-ahead copied whole from the parent's words, is
 * not an approval of anything: it becomes `unclear` when the model gave a question, and
 * unreadable otherwise. A waiver the parent's words do not grant is not ticked.
 */
export function toPlanReading(
  raw: z.infer<typeof signupPlanReadSchema>,
  offer: PlanReadOffer,
  text: string,
): PlanReading | null {
  const named = planNaming(raw, offer, text);
  if (raw.verdict === 'take_back') return { verdict: 'take_back', named };
  if (raw.verdict === 'unrelated') return { verdict: 'unrelated' };
  if (raw.verdict === 'unclear') {
    const question = cleanQuestion(raw.question);
    return question ? { verdict: 'unclear', question, named } : null;
  }
  if (offer.status === 'planned') return { verdict: 'unrelated' };
  const ids = raw.choiceIds;
  const chosen = ids.flatMap((id) => offer.sessions.filter((session) => session.id === id));
  // No chosen session has a price: nothing is bound from any figure, theirs or the model's.
  const max = offer.terms && !statesAPrice(offer.terms, ids) ? 0 : raw.maxPriceCents;
  const valid =
    ids.length > 0 &&
    ids.length <= MAX_PLAN_CHOICES &&
    new Set(ids).size === ids.length &&
    chosen.length === ids.length &&
    max !== null &&
    (offer.terms !== undefined || (max > 0 && maxSupported(max, chosen, offer, text))) &&
    raw.said !== null &&
    quotesParentWords(text, raw.said);
  if (valid && max !== null) {
    if (offer.terms && taxUnknownUncovered(offer.terms, ids, raw.taxAccepted === true)) {
      return { verdict: 'unclear', question: TERMS_TAX_UNKNOWN_QUESTION, named };
    }
    if (offer.terms && !yesTakesStatedPrice(offer.terms, ids, max)) {
      return { verdict: 'unclear', question: TERMS_STATED_PRICE_QUESTION, named };
    }
    return {
      verdict: 'approve',
      choiceIds: [...ids],
      maxPriceCents: max,
      waiverAccepted: waiverGranted(raw, offer, text),
      named,
      ...(raw.taxAccepted === true ? { taxAccepted: true } : {}),
    };
  }
  const question = cleanQuestion(raw.question);
  return question ? { verdict: 'unclear', question, named } : null;
}

/**
 * When tax is unknown, a priced yes binds only if the model recorded that the parent
 * accepted the stated price plus any tax. Code does not read that acceptance from the
 * parent's words.
 */
function taxUnknownUncovered(
  terms: PlanReadTerms,
  ids: readonly string[],
  taxAccepted: boolean,
): boolean {
  return terms.tax === 'unknown' && statesAPrice(terms, ids) && !taxAccepted;
}

/**
 * On a terms ask the model reads the yes, including any tax. Code checks the model's
 * maximum against the prices Hale stated. It does not scan the parent's words for a
 * price, a keyword, or a pattern. A maximum at the lower of two rates would bind a
 * condition those stated prices cannot settle.
 */
function yesTakesStatedPrice(terms: PlanReadTerms, ids: readonly string[], max: number): boolean {
  if (!statesAPrice(terms, ids)) return true;
  const stated = terms.sessionPrices
    .filter((session) => ids.includes(session.sessionId))
    .flatMap((session) => session.cents);
  return max === Math.max(...stated);
}

function statesAPrice(terms: PlanReadTerms, ids: readonly string[]): boolean {
  return terms.sessionPrices.some(
    (session) => ids.includes(session.sessionId) && session.cents.length > 0,
  );
}

/** Attach the model's verdict to a bound reading. Parent words and the question stay off. */
export function withPlanReadAudit(
  raw: z.infer<typeof signupPlanReadSchema>,
  reading: PlanReading,
): PlanReading {
  return {
    ...reading,
    readAudit: {
      modelVerdict: raw.verdict,
      verdict: reading.verdict,
      taxAccepted: raw.taxAccepted === true ? true : raw.taxAccepted === false ? false : null,
      maxPriceCents:
        reading.verdict === 'approve' ? reading.maxPriceCents : (raw.maxPriceCents ?? null),
      choiceIds: reading.verdict === 'approve' ? [...reading.choiceIds] : [...raw.choiceIds],
      rewritten: reading.verdict !== raw.verdict,
    },
  };
}

/** The audit a turn can store. Fakes without `readAudit` still yield the bound verdict. */
export function planReadAuditOf(reading: PlanReading): PlanReadAudit {
  if (reading.readAudit) return reading.readAudit;
  return {
    modelVerdict: reading.verdict,
    verdict: reading.verdict,
    taxAccepted: reading.verdict === 'approve' ? reading.taxAccepted === true : null,
    maxPriceCents: reading.verdict === 'approve' ? reading.maxPriceCents : null,
    choiceIds: reading.verdict === 'approve' ? [...reading.choiceIds] : [],
    rewritten: false,
  };
}

function className(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unreadable(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'signup plan read: unreadable');
  return null;
}

/** `client` is a resolver: a missing key is unreadable, never a throw. */
export function createPlanReader(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): PlanReader {
  return {
    async read(input) {
      if (!input.text.trim()) return null;
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch (err) {
        return unreadable('client_unavailable', className(err));
      }
      if (!resolved) return unreadable('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      let system: string;
      try {
        skill = await loadCronSkill(SIGNUP_PLAN_READ_SKILL);
        system = planReadUsesTermsSkill(input.offer)
          ? `${skill.instructions}\n\n${(await loadCronSkill(SIGNUP_PLAN_READ_TERMS_SKILL)).instructions}`
          : skill.instructions;
      } catch (err) {
        return unreadable('skill_unavailable', className(err));
      }
      const termsAsk = planReadUsesTermsSkill(input.offer);
      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(skill.meta.task),
          system,
          userMessage: signupPlanReadUserMessage(input),
          toolName: SIGNUP_PLAN_READ_TOOL,
          toolDescription: SIGNUP_PLAN_READ_TOOL_DESCRIPTION,
          inputJsonSchema: termsAsk
            ? SIGNUP_PLAN_READ_TERMS_TOOL_SCHEMA
            : SIGNUP_PLAN_READ_TOOL_SCHEMA,
          schema: termsAsk ? signupPlanReadTermsSchema : signupPlanReadSchema,
          maxTokens: SIGNUP_PLAN_READ_MAX_TOKENS,
        });
        const reading = toPlanReading(value, input.offer, input.text);
        return reading ? withPlanReadAudit(value, reading) : unreadable('unreadable');
      } catch (err) {
        return unreadable('model_failed', className(err));
      }
    },
  };
}
