import { type Database, schema } from '@hale/db';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { noteOnboardingCompleted, noteOnboardingStep } from '~/lib/analytics/product-hooks';
import { acceptCatalogWindow } from '~/lib/channel/activity/catalog-keyword';
import { type ReplyLanguage, acceptReplyLanguage } from '~/lib/channel/language';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { SealedBlobRejected, decryptString, encryptString } from '~/lib/crypto/string-cipher';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { haleContactCardDay } from '../linq/contact-card';
import { acceptCalendarDate } from './calendar-date';
import type { IntakeCollected } from './extract';
import {
  type IntakeAppendPromptLog,
  decodeIntakeAppendPromptLog,
  intakeAppendPromptEnabled,
} from './intake-append-prompt';
import type { KidActivity } from './onboarding-turn';

/**
 * VIL-237 · M2 — reading and writing the intake session, the row that carries the
 * state machine's STATE between texts.
 *
 * The state is stored, never inferred. Inferring it from the transcript ("their second
 * message must be the postal code") is wrong the first time a parent sends two texts
 * in a row, answers out of order, or a carrier retries a webhook — and the failure is
 * silent, because there is always SOME plausible reading of a transcript.
 *
 * Everything the parent said lives in `data_encrypted` (AES-GCM). It is child PII
 * collected before any family, consent row, or account exists (rule #1), so it is
 * encrypted at rest here, and replayed into channel_messages the moment provisioning
 * gives it a family to belong to.
 */

export type IntakeState =
  /** Greeting sent; waiting for the parent's free-form answer. */
  | 'awaiting_details'
  /** VIL-385. Place ask sent. One ask, no reminder. */
  | 'awaiting_place'
  /** VIL-385. Week find sent, ages asked. Waiting for ages. */
  | 'awaiting_ages'
  /** The one targeted follow-up has been asked; waiting for the missing field. */
  | 'awaiting_follow_up'
  /** Family provisioned, watch-offer sent; waiting for yes/no. */
  | 'awaiting_watch_reply'
  /** The one gentle clarification has been asked; waiting for yes/no. */
  | 'awaiting_clarify'
  /**
   * The year find already went out, and with it the next visible ask. The Linq
   * Name and Photo share, when it lands, went out on the first outbound. The
   * next inbound settles exactly one later ladder beat. The column is text, so
   * this state needs no migration.
   */
  | 'awaiting_ladder'
  /**
   * VIL-392. The age-fit find already went out and Hale is waiting for a pick,
   * then one logistics answer. The column is text, so this state needs no
   * migration.
   */
  | 'awaiting_cold_start'
  /** The flow finished (watch-offer answered, or the region gate refused). */
  | 'complete'
  /** The parent sent STOP. Terminal. */
  | 'stopped'
  /** A co-parent join link arrived on this number and outranked the conversation.
   * Terminal, and deliberately not `complete`: nothing was assembled here, and a row
   * that claimed otherwise would read as a household that finished intake. */
  | 'superseded';

/**
 * How long a silent intake session is still this number's conversation.
 * First-reply recovery stops owing a reply past this (a later opener would be
 * Hale texting first). Pre-signup erasure uses the same bound as the lower
 * edge of the inferred window, measured before the channel's first
 * verification, and does not add a second duration (VIL-649).
 */
export const INTAKE_SESSION_LIFETIME_MS = 24 * 3_600_000;

/** One later job. The year-find turn already sent the next ask. The Linq card, when it shares, left on the first outbound. */
export type IntakeLadderStep = 'turtle' | 'name' | 'name_reply' | 'calendar' | 'gmail' | 'coparent';

const LADDER_STEPS: readonly IntakeLadderStep[] = [
  'turtle',
  'name',
  'name_reply',
  'calendar',
  'gmail',
  'coparent',
];

export interface TranscriptEntry {
  direction: 'in' | 'out';
  body: string;
  providerId: string | null;
  at: string;
  /** Absent on a session written before iMessage. Replay treats absent as sms. */
  channel?: 'sms' | 'imessage';
  /** Linq chat id when `channel` is imessage. Replay writes it onto the ledger row. */
  chatId?: string | null;
  /**
   * The door's group bit (`channel_messages.in_group`). Absent is unknown. Inbound, and with
   * THREAD_ONBOARDING_V2_ENABLED on, Hale's replies in the walk too.
   */
  inGroup?: boolean;
  /**
   * The model set `asks` on this outbound. Absent on older rows and on
   * inbounds. A question mark in `body` is not a substitute.
   */
  asked?: boolean;
  /**
   * The model set `asksActivities` on this outbound. Absent on older rows.
   * The reply's words are not a substitute.
   */
  asksActivities?: boolean;
  /**
   * The model set `asksKidsName` on this outbound. Absent on older rows.
   * The reply's words are not a substitute.
   */
  asksKidsName?: boolean;
  /**
   * INBOUND only: this text was read as a crisis and took the crisis path. A reply
   * the crisis writer could not send is never followed up with an onboarding ask.
   */
  crisis?: boolean;
  /**
   * INBOUND only: the turn that read this text sent nothing and said so
   * (`first_touch_unsent`). Mid-onboarding, this is the only thing that lets the
   * first-reply sweep follow up: an unmarked text is never assumed to be owed.
   */
  unsent?: boolean;
  /**
   * OUTBOUND only: this bubble was the registration opening, not the hello or a
   * later ask. A second opening reads these lines and must not restate them.
   */
  registration?: boolean;
}

interface IntakeData {
  collected: IntakeCollected;
  transcript: TranscriptEntry[];
  /**
   * The first reply named at least one age-fit thing. Missing on a session written
   * before this field existed, which decodes as false.
   */
  findWon?: boolean;
  /** The next single job. Absent on a session written before the ladder gate. */
  ladderNext?: IntakeLadderStep | null;
  /** Language of the kids-and-postal text. Later replies must not re-pick it. */
  ladderLanguage?: ReplyLanguage | null;
  /**
   * Pre-family record of the Linq Name and Photo share. Parent channels do
   * not exist yet, so it lives here until provisioning copies a held claim
   * onto parent_channels.linq_contact_card_shared_at. Absent means unclaimed.
   * `share_refused` stays consumed for that Toronto day so a retry cannot
   * push the card twice. `unreachable` never reached the chat: it is kept so
   * the failure is still on the session, and it does not consume the day.
   */
  linqContactCardClaim?: LinqContactCardClaim | null;
  /** VIL-385. Absent means this session is not on the ladder. */
  firstTouch?: FirstTouchPersisted | null;
  /**
   * How many first-reply recovery sends have failed. Absent is zero. Kept in the
   * blob so a later save does not forget a count that stops the retry.
   */
  firstReplyRecoveryFailures?: number;
  /**
   * A person already answered this text in the Linq chat. The sweep keeps its
   * claim and does not send another reply.
   */
  firstReplyAnsweredByHand?: boolean;
  /**
   * Lit INTAKE_APPEND_PROMPT_ENABLED. The Gemini contents of earlier onboarding
   * calls, so the next call can extend them. Absent on a session written before
   * the flag, which decodes as empty.
   */
  intakeAppendPrompt?: IntakeAppendPromptLog | null;
}

/** Coarse place plus the location-card outcome. No street, no coordinates. */
export interface FirstTouchPersisted {
  language: ReplyLanguage | null;
  place: {
    kind: 'postal' | 'city';
    areaCoarse: string;
    postalCode: string | null;
    municipality: string | null;
    city: string | null;
    country?: 'Canada' | 'United States';
    countryCode?: 'CA' | 'US';
    province?: string | null;
    timezone?: string | null;
    currency?: 'CAD' | 'USD';
  } | null;
  locationRequest: {
    at: string;
    outcome:
      | 'sent'
      | 'refused'
      | 'not_configured'
      | 'unreachable'
      | 'skipped_group'
      | 'not_a_moment'
      | 'skipped';
    code?: string;
  } | null;
  /**
   * VIL-392. Absent until the discovery find has been sent. `pick` waits for
   * a number. `logistics` waits for who is taking them.
   */
  coldStart?: ColdStartProgress | null;
  /** Re-asks on the open place or ages step. Absent means zero. */
  clarify?: FirstTouchClarify | null;
  /**
   * Facts the onboarding model already took from a message, before the step
   * that would have asked for them. Absent means nothing extra is stored.
   */
  given?: FirstTouchGiven | null;
  /**
   * The access item Hale last asked, when that ask is still open. Lit walk
   * uses it to close a no, including after an unsent compose. Absent when
   * none is outstanding.
   */
  lastAsk?: 'gmail' | 'calendar' | 'google';
}

/** One activity written to the calendar during onboarding. */
export interface FirstTouchScheduled {
  /** 1-based line on the stored map. */
  line: number;
  title: string;
  cadence: 'once' | 'weekly';
  /** First occurrence, YYYY-MM-DD. */
  date: string;
  time: string | null;
}

/** Name, role, connector, schedule and co-parent answers captured ahead of the ask that would have used them. */
export interface FirstTouchGiven {
  parentName: string | null;
  /** Legacy. The pick step is gone; kept so an older stored session decodes. */
  activityPick: number | null;
  connectCalendar: boolean | null;
  connectGmail: boolean | null;
  /** VIL-417. The model's soft read of mother / father / unknown. */
  parentRole?: { role: 'mother' | 'father' | 'unknown'; basis: 'stated' | 'guessed' } | null;
  /** True once they declined the parent-name ask. Absent on older sessions. */
  nameDeclined?: boolean;
  /** True once they declined the kids'-names ask. */
  kidsNamesDeclined?: boolean;
  /** True once they declined to give any place, the coarse code included. */
  placeDeclined?: boolean;
  /** VIL-641. True once a reply that asked for the coarse code, after a first no, went out. */
  coarseCodeAsked?: boolean;
  /** True once they said later to the calendar. */
  calendarLater?: boolean;
  /** True once they said later to email. */
  gmailLater?: boolean;
  /** True once the schedule step is finished: declined, or everything wanted is on. */
  scheduleDone?: boolean;
  /** What this onboarding already wrote to the calendar. */
  scheduled?: FirstTouchScheduled[];
  /** Their answer to the group chat. Absent until asked and answered. */
  coparentGroup?: boolean | null;
  /** Which way their yes meant: theirs, a new one, or the join link. Absent on older sessions. */
  coparentGroupMode?: 'existing' | 'new' | 'link' | null;
  /** VIL-721. What the kids already do, as the model read it. Absent while dark. */
  activities?: KidActivity[];
  /** VIL-721. They said the kids do nothing yet, or would rather not say. */
  activitiesNone?: boolean;
  /** VIL-721. Their answer to the one Google link (Gmail and Calendar together). */
  connectGoogle?: boolean | null;
  /** VIL-721. Not now for the Google link. */
  googleLater?: boolean;
  /** The baby has not arrived. The model sets this. */
  expecting?: boolean;
  /** Civil due date YYYY-MM-DD when the model named a day. Not a birth date. */
  dueDate?: string;
  /** The model says ages were answered, even with no number. */
  ageGiven?: boolean;
  /** The catalog word they asked to find. Kept so a later turn can still search. */
  findAsk?: string;
  /** Catalog words for that search. */
  findKeywords?: string[];
  /** Weekend, a weekday, a month, or a season they named. */
  findWindow?: string;
  /** Neighbourhood or part of the city to rank from. */
  findArea?: string;
  /** Catalog words to leave out of the find. */
  findExclude?: string[];
  /** They asked for a cheaper option. */
  findPreferCheap?: boolean;
  /** They do not want a long commitment. */
  findShortCommitment?: boolean;
  /** They asked for a place they can get to by transit. */
  findPreferTransit?: boolean;
  /** The time of day they asked for. */
  findTimeOfDay?:
    | 'morning'
    | 'midday'
    | 'afternoon'
    | 'late_afternoon'
    | 'evening'
    | 'after_school';
  /** The weekday they asked for. */
  findDay?: 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday';
  /** The most they want to pay for a class, in dollars. */
  findMaxPrice?: number;
  /** They said a middle-of-the-day time does not work. */
  findAvoidMidday?: boolean;
  /** A reply already asked the child's name. */
  kidsNameAsked?: boolean;
}

export interface ColdStartProgress {
  step: 'pick' | 'logistics' | 'names' | 'follow';
  group: boolean;
  findBody: string;
  activity: string | null;
  day: string | null;
  /** The names line has already been sent. Calendar may ride the next reply. */
  nameLineSent: boolean;
  /** The picked line says when sign-ups open. Otherwise the offer uses the day. */
  signupDateKnown: boolean;
  signupAsked: boolean;
  calendarAsked: boolean;
  emailAsked: boolean;
  schoolMentioned: boolean;
  /** The calendar link has already gone out. A later reply does not send it again. */
  calendarOffered?: boolean;
  /** The email link has already gone out. */
  emailOffered?: boolean;
  /**
   * The last cold-start reply asked nothing and owed nothing. The morning
   * nudge still goes out. Absent once a turn asks or owes a follow-up.
   */
  askOwed?: boolean;
  /** VIL-721. The one Google link (Gmail and Calendar together) has already gone out. */
  googleOffered?: boolean;
  /**
   * The access item Hale last asked, when that ask is still open. Lit walk uses
   * it to close a no. Absent when none is outstanding.
   */
  lastAsk?: 'gmail' | 'calendar' | 'google';
  /**
   * A no was accepted on the last turn. The next reply makes no new connect or setup
   * offer either. Absent when none.
   */
  holdOffers?: boolean;
  /**
   * The activity map reached the parent. Absent on older sessions, which did
   * send it. False means both openers failed and nothing was sent, so the next
   * inbound or the morning nudge tries the map again before a later ask.
   */
  findDelivered?: boolean;
  /**
   * Pages for the finds stored in `findBody`. A later reply can cite a ref
   * from those lines, and the send replaces the marker with this URL.
   */
  findPages?: { ref: string; url: string; title: string }[];
  /**
   * A live find already ran for this walk. Empty `findBody` after a finished
   * search is not a reason to search again on every later turn. Pending stays
   * unset so the next text can retry.
   */
  findSearched?: boolean;
  /**
   * Venue keys and page refs already offered on this walk. A later find
   * leaves them out so a too-far reply cannot repeat them.
   */
  offeredFinds?: string[];
}

/** How many times this ladder step was asked again after a non-answer. */
export interface FirstTouchClarify {
  place: number;
  ages: number;
}

/**
 * The last Name and Photo attempt on this pre-family session.
 * `unreachable` did not reach share — see {@link linqContactCardClaimHeld}.
 * A `shared` or `share_refused` claim blocks only that chat for that Toronto
 * day — see {@link linqContactCardShareBlocked}.
 */
export interface LinqContactCardClaim {
  at: string;
  outcome: 'shared' | 'share_refused' | 'unreachable';
  /** The iMessage chat this attempt was for. Absent on a claim written before per-chat days. */
  chatId?: string;
  code?: string;
  /**
   * Pre-family setup failures so far this Toronto day. The first hello counts
   * as one, including its in-turn retry. The next outbound is the second.
   */
  attempts?: number;
}

/**
 * True when a share was attempted, so provisioning can copy the timestamp.
 * A failed setup did not. This is not the once-per-day gate.
 */
export function linqContactCardClaimHeld(claim: LinqContactCardClaim | null): boolean {
  return claim != null && claim.outcome !== 'unreachable';
}

/**
 * True when this chat should not be shared again today.
 * A claim with no chat id blocks every chat for that day (an older share
 * that did not record which chat).
 * Two unreachable setups today wait until tomorrow. A previous day does not block.
 */
export function linqContactCardShareBlocked(
  claim: LinqContactCardClaim | null,
  chatId: string,
  now: Date,
): boolean {
  if (!claim) return false;
  const at = new Date(claim.at);
  if (Number.isNaN(at.getTime())) return false;
  if (haleContactCardDay(at) !== haleContactCardDay(now)) return false;
  if (claim.chatId && claim.chatId !== chatId) return false;
  if (claim.outcome === 'unreachable') return (claim.attempts ?? 1) >= 2;
  return true;
}

export interface IntakeSession {
  id: string;
  phoneHash: string;
  phoneE164: string;
  state: IntakeState;
  sourceCode: string | null;
  collected: IntakeCollected;
  transcript: TranscriptEntry[];
  followUpCount: number;
  clarifyCount: number;
  familyId: string | null;
  userId: string | null;
  lastProviderId: string | null;
  /** True once the first reply named an age-fit thing. False until then, including a
   * blob that predates the field. */
  findWon: boolean;
  /** Null until the year-find turn parks the conversation on the ladder. */
  ladderNext: IntakeLadderStep | null;
  ladderLanguage: ReplyLanguage | null;
  /** Null until a pre-family iMessage share records the last attempt time. */
  linqContactCardClaim: LinqContactCardClaim | null;
  /**
   * VIL-385. Absent on a session that started before the ladder, which decodes
   * as null. The place is coarse (FSA or city). A location-card outcome is
   * named here until provisioning can write the audit row.
   */
  firstTouch: FirstTouchPersisted | null;
  /** Zero when the blob predates the counter. */
  firstReplyRecoveryFailures: number;
  /** True once a Linq outbound already answered the text this sweep would send. */
  firstReplyAnsweredByHand: boolean;
  /** Empty until a lit append-prompt compose records the request it sent. */
  intakeAppendPrompt?: IntakeAppendPromptLog;
}

export const EMPTY_COLLECTED: IntakeCollected = { children: [], postalCode: null };

function encodeData(data: IntakeData): string {
  const payload: IntakeData = {
    collected: data.collected,
    transcript: data.transcript,
    findWon: data.findWon,
    ladderNext: data.ladderNext,
    ladderLanguage: data.ladderLanguage,
  };
  if (data.linqContactCardClaim) payload.linqContactCardClaim = data.linqContactCardClaim;
  if (data.firstTouch) payload.firstTouch = data.firstTouch;
  if (data.firstReplyRecoveryFailures && data.firstReplyRecoveryFailures > 0) {
    payload.firstReplyRecoveryFailures = Math.floor(data.firstReplyRecoveryFailures);
  }
  if (data.firstReplyAnsweredByHand) payload.firstReplyAnsweredByHand = true;
  if (data.intakeAppendPrompt && data.intakeAppendPrompt.messages.length > 0) {
    payload.intakeAppendPrompt = data.intakeAppendPrompt;
  }
  return encryptString(JSON.stringify(payload));
}

function decodeLinqContactCardClaim(value: unknown): LinqContactCardClaim | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as {
    at?: unknown;
    outcome?: unknown;
    code?: unknown;
    attempts?: unknown;
    chatId?: unknown;
  };
  if (
    row.outcome !== 'shared' &&
    row.outcome !== 'share_refused' &&
    row.outcome !== 'unreachable'
  ) {
    return null;
  }
  if (typeof row.at !== 'string' || row.at.length === 0) return null;
  const attempts =
    typeof row.attempts === 'number' && Number.isFinite(row.attempts) && row.attempts > 0
      ? row.attempts
      : null;
  return {
    at: row.at,
    outcome: row.outcome,
    ...(typeof row.chatId === 'string' && row.chatId.length > 0 ? { chatId: row.chatId } : {}),
    ...(typeof row.code === 'string' ? { code: row.code } : {}),
    ...(attempts != null ? { attempts } : {}),
  };
}

function decodeLadderNext(value: unknown): IntakeLadderStep | null {
  return typeof value === 'string' && (LADDER_STEPS as readonly string[]).includes(value)
    ? (value as IntakeLadderStep)
    : null;
}

function decodeLadderLanguage(value: unknown): ReplyLanguage | null {
  return acceptReplyLanguage(typeof value === 'string' ? value : null);
}

/** The blob itself will not open: the cipher refused it, or it opened to text that is not
 * JSON. Anything else thrown while decoding is a fault in the code, never a corrupt row. */
export function isUnreadableIntakeBlob(err: unknown): boolean {
  return err instanceof SealedBlobRejected || err instanceof SyntaxError;
}

function decodeData(blob: string): IntakeData {
  // Decryption is authenticated (GCM), so a tampered or wrong-key blob throws rather
  // than returning garbage. That is the intended behaviour — a session we cannot read
  // must fail loudly, never silently restart the conversation (rule #8).
  const parsed = JSON.parse(decryptString(blob)) as Partial<IntakeData>;
  return {
    collected: parsed.collected ?? EMPTY_COLLECTED,
    transcript: parsed.transcript ?? [],
    findWon: parsed.findWon === true,
    ladderNext: decodeLadderNext(parsed.ladderNext),
    ladderLanguage: decodeLadderLanguage(parsed.ladderLanguage),
    linqContactCardClaim: decodeLinqContactCardClaim(parsed.linqContactCardClaim),
    firstTouch: decodeFirstTouch(parsed.firstTouch),
    firstReplyRecoveryFailures: decodeRecoveryFailures(parsed.firstReplyRecoveryFailures),
    firstReplyAnsweredByHand: parsed.firstReplyAnsweredByHand === true,
    intakeAppendPrompt: decodeIntakeAppendPromptLog(parsed.intakeAppendPrompt),
  };
}

function decodeRecoveryFailures(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

const LOCATION_REQUEST_OUTCOMES = [
  'sent',
  'refused',
  'not_configured',
  'unreachable',
  'skipped_group',
  'not_a_moment',
  'skipped',
] as const;

function decodeFirstTouch(value: unknown): FirstTouchPersisted | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as {
    language?: unknown;
    place?: unknown;
    locationRequest?: unknown;
    coldStart?: unknown;
    clarify?: unknown;
    given?: unknown;
    lastAsk?: unknown;
  };
  const language = acceptReplyLanguage(typeof row.language === 'string' ? row.language : null);
  return {
    language,
    place: decodeFirstTouchPlace(row.place),
    locationRequest: decodeLocationRequest(row.locationRequest),
    coldStart: decodeColdStart(row.coldStart),
    clarify: decodeFirstTouchClarify(row.clarify),
    given: decodeFirstTouchGiven(row.given),
    ...(row.lastAsk === 'gmail' || row.lastAsk === 'calendar' || row.lastAsk === 'google'
      ? { lastAsk: row.lastAsk }
      : {}),
  };
}

function decodeFirstTouchGiven(value: unknown): FirstTouchPersisted['given'] {
  if (!value || typeof value !== 'object') return null;
  const row = value as {
    parentName?: unknown;
    activityPick?: unknown;
    connectCalendar?: unknown;
    connectGmail?: unknown;
    parentRole?: unknown;
    nameDeclined?: unknown;
    kidsNamesDeclined?: unknown;
    placeDeclined?: unknown;
    coarseCodeAsked?: unknown;
    calendarLater?: unknown;
    gmailLater?: unknown;
    scheduleDone?: unknown;
    scheduled?: unknown;
    coparentGroup?: unknown;
    coparentGroupMode?: unknown;
    activities?: unknown;
    activitiesNone?: unknown;
    connectGoogle?: unknown;
    googleLater?: unknown;
    expecting?: unknown;
    dueDate?: unknown;
    ageGiven?: unknown;
    findAsk?: unknown;
    findKeywords?: unknown;
    findWindow?: unknown;
    findArea?: unknown;
    findExclude?: unknown;
    findPreferCheap?: unknown;
    findShortCommitment?: unknown;
    findPreferTransit?: unknown;
    findTimeOfDay?: unknown;
    findDay?: unknown;
    findMaxPrice?: unknown;
    findAvoidMidday?: unknown;
    kidsNameAsked?: unknown;
  };
  const parentName =
    typeof row.parentName === 'string' && row.parentName.trim() ? row.parentName : null;
  const activityPick =
    typeof row.activityPick === 'number' &&
    Number.isInteger(row.activityPick) &&
    row.activityPick > 0
      ? row.activityPick
      : null;
  const connectCalendar =
    row.connectCalendar === true || row.connectCalendar === false ? row.connectCalendar : null;
  const connectGmail =
    row.connectGmail === true || row.connectGmail === false ? row.connectGmail : null;
  const nameDeclined = row.nameDeclined === true;
  const kidsNamesDeclined = row.kidsNamesDeclined === true;
  const placeDeclined = row.placeDeclined === true;
  const coarseCodeAsked = row.coarseCodeAsked === true;
  const calendarLater = row.calendarLater === true;
  const gmailLater = row.gmailLater === true;
  const scheduleDone = row.scheduleDone === true;
  const parentRole = decodeParentRole(row.parentRole);
  const scheduled = decodeScheduled(row.scheduled);
  const coparentGroup =
    row.coparentGroup === true || row.coparentGroup === false ? row.coparentGroup : null;
  const coparentGroupMode =
    row.coparentGroupMode === 'existing' ||
    row.coparentGroupMode === 'new' ||
    row.coparentGroupMode === 'link'
      ? row.coparentGroupMode
      : null;
  const activities = decodeActivities(row.activities);
  const activitiesNone = row.activitiesNone === true;
  const connectGoogle =
    row.connectGoogle === true || row.connectGoogle === false ? row.connectGoogle : null;
  const googleLater = row.googleLater === true;
  const expecting = row.expecting === true;
  const dueDate = acceptCalendarDate(row.dueDate);
  const ageGiven = row.ageGiven === true;
  const findKeywords = decodeFindKeywords(row.findKeywords, row.findAsk);
  const findAsk = findKeywords[0] ?? null;
  const findWindow = acceptCatalogWindow(row.findWindow);
  const findArea =
    typeof row.findArea === 'string' && row.findArea.trim() ? row.findArea.trim() : null;
  const findExclude = decodeFindKeywords(row.findExclude, null);
  const findPreferCheap = row.findPreferCheap === true;
  const findShortCommitment = row.findShortCommitment === true;
  const findPreferTransit = row.findPreferTransit === true;
  const findTimeOfDay = decodeFindTimeOfDay(row.findTimeOfDay);
  const findDay = decodeFindDay(row.findDay);
  const findMaxPrice = decodeFindMaxPrice(row.findMaxPrice);
  const findAvoidMidday = row.findAvoidMidday === true;
  const kidsNameAsked = row.kidsNameAsked === true;
  if (
    !parentName &&
    activityPick == null &&
    connectCalendar == null &&
    connectGmail == null &&
    !parentRole &&
    !nameDeclined &&
    !kidsNamesDeclined &&
    !placeDeclined &&
    !coarseCodeAsked &&
    !calendarLater &&
    !gmailLater &&
    !scheduleDone &&
    scheduled.length === 0 &&
    coparentGroup == null &&
    coparentGroupMode == null &&
    activities.length === 0 &&
    !activitiesNone &&
    connectGoogle == null &&
    !googleLater &&
    !expecting &&
    !dueDate &&
    !ageGiven &&
    !findAsk &&
    !findWindow &&
    !findArea &&
    findExclude.length === 0 &&
    !findPreferCheap &&
    !findShortCommitment &&
    !findPreferTransit &&
    !findTimeOfDay &&
    !findDay &&
    findMaxPrice == null &&
    !findAvoidMidday &&
    !kidsNameAsked
  ) {
    return null;
  }
  return {
    parentName,
    activityPick,
    connectCalendar,
    connectGmail,
    ...(parentRole ? { parentRole } : {}),
    ...(nameDeclined ? { nameDeclined } : {}),
    ...(kidsNamesDeclined ? { kidsNamesDeclined } : {}),
    ...(placeDeclined ? { placeDeclined } : {}),
    ...(coarseCodeAsked ? { coarseCodeAsked } : {}),
    ...(calendarLater ? { calendarLater } : {}),
    ...(gmailLater ? { gmailLater } : {}),
    ...(scheduleDone ? { scheduleDone } : {}),
    ...(scheduled.length > 0 ? { scheduled } : {}),
    ...(coparentGroup != null ? { coparentGroup } : {}),
    ...(coparentGroupMode != null ? { coparentGroupMode } : {}),
    ...(activities.length > 0 ? { activities } : {}),
    ...(activitiesNone ? { activitiesNone } : {}),
    ...(connectGoogle != null ? { connectGoogle } : {}),
    ...(googleLater ? { googleLater } : {}),
    ...(expecting ? { expecting } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(ageGiven ? { ageGiven } : {}),
    ...(findAsk ? { findAsk, findKeywords } : {}),
    ...(findWindow ? { findWindow } : {}),
    ...(findArea ? { findArea } : {}),
    ...(findExclude.length > 0 ? { findExclude } : {}),
    ...(findPreferCheap ? { findPreferCheap } : {}),
    ...(findShortCommitment ? { findShortCommitment } : {}),
    ...(findPreferTransit ? { findPreferTransit } : {}),
    ...(findTimeOfDay ? { findTimeOfDay } : {}),
    ...(findDay ? { findDay } : {}),
    ...(findMaxPrice != null ? { findMaxPrice } : {}),
    ...(findAvoidMidday ? { findAvoidMidday } : {}),
    ...(kidsNameAsked ? { kidsNameAsked } : {}),
  };
}

function decodeFindTimeOfDay(
  value: unknown,
): 'morning' | 'midday' | 'afternoon' | 'late_afternoon' | 'evening' | 'after_school' | null {
  return value === 'morning' ||
    value === 'midday' ||
    value === 'afternoon' ||
    value === 'late_afternoon' ||
    value === 'evening' ||
    value === 'after_school'
    ? value
    : null;
}

function decodeFindDay(
  value: unknown,
): 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday' | null {
  return value === 'monday' ||
    value === 'tuesday' ||
    value === 'wednesday' ||
    value === 'thursday' ||
    value === 'friday' ||
    value === 'saturday' ||
    value === 'sunday'
    ? value
    : null;
}

function decodeFindMaxPrice(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 0 || value > 10_000) return null;
  return value;
}

function decodeFindKeywords(value: unknown, ask: unknown): string[] {
  const raw = [...(typeof ask === 'string' ? [ask] : []), ...(Array.isArray(value) ? value : [])];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const word = item.replace(/\s+/g, ' ').trim();
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
  }
  return out;
}

/** VIL-721. Stored activities, shape-checked the way the capture was. */
function decodeActivities(value: unknown): KidActivity[] {
  if (!Array.isArray(value)) return [];
  const out: KidActivity[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.activity !== 'string' || row.activity.trim().length === 0) continue;
    out.push({
      child: typeof row.child === 'string' && row.child.trim() ? row.child : null,
      activity: row.activity,
      when: typeof row.when === 'string' && row.when.trim() ? row.when : null,
      ...(row.health === true ? { health: true as const } : {}),
    });
  }
  return out;
}

function decodeParentRole(value: unknown): FirstTouchGiven['parentRole'] {
  if (!value || typeof value !== 'object') return null;
  const row = value as { role?: unknown; basis?: unknown };
  if (row.role !== 'mother' && row.role !== 'father' && row.role !== 'unknown') return null;
  return { role: row.role, basis: row.basis === 'stated' ? 'stated' : 'guessed' };
}

function decodeScheduled(value: unknown): FirstTouchScheduled[] {
  if (!Array.isArray(value)) return [];
  const out: FirstTouchScheduled[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    if (typeof row.line !== 'number' || !Number.isInteger(row.line) || row.line < 1) continue;
    if (typeof row.title !== 'string' || typeof row.date !== 'string') continue;
    out.push({
      line: row.line,
      title: row.title,
      cadence: row.cadence === 'weekly' ? 'weekly' : 'once',
      date: row.date,
      time: typeof row.time === 'string' ? row.time : null,
    });
  }
  return out;
}

function decodeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function decodeFirstTouchClarify(value: unknown): FirstTouchClarify | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as { place?: unknown; ages?: unknown };
  const place = decodeCount(row.place);
  const ages = decodeCount(row.ages);
  if (place === 0 && ages === 0) return null;
  return { place, ages };
}

function decodeColdStart(value: unknown): ColdStartProgress | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as {
    step?: unknown;
    group?: unknown;
    findBody?: unknown;
    activity?: unknown;
    day?: unknown;
    nameLineSent?: unknown;
    signupDateKnown?: unknown;
    signupAsked?: unknown;
    calendarAsked?: unknown;
    emailAsked?: unknown;
    schoolMentioned?: unknown;
    calendarOffered?: unknown;
    emailOffered?: unknown;
    googleOffered?: unknown;
    lastAsk?: unknown;
    holdOffers?: unknown;
    findDelivered?: unknown;
    askOwed?: unknown;
    findPages?: unknown;
    findSearched?: unknown;
    offeredFinds?: unknown;
  };
  if (
    row.step !== 'pick' &&
    row.step !== 'logistics' &&
    row.step !== 'names' &&
    row.step !== 'follow'
  ) {
    return null;
  }
  if (typeof row.findBody !== 'string') return null;
  return {
    step: row.step,
    group: row.group === true,
    findBody: row.findBody,
    activity: typeof row.activity === 'string' ? row.activity : null,
    day: typeof row.day === 'string' ? row.day : null,
    nameLineSent: row.nameLineSent === true,
    signupDateKnown: row.signupDateKnown === true,
    signupAsked: row.signupAsked === true,
    calendarAsked: row.calendarAsked === true,
    emailAsked: row.emailAsked === true,
    schoolMentioned: row.schoolMentioned === true,
    ...(row.calendarOffered === true ? { calendarOffered: true } : {}),
    ...(row.emailOffered === true ? { emailOffered: true } : {}),
    ...(row.googleOffered === true ? { googleOffered: true } : {}),
    ...(row.lastAsk === 'gmail' || row.lastAsk === 'calendar' || row.lastAsk === 'google'
      ? { lastAsk: row.lastAsk }
      : {}),
    ...(row.holdOffers === true ? { holdOffers: true } : {}),
    ...(row.findDelivered === false ? { findDelivered: false } : {}),
    ...(row.askOwed === true ? { askOwed: true } : {}),
    ...(row.findSearched === true ? { findSearched: true } : {}),
    ...(() => {
      const findPages = decodeFindPages(row.findPages);
      return findPages.length > 0 ? { findPages } : {};
    })(),
    ...(() => {
      const offeredFinds = decodeOfferedFinds(row.offeredFinds);
      return offeredFinds.length > 0 ? { offeredFinds } : {};
    })(),
  };
}

function decodeOfferedFinds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (!key) continue;
    const fold = key.toLowerCase();
    if (seen.has(fold)) continue;
    seen.add(fold);
    out.push(key);
  }
  return out;
}

function decodeFindPages(value: unknown): { ref: string; url: string; title: string }[] {
  if (!Array.isArray(value)) return [];
  const out: { ref: string; url: string; title: string }[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as { ref?: unknown; url?: unknown; title?: unknown };
    if (typeof row.ref !== 'string' || typeof row.url !== 'string') continue;
    const ref = row.ref.trim();
    const url = absoluteHttpsUrl(row.url);
    if (!/^link-[0-9a-f]{6}$/i.test(ref) || url === null) continue;
    out.push({
      ref,
      url,
      title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : 'class',
    });
  }
  return out;
}

function decodeFirstTouchPlace(value: unknown): FirstTouchPersisted['place'] {
  if (!value || typeof value !== 'object') return null;
  const row = value as {
    kind?: unknown;
    areaCoarse?: unknown;
    postalCode?: unknown;
    municipality?: unknown;
    city?: unknown;
    country?: unknown;
    countryCode?: unknown;
    province?: unknown;
    timezone?: unknown;
    currency?: unknown;
  };
  if (row.kind !== 'postal' && row.kind !== 'city') return null;
  if (typeof row.areaCoarse !== 'string' || row.areaCoarse.length === 0) return null;
  const country = row.country === 'Canada' || row.country === 'United States' ? row.country : null;
  const countryCode = row.countryCode === 'CA' || row.countryCode === 'US' ? row.countryCode : null;
  const currency = row.currency === 'CAD' || row.currency === 'USD' ? row.currency : null;
  return {
    kind: row.kind,
    areaCoarse: row.areaCoarse,
    postalCode: typeof row.postalCode === 'string' ? row.postalCode : null,
    municipality: typeof row.municipality === 'string' ? row.municipality : null,
    city: typeof row.city === 'string' ? row.city : null,
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(typeof row.province === 'string' ? { province: row.province } : {}),
    ...(typeof row.timezone === 'string' ? { timezone: row.timezone } : {}),
    ...(currency ? { currency } : {}),
  };
}

function decodeLocationRequest(value: unknown): FirstTouchPersisted['locationRequest'] {
  if (!value || typeof value !== 'object') return null;
  const row = value as { at?: unknown; outcome?: unknown; code?: unknown };
  if (typeof row.at !== 'string' || row.at.length === 0) return null;
  if (
    typeof row.outcome !== 'string' ||
    !(LOCATION_REQUEST_OUTCOMES as readonly string[]).includes(row.outcome)
  ) {
    return null;
  }
  return {
    at: row.at,
    outcome: row.outcome as NonNullable<FirstTouchPersisted['locationRequest']>['outcome'],
    ...(typeof row.code === 'string' ? { code: row.code } : {}),
  };
}

/** The open session for this number, or null when this is a first contact. */
export async function loadOpenSession(
  database: Database,
  phoneE164: string,
): Promise<IntakeSession | null> {
  const phoneHash = phoneBlindIndex(phoneE164);
  const [row] = await database
    .select()
    .from(schema.smsIntakeSessions)
    .where(
      and(
        eq(schema.smsIntakeSessions.phoneHash, phoneHash),
        isNull(schema.smsIntakeSessions.closedAt),
      ),
    )
    .limit(1);
  if (!row) return null;

  const data = decodeData(row.dataEncrypted);
  return {
    id: row.id,
    phoneHash: row.phoneHash,
    phoneE164: decryptString(row.phoneEncrypted),
    state: row.state as IntakeState,
    sourceCode: row.sourceCode,
    collected: data.collected,
    transcript: data.transcript,
    followUpCount: row.followUpCount,
    clarifyCount: row.clarifyCount,
    familyId: row.familyId,
    userId: row.userId,
    lastProviderId: row.lastProviderId,
    findWon: data.findWon === true,
    ladderNext: data.ladderNext ?? null,
    ladderLanguage: data.ladderLanguage ?? null,
    linqContactCardClaim: data.linqContactCardClaim ?? null,
    firstTouch: data.firstTouch ?? null,
    firstReplyRecoveryFailures: data.firstReplyRecoveryFailures ?? 0,
    firstReplyAnsweredByHand: data.firstReplyAnsweredByHand === true,
    intakeAppendPrompt: data.intakeAppendPrompt ?? { messages: [], lastStateJson: null },
  };
}

/**
 * Pages intake already found for this family, including a session that closed
 * when onboarding finished. The coach reads these after intake; the open-session
 * loader does not, because a finished walk is closed.
 */
export async function loadFamilyFindPages(
  database: Database,
  familyId: string,
): Promise<{ ref: string; url: string; title: string }[]> {
  const rows = await database
    .select({
      dataEncrypted: schema.smsIntakeSessions.dataEncrypted,
    })
    .from(schema.smsIntakeSessions)
    .where(
      or(
        eq(schema.smsIntakeSessions.familyId, familyId),
        eq(schema.smsIntakeSessions.becameFamilyId, familyId),
      ),
    )
    .orderBy(desc(schema.smsIntakeSessions.updatedAt));
  const pages: { ref: string; url: string; title: string }[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    let findPages: { ref: string; url: string; title: string }[] = [];
    try {
      findPages = decodeData(row.dataEncrypted).firstTouch?.coldStart?.findPages ?? [];
    } catch (err) {
      if (!isUnreadableIntakeBlob(err)) throw err;
      console.warn(
        { familyId, fault: err instanceof Error ? err.name : 'unknown' },
        'intake: find pages unread',
      );
      continue;
    }
    for (const page of findPages) {
      if (seen.has(page.url)) continue;
      seen.add(page.url);
      pages.push(page);
    }
  }
  return pages;
}

/**
 * The open session that already belongs to this family, or null. The connect
 * receipt uses it to pick onboarding back up once a connector lands.
 */
export async function loadOpenSessionByFamily(
  database: Database,
  familyId: string,
): Promise<IntakeSession | null> {
  const rows = await database
    .select()
    .from(schema.smsIntakeSessions)
    .where(
      and(
        eq(schema.smsIntakeSessions.familyId, familyId),
        isNull(schema.smsIntakeSessions.closedAt),
      ),
    )
    .limit(1);
  const row = rows.find((candidate) => candidate.familyId === familyId && !candidate.closedAt);
  if (!row) return null;
  const data = decodeData(row.dataEncrypted);
  return {
    id: row.id,
    phoneHash: row.phoneHash,
    phoneE164: decryptString(row.phoneEncrypted),
    state: row.state as IntakeState,
    sourceCode: row.sourceCode,
    collected: data.collected,
    transcript: data.transcript,
    followUpCount: row.followUpCount,
    clarifyCount: row.clarifyCount,
    familyId: row.familyId,
    userId: row.userId,
    lastProviderId: row.lastProviderId,
    findWon: data.findWon === true,
    ladderNext: data.ladderNext ?? null,
    ladderLanguage: data.ladderLanguage ?? null,
    linqContactCardClaim: data.linqContactCardClaim ?? null,
    firstTouch: data.firstTouch ?? null,
    firstReplyRecoveryFailures: data.firstReplyRecoveryFailures ?? 0,
    firstReplyAnsweredByHand: data.firstReplyAnsweredByHand === true,
    intakeAppendPrompt: data.intakeAppendPrompt ?? { messages: [], lastStateJson: null },
  };
}

/**
 * Open the session for this number, or return the one that is already open.
 *
 * The INSERT is the claim. `sms_intake_sessions_phone_open_idx` is unique on the phone
 * hash where `closed_at IS NULL`, so exactly one caller creates the row. A second
 * caller in the same instant used to get no row back and throw, which is the pair of
 * failed inserts in the burst. The conflict updates nothing but `updated_at` — the
 * winner's collected facts stay — and the open row is what both callers receive.
 * Null is only a row that could not be read back afterwards.
 */
export async function claimIntakeSession(
  database: Database,
  input: { phoneE164: string; state: IntakeState; sourceCode: string | null },
): Promise<IntakeSession | null> {
  const phoneHash = phoneBlindIndex(input.phoneE164);
  const [row] = await database
    .insert(schema.smsIntakeSessions)
    .values({
      phoneHash,
      phoneEncrypted: encryptString(input.phoneE164),
      state: input.state,
      sourceCode: input.sourceCode,
      dataEncrypted: encodeData({ collected: EMPTY_COLLECTED, transcript: [] }),
    })
    .onConflictDoUpdate({
      target: schema.smsIntakeSessions.phoneHash,
      targetWhere: isNull(schema.smsIntakeSessions.closedAt),
      set: { updatedAt: sql`now()` },
    })
    .returning({ id: schema.smsIntakeSessions.id });
  if (!row) return null;
  return loadOpenSession(database, input.phoneE164);
}

/** Open a session for a number, creating it or returning the open one. A burst's
 * second job must not throw, and must not greet from an empty session of its own. */
export async function createSession(
  database: Database,
  input: { phoneE164: string; state: IntakeState; sourceCode: string | null },
): Promise<IntakeSession> {
  const session = await claimIntakeSession(database, input);
  if (!session) {
    throw new Error('createSession: sms_intake_sessions insert returned no row');
  }
  return session;
}

export interface SessionPatch {
  state?: IntakeState;
  collected?: IntakeCollected;
  transcript?: TranscriptEntry[];
  followUpCount?: number;
  clarifyCount?: number;
  familyId?: string;
  userId?: string;
  lastProviderId?: string;
  closedAt?: Date;
  /** Set when the first reply is composed. Omitted patches keep the value already
   * on the session, so a later save cannot forget a win. */
  findWon?: boolean;
  /** Undefined keeps the stored step. Null clears it (the co-parent beat closes). */
  ladderNext?: IntakeLadderStep | null;
  ladderLanguage?: ReplyLanguage | null;
  /** Undefined keeps the stored claim. Null clears a released attempt. */
  linqContactCardClaim?: LinqContactCardClaim | null;
  /** Undefined keeps the stored ladder. Null clears it. */
  firstTouch?: FirstTouchPersisted | null;
  /** Undefined keeps the stored append-prompt log. */
  intakeAppendPrompt?: IntakeAppendPromptLog | null;
}

/** Persist a state transition. `collected`/`transcript` are re-encrypted together. */
export async function saveSession(
  database: Database,
  session: IntakeSession,
  patch: SessionPatch,
  now: Date,
): Promise<void> {
  const collected = patch.collected ?? session.collected;
  const transcript = patch.transcript ?? session.transcript;
  const findWon = patch.findWon ?? session.findWon;
  const ladderNext = patch.ladderNext === undefined ? session.ladderNext : patch.ladderNext;
  const ladderLanguage =
    patch.ladderLanguage === undefined ? session.ladderLanguage : patch.ladderLanguage;
  const linqContactCardClaim =
    patch.linqContactCardClaim === undefined
      ? session.linqContactCardClaim
      : patch.linqContactCardClaim;
  const firstTouch = patch.firstTouch === undefined ? session.firstTouch : patch.firstTouch;
  let intakeAppendPrompt =
    patch.intakeAppendPrompt === undefined
      ? (session.intakeAppendPrompt ?? { messages: [], lastStateJson: null })
      : (patch.intakeAppendPrompt ?? { messages: [], lastStateJson: null });
  // A lit compose writes the log on the blob. A later save of a session object
  // loaded before that write must not put the empty log back.
  if (patch.intakeAppendPrompt === undefined && intakeAppendPromptEnabled()) {
    const stored = await readIntakeBlob(database, session.id);
    const fromBlob = stored?.intakeAppendPrompt;
    if (fromBlob && fromBlob.messages.length >= intakeAppendPrompt.messages.length) {
      intakeAppendPrompt = fromBlob;
      session.intakeAppendPrompt = fromBlob;
    }
  }
  await database
    .update(schema.smsIntakeSessions)
    .set({
      ...(patch.state ? { state: patch.state } : {}),
      dataEncrypted: encodeData({
        collected,
        transcript,
        findWon,
        ladderNext,
        ladderLanguage,
        linqContactCardClaim,
        firstTouch,
        firstReplyRecoveryFailures: session.firstReplyRecoveryFailures,
        firstReplyAnsweredByHand: session.firstReplyAnsweredByHand,
        intakeAppendPrompt,
      }),
      ...(patch.followUpCount === undefined ? {} : { followUpCount: patch.followUpCount }),
      ...(patch.clarifyCount === undefined ? {} : { clarifyCount: patch.clarifyCount }),
      ...(patch.familyId ? { familyId: patch.familyId, becameFamilyId: patch.familyId } : {}),
      ...(patch.userId ? { userId: patch.userId } : {}),
      ...(patch.lastProviderId ? { lastProviderId: patch.lastProviderId } : {}),
      ...(patch.closedAt ? { closedAt: patch.closedAt } : {}),
      updatedAt: now,
    })
    .where(eq(schema.smsIntakeSessions.id, session.id));
  if (patch.state && patch.state !== session.state) {
    const familyId = patch.familyId ?? session.familyId;
    noteOnboardingStep({ sessionId: session.id, step: patch.state, familyId });
    if (patch.state === 'complete') {
      noteOnboardingCompleted({ sessionId: session.id, familyId });
    }
  }
}

async function readIntakeBlob(database: Database, sessionId: string): Promise<IntakeData | null> {
  const [row] = await database
    .select({ dataEncrypted: schema.smsIntakeSessions.dataEncrypted })
    .from(schema.smsIntakeSessions)
    .where(eq(schema.smsIntakeSessions.id, sessionId))
    .limit(1);
  if (!row) return null;
  return decodeData(row.dataEncrypted);
}

/**
 * One failed recovery send. Does not touch `updated_at`: the sweep's quiet
 * interval is measured from the claim, and this count must not push the
 * allowed retry further out.
 */
export async function bumpFirstReplyRecoveryFailures(
  database: Database,
  sessionId: string,
): Promise<number> {
  const data = await readIntakeBlob(database, sessionId);
  if (!data) return 0;
  const failures = (data.firstReplyRecoveryFailures ?? 0) + 1;
  await database
    .update(schema.smsIntakeSessions)
    .set({ dataEncrypted: encodeData({ ...data, firstReplyRecoveryFailures: failures }) })
    .where(eq(schema.smsIntakeSessions.id, sessionId));
  return failures;
}

/** The Linq chat already has an outbound after this text. The claim stays. */
export async function markFirstReplyAnsweredByHand(
  database: Database,
  sessionId: string,
): Promise<void> {
  const data = await readIntakeBlob(database, sessionId);
  if (!data || data.firstReplyAnsweredByHand) return;
  await database
    .update(schema.smsIntakeSessions)
    .set({ dataEncrypted: encodeData({ ...data, firstReplyAnsweredByHand: true }) })
    .where(eq(schema.smsIntakeSessions.id, sessionId));
}

/**
 * Record the append-prompt log on the encrypted session blob. Re-reads the blob
 * so a concurrent collected/transcript save is not overwritten. A missing row
 * is named: the next call cannot extend this one.
 */
export async function saveIntakeAppendPrompt(
  database: Database,
  session: IntakeSession,
  log: IntakeAppendPromptLog,
): Promise<'saved' | 'unread'> {
  session.intakeAppendPrompt = log;
  const data = await readIntakeBlob(database, session.id);
  if (!data) {
    console.error({ sessionId: session.id }, 'intake append prompt: session unread');
    return 'unread';
  }
  await database
    .update(schema.smsIntakeSessions)
    .set({ dataEncrypted: encodeData({ ...data, intakeAppendPrompt: log }) })
    .where(eq(schema.smsIntakeSessions.id, session.id));
  return 'saved';
}

export function appendTranscript(
  session: IntakeSession,
  entry: TranscriptEntry,
): TranscriptEntry[] {
  return [...session.transcript, entry];
}

/** True when Hale has already spoken on this session — transcript outbound, not
 * channel_messages. Pre-family sends have no ledger row they could occupy. */
export function transcriptHasOutbound(transcript: readonly TranscriptEntry[]): boolean {
  return transcript.some((entry) => entry.direction === 'out');
}

/** True when a non-empty outbound follows this inbound on the session transcript. */
export function transcriptAnsweredInbound(
  transcript: readonly TranscriptEntry[],
  providerId: string,
): boolean {
  const index = transcript.findIndex(
    (entry) => entry.direction === 'in' && entry.providerId === providerId,
  );
  if (index < 0) return false;
  return transcript
    .slice(index + 1)
    .some((entry) => entry.direction === 'out' && entry.body.trim().length > 0);
}

/**
 * The place item is settled: a place is stored, or the parent declined to give one.
 * Every onboarding checklist reads `postal` from here, so a declined place is never
 * asked again and never holds provisioning back.
 */
export function placeSettled(
  touch:
    | {
        place?: FirstTouchPersisted['place'];
        given?: Pick<FirstTouchGiven, 'placeDeclined'> | null;
      }
    | null
    | undefined,
): boolean {
  return touch?.place != null || touch?.given?.placeDeclined === true;
}

/**
 * The first-reply sweep owes the parent's last text a reply. Opt-in: the opening text
 * that heard nothing at all (no outbound anywhere, so no turn may have lived to mark
 * it), or a later text whose turn marked it `unsent`. A text with no marker is never
 * owed, so a crisis text written before `crisis` was recorded is not followed up. A
 * text that took the crisis path is never owed an onboarding reply, marker or not.
 */
export function transcriptOwesReply(transcript: readonly TranscriptEntry[]): boolean {
  const last = transcript.at(-1);
  if (last?.direction !== 'in' || last.crisis === true) return false;
  return last.unsent === true || !transcriptHasOutbound(transcript);
}

/** What a recovery sweep reads from the blob: it must not decrypt the phone until it
 * has decided to send. */
export function decodeIntakeForRecovery(dataEncrypted: string): {
  transcript: TranscriptEntry[];
  firstTouch: FirstTouchPersisted | null;
  ladderLanguage: ReplyLanguage | null;
} {
  const data = decodeData(dataEncrypted);
  return {
    transcript: data.transcript,
    firstTouch: data.firstTouch ?? null,
    ladderLanguage: data.ladderLanguage ?? null,
  };
}

/**
 * The family's newest answer to the co-parent group ask, including a closed session:
 * true for a yes, false for a no, null when it was never answered, or when the answer was
 * the join link and so asked for no group.
 */
export async function latestCoparentGroupWish(
  database: Database,
  familyId: string,
): Promise<boolean | null> {
  const rows = await database
    .select({ dataEncrypted: schema.smsIntakeSessions.dataEncrypted })
    .from(schema.smsIntakeSessions)
    .where(eq(schema.smsIntakeSessions.familyId, familyId))
    .orderBy(desc(schema.smsIntakeSessions.updatedAt));
  for (const row of rows) {
    try {
      const given = decodeData(row.dataEncrypted).firstTouch?.given;
      const wish = given?.coparentGroup;
      if (wish === true && given?.coparentGroupMode === 'link') return null;
      if (wish === true || wish === false) return wish;
    } catch {
      // A session blob that will not decrypt is not this answer.
    }
  }
  return null;
}

/** This parent's newest yes or no on the co-parent step in this family, whatever way it named. */
export async function latestCoparentAnswer(
  database: Database,
  args: { familyId: string; parentUserId: string },
): Promise<boolean | null> {
  const rows = await database
    .select({ dataEncrypted: schema.smsIntakeSessions.dataEncrypted })
    .from(schema.smsIntakeSessions)
    .where(
      and(
        eq(schema.smsIntakeSessions.familyId, args.familyId),
        eq(schema.smsIntakeSessions.userId, args.parentUserId),
      ),
    )
    .orderBy(desc(schema.smsIntakeSessions.updatedAt));
  for (const row of rows) {
    try {
      const answer = decodeData(row.dataEncrypted).firstTouch?.given?.coparentGroup;
      if (answer === true || answer === false) return answer;
    } catch {
      // A session blob that will not decrypt is not this answer.
    }
  }
  return null;
}

/** The newest stored co-parent group choice for this parent, including a closed session. */
export async function latestCoparentGroupMode(
  database: Database,
  userId: string,
): Promise<'existing' | 'new' | null> {
  const rows = await database
    .select({
      userId: schema.smsIntakeSessions.userId,
      dataEncrypted: schema.smsIntakeSessions.dataEncrypted,
      updatedAt: schema.smsIntakeSessions.updatedAt,
    })
    .from(schema.smsIntakeSessions);
  const mine = rows
    .filter((row) => row.userId === userId && row.dataEncrypted)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  for (const row of mine) {
    try {
      const mode = decodeData(row.dataEncrypted).firstTouch?.given?.coparentGroupMode;
      if (mode === 'existing' || mode === 'new') return mode;
    } catch {
      // A session blob that will not decrypt is not this choice.
    }
  }
  return null;
}
