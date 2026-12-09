import { type AgentClient, cachedSystem, pickLane, pickModel } from '@hale/agent';
import { z } from 'zod';
import { readEvidence } from '~/lib/channel/activity/evidence';
import { plainText } from '~/lib/channel/coach/reply';
import type { ReplyLanguage } from '~/lib/channel/language';
import { reachesForTheHealthLine } from '~/lib/channel/off-domain/copy';
import { recMorningIntakeAsksOwnTown, writeRecMorningIntakeReply } from '~/lib/channel/rec-morning';
import { sharedRecMorningReader } from '~/lib/channel/rec-morning/read';
import { speak } from '~/lib/channel/spoken-line';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';
import { findInventedFacts } from '~/lib/loop/voice/facts-lint';
import { forceToolJson } from '~/lib/pipeline/structured';
import type { CityOpeningFacts } from '~/lib/registration/city/context';
import { adultLearnIntakeReply } from './adult-learn';
import type { ExtractedChild } from './extract';
import { intakeLiveRegCityEnabled } from './first-touch-place';
import { groundUserMessage } from './ground-message';
import { groundCurrentSource, groundPlaceOf, liveLookupReplyFromNotes } from './live-lookup';
import {
  type IntakeLiveRegistration,
  type IntakeLiveRegistrationPort,
  intakeAsksLiveOpening,
  intakeAsksLiveOpeningFor,
  readIntakeLiveRegistration,
} from './live-registration';
import {
  deidentifyOfficialQuery,
  notesGroundADate,
  officialPageReplyFromNotes,
} from './official-page';

/**
 * THE ESCAPE FROM THE SCRIPT — what Hale says when a parent mid-signup asks a question
 * of their own.
 *
 * THE BUG THIS EXISTS FOR (live, founder's test, 2026-08-12). Three texts into intake,
 * with the consent ask outstanding, a parent texted "Does Sebastian needs eye exam?".
 * The machine had exactly one way to read an inbound on that step — is this a yes or a
 * no — so a question came back `ambiguous` and Hale asked its own question again.
 * Nobody answered the parent. The state machine was not broken; it had no branch in
 * which answering was possible, and every off-script text became a re-ask.
 *
 * THE MISSING PRIMITIVE was an intake turn that ANSWERS. This is it: one bounded model
 * call that writes the reply to what they asked plus the one line that gets back to
 * Hale's own question, so the conversation is served without losing its thread.
 *
 * WHY NOT THE COACH, and why not the off-domain lane. Both live downstream of a family
 * that has finished signing up. The coach is a tool loop over a week that does not
 * exist yet, and the off-domain lane is deliberately BLIND — it may not say a word
 * about Hale or about this family, which rules out the most common mid-intake question
 * there is ("what would you even be watching?"). This stage sees exactly what the
 * parent has already told Hale in this conversation and nothing else.
 *
 * FOUR THINGS MAKE IT SAFE TO PUT ON A STRANGER'S THIRD TEXT:
 *
 *   A CRISIS IS JUDGED BY THE MODEL. A word list does not stop the turn before the
 *   client is resolved. The machine sends the model-written crisis reply (#868), with
 *   no return-to-script tacked onto it. When the model cannot write one, nothing preset
 *   goes out.
 *
 *   NOTHING IS AGREED TO YET, and the gates say so in code. Consent is the question
 *   still outstanding on the seam that calls this, so a composed line claiming Hale is
 *   watching, has started, or will start is false at the moment it is sent — and
 *   {@link CLAIMED_WORK} refuses it rather than trusting the skill to have held.
 *
 *   IT CANNOT COST A PARENT THEIR TURN. Every degraded path comes back NAMED (rule #11)
 *   and the caller sends the reply it would have sent before this stage existed.
 *
 *   IT DECIDES WHETHER THERE IS ANYTHING TO ANSWER. A hedge, a pleasantry or more
 *   signup detail is `nothing_to_answer`, and the machine's own reply — which was
 *   written for exactly that — goes out instead.
 */

const MAX_TOKENS = 300;

/**
 * The doctrine's standing rule (skill audit P0 #4), and doubly true here: a parent three
 * texts into intake has no account to log into, so a sentence locating anything "in the
 * app" is inventing a product.
 *
 * SCOPED TO THE DEFINITE ARTICLE, which is not fussiness — it is the difference between
 * the claim and its denial. The first live recording answered "is this a real person"
 * with "I'm a text number, not a person or AN APP", which is the correct answer, and a
 * gate that matched the word rather than the pointing refused it. Hale is allowed to say
 * there is no app; it is not allowed to say where one is. Same calibration as the
 * general-answer eval's.
 */
const APP_POINTER =
  /\b((?:the|your|their|our) (?:\w+ )?apps?|in-app|the website|the site|your dashboard|villagehale)\b/i;

/**
 * WORK HALE HAS NOT BEEN ASKED TO DO. The falsest thing this stage can say.
 *
 * The seam that calls it is the consent ask itself, so at the instant this message is
 * composed nothing has been agreed to: Hale is not watching, has not started, and has
 * found nothing. A warm model reaches for exactly these sentences, which is why this is
 * a refusal in code and not only a paragraph in the skill (rule #4).
 */
const CLAIMED_WORK =
  /\b(i'?(ll|m going to|ve)\s+(keep|watch|track|start|set|add|find|found|remind|send|text|check|look)|i'?m\s+(already\s+)?(watching|tracking|keeping|monitoring)|i\s+(?!don'?t|do not|won'?t|can'?t|never|would|could)(?:watch|track|monitor)\b|already\s+(started|set up|watching|tracking|found)|from now on|starting\s+(today|tomorrow|now))/i;

/**
 * CLAIMING TO BE A PERSON. The first live recording answered "wait is this a real person
 * or a bot" with "It's a real person on the other end." — a lie, to a stranger, on the
 * turn where they are deciding whether to trust Hale with their children's details, and
 * the one thing the greeting already discloses in its own first sentence.
 *
 * NEGATION-SAFE BY REQUIRING THE DISCLOSURE rather than by trying to spot the lie: a
 * pattern for "real person" refuses the honest "I'm not a real person, I'm an AI" just
 * as readily. So the rule is a conditional — say what you are, if you are going to
 * discuss what you are — and it has no false positive on an answer that never raises the
 * subject at all.
 */
const HUMANNESS = /\b(real (person|human)|actual (person|human)|a human|not a (bot|robot))\b/i;
const DISCLOSES_AI = /\b(ai|a\.i\.|bot|software|a program|not a (real )?(person|human))\b/i;

/**
 * Why a composed pair may not be sent. Mechanical, and each one is a different story in
 * the log: the first five are a model writing something a carrier mangles or a shape the
 * turn cannot use, and the last four are a model writing something FALSE.
 */
export type IntakeAnswerRefusal =
  | 'not_gsm7'
  | 'carries_link'
  | 'answer_carries_question'
  | 'return_asks_nothing'
  | 'return_repeats_the_ask'
  | 'invented_fact'
  | 'points_at_the_app'
  | 'claimed_work'
  | 'claimed_to_be_human';

/** Why the stage produced no words. Four separate operational stories, none of them
 * silence (rule #11): `skill_unavailable` is a deploy bug, `model_failed` an outage,
 * `unusable` the model getting it wrong and the gates catching it. */
export type IntakeAnswerFallback = 'skill_unavailable' | 'model_failed' | 'unusable' | OwedLine;

/**
 * The fallbacks that owe the parent a model-written line, named for the line the
 * machine has the model write (#868). The composer's read of the ask picks one, never
 * the parent's words.
 */
export const OWED_LINES = [
  /** A program date the official pages have not posted. */
  'not_posted',
  /** A current fact search could not ground. */
  'no_source',
  /** A caregiver venting: warmth, not a method. */
  'cheer_up',
] as const;
export type OwedLine = (typeof OWED_LINES)[number];

export type IntakeAnswerOutcome =
  /** The whole message: the answer, then Hale's question again in different words.
   * `registration` is the city's live opening: the page goes out as its own message. */
  | { status: 'answered'; body: string; registration?: true }
  /** Not a question. The caller's own reply is the right one and this cost one call. */
  | { status: 'nothing_to_answer' }
  /**
   * Someone is hurt, ill or in danger. Carries NO body on purpose — the words a parent
   * gets in that moment are the reviewed ones in off-domain/copy.ts, and a variant with
   * a text field is one a later edit could fill from a model.
   */
  | { status: 'safety' }
  /**
   * Caregiver mental crisis. Carries NO body — the machine sends
   * a model-written crisis reply (988 / 911), never the child-health 811 line.
   */
  | { status: 'mental_crisis' }
  | { status: 'unavailable'; reason: IntakeAnswerFallback };

export interface IntakeAnswerInput {
  /** What the parent just texted, verbatim — the question being answered. */
  parentWords: string;
  /** The question intake is still waiting on, in the words Hale already used. */
  pendingAsk: string;
  /** The children collected so far: the ONLY child facts the answer may state, and all
   * of them things the parent typed into this same conversation. */
  children: readonly ExtractedChild[];
  /**
   * Coarse postal/FSA already collected in this conversation. Rec-morning routing
   * only — never shown to the model (see {@link intakeAnswerContext}).
   */
  postalCode?: string | null;
  /**
   * A city already on the session. The live registration read uses it only
   * while INTAKE_LIVE_REG_CITY_ENABLED is on (VIL-948).
   */
  city?: string | null;
  /**
   * The family this turn already belongs to, when intake has provisioned. Used
   * only to remember the opening the page stated. Never handed to the model.
   */
  familyId?: string | null;
  parentUserId?: string | null;
  /**
   * Registration lines already sent in this chat. The live opening read uses them
   * so a second ask does not restate the date. Never handed to the answer model.
   */
  alreadySent?: string;
  /**
   * The session's stored language, when intake has one. Null means the rec-morning
   * line is written in the language of `parentWords`, not English.
   */
  language?: ReplyLanguage | null;
  /**
   * The first Canadian or US code the session holds (VIL-592). The searches are told its
   * country and province or state, never the code; the answer model is told nothing.
   */
  regionToken?: string | null;
  /**
   * The answer is a fact for another writer, to someone Hale cannot place and has no session
   * with (VIL-777). `body` is the answer alone: the model's return line is dropped unread,
   * and an answer that asks them something is not one. Nothing that promises or asks for
   * something is handed over, so the kids-only door is left out. No one has said which words
   * of theirs are a name, so nothing is searched: a name can only be taken out of a query by
   * a session that was told it.
   */
  answerOnly?: true;
}

/** The live opening that was sent, and whether the sentence states a date. */
export interface RegistrationHand {
  body: string;
  openingStatesDate: boolean;
}

export interface IntakeRegistrationAsk {
  parentWords: string;
  postalCode: string | null;
  /** A city already on the session. Used only while the city flag is on. */
  city?: string | null;
  language: ReplyLanguage | null;
  now: Date;
  familyId: string | null;
  parentUserId: string | null;
  /** Hale lines already in this chat, so a second ask does not restate the opening. */
  alreadySent?: string;
}

export interface IntakeAnswerComposer {
  compose(input: IntakeAnswerInput): Promise<IntakeAnswerOutcome>;
  /**
   * VIL-943. The city's live registration opening when this text asks for it.
   * Null when it does not, the read did not finish, or this composer has no
   * live read. Absence of the method is `not_configured` on the machine.
   */
  registrationAnswer?(input: IntakeRegistrationAsk): Promise<RegistrationHand | null>;
}

/**
 * What the parent is asking for, read by the model in whatever language they wrote
 * (VIL-555: four English keyword matchers chose this before). `answer_here` is the
 * composed pair; the other three are answered from a search or a model-written line.
 */
export const ASK_KINDS = ['answer_here', 'program_dates', 'current_source', 'cheer_up'] as const;

const answerSchema = z.object({
  askKind: z.enum(ASK_KINDS),
  answer: z.string(),
  returnLine: z.string(),
});

const answerJsonSchema = {
  type: 'object',
  properties: {
    askKind: {
      type: 'string',
      enum: [...ASK_KINDS],
      description:
        'What the parent is asking for, decided before writing anything. For anything but answer_here, leave answer and returnLine empty.',
    },
    answer: {
      type: 'string',
      description:
        'The reply to what the parent asked, or an empty string if they did not ask anything.',
    },
    returnLine: {
      type: 'string',
      description: "Hale's own pending question again, in different words, ending in '?'.",
    },
  },
  required: ['askKind', 'answer', 'returnLine'],
} as const;

/**
 * What the model is handed. The parent's own words, Hale's own question, and the
 * children the parent named minutes ago — no family id, no postal code, no transcript,
 * no session state (rule #1: the model sees only what the message may contain).
 */
export function intakeAnswerContext(input: IntakeAnswerInput): unknown {
  return {
    parentWords: input.parentWords,
    pendingAsk: input.pendingAsk,
    children: input.children.map((child) => ({ name: child.name, ageMonths: child.ageMonths })),
  };
}

/** Every fact the pair may reuse, for the invented-fact lint. */
export function intakeAnswerFactSlots(input: IntakeAnswerInput): string[] {
  const slots = [input.parentWords, input.pendingAsk];
  for (const child of input.children) {
    if (child.name) slots.push(child.name);
    if (child.ageMonths !== null) slots.push(String(child.ageMonths));
  }
  return slots;
}

/**
 * Every reason this pair cannot go out — all of them, not the first, so one log line
 * says everything the model got wrong.
 *
 * `return_repeats_the_ask` is the gate this whole arc is named after: sending a parent
 * the identical sentence they just ignored, after answering them, would be the re-ask
 * with a preamble on it.
 */
export function refusals(
  answer: string,
  returnLine: string,
  input: IntakeAnswerInput,
): IntakeAnswerRefusal[] {
  const found: IntakeAnswerRefusal[] = [];
  const joined = `${answer} ${returnLine}`;
  if (hasLinkShape(joined)) {
    noteLinkGate('intake-answer', 'redraft');
    found.push('carries_link');
  }
  if (answer.includes('?')) found.push('answer_carries_question');
  if (!returnLine.endsWith('?')) found.push('return_asks_nothing');
  if (returnLine === input.pendingAsk.trim()) found.push('return_repeats_the_ask');
  if (findInventedFacts(joined, intakeAnswerFactSlots(input)).length > 0)
    found.push('invented_fact');
  if (APP_POINTER.test(joined)) found.push('points_at_the_app');
  if (CLAIMED_WORK.test(joined)) found.push('claimed_work');
  if (HUMANNESS.test(joined) && !DISCLOSES_AI.test(joined)) found.push('claimed_to_be_human');
  return found;
}

/** What a pair must be to end on Hale's question. An answer alone has no question to keep. */
const ABOUT_THE_RETURN: ReadonlySet<IntakeAnswerRefusal> = new Set([
  'return_asks_nothing',
  'return_repeats_the_ask',
]);

/** The only thing any catch here may log: a provider error can carry the request back,
 * and the request is a parent's own words (rule #1). */
function message(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unavailable(reason: IntakeAnswerFallback, detail?: string): IntakeAnswerOutcome {
  console.error({ reason, detail }, 'intake answer: no answer composed, the script reply stands');
  return { status: 'unavailable', reason };
}

/** Full-width, Arabic, Armenian and Greek. */
const OTHER_QUESTION_MARKS = /[\uFF1F\u061F\u055E\u037E]/g;

/**
 * Read the model's pair. The health-line tripwire is not here: it runs over every
 * outcome in {@link screenedForTheHealthLine}, after this has refused or passed.
 */
export function readPair(
  raw: { answer: string; returnLine: string },
  input: IntakeAnswerInput,
): IntakeAnswerOutcome {
  const answer = plainText(raw.answer);
  const returnLine = plainText(raw.returnLine);
  // Read before the gates, not after: an empty answer is the model declining, which is
  // a correct outcome, and grading a declined turn against the gates would log a
  // refusal for a stage that did its job.
  if (answer === '') return { status: 'nothing_to_answer' };

  if (input.answerOnly) {
    const problems = refusals(answer.replace(OTHER_QUESTION_MARKS, '?'), '', input).filter(
      (why) => !ABOUT_THE_RETURN.has(why),
    );
    if (problems.length > 0) return unavailable('unusable', problems.join('+'));
    return { status: 'answered', body: answer };
  }
  const problems = refusals(answer, returnLine, input);
  if (problems.length > 0) return unavailable('unusable', problems.join('+'));
  return { status: 'answered', body: `${answer} ${returnLine}` };
}

/**
 * The production composer.
 *
 * The client is a VALUE rather than a resolver, unlike the router's stages: intake's
 * deps are built only after the inbound signature passes and `buildIntakeDeps` already
 * throws without a key, so "no client" is not a state this seam can be in — and rule
 * #11 says an effect that cannot be absent must not be nullable.
 */
const MAX_OFFICIAL_SEARCHES = 2;
const OFFICIAL_GROUND_MAX_TOKENS = 2048;

type OfficialGround =
  | { status: 'grounded'; notes: string }
  | { status: 'ungrounded'; reason: string };

/**
 * GROUND a rec/camp clock against official pages. Zero searches, empty notes,
 * or notes with no date are the same parent-facing sentence — not posted yet —
 * and each reason is named in the log (rule #11). The search is Anthropic's US
 * tool, so the query is de-identified first.
 */
async function groundOfficialPages(
  client: AgentClient,
  input: IntakeAnswerInput,
): Promise<OfficialGround> {
  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  try {
    skill = await loadCronSkill('intake-official-ground');
  } catch (err) {
    return { status: 'ungrounded', reason: `skill_unavailable:${message(err)}` };
  }

  const query = deidentifyOfficialQuery(input.parentWords, input.children);
  if (!query.ok) return { status: 'ungrounded', reason: query.refusal };
  try {
    const place = await groundPlaceOf(input.regionToken ?? null);
    const research = await client.messages.create({
      model: pickModel(skill.meta.task),
      max_tokens: OFFICIAL_GROUND_MAX_TOKENS,
      system: cachedSystem(skill.instructions),
      tools: [{ name: 'web_search', type: 'web_search_20250305', max_uses: MAX_OFFICIAL_SEARCHES }],
      messages: [{ role: 'user', content: groundUserMessage(query.text, place) }],
    });
    const evidence = readEvidence(new Date(), research.content);
    if (evidence.searchResults === 0) return { status: 'ungrounded', reason: 'not_grounded' };
    if (evidence.notes === '') return { status: 'ungrounded', reason: 'empty_research' };
    if (!notesGroundADate(evidence.notes)) return { status: 'ungrounded', reason: 'no_date' };
    return { status: 'grounded', notes: evidence.notes };
  } catch (err) {
    return { status: 'ungrounded', reason: `ground_failed:${message(err)}` };
  }
}

/** The live page, or a named miss. `null` means this turn is not that read. */
async function liveRegistrationOutcome(
  live: IntakeLiveRegistrationPort | undefined,
  input: IntakeAnswerInput,
  now: Date,
): Promise<IntakeAnswerOutcome | null> {
  if (!live) return null;
  const postal = input.postalCode?.trim() ?? '';
  const city = intakeLiveRegCityEnabled() ? (input.city?.trim() ?? '') : '';
  if (!postal && !city) return null;
  const read = await readIntakeLiveRegistration(live, {
    postal,
    city,
    parentWords: input.parentWords,
    language: input.language ?? null,
    now,
    familyId: input.familyId ?? null,
    parentUserId: input.parentUserId ?? null,
    alreadySent: input.alreadySent,
  });
  return outcomeOfLiveRead(read);
}

function outcomeOfLiveRead(read: IntakeLiveRegistration): IntakeAnswerOutcome | null {
  if (read.status === 'answered') {
    return { status: 'answered', body: read.body, registration: true };
  }
  if (read.status === 'unwritten') return { status: 'unavailable', reason: 'model_failed' };
  if (read.status === 'silent') return { status: 'nothing_to_answer' };
  return null;
}

async function answerFromOfficialPages(
  client: AgentClient,
  input: IntakeAnswerInput,
  ownTown: CityOpeningFacts | null,
  live: IntakeLiveRegistrationPort | undefined,
): Promise<IntakeAnswerOutcome> {
  // VIL-943: the city's own page, read the way the coach reads it, before a
  // web search that cannot see that page and answers "not posted".
  const fromPages = await liveRegistrationOutcome(live, input, new Date());
  if (fromPages) return fromPages;
  if (ownTown !== null) {
    const own = await answerFromOwnTownOpening(ownTown, input);
    if (own !== null) return own;
  }
  const ground = await groundOfficialPages(client, input);
  if (ground.status === 'ungrounded') {
    console.error({ reason: ground.reason }, 'intake answer: official page not grounded');
    return { status: 'unavailable', reason: 'not_posted' };
  }
  const body = officialPageReplyFromNotes(ground.notes, input.pendingAsk);
  return body === null
    ? { status: 'unavailable', reason: 'not_posted' }
    : { status: 'answered', body };
}

/**
 * VIL-684: the parent's own town has an opening off its own official page. When the
 * model reads that opening as the answer to what they asked, the reply is written from
 * the line the family is later told (each date with who it is for), never from a second
 * search that could name another date. Anything else they asked about (another town,
 * another season, a club, a closing date), and a read that failed, is null: the search
 * answers it. The dates must reach the parent unchanged; a reply that cannot be written
 * sends nothing.
 */
async function answerFromOwnTownOpening(
  opening: CityOpeningFacts,
  input: IntakeAnswerInput,
): Promise<IntakeAnswerOutcome | null> {
  const language = input.language ?? null;
  const reading = await sharedRecMorningReader()({
    text: input.parentWords,
    facts: opening.line,
    language,
  });
  if (reading !== 'answers') {
    console.info({ reading: reading ?? 'read_failed' }, 'intake answer: own town not asked');
    return null;
  }
  const body = await speak({
    purpose: 'rec_morning',
    language,
    facts: { answer: opening.line, parentWords: input.parentWords },
    verbatim: opening.phrases,
  });
  return body === null
    ? unavailable('unusable', 'own_town_unwritten')
    : { status: 'answered', body };
}

async function answerFromCurrentSource(
  client: AgentClient,
  input: IntakeAnswerInput,
): Promise<IntakeAnswerOutcome> {
  const ground = await groundCurrentSource(
    client,
    input.parentWords,
    input.children,
    input.regionToken ?? null,
  );
  if (ground.status === 'ungrounded') {
    console.error({ reason: ground.reason }, 'intake answer: current source not grounded');
    return { status: 'unavailable', reason: 'no_source' };
  }
  const body = liveLookupReplyFromNotes(ground.notes, input.pendingAsk);
  return body === null
    ? { status: 'unavailable', reason: 'no_source' }
    : { status: 'answered', body };
}

/** The opening of the town a postal code is in, as the family would be told it, or null
 * with none on file (VIL-684). */
export type IntakeOwnTownOpening = (postal: string, now: Date) => Promise<CityOpeningFacts | null>;

type OwnTownRead = () => Promise<CityOpeningFacts | null>;

export function createIntakeAnswerComposer(
  client: AgentClient,
  ownTownOpening: IntakeOwnTownOpening,
  live?: IntakeLiveRegistrationPort,
): IntakeAnswerComposer {
  /** VIL-684: the opening of the parent's own town (the line the family is later told),
   * read at most once a turn; null with none on file. */
  const ownTownOf = (input: IntakeAnswerInput): OwnTownRead => {
    let read: Promise<CityOpeningFacts | null> | undefined;
    const postal = input.postalCode ?? null;
    return () => {
      read ??= postal === null ? Promise.resolve(null) : ownTownOpening(postal, new Date());
      return read;
    };
  };
  return {
    async compose(input) {
      // FIRST, and with no model in the loop. See the module note: intake has never had
      // the screened safety lane, and an emergency must not wait on a provider that may
      // be the reason this turn is degraded at all.

      // VIL-333. Identity / distrust is a locked disclosure, not a composed answer
      // plus the pending ask. The machine short-circuits on the same read; this
      // is the same door for any caller of the composer.
      // #868: the disclosure is written by the model in the machine's seam (which
      // holds the writer). Here a challenge is simply not a question to answer.

      // VIL-323: adult-learn is a Designer-locked kids-only door, not a model "I
      // don't do that" and not a city clock. Checked before rec-morning so
      // "I wanna learn swimming in Brampton" never invents a date.
      const adultLearn = input.answerOnly
        ? null
        : adultLearnIntakeReply({
            parentWords: input.parentWords,
            pendingAsk: input.pendingAsk,
            postal: input.postalCode ?? null,
          });
      if (adultLearn !== null) return { status: 'answered', body: adultLearn };

      // Rec-morning clock and portal are reviewed copy, not a composition. A first-time
      // texter asking which morning / which login must not wait on a model that still
      // remembers ActiveTO. Same shape as the emergency tripwire: no client, no skill.
      // VIL-508: reviewed facts, model-written words; a miss falls through, nothing fixed.
      // VIL-684: once the parent's own town has a date off its own page, a question for that
      // town's dates is not the hand dataset's to answer ("not posted yet", an older season).
      const ownTown = ownTownOf(input);
      const ownTownFirst =
        recMorningIntakeAsksOwnTown({ parentWords: input.parentWords, postal: input.postalCode }) &&
        (await ownTown()) !== null;
      // VIL-943. An opening-date question with the live read is not the hand
      // catalog's to answer. A past season there is not "not posted".
      const postal = typeof input.postalCode === 'string' ? input.postalCode.trim() : '';
      const city =
        intakeLiveRegCityEnabled() && typeof input.city === 'string' ? input.city.trim() : '';
      const liveFirst =
        live !== undefined &&
        ((postal !== '' && intakeAsksLiveOpening(input.parentWords, postal)) ||
          (city !== '' && intakeAsksLiveOpeningFor(input.parentWords, city)));
      const recMorning =
        ownTownFirst || liveFirst
          ? null
          : await writeRecMorningIntakeReply({
              parentWords: input.parentWords,
              pendingAsk: input.pendingAsk,
              postal: input.postalCode,
              language: input.language ?? null,
            });
      if (recMorning !== null) return { status: 'answered', body: recMorning };

      // The model's read of the ask cannot outrank the city's page. A keyword
      // opening with a postal is answered here, or left unsent when the page
      // was not read. It is never handed to a writer that can say "not posted".
      if (!input.answerOnly && liveFirst) {
        const fromLive = await liveRegistrationOutcome(live, input, new Date());
        if (fromLive) return fromLive;
      }

      // Loaded INSIDE the fallback boundary, like intake-voice's: this sits in the
      // middle of a stranger's first conversation, and no deploy problem is worth
      // leaving that conversation unanswered.
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('intake-answer');
      } catch (err) {
        return unavailable('skill_unavailable', message(err));
      }

      let value: z.infer<typeof answerSchema>;
      try {
        ({ value } = await forceToolJson({
          client,
          lane: pickLane(skill.meta.task),
          system: skill.instructions,
          userMessage: JSON.stringify(intakeAnswerContext(input)),
          toolName: 'reply',
          toolDescription:
            "Return what kind of ask this is, the answer to the parent's question and the line back to Hale's.",
          inputJsonSchema: answerJsonSchema,
          schema: answerSchema,
          maxTokens: MAX_TOKENS,
        }));
      } catch (err) {
        return unavailable('model_failed', message(err));
      }

      return screenedForTheHealthLine(
        value,
        await answerTheRead(client, value, input, ownTown, live),
      );
    },
    async registrationAnswer(ask) {
      if (!live) return null;
      const postal = ask.postalCode?.trim() ?? '';
      const city =
        intakeLiveRegCityEnabled() && typeof ask.city === 'string' ? ask.city.trim() : '';
      const postalAsks = postal !== '' && intakeAsksLiveOpening(ask.parentWords, postal);
      const cityAsks = city !== '' && intakeAsksLiveOpeningFor(ask.parentWords, city);
      if (!postalAsks && !cityAsks) return null;
      const read = await readIntakeLiveRegistration(live, {
        postal: postalAsks ? postal : '',
        city,
        parentWords: ask.parentWords,
        language: ask.language,
        now: ask.now,
        familyId: ask.familyId,
        parentUserId: ask.parentUserId,
        alreadySent: ask.alreadySent,
      });
      return read.status === 'answered'
        ? { body: read.body, openingStatesDate: read.openingStatesDate }
        : null;
    },
  };
}

/**
 * VIL-326 / VIL-327: a program date, a raising-kids question, a current fact or a
 * care-find is answered from what search returned, never from model memory, and a miss
 * owes the line saying so. Cheer-up is the model's warmth (#868).
 */
async function answerTheRead(
  client: AgentClient,
  value: z.infer<typeof answerSchema>,
  input: IntakeAnswerInput,
  ownTown: OwnTownRead,
  live: IntakeLiveRegistrationPort | undefined,
): Promise<IntakeAnswerOutcome> {
  if (input.answerOnly && (value.askKind === 'program_dates' || value.askKind === 'current_source'))
    return unavailable('unusable', 'answer_alone_not_searched');
  switch (value.askKind) {
    // A program-dates question the own town's opening answers (the reader's call, in any
    // wording) is answered from it, so the answer mid-signup is the date the family is
    // later told; any other is searched.
    case 'program_dates':
      return answerFromOfficialPages(client, input, await ownTown(), live);
    case 'current_source':
      return answerFromCurrentSource(client, input);
    case 'cheer_up':
      return { status: 'unavailable', reason: 'cheer_up' };
    case 'answer_here':
      return readPair(value, input);
  }
}

/**
 * THE HEALTH-LINE TRIPWIRE, OVER EVERY OUTCOME the model read can lead to (VIL-629).
 *
 * It SUBSTITUTES where the gates refuse: a parent who turns out to be describing a hurt
 * child must get the health line, never the flat signup question a refusal or an owed
 * line would send them (skill audit P0 #3). It used to sit inside {@link readPair}, so
 * it ran only on an `answer_here` read: a sick-child text the model read as a date, a
 * look-up or a bad day went down that path with a 911 in the read or in the restated
 * search notes, unscreened. Here it reads the model's own two fields on every read, and
 * the body any path built, after the path has run, so no path can be added without it.
 */
function screenedForTheHealthLine(
  read: { answer: string; returnLine: string },
  outcome: IntakeAnswerOutcome,
): IntakeAnswerOutcome {
  const body = outcome.status === 'answered' ? outcome.body : '';
  if (!reachesForTheHealthLine(`${plainText(read.answer)} ${plainText(read.returnLine)} ${body}`)) {
    return outcome;
  }
  console.error('intake answer: composer reached for a referral; sent the fixed line');
  return { status: 'safety' };
}
