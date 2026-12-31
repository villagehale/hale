import type { AgentClient, LaneConfig } from '@hale/agent';
import {
  BEDROCK_FAILOVER_TIMEOUT_MS,
  HAIKU_MODEL,
  SPARSE_CACHE_TTL,
  pickLane,
  resolveBedrockFailoverModel,
  resolveTaskFallback,
} from '@hale/agent';
import { z } from 'zod';
import {
  FIND_DAY,
  FIND_TIME_OF_DAY,
  type FindDay,
  type FindTimeOfDay,
  acceptFindDay,
  acceptFindMaxPrice,
  acceptFindTimeOfDay,
} from '~/lib/channel/activity/catalog-keyword';
import {
  packSentencesWhole,
  prefixSentencesToBubbles,
  sentencePieces as modelSentences,
  splitBlankLineBubbles,
  splitSentencesToBubbles,
} from '~/lib/channel/blank-line-bubbles';
import { type AhaSnapshot, ahaClockLabel, ahaWhenLabel } from '~/lib/channel/connect/aha-read';
import { GOOGLE_UNVERIFIED_APP_FACT } from '~/lib/channel/connect/text-connect';
import { type ParentRoleGuess, likelyCoParentRole } from '~/lib/channel/identity/parent-role';
import {
  QUESTION_MARKS,
  type ReplyLanguage,
  acceptReplyLanguage,
  certainLanguageHint,
  copyLanguage,
  localeFor,
} from '~/lib/channel/language';
import { linqGroupOnboardingV2Enabled } from '~/lib/channel/linq/config';
import { PROACTIVE_QUIET_HOURS } from '~/lib/channel/outbound-gate';
import { neverBackableFromRead, readOutboundClaimKinds } from '~/lib/channel/reconcile/claim-kind';
import { DENIES_OPENING_DATE_DESCRIPTION } from '~/lib/channel/spoken-line';
import {
  loadCronSkill,
  loadOnboardingFriendShortSkill,
  loadOnboardingFriendSkill,
} from '~/lib/cron/skill';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { asHandsetReads, hasLinkShape, linksOutside, noteLinkGate } from '~/lib/format/link-shape';
import { isWithinQuietHours } from '~/lib/loop/prefs';
import { findInventedFacts } from '~/lib/loop/voice/facts-lint';
import { postOpsSlack } from '~/lib/monitoring/ops-slack';
import { budgetedAnthropic } from '~/lib/pipeline/client';
import { StructuredOutputError, forceToolJson, llmTransport } from '~/lib/pipeline/structured';
import { addDaysToKey, dayKeyIn } from '~/lib/plan/spine';
import type { RateLimiter } from '~/lib/rate-limit/limiter';
import { ageFitCorrectionEnabled } from './age-fit-correction';
import { coparentStepOffersLink } from './coparent-step-flag';
import { coparentJoinFact } from './coparent-ways';
import { type ExpectingDraftReader, sharedExpectingDraftReader } from './expecting-draft-check';
import {
  firstTextFriendReadEnabled,
  intakeKatWalkEnabled,
  messageHasUsZip,
  zipTownFor,
} from './first-touch-place';
import { friendVoiceKeepAnsweringEnabled } from './friend-voice-keep-answering';
import { friendVoiceModelFieldsEnabled } from './friend-voice-model-fields';
import type { HouseholdGroupFact } from './household-group';
import { HALE_IDENTITY, NAMES_HALE_COMPANY } from './identity-challenge';
import {
  type IntakeAppendRequest,
  type IntakePromptMessage,
  intakeAppendMessages,
  intakeAppendPromptEnabled,
} from './intake-append-prompt';
import { LEADS_WITH_NO_ANSWER } from './no-answer-frame';
import {
  type KidActivity,
  ONBOARDING_ORDER,
  type OnboardingCapture,
  type OnboardingChecklist,
  type OnboardingItem,
  type ScheduleLimits,
  THREAD_V2_ORDER,
  acceptOnboardingCapture,
  checklistAfter,
  countRejectedScheduleAdds,
  dropTakeBackName,
  foldMessage,
  mergeCaptures,
  onboardingMissing,
  onboardingOrder,
} from './onboarding-turn';
import { applyModelAnswer, draftAnswerProblem, namesExpectingSkillInPlay } from './parent-answer';
import { firstTextCityAgesForInbound } from './plan-v2-turn';
import { intakeStatedPlaceEnabled } from './stated-place';
import { googleDeclineKeptEnabled, threadOnboardingV2Enabled } from './thread-onboarding-v2';
import { type UnsentPageTrace, intakePageTraffic, unsentPageText } from './unsent-page';
import { WALK_HAND_OFFS } from './walk-hand-off';

/**
 * VIL-413 / VIL-417. The onboarding reply, written from a per-step direction.
 *
 * The skill (packages/agent/skills/onboarding-friend.md) holds the directions.
 * This module holds the rules that must not be left to the model: one question,
 * no invented find facts, no compliance wording, no link without a URL, French
 * accents, nothing about a connected source that is not in the kid-only
 * snapshot. A failed, judged-bad, or timed-out compose is retried once on a
 * smaller prompt that still names the step
 * (packages/agent/skills/onboarding-friend-short.md). A first attempt that
 * the retry recovers is not a page: the recovery is logged. If the retry
 * also fails, nothing goes out: the miss is logged, #ops is paged, and the
 * next inbound or the morning nudge tries again. While
 * FRIEND_VOICE_KEEP_ANSWERING_ENABLED is exactly true, two more short drafts
 * are asked first, and the first usable one goes out. That includes the map: the
 * model writes each group bubble from that group's lines, a group it cannot
 * write is not sent, and code never numbers or joins the lines itself.
 * Length is not a reason to refuse a reply; the skill's "short" is tone, not
 * a character cap.
 */

/**
 * The reply plus the capture fields, as one forced tool call. The map turn
 * returns an opener, a bubble per group (up to three) and the kids; a cut-off at max_tokens
 * is a failed attempt, so the budget is well over what a good reply uses. The short
 * retry has the same budget: its prompt is smaller, its answer is not. A reply that
 * fills every optional field ran past 600 tokens live (VIL-617).
 */
const MAX_TOKENS = 1000;

export const ONBOARDING_REPLY_MAX_TOKENS = MAX_TOKENS;

/**
 * Dark stays at {@link MAX_TOKENS}, so a recorded eval's request is unchanged.
 * Lit, the reply fills seven more fields. A map turn that fills every field
 * ran past 1000 tokens (VIL-541); the extra room is billed only if it is used.
 */
export function onboardingReplyMaxTokens(): number {
  return friendVoiceModelFieldsEnabled() || intakeKatWalkEnabled() ? 2000 : MAX_TOKENS;
}
export const ONBOARDING_REPLY_TOOL = 'reply';
export const ONBOARDING_REPLY_TOOL_DESCRIPTION =
  'Return the onboarding reply and any facts the parent just gave.';

/** What a worried parent wants to hear and Hale cannot say: Google shares all of it. */
const ACCESS_UNTRUE = [
  "Hale only reads, sees, or looks at the kids' emails or events",
  'Hale never sees work or personal email',
  'it is connected before they tap the link',
] as const;

/** The true access lines for a connector ask, as facts the model words itself. */
const ACCESS_FACTS = {
  email: [
    'Google shares the whole inbox with Hale',
    'Hale keeps and uses only what is about the kids',
    'Hale never sends email',
    'they can disconnect any time',
  ],
  calendar: [
    'Google shares the whole calendar with Hale',
    'Hale keeps and uses only what is about the kids',
    'Hale never changes or deletes their events',
    'they can disconnect any time',
  ],
} as const;
/**
 * VIL-721. The true access lines for the one Google link, which asks Google for the
 * inbox and the calendar in one consent. The same facts as the two asks, together.
 */
const GOOGLE_ACCESS_FACTS = [
  'Google shares the whole inbox and the whole calendar with Hale',
  'Hale keeps and uses only what is about the kids',
  'Hale never sends email',
  'Hale never changes or deletes their events',
  'they can disconnect any time',
] as const;

/**
 * VIL-721. What the one link is, as facts the model words itself: it connects both,
 * and Google's unverified-app screen sits in front of it until Google verifies Hale
 * (VIL-556). Nothing here is a sentence to paste.
 */
const GOOGLE_LINK_FACTS = {
  connects: ['Gmail', 'Google Calendar'],
  oneLink: true,
  screen: GOOGLE_UNVERIFIED_APP_FACT,
} as const;

/**
 * The Google offer is written on the names turn: that reply asks the next open
 * item, and the next item is Google. The screen facts have to be on that turn,
 * or the way past the screen is invented.
 */
function googleScreenInFacts(step: string): boolean {
  return step === 'google' || (threadOnboardingV2Enabled() && step === 'names');
}

/**
 * The parent is answering a Google ask already in the thread. The turn that
 * sends that ask is still answering the name question, so it stays out.
 * The model reads whether they want Gmail or the calendar. Nothing here
 * matches the parent's words.
 */
const GOOGLE_ASK_ANSWER =
  'The Google ask is already in the thread. A yes, a no, a later, and a question about what connecting does stay as they are. Wanting Gmail or the calendar first is a yes to the combined Google link. That reply is one short bubble with no question mark. Set connectGoogle true, parentQuestion false, asks false, and connectorsOffered to gmail and calendar. The bubble confirms that the link above covers what they asked for. This overrides the note that leaves connectorsOffered empty. Do not offer Gmail alone or the calendar alone.';

/**
 * The model already captured that the baby has not arrived. Absent on every
 * other turn, so those prompt bytes stay put. Wins over the thread note that
 * asks which city when the place is still unknown.
 */
const EXPECTING_BEFORE_CITY =
  'The baby has not arrived. Ask the due date, or what a newborn needs, before the city. Do not ask how old the baby is. Do not invent an age or a birth date. This wins on this turn, including over the note that asks which city when placeLabel is empty.';

function answeringSentGoogleAsk(input: FriendVoiceInput): boolean {
  if (!threadOnboardingV2Enabled() || input.step !== 'google') return false;
  if (input.checklist?.google === true) return false;
  if (input.lastAsk === 'google') return true;
  const prior = [...input.recentTurns].reverse().find((turn) => turn.role === 'hale');
  if (prior?.asked !== true) return false;
  return !NAME_ASK.test(prior.body);
}

/** How far ahead the model may name a day on the schedule step. */
export const SCHEDULE_DAYS_AHEAD = 21;

/**
 * One model attempt. Matches the SMS reply lane budget so Gemini is not cut
 * off before a healthy 25–30s reply can finish. A hang past this retries
 * Gemini once on a fresh window of this size, then Bedrock.
 */
export const FRIEND_ATTEMPT_TIMEOUT_MS = 30_000;

/**
 * The pass after a timeout. Haiku, thinking off, a smaller answer. Same budget
 * as the full pass: the old 8s timer was cutting Gemini off with the attempt cap.
 */
export const FAST_ATTEMPT_TIMEOUT_MS = 30_000;

/**
 * One model attempt while the place skill is in play. A hang past this continues
 * the turn without the place, so the parent still gets an answer.
 */
export const PLACE_ATTEMPT_TIMEOUT_MS = 20_000;

/**
 * One model attempt on a new parent's opening turn. Both attempts together stay under
 * ten seconds, so a parent texting Hale for the first time is not left holding the
 * phone for two full attempts; a turn that still sends nothing is owed its reply by the
 * first-reply sweep a minute later (first-reply-recovery.ts), which has the full budget.
 */
export const OPENING_ATTEMPT_TIMEOUT_MS = 4_500;

/**
 * The opening turn's per-attempt budget. Dark stays at {@link OPENING_ATTEMPT_TIMEOUT_MS}
 * (both attempts under ten seconds, #812). The lit walk's addendum is larger than that
 * budget was set for, and a first text that already names two kids times out into a
 * silent turn. Lit uses the normal attempt budget instead.
 */
export function openingAttemptTimeoutMs(): number | undefined {
  return threadOnboardingV2Enabled() ? undefined : OPENING_ATTEMPT_TIMEOUT_MS;
}

export const FRIEND_STEPS = [
  'place',
  'place_card',
  'kids_names',
  'ages',
  'find_show',
  'find_empty',
  'names',
  'name_confirm',
  'name_reply',
  'email',
  'calendar',
  'schedule',
  'coparent',
  // VIL-721, reached only while THREAD_ONBOARDING_V2_ENABLED is on.
  'activities',
  'google',
  'signup',
  'age_correction',
  'legacy_hello',
  'nudge_place',
  'nudge_ages',
  'nudge_find',
  'link_retry',
  'help',
  'stop_asking',
  'connected',
  'ack',
] as const;

export type FriendStep = (typeof FRIEND_STEPS)[number];

export type FriendListKind = 'none' | 'week' | 'year';

export type FriendFallback =
  | 'voice_unavailable'
  | 'skill_unavailable'
  | 'model_failed'
  | 'unusable';

export interface FriendTurn {
  role: 'parent' | 'hale';
  body: string;
  /**
   * The model set `asks` on the outbound that produced this turn. Absent on
   * older rows: a question mark in `body` is not a substitute.
   */
  asked?: boolean;
  /**
   * The model set `asksActivities` on the outbound that produced this turn.
   * Absent on older rows. The reply's words are not a substitute.
   */
  asksActivities?: boolean;
  /**
   * The model set `asksKidsName` on the outbound that produced this turn.
   * Absent on older rows. The reply's words are not a substitute.
   */
  asksKidsName?: boolean;
}

/** One group on the activity map, as code found it. */
export interface FriendFindGroup {
  category: string;
  lines: readonly string[];
  /** Official https pages, parallel to lines. Code places each one as its own bubble. */
  pages?: readonly string[];
}

/** One kid as stored: name and age, either may still be unknown. */
export interface FriendChild {
  name: string | null;
  ageMonths: number | null;
}

/** An activity already written to the calendar during this onboarding. */
export interface FriendScheduled {
  /** The map line it came from, 1-based, when known. */
  line?: number;
  title: string;
  when: string;
  cadence: 'once' | 'weekly';
}

export interface FriendVoiceInput {
  step: FriendStep;
  language: ReplyLanguage | null;
  /** 1:1 is tu. A group thread is vous. */
  address: 'tu' | 'vous';
  introduce: boolean;
  /** The turn reader read this inbound as "who is this / is this real" (#868). */
  identityAsked?: boolean;
  parentWords: string;
  recentTurns: readonly FriendTurn[];
  placeLabel: string | null;
  /**
   * VIL-948. The town a US ZIP on this message is, from the postal table. Absent
   * unless the friend-read flag is on and the table names one town, so a dark
   * turn keeps its bytes.
   */
  zipTown?: { city: string; region: string | null };
  /**
   * The named city is more than one place. Set only when the resolver said so,
   * so a turn without it keeps its prompt bytes. The model asks which one.
   */
  placeAmbiguous?: boolean;
  /**
   * The place is outside the City of Toronto catalog. The city name, so the
   * reply can say what Hale can look up. Absent on every other turn.
   */
  catalogOutside?: string | null;
  agesLabel: string | null;
  ageMonths: readonly number[];
  /** Each kid by name and age, so a line's age fit can be matched to the right kid. */
  children?: readonly FriendChild[];
  /**
   * The model already read that the baby has not arrived. Set only from that
   * capture, so a turn without it keeps its prompt bytes. The compose fact
   * asks the due date, or what a newborn needs, before the city.
   */
  expecting?: boolean;
  findLines: readonly string[];
  /**
   * This turn already searched. Absent unless a find ran or failed, so other
   * turns keep their prompt bytes. `empty` is a catalog read that fit nobody.
   */
  search?: { ran: boolean; empty: boolean; unavailable?: boolean };
  /** The search is still owed. The reply gives a concrete next step and does not claim a result. */
  findPending?: boolean;
  /** Neighbourhood or part of the city they named. Absent when they named none. */
  findArea?: string | null;
  /** year = the kids' year header. week = numbered lines only. */
  listKind: FriendListKind;
  /** The map's groups, on find_show. Lines here are the same as findLines, grouped. */
  findGroups?: readonly FriendFindGroup[];
  activity: string | null;
  day: string | null;
  parentName: string | null;
  /**
   * The model already read this message as taking the name back. The reply
   * must not address them by it. Absent means the message may be their name.
   */
  nameTakenBack?: boolean;
  /** The soft read of this parent's role, when one is stored. */
  parentRole?: ParentRoleGuess | null;
  /**
   * Which connector just landed. Set only on the connected step. `google` is VIL-721's
   * one link: Gmail and the calendar at once.
   */
  connector?: 'gcal' | 'gmail' | 'google' | null;
  /** Whether they agreed to be watched. Set only on the ack step. */
  granted?: boolean | null;
  /**
   * Real kid-related items from the connector that just landed. Set only on
   * the connected step. The model chooses at most one. Code does not rank them.
   */
  synced?: AhaSnapshot | null;
  /** The reference instant for today, used on the schedule step. Needs {@link timeZone}. */
  now?: Date;
  /**
   * The family's own IANA zone, from their place. Today, the dates the model may
   * name, and every synced time are read in it. Required with `now` or synced items:
   * without it they would be said on someone else's clock.
   */
  timeZone?: string;
  /** What is already on the calendar from this onboarding. */
  scheduled?: readonly FriendScheduled[];
  /** Hale's iMessage line and the group trigger phrase, when the co-parent ask is on iMessage. */
  coparentJoin?: { line: string; phrase: string } | null;
  /**
   * Whether the join link is open to this parent, while the co-parent step offers only it
   * (coparent-ways.ts). Absent or null: the step is not held to it.
   */
  coparentLink?: boolean | null;
  /**
   * Where code puts the Family page: under this reply, or under it when they pick the link.
   * Absent: this turn places no page, so it takes no pick.
   */
  coparentPage?: 'follows' | 'on_pick';
  /** Their answer on the co-parent step, for the closing receipt. */
  coparentGroup?: boolean | null;
  /**
   * VIL-566 — the household group: claimed, pending (a yes and no group yet), or
   * unclaimed (the ask is open and no group exists). Absent when not in play.
   */
  householdGroup?: HouseholdGroupFact | null;
  /**
   * What is already stored, in onboarding order. Absent on older callers.
   * The model uses it as guidance. Code computes it from stored facts.
   */
  checklist?: OnboardingChecklist;
  /**
   * Checklist items code could not read for this family. They are true in
   * `checklist`, so nothing asks for them, and the model sees them as unknown.
   */
  unread?: readonly OnboardingItem[];
  /** On the retry only: the draft that was not sent and why, so the second try fixes that. */
  retry?: { draft: string; problem: string } | null;
  /**
   * CAD or USD for the place already stored. Absent when the place is unknown
   * or INTAKE_STATED_PLACE_ENABLED is off, so a turn without it keeps its bytes.
   */
  currency?: 'CAD' | 'USD';
  /**
   * A photo on this turn. Absent when there wasn't one, or the intake photo
   * flag is off, so those turns keep their prompt bytes.
   */
  photo?:
    | {
        read: 'facts';
        facts: {
          kind: string;
          title: string | null;
          venue: string | null;
          whenText: string | null;
          notes: string | null;
          childName: string | null;
        };
      }
    | { read: 'unread' };
  /**
   * VIL-641. Code's record that an earlier reply asked for the coarse code after a
   * first no, so a no now is the second one. Absent when it did not.
   */
  coarseCodeAsked?: boolean;
  /**
   * The place is declined for good. Code refuses a reply that asks for one. Not
   * handed to the model: `checklist` already counts the place as answered.
   */
  placeDeclined?: boolean;
  /**
   * A place attempt already timed out. The recovery compose answers without the
   * place skill. Absent on every other turn, so the prompt keeps its bytes.
   */
  placeSkipped?: boolean;
  /**
   * How long ago the parent's last inbound was, when this reply is picking it up
   * after a real wait. Absent when that text just arrived. Facts only.
   */
  lastInbound?: LastInboundFact | null;
  /**
   * VIL-721. What the kids already do, as earlier turns kept it. Set only while
   * THREAD_ONBOARDING_V2_ENABLED is on, so a dark turn keeps its prompt bytes.
   */
  kidActivities?: readonly KidActivity[];
  /**
   * Stored health, allergy, and medical facts for this 1:1 turn. Absent when
   * there are none, so a turn with no health facts keeps its prompt bytes.
   * A group turn is never handed these.
   */
  healthFacts?: readonly { factKey: string; summary: string }[];
  /**
   * VIL-943. The opening code already read off the city's page and is sending
   * as its own messages. Absent when this turn has none, so the prompt bytes
   * of every other turn stay put.
   */
  registrationOpening?: string;
  /**
   * The handed opening was built from a printed date. Set by the code that
   * built the sentence. Absent when this turn has no opening.
   */
  openingStatesDate?: boolean;
  /**
   * Lit walk. Access items the parent already closed with a no, a later, or a
   * skip. Absent when none, and on a dark turn, so those prompt bytes stay put.
   */
  closed?: readonly OnboardingItem[];
  /**
   * Lit walk. The access item Hale last asked, when that ask is still open.
   * Absent on a dark turn and when no such ask is outstanding.
   */
  lastAsk?: OnboardingItem | null;
  /**
   * Lit walk. A no was just accepted, in the last reply or this one's turn: this reply
   * makes no new connect or setup offer. Absent on a dark turn.
   */
  holdOffers?: boolean;
  /**
   * The activities question has already gone out, from stored ask-state.
   * Absent means it has not, so a turn that was never asked keeps its bytes.
   */
  activitiesAsked?: boolean;
  /**
   * The child's name was already asked, from stored ask-state. Absent means it
   * has not, so a turn that was never asked keeps its bytes.
   */
  kidsNameAsked?: boolean;
  /** The activity they asked to find. Absent when none is stored. */
  findAsk?: string;
  findKeywords?: readonly string[];
  findWindow?: string;
  findExclude?: readonly string[];
  findPreferCheap?: boolean;
  findShortCommitment?: boolean;
  findPreferTransit?: boolean;
  findTimeOfDay?: FindTimeOfDay;
  findDay?: FindDay;
  findMaxPrice?: number;
  findAvoidMidday?: boolean;
  /** This turn, the model read that the offered class is too far. */
  findTooFar?: boolean;
  /**
   * Lit append-prompt only. Earlier Gemini contents of this onboarding, replayed
   * byte for byte. Absent on a dark turn, so those request bytes stay put.
   */
  priorIntakePrompt?: readonly IntakePromptMessage[];
  /** Full onboarding JSON of the previous lit call. Absent on the first call. */
  priorIntakeState?: string | null;
}

/**
 * Facts about the parent's last inbound, for a reply that is no longer instant.
 * `minutesAgo` is the wait. `overnight` means that text landed inside proactive
 * quiet hours. `yesterday` means its calendar day is already over. Both are read on
 * the family's own clock, and are null when no zone is known: none is guessed.
 */
export interface LastInboundFact {
  minutesAgo: number;
  overnight: boolean | null;
  yesterday: boolean | null;
}

export interface FriendVoiceResult {
  body: string;
  prose: string;
  /** The bubbles to send, in order. One for most steps; two or three on find_show. */
  bubbles: string[];
  /** `unsent` means both attempts failed: nothing goes to the parent. */
  source: 'composed' | 'retry' | 'unsent';
  fallback: FriendFallback | null;
  /** The step the reply was judged for, once this message's facts were counted. */
  step: FriendStep;
  /** Shape-checked fields from the model. Empty when nothing was stored. */
  capture: OnboardingCapture;
  /** The model's `asks` on the reply that went out. False when nothing was sent. */
  asks: boolean;
  /** The model's `placeAsk` on the reply that went out, when the place was in play. */
  placeAsk?: PlaceAsk | null;
  /** The model set `asksActivities` on the reply that went out. */
  asksActivities?: boolean;
  /** The model set `asksKidsName` on the reply that went out. */
  asksKidsName?: boolean;
  /** The model set `wantsLinks`: code sends each official page as its own bubble. */
  wantsLinks?: boolean;
  /** Their message asked to sign a child up, or sent an activity link. */
  signupAsk?: boolean;
  /** The page the model copied for a signup ask that named an activity already offered. */
  signupPage?: string | null;
  /** This turn's reply is the linked activity, not the walk draft. */
  activityOffer?: boolean;
  /** The pending offer this activity reply recorded, when intake stored one. */
  offerId?: string | null;
}

export interface FriendComposeOptions {
  /** `short` skips the skill and uses the smaller retry prompt. */
  prompt?: 'full' | 'short';
  /** After a timeout: Haiku, thinking off, a short answer. Still the model. */
  fast?: boolean;
  /**
   * Last write after Gemini kept returning only the repeated child-name
   * question. The parent-reply Bedrock failover model writes this one.
   */
  fallback?: boolean;
  /** Stops the hung call when the attempt budget runs out. */
  signal?: AbortSignal;
}

export interface FriendComposed {
  reply: string;
  capture?: unknown;
  ahaMention?: string | null;
  /** On find_show: one short lead per group, same order as facts.findGroups. */
  groupLeads?: readonly string[] | null;
  /** This reply asks the parent something. Omitted means the model did not say. */
  asks?: boolean;
  /** Their message is a question, not a yes to Gmail, the calendar, or the group. */
  parentQuestion?: boolean;
  /**
   * The answer to what they just asked, in the words of the first bubble.
   * Empty when they did not ask. Omitted when the turn's schema has no such field.
   */
  questionAnswer?: string | null;
  /** Every connector this reply asks, offers, or agrees to connect. */
  connectorsOffered?: readonly OfferedConnector[];
  /** How a co-parent yes points at the number and phrase code places under the reply. */
  joinPointer?: JoinPointer | null;
  /** This reply tells the parent something was saved, added or set this turn. */
  claimsSaved?: boolean;
  /** What this reply asks for about where they live. Null or omitted: the model did not say. */
  placeAsk?: PlaceAsk | null;
  /**
   * How many questions `reply` asks, in any language. Set only on the model-fields
   * path. Omitted means the model did not say.
   */
  asksCount?: number;
  /** `reply` asks what to call the parent. Omitted means the model did not say. */
  asksName?: boolean;
  /** `reply` speaks as the parent or calls itself by their name. Omitted: not said. */
  speaksAsParent?: boolean;
  /** `reply` writes the join number or the phrase code places under it. Omitted: not said. */
  joinInProse?: boolean;
  /** Their message agrees to the open item. Omitted means the model did not say. */
  messageIsYes?: boolean;
  /** Their message is only the name they want. Null: it is not. Omitted: not said. */
  messageOnlyName?: string | null;
  /** A question in `reply` sits above a numbered list. Omitted: not said. */
  questionBeforeList?: boolean;
  /** VIL-948. True only when the reply says a name they gave is not a name. */
  arguedName?: boolean;
  /** VIL-948. True only when the reply acknowledges an answer and asks it again. */
  reasked?: boolean;
  /** True only when this reply asks what activities, lessons, or sports the kids do. */
  asksActivities?: boolean;
  /** True only when this reply asks the child's name. */
  asksKidsName?: boolean;
  /** True only when their message asks to be sent the links, the pages, or the listings. */
  wantsLinks?: boolean;
  /** Their message has an activity link or asks to sign a child up. */
  signupAsk?: boolean;
  /** A page copied from the activities already in front of them. Empty when there is none. */
  signupPage?: string | null;
  /** The reply says Hale cannot open a link or cannot sign a child up. */
  deniesCapability?: boolean;
  /** VIL-948. The baby has not arrived. */
  expecting?: boolean;
  /** VIL-948. The reply asks how old a child or the baby is. */
  stillAsksAge?: boolean;
  /** The child's name this message gave. Empty when it is not a name. */
  childName?: string | null;
  /** YYYY-MM-DD when they named the due day. Not a birth date. */
  dueDate?: string | null;
  /** This message answered ages, including a baby that has not arrived. */
  ageGiven?: boolean;
  /**
   * The sentence in `reply` that says the name is not a name, copied by the model.
   * Empty when the reply keeps the name.
   */
  nameArgument?: string | null;
  /**
   * The model says `parentName` holds the child's name because it was filed
   * in the wrong place. A shared name is not this.
   */
  parentNameMisfiled?: boolean;
  /** VIL-948. The reply reacts to the place they just gave. False files the code and moves on. */
  placeReacted?: boolean;
  /** Lit walk. Their message asked for something and this reply does not answer it. */
  droppedAsk?: boolean;
  /** Lit walk. This reply describes what is shared, kept, sent, or never done. */
  privacyScript?: boolean;
  /** Lit walk. A bubble runs past two short lines on a phone. */
  tooLong?: boolean;
  /** Lit walk. This reply asks for something they already closed. */
  closedAgain?: boolean;
  /** Lit walk. A line labels or announces a step of the walk instead of just asking it. */
  labelsStep?: boolean;
  /**
   * The reply claims the page gives no opening date. Set only when a printed
   * date was handed. Omitted means the model did not say.
   */
  deniesOpeningDate?: boolean;
  /** True only when this reply says nothing is available for what they asked. */
  saysNothing?: boolean;
  /**
   * True only when they asked what Hale itself costs. A class or camp price is
   * not that. Omitted means the model did not say.
   */
  asksHalePrice?: boolean;
}

export type OfferedConnector = 'gmail' | 'calendar';

/** `full` is the postal code or ZIP; `coarse` is the smaller ask after a first no. */
export type PlaceAsk = 'full' | 'coarse' | 'none';

const PLACE_ASKS = ['full', 'coarse', 'none'] as const;

/**
 * The place is in play: its step, or a turn after the coarse code was asked or the
 * place was declined. Only then does the turn carry the place skill and `placeAsk`,
 * so every other turn keeps its bytes.
 */
function placeInPlay(
  input: Pick<FriendVoiceInput, 'step' | 'coarseCodeAsked' | 'placeDeclined' | 'placeSkipped'>,
): boolean {
  if (input.placeSkipped === true) return false;
  return (
    input.step === 'place' ||
    input.step === 'place_card' ||
    input.coarseCodeAsked === true ||
    input.placeDeclined === true
  );
}

/** The budget for one compose. An explicit timeout wins, including the opening turn. */
export function friendAttemptBudget(
  input: Pick<FriendVoiceInput, 'step' | 'coarseCodeAsked' | 'placeDeclined' | 'placeSkipped'>,
  options: Pick<SpeakOptions, 'attemptTimeoutMs'> = {},
): number {
  if (options.attemptTimeoutMs != null) return options.attemptTimeoutMs;
  return placeInPlay(input) ? PLACE_ATTEMPT_TIMEOUT_MS : FRIEND_ATTEMPT_TIMEOUT_MS;
}

/**
 * How long speakFriend waits on one compose. The opening stays at its short
 * budget. A longer lane keeps the first Gemini window, one timeout retry of
 * that same size, and Bedrock's own failover window.
 */
export function friendComposeOuterMs(timeoutMs: number): number {
  if (timeoutMs <= OPENING_ATTEMPT_TIMEOUT_MS) return timeoutMs;
  return timeoutMs + timeoutMs + BEDROCK_FAILOVER_TIMEOUT_MS;
}

/** What the model says a co-parent yes does with the number code places under the reply. */
export type JoinPointer = 'below' | 'wrong_owner' | 'placeholder' | 'hale_starts' | 'missing';

const JOIN_POINTERS = new Set<JoinPointer>([
  'below',
  'wrong_owner',
  'placeholder',
  'hale_starts',
  'missing',
]);

/** The connector a card on this step is not for. The link under the reply connects only its own. */
const OTHER_CONNECTOR: Partial<Record<FriendStep, OfferedConnector>> = {
  email: 'calendar',
  calendar: 'gmail',
};

/** The four decisions the model makes instead of a text match. Omitted is "did not say". */
function replyMarks(composed: FriendComposed): {
  asks: boolean;
  parentQuestion: boolean;
  offered: readonly OfferedConnector[];
  joinPointer: JoinPointer | null;
  claimsSaved: boolean;
  placeAsk: PlaceAsk | null;
} {
  const pointer = composed.joinPointer;
  return {
    placeAsk: composed.placeAsk ?? null,
    asks: composed.asks === true,
    parentQuestion: composed.parentQuestion === true,
    offered: composed.connectorsOffered ?? [],
    joinPointer: pointer != null && JOIN_POINTERS.has(pointer) ? pointer : null,
    claimsSaved: composed.claimsSaved === true,
  };
}

export interface FriendVoiceComposer {
  compose(input: FriendVoiceInput, options?: FriendComposeOptions): Promise<FriendComposed>;
  /** Lit append-prompt: the request the last compose sent. Absent on a test fake. */
  lastAppendRequest?: () => IntakeAppendRequest | null;
}

export interface SpeakOptions {
  /** Minted connector URL. Appended by code, never written by the model. */
  link?: string | null;
  /**
   * The connector card will append the URL after this prose is judged. A
   * function answers per judged step: the card rides only the ask for its own
   * connector, so a reply judged as another step carries no link.
   */
  linkFollows?: boolean | ((step: FriendStep) => boolean);
  /** The card for this step is already on the thread, so "the link above" is true. */
  linkAbove?: boolean;
  /**
   * The reply will not be sent whatever it says (the turn hands over to the
   * map). The first draft's capture is taken as is: no judging, no retry, no page.
   */
  replyDiscardedWhen?: (capture: OnboardingCapture) => boolean | Promise<boolean>;
  /**
   * The first speak of a find will be replaced. Keep the capture, skip
   * prose-only checks, and still retry a missing model field. The caller
   * must not send this draft.
   */
  proseHeldWhen?: (capture: OnboardingCapture) => boolean | Promise<boolean>;
  /**
   * Real data appended under the prose after judging, as its own lines: the
   * co-parent join line and phrase. Never written by the model.
   */
  trailer?: string | null;
  /** `short` is the one smaller retry, used when a list has to be rewritten. */
  prompt?: 'full' | 'short';
  /** Test hook. Production pages Slack #ops. */
  page?: (text: string) => Promise<unknown>;
  /**
   * Family hash and short session id for the unsent page. The phone is used only
   * to tell test traffic from a real family, and is never written into the page.
   */
  pageTrace?: UnsentPageTrace;
  /** Per attempt. Absent is {@link FRIEND_ATTEMPT_TIMEOUT_MS}, or
   * {@link PLACE_ATTEMPT_TIMEOUT_MS} while the place is in play. An explicit value
   * wins, including the opening turn's {@link OPENING_ATTEMPT_TIMEOUT_MS}. */
  attemptTimeoutMs?: number;
  /**
   * The exact title or subject the model chose to mention. Null means the
   * reply adds no specific from the synced data. Code checks the choice; it
   * does not pick one.
   */
  ahaMention?: string | null;
  /**
   * The parent just said yes to the connector this reply is for. The card is
   * already on the thread or rides this reply, so the reply may ask nothing.
   */
  yesToLink?: boolean;
  /** This reply records schedule adds: a plain confirmation needs no question. */
  scheduleRecorded?: boolean;
  /**
   * Reads a draft whose own field says the baby has not arrived. Absent uses the
   * production reader. Tests and the eval pass their own.
   */
  readExpectingDraft?: (draft: string) => Promise<{ asksDueOrNewbornBeforeCity: boolean } | null>;
}

/** The judge sees the link decision already made for the step it judges. */
type JudgeOptions = Omit<SpeakOptions, 'linkFollows'> & {
  /** Lit walk. Their message asked for something other than the open connector. */
  parentAsked?: boolean;
  /**
   * The model's own answer to that question, in the words of the first bubble.
   * Omitted when the turn did not ask for the field.
   */
  questionAnswer?: string | null;
  /** Lit walk. This draft closes the open connector, so the reply asks nothing. */
  closedThis?: boolean;
  /**
   * Lit walk, the last draft of the turn. Question count and topic are not held to
   * the step: a reply that says something goes out before one that says nothing.
   */
  lastDitch?: boolean;
  /**
   * The repeated child-name question was removed from this draft. The rest of
   * the model's reply still goes, including when no question remains.
   */
  nameAskRemoved?: boolean;
  /**
   * The sender already split a long bubble at its own sentence ends. Length and
   * the bubble count that split produced are not a reason to send nothing.
   */
  lengthSettled?: boolean;
  /** Code places the Family page under this reply: they picked the join link. */
  joinPageBelow?: boolean;
  linkFollows?: boolean;
  asksCount?: number;
  asksName?: boolean;
  speaksAsParent?: boolean;
  questionBeforeList?: boolean;
  connectorsOffered?: readonly OfferedConnector[];
  /**
   * VIL-721. The connectors the model says this reply is about, on every path (the
   * field is required on the dark schema too). The one-link ask is held to it.
   */
  offered?: readonly OfferedConnector[];
  /** The reply claims the page gives no opening date. The model says so. */
  deniesOpeningDate?: boolean;
  /** The model says this reply claims nothing is available. */
  saysNothing?: boolean;
  /** True only when they asked what Hale itself costs. */
  asksHalePrice?: boolean;
  /**
   * The reply's own new search. A question that offers several activities as
   * choices may name them only when this reply set findAsk or findExclude.
   */
  findAsk?: string | null;
  findExclude?: readonly string[];
  /**
   * Last try of an unpriced find answer. The model's sentence still goes out,
   * and the send places that find's class page. Earlier tries still retry.
   */
  allowUnpricedSend?: boolean;
};

const childSchema = z.object({
  name: z.string().nullable().optional().default(null),
  ageMonths: z.number().nullable().optional().default(null),
  agePrecision: z.enum(['years', 'months']).nullable().optional().default(null),
  dateOfBirth: z.string().nullable().optional().default(null),
  corrects: z.string().nullable().optional().default(null),
  theirs: z.boolean().nullable().optional().default(null),
});

const scheduleAddSchema = z.object({
  line: z.number(),
  cadence: z.enum(['once', 'weekly']),
  date: z.string(),
  time: z.string().nullable().optional().default(null),
  weeks: z.number().nullable().optional().default(null),
  child: z.string().nullable().optional().default(null),
});

/** The two characters backslash-n are a line break the model escaped. They stay inside this bubble. */
function unescapeLeadNewlines(text: string): string {
  return openEscapedNewlines(text);
}

function leadText(value: unknown): string {
  if (typeof value === 'string') return unescapeLeadNewlines(value);
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    for (const key of ['lead', 'text', 'groupLead', 'intro']) {
      if (typeof row[key] === 'string') return unescapeLeadNewlines(row[key]);
    }
  }
  return '';
}

/** A list the model wrote as JSON text inside one string, read back as its elements. */
function splitLeadString(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((item) => leadText(item).trim());
    } catch {
      // Not JSON after all: the string is one bubble.
    }
  }
  return [unescapeLeadNewlines(trimmed)];
}

/**
 * The model's group bubbles, one per element. A bubble may hold line breaks
 * (one line per program): those stay inside it and are never split into
 * separate bubbles.
 */
export function readGroupLeads(value: unknown): string[] | null {
  if (value == null) return null;
  if (typeof value === 'string') return splitLeadString(value);
  if (Array.isArray(value)) return value.map((item) => leadText(item).trim());
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).map((item) => leadText(item).trim());
  }
  return null;
}

/**
 * The two characters backslash and n, including a doubled escape, become a real
 * line break. A parent never sees the letters.
 */
export function openEscapedNewlines(text: string): string {
  let current = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * The activities question was already sent when a stored outbound carries the
 * model's own flag. The reply text is not read.
 */
export function activitiesAlreadyStored(turns: readonly FriendTurn[]): boolean {
  return turns.some((turn) => turn.role === 'hale' && turn.asksActivities === true);
}

export function activitiesAskProblem(
  draft: { asksActivities?: boolean },
  turns: readonly FriendTurn[],
  asked?: { findAsk?: string | null; activitiesAsked?: boolean },
): 'activities_again' | null {
  if (draft.asksActivities !== true) return null;
  if (activitiesAlreadyStored(turns) || asked?.activitiesAsked === true) return 'activities_again';
  // They already asked to find a class. Asking what the child does is a second ask.
  if (asked?.findAsk?.trim()) return 'activities_again';
  return null;
}

export function kidsNameAlreadyStored(
  turns: readonly FriendTurn[],
  kidsNameAsked?: boolean,
): boolean {
  return (
    kidsNameAsked === true ||
    turns.some((turn) => turn.role === 'hale' && turn.asksKidsName === true)
  );
}

export function kidsNameAskProblem(
  draft: { asksKidsName?: boolean },
  turns: readonly FriendTurn[],
  kidsNameAsked?: boolean,
): 'kids_name_again' | null {
  if (draft.asksKidsName !== true) return null;
  return kidsNameAlreadyStored(turns, kidsNameAsked) ? 'kids_name_again' : null;
}

function sameAskSentence(left: string, right: string): boolean {
  return left.replace(/\s+/g, ' ').trim() === right.replace(/\s+/g, ' ').trim();
}

/** Question sentences from a Hale turn the model marked as asking the child's name. */
export function priorKidsNameAskSentences(turns: readonly FriendTurn[]): string[] {
  const asks: string[] = [];
  for (const turn of turns) {
    if (turn.role !== 'hale' || turn.asksKidsName !== true) continue;
    for (const sentence of modelSentences(turn.body)) {
      if (sentence.includes('?')) asks.push(sentence);
    }
  }
  return asks;
}

function replyRepeatsKidsNameAsk(reply: string, turns: readonly FriendTurn[]): boolean {
  const prior = priorKidsNameAskSentences(turns);
  if (prior.length === 0) return false;
  return modelSentences(reply).some((sentence) =>
    prior.some((ask) => sameAskSentence(sentence, ask)),
  );
}

/**
 * Drops only a question that matches Hale's own earlier name-ask sentence.
 * A different question stays, even when it is the only question. Null when
 * nothing Hale wrote would remain.
 */
export function replyWithoutRepeatedKidsNameAsk(
  reply: string,
  turns: readonly FriendTurn[],
  kidsNameAsked: boolean | undefined,
): string | null {
  if (!kidsNameAlreadyStored(turns, kidsNameAsked)) return reply.trim() || null;
  const prior = priorKidsNameAskSentences(turns);
  const kept: string[] = [];
  for (const bubble of splitBlankLineBubbles(reply)) {
    const sentences = modelSentences(bubble).filter((sentence) => {
      if (!sentence.includes('?')) return true;
      return !prior.some((ask) => sameAskSentence(sentence, ask));
    });
    if (sentences.length > 0) kept.push(sentences.join(' '));
  }
  const text = kept.join('\n\n').trim();
  return text.length > 0 ? text : null;
}

/**
 * `saysNothing` is the model's claim that this reply says nothing is available,
 * in any language. The reply's words are not read. The claim is allowed only
 * after a real empty search this turn, and the reply still asks one question.
 * A listing in hand makes the claim false either way.
 */
export function bareNothingProblem(
  body: string,
  input: Pick<FriendVoiceInput, 'findLines' | 'search' | 'findPending'>,
  saysNothing: boolean,
): 'unsearched_nothing' | 'bare_nothing' | null {
  if (input.findPending === true) return null;
  if (!saysNothing) return null;
  const missOnly =
    input.findLines.length > 0 &&
    input.findLines.every((line) => {
      try {
        const row = JSON.parse(line) as { misses?: unknown };
        return Array.isArray(row.misses) && row.misses.length > 0;
      } catch {
        return false;
      }
    });
  if (input.findLines.length > 0 && !missOnly) return 'unsearched_nothing';
  const search = input.search;
  if (!search?.ran || search.empty !== true) return 'unsearched_nothing';
  if (!/[?\uFF1F\u061F]/u.test(body)) return 'bare_nothing';
  return null;
}

/** Each official page as its own bubble, after the model's words, when the model asked for the links. */
export function bubblesWithOfficialPages(
  bubbles: readonly string[],
  groups: readonly FriendFindGroup[] | undefined,
  wantsLinks: boolean,
): string[] {
  if (!wantsLinks) return [...bubbles];
  const out = [...bubbles];
  for (const group of groups ?? []) {
    for (const page of group.pages ?? []) {
      const url = absoluteHttpsUrl(page);
      if (url && !out.includes(url)) out.push(url);
    }
  }
  return out;
}

const replyFields = z.object({
  reply: z
    .string()
    .nullish()
    .transform((value) => value ?? ''),
  // Group bubbles come back in more than one shape (a list, a JSON list inside
  // a string, the group objects they were written for); each element is one bubble.
  groupLeads: z
    .unknown()
    .optional()
    .transform((value) => readGroupLeads(value)),
  // A malformed field reads as not given: a decision is never guessed from it.
  // Schedule adds stay strict, so a reply never confirms an add that was dropped.
  postalCode: z.string().nullable().optional().default(null).catch(null),
  city: z.string().nullable().optional().default(null).catch(null),
  children: z.array(childSchema).optional().default([]).catch([]),
  parentName: z.string().nullable().optional().default(null).catch(null),
  parentRole: z
    .enum(['mother', 'father', 'unknown'])
    .nullable()
    .optional()
    .default(null)
    .catch(null),
  parentRoleBasis: z.enum(['stated', 'guessed']).nullable().optional().default(null).catch(null),
  nameConfirmed: z.boolean().nullable().optional().default(null).catch(null),
  connectCalendar: z.boolean().nullable().optional().default(null).catch(null),
  connectGmail: z.boolean().nullable().optional().default(null).catch(null),
  scheduleAdds: z.array(scheduleAddSchema).optional().default([]),
  scheduleDone: z.boolean().optional().default(false).catch(false),
  coparentGroup: z.boolean().nullable().optional().default(null).catch(null),
  coparentGroupMode: z
    .enum(['existing', 'new', 'link'])
    .nullable()
    .optional()
    .default(null)
    .catch(null),
  nameDeclined: z.boolean().optional().default(false).catch(false),
  nameTakenBack: z.boolean().optional().default(false).catch(false),
  kidsNamesDeclined: z.boolean().optional().default(false).catch(false),
  placeDeclined: z.boolean().optional().default(false).catch(false),
  calendarLater: z.boolean().optional().default(false).catch(false),
  gmailLater: z.boolean().optional().default(false).catch(false),
  stopAsking: z.boolean().optional().default(false).catch(false),
  asks: z.boolean().optional().default(false).catch(false),
  // Read with the rest of the turn below: whether a missing value is a question
  // depends on whether the turn holds a yes.
  parentQuestion: z.unknown(),
  claimsSaved: z.boolean().optional().default(false).catch(false),
  connectorsOffered: z
    .array(z.enum(['gmail', 'calendar']))
    .optional()
    .default([])
    .catch([]),
  joinPointer: z
    .enum(['below', 'wrong_owner', 'placeholder', 'hale_starts', 'missing'])
    .nullable()
    .optional()
    .default(null)
    .catch(null),
  ahaMention: z.string().nullable().optional().default(null).catch(null),
  placeAsk: z.enum(PLACE_ASKS).nullable().optional().default(null).catch(null),
  country: z.enum(['CA', 'US', 'other']).nullable().optional().default(null).catch(null),
  region: z.string().nullable().optional().default(null).catch(null),
  // Decision fields for VIL-541. Optional so a dark turn's tool value still parses.
  // No default: an omitted field is "did not say", never a guessed false or zero.
  asksCount: z.number().int().nonnegative().optional(),
  asksName: z.boolean().optional(),
  speaksAsParent: z.boolean().optional(),
  joinInProse: z.boolean().optional(),
  messageIsYes: z.boolean().optional(),
  messageOnlyName: z.string().nullable().optional(),
  questionBeforeList: z.boolean().optional(),
  // VIL-948. Optional with no default, so a dark tool value parses to what it did.
  arguedName: z.boolean().optional(),
  reasked: z.boolean().optional(),
  expecting: z.boolean().optional(),
  stillAsksAge: z.boolean().optional(),
  placeReacted: z.boolean().optional(),
  childName: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  ageGiven: z.boolean().optional(),
  nameArgument: z.string().nullable().optional(),
  parentNameMisfiled: z.boolean().optional(),
  // Lit walk. Optional with no default, so a dark tool value parses to what it did.
  droppedAsk: z.boolean().optional(),
  privacyScript: z.boolean().optional(),
  tooLong: z.boolean().optional(),
  closedAgain: z.boolean().optional(),
  labelsStep: z.boolean().optional(),
  // The model's own flags. Optional with no default, so a recorded tool value
  // that never had them parses to what it did. An omitted field is not a miss.
  asksActivities: z.boolean().optional(),
  asksKidsName: z.boolean().optional(),
  wantsLinks: z.boolean().optional(),
  signupAsk: z.boolean().optional(),
  signupPage: z.string().nullable().optional(),
  deniesCapability: z.boolean().optional(),
  // BCP-47, or null when the model omits it. A sentence is not a tag.
  language: z.string().nullable().optional().default(null).catch(null),
  // VIL-721. Optional with no default, so a dark tool value parses to what it did
  // before. acceptOnboardingCapture shape-checks each activity, and only while lit.
  activities: z.array(z.unknown()).optional().catch(undefined),
  activitiesNone: z.boolean().optional().catch(undefined),
  connectGoogle: z.boolean().nullable().optional().catch(undefined),
  googleLater: z.boolean().optional().catch(undefined),
  handOff: z.string().nullable().optional().catch(undefined),
  findAsk: z.string().nullable().optional().catch(undefined),
  findKeywords: z.array(z.string()).optional().catch(undefined),
  findWindow: z.string().nullable().optional().catch(undefined),
  watchRef: z.string().nullable().optional().catch(undefined),
  findArea: z.string().nullable().optional().catch(undefined),
  findExclude: z.array(z.string()).optional().catch(undefined),
  findPreferCheap: z.boolean().optional().catch(undefined),
  findShortCommitment: z.boolean().optional().catch(undefined),
  findPreferTransit: z.boolean().optional().catch(undefined),
  findTimeOfDay: z.enum(FIND_TIME_OF_DAY).nullable().optional().catch(undefined),
  findDay: z.enum(FIND_DAY).nullable().optional().catch(undefined),
  findMaxPrice: z.number().nullable().optional().catch(undefined),
  findAvoidMidday: z.boolean().optional().catch(undefined),
  findTooFar: z.boolean().optional().catch(undefined),
  saysNothing: z.boolean().optional().catch(undefined),
  asksHalePrice: z.boolean().optional().catch(undefined),
  // Optional with no default, so a turn whose tool has no such field still parses.
  deniesOpeningDate: z.boolean().optional(),
  // The Google ask. Empty when they did not ask. Omitted on a dark tool value.
  questionAnswer: z.string().nullable().optional(),
});

const replySchema = replyFields.transform((value) => ({
  ...value,
  parentQuestion: readParentQuestion(value),
}));

/**
 * Fails closed: a value that is there but not a boolean may hide a question, and a
 * question must never stand as a yes. A missing value is a question too when the turn
 * holds a yes, because a consent turn the model did not mark must not keep one.
 */
function readParentQuestion(value: {
  parentQuestion?: unknown;
  connectGmail: boolean | null;
  connectCalendar: boolean | null;
  coparentGroup: boolean | null;
  connectGoogle?: boolean | null;
  messageIsYes?: boolean;
}): boolean {
  if (value.parentQuestion === undefined) {
    return (
      value.connectGmail === true ||
      value.connectCalendar === true ||
      value.coparentGroup === true ||
      // VIL-721. Only a lit schema offers this field, so a dark parse is unchanged.
      value.connectGoogle === true ||
      // A yes the model did not classify is a question. Checked only on the lit
      // path, so a dark turn's parse is unchanged.
      (friendVoiceModelFieldsEnabled() && value.messageIsYes === true)
    );
  }
  return value.parentQuestion !== false;
}

const replyJsonSchema = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    groupLeads: { type: ['array', 'null'], items: { type: 'string' } },
    postalCode: { type: ['string', 'null'] },
    city: { type: ['string', 'null'] },
    children: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: ['string', 'null'] },
          ageMonths: { type: ['number', 'null'] },
          agePrecision: {
            type: ['string', 'null'],
            enum: ['years', 'months', null],
          },
          dateOfBirth: { type: ['string', 'null'] },
        },
      },
    },
    parentName: { type: ['string', 'null'] },
    parentRole: {
      type: ['string', 'null'],
      enum: ['mother', 'father', 'unknown', null],
    },
    parentRoleBasis: {
      type: ['string', 'null'],
      enum: ['stated', 'guessed', null],
    },
    nameConfirmed: { type: ['boolean', 'null'] },
    connectCalendar: { type: ['boolean', 'null'] },
    connectGmail: { type: ['boolean', 'null'] },
    scheduleAdds: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          line: { type: 'number' },
          cadence: { type: 'string', enum: ['once', 'weekly'] },
          date: { type: 'string' },
          time: { type: ['string', 'null'] },
          weeks: { type: ['number', 'null'] },
          child: { type: ['string', 'null'] },
        },
        required: ['line', 'cadence', 'date'],
      },
    },
    scheduleDone: { type: 'boolean' },
    coparentGroup: { type: ['boolean', 'null'] },
    coparentGroupMode: { type: ['string', 'null'], enum: ['existing', 'new', null] },
    nameDeclined: { type: 'boolean' },
    nameTakenBack: { type: 'boolean' },
    kidsNamesDeclined: { type: 'boolean' },
    placeDeclined: { type: 'boolean' },
    calendarLater: { type: 'boolean' },
    gmailLater: { type: 'boolean' },
    stopAsking: { type: 'boolean' },
    asks: { type: 'boolean' },
    parentQuestion: { type: 'boolean' },
    connectorsOffered: { type: 'array', items: { type: 'string', enum: ['gmail', 'calendar'] } },
    joinPointer: {
      type: ['string', 'null'],
      enum: ['below', 'wrong_owner', 'placeholder', 'hale_starts', 'missing', null],
    },
    ahaMention: { type: ['string', 'null'] },
    language: { type: ['string', 'null'] },
    claimsSaved: { type: 'boolean' },
  },
  // Code reads these instead of the reply's words, so the model always says.
  required: ['reply', 'asks', 'parentQuestion', 'connectorsOffered', 'joinPointer', 'claimsSaved'],
} as const;

/**
 * Flag off omits the choice field, so the tool the model fills is today's. `placeAsk`
 * rides only while the place is in play; without a turn it is not.
 */
export function onboardingReplyToolSchema(
  input?: Pick<FriendVoiceInput, 'step' | 'coarseCodeAsked' | 'placeDeclined'>,
): {
  type: 'object';
  properties: Record<string, unknown>;
  required: readonly string[];
} {
  const { coparentGroupMode: _choice, ...flagOff } = replyJsonSchema.properties;
  const schema = coparentStepOffersLink()
    ? {
        ...replyJsonSchema,
        properties: {
          ...flagOff,
          coparentGroupMode: { type: ['string', 'null'], enum: ['link', null] },
        },
      }
    : linqGroupOnboardingV2Enabled()
      ? replyJsonSchema
      : { ...replyJsonSchema, properties: flagOff };
  const stated = intakeStatedPlaceEnabled()
    ? {
        country: { type: ['string', 'null'], enum: ['CA', 'US', 'other', null] },
        region: { type: ['string', 'null'] },
      }
    : {};
  const withStated = withThreadV2Schema({
    ...schema,
    properties: { ...schema.properties, ...stated },
  });
  const placed =
    !input || !placeInPlay(input)
      ? withModelFieldSchema(withStated)
      : withModelFieldSchema({
          ...withStated,
          properties: { ...withStated.properties, placeAsk: { type: 'string', enum: PLACE_ASKS } },
          required: [...withStated.required, 'placeAsk'],
        });
  return withQuestionAnswer(placed, input?.step);
}

/**
 * The Google ask, lit only. The model says whether they asked and, in its own
 * words, the answer. Dark and every other step keep the schema bytes they had.
 */
function withQuestionAnswer<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T, step: string | undefined): T {
  if (!threadOnboardingV2Enabled() || step !== 'google') return schema;
  return {
    ...schema,
    properties: {
      ...schema.properties,
      questionAnswer: {
        type: 'string',
        description:
          'When their last message asked something, the answer in the words of the first bubble of reply, with no question mark. Empty when they did not ask. parentQuestion is true exactly when this is not empty. When this is not empty, that answer is the first bubble, and any offer is a later bubble.',
      },
    },
    required: [...schema.required, 'questionAnswer'],
  };
}

const COLD_START_CITY_DESCRIPTION =
  "The postal table's own English name. Accents fold, so Montréal is Montreal. A name in another language is that English name: 多伦多 is Toronto. Empty when they named no place.";

const COLD_START_REGION_DESCRIPTION =
  "The province or state they named, in the table's own English name, such as Ontario or Kentucky. Empty when they named none. Do not invent one.";

const COLD_START_COUNTRY_DESCRIPTION =
  'CA or US only when their words named the country. Empty otherwise. Do not guess.';

/** City-ages first text only. The city field is the postal table's English name, never a translation. */
export function withColdStartPlaceFields<T extends { properties: Record<string, unknown> }>(
  schema: T,
): T {
  const properties = { ...schema.properties };
  const city = properties.city;
  properties.city = {
    ...(typeof city === 'object' && city !== null ? city : { type: ['string', 'null'] }),
    description: COLD_START_CITY_DESCRIPTION,
  };
  const region = properties.region;
  properties.region = {
    ...(typeof region === 'object' && region !== null ? region : { type: ['string', 'null'] }),
    description: COLD_START_REGION_DESCRIPTION,
  };
  const country = properties.country;
  properties.country = {
    ...(typeof country === 'object' && country !== null
      ? country
      : { type: ['string', 'null'], enum: ['CA', 'US', 'other', null] }),
    description: COLD_START_COUNTRY_DESCRIPTION,
  };
  return { ...schema, properties };
}

const FRIEND_READ_FIELDS = [
  'arguedName',
  'reasked',
  'expecting',
  'stillAsksAge',
  'placeReacted',
] as const;

const FRIEND_READ_JSON: Record<
  (typeof FRIEND_READ_FIELDS)[number],
  { type: 'boolean'; description: string }
> = {
  arguedName: {
    type: 'boolean',
    description:
      'True only when reply says a name they gave is not a name. False when that name is kept.',
  },
  reasked: {
    type: 'boolean',
    description:
      'True only when reply acknowledges an answer and asks that same question again. False otherwise.',
  },
  expecting: {
    type: 'boolean',
    description: 'True when the baby has not arrived yet. False otherwise. Do not invent an age.',
  },
  stillAsksAge: {
    type: 'boolean',
    description: 'True only when reply asks how old a child or the baby is.',
  },
  placeReacted: {
    type: 'boolean',
    description:
      'True only when reply names the town a US ZIP is. False when it names only the country or only the digits.',
  },
};

const ANSWER_FIELDS = [
  'childName',
  'dueDate',
  'ageGiven',
  'arguedName',
  'reasked',
  'expecting',
  'stillAsksAge',
  'nameArgument',
  'parentNameMisfiled',
] as const;

const ANSWER_JSON: Record<
  (typeof ANSWER_FIELDS)[number],
  { type: 'boolean' | 'string' | ['string', 'null']; description: string }
> = {
  childName: {
    type: ['string', 'null'],
    description:
      "The child's name they gave, the first time. Empty when this message is not a name.",
  },
  dueDate: {
    type: ['string', 'null'],
    description:
      'YYYY-MM-DD when they named the due day. Empty when they named no day. Not a birth date.',
  },
  ageGiven: {
    type: 'boolean',
    description:
      'True when this message answered how old, including a baby that has not arrived. False otherwise.',
  },
  arguedName: {
    type: 'boolean',
    description:
      'True only when reply says a name they gave is not a name. False when that name is kept.',
  },
  reasked: {
    type: 'boolean',
    description:
      'True only when reply acknowledges an answer and asks that same question again. False otherwise.',
  },
  expecting: {
    type: 'boolean',
    description: 'True when the baby has not arrived yet. False otherwise. Do not invent an age.',
  },
  stillAsksAge: {
    type: 'boolean',
    description: 'True only when reply asks how old a child or the baby is.',
  },
  nameArgument: {
    type: ['string', 'null'],
    description:
      'The sentence in reply that says the name is not a name, copied exactly. Empty when the reply keeps the name.',
  },
  parentNameMisfiled: {
    type: 'boolean',
    description:
      "True only when parentName is the child's name filed in the wrong place. False when a parent and a child share a name.",
  },
};

/**
 * Dark names and ages turns only. The friend-read tool already carries its own
 * fields, and every other turn's tool stays the bytes a recording hashed.
 */
function withAnswerFieldSchema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T, input?: { step?: FriendStep }): T {
  if (firstTextFriendReadEnabled() || !input || !namesExpectingSkillInPlay(input)) return schema;
  return {
    ...schema,
    properties: { ...schema.properties, ...ANSWER_JSON },
    required: [...schema.required, ...ANSWER_FIELDS],
  };
}

/** Friend-read only. A dark turn's tool does not carry these, so its bytes stay. */
function withFriendReadSchema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T): T {
  if (!firstTextFriendReadEnabled()) return schema;
  return {
    ...schema,
    properties: { ...schema.properties, ...FRIEND_READ_JSON },
    required: [...schema.required, ...FRIEND_READ_FIELDS],
  };
}

const DENIES_OPENING_DATE_JSON = {
  type: 'boolean',
  description: DENIES_OPENING_DATE_DESCRIPTION,
} as const;

/**
 * A printed opening was handed, so the reply marks whether it claims the page
 * gives no date. Every other turn's tool stays as it was.
 */
function withOpeningDenialSchema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T, input?: { openingStatesDate?: boolean }): T {
  if (input?.openingStatesDate !== true) return schema;
  return {
    ...schema,
    properties: { ...schema.properties, deniesOpeningDate: DENIES_OPENING_DATE_JSON },
    required: [...schema.required, 'deniesOpeningDate'],
  };
}

const LINK_ASK_FIELDS = ['asksActivities', 'asksKidsName', 'wantsLinks'] as const;

const LINK_ASK_JSON: Record<
  (typeof LINK_ASK_FIELDS)[number],
  { type: 'boolean'; description: string }
> = {
  asksActivities: {
    type: 'boolean',
    description:
      'True only when this reply asks what activities, lessons, or sports the kids do. False when it does not. This is about the reply you just wrote. False when they already asked to find a class, such as drum or piano lessons.',
  },
  asksKidsName: {
    type: 'boolean',
    description:
      "True only when this reply asks the child's name. False when it does not. This is about the reply you just wrote. False when facts.kidsNameAsked is true, or a child is already named.",
  },
  wantsLinks: {
    type: 'boolean',
    description:
      'True only when their message asks to be sent the links, the pages, or the listings. False otherwise. When this is true, code sends each official page as its own bubble on this turn, including each swim page and each skate page. Do not say the links will wait until setup is finished, and do not say a link cannot be sent.',
  },
};

/**
 * The live composer's tool, not the recorded eval tool. The two flags are how
 * the model reports an activities question and a request for the links.
 */
function withLinkAskSchema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T): T {
  const leads = schema.properties.groupLeads;
  const groupLeads =
    leads && typeof leads === 'object'
      ? {
          ...leads,
          description:
            'One bubble per group on a find. Each bubble is about 80 characters and at most two lines. Say an exclusive upper age as under that age. When a line says adapted program, say the program is adapted.',
        }
      : leads;
  return {
    ...schema,
    properties: { ...schema.properties, ...LINK_ASK_JSON, groupLeads },
    required: [...schema.required, ...LINK_ASK_FIELDS],
  };
}

/** The tool schema for this turn. The city-ages flag adds the English-name city rule. */
export async function onboardingReplySchemaForTurn(
  input?: Parameters<typeof onboardingReplyToolSchema>[0] & {
    openingStatesDate?: boolean;
  },
): Promise<ReturnType<typeof onboardingReplyToolSchema>> {
  const schema = onboardingReplyToolSchema(input);
  const withCity = firstTextCityAgesForInbound() ? withColdStartPlaceFields(schema) : schema;
  return withOpeningDenialSchema(
    withKatWalkSchema(withFriendReadSchema(withAnswerFieldSchema(withCity, input))),
    input,
  );
}

/**
 * The live inbound tool. Recorded evals call {@link onboardingReplySchemaForTurn}
 * and hash those bytes, so the two flags stay off that schema.
 */
export async function friendReplySchemaForTurn(
  input?: Parameters<typeof onboardingReplySchemaForTurn>[0],
): Promise<ReturnType<typeof onboardingReplyToolSchema>> {
  return withLiveTurnSchema(withLinkAskSchema(await onboardingReplySchemaForTurn(input)));
}

/**
 * The live tool only. Recorded evals hash {@link onboardingReplySchemaForTurn},
 * so these fields stay off that schema. A turn that is not names or ages still
 * has to report a name, an expecting parent, and a signup ask.
 */
function withLiveTurnSchema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T): T {
  const properties = { ...schema.properties };
  const required = [...schema.required];
  const live = {
    ...ANSWER_JSON,
    signupAsk: {
      type: 'boolean' as const,
      description:
        'True when their message has an activity or registration link, or asks you to sign a child up, in any wording. False otherwise.',
    },
    deniesCapability: {
      type: 'boolean' as const,
      description:
        'True only when reply says you cannot open a link, cannot read a page, or do not sign children up. False otherwise.',
    },
    signupPage: {
      type: 'string' as const,
      description:
        'When signupAsk is true and they named an activity already in findGroups, copy that activity page exactly. Empty when they did not ask, or no page is in front of you. Do not invent a URL.',
    },
  };
  for (const [key, spec] of Object.entries(live)) {
    if (key in properties) continue;
    properties[key] = spec;
    required.push(key);
  }
  if (threadOnboardingV2Enabled()) {
    const findAsk = properties.findAsk;
    if (findAsk && typeof findAsk === 'object') {
      properties.findAsk = {
        ...findAsk,
        description:
          'The catalog keyword for the activity they named. Drum stays drum. Piano stays piano. Do not replace drum or piano with music. Null when they did not name an activity. On a later ask, set it again when that earlier activity still holds, including when they only ask anything cheaper or what about Sunday. Age and a city still run a live class search.',
      };
    }
    const findKeywords = properties.findKeywords;
    if (findKeywords && typeof findKeywords === 'object') {
      properties.findKeywords = {
        ...findKeywords,
        description:
          'Up to 3 catalog keywords or synonyms for that search. Keep the activity they named: drum, drums; piano. Do not replace drum or piano with music or making music. No age and no name. Empty when they did not name an activity. On a later ask, set them again when that earlier activity still holds, including when they only ask anything cheaper or what about Sunday. A follow-up that adjusts one limit of the current search keeps the activity. A new stand-alone request that restates the limits and names no activity is a new search: leave them empty.',
      };
    }
    if (!('findPreferTransit' in properties)) {
      properties.findPreferTransit = {
        type: 'boolean',
        description:
          'True when they asked for a place they can get to by transit. False otherwise.',
      };
    }
    if (!('findTimeOfDay' in properties)) {
      properties.findTimeOfDay = {
        type: ['string', 'null'],
        enum: [...FIND_TIME_OF_DAY, null],
        description:
          'morning, midday, afternoon, late_afternoon, evening, or after_school when they named a time of day. Null otherwise.',
      };
    }
    if (!('findDay' in properties)) {
      properties.findDay = {
        type: ['string', 'null'],
        enum: [...FIND_DAY, null],
        description:
          'monday, tuesday, wednesday, thursday, friday, saturday, or sunday when they named a weekday. Saturday is saturday, not weekend. Null when they named no weekday.',
      };
    }
    if (!('findMaxPrice' in properties)) {
      properties.findMaxPrice = {
        type: ['number', 'null'],
        description:
          'The most they want to pay for one class, as a number of dollars, when they named a maximum. Null when they named no maximum. Not too expensive without a number stays findPreferCheap.',
      };
    }
    if (!('findAvoidMidday' in properties)) {
      properties.findAvoidMidday = {
        type: 'boolean',
        description: 'True when they said a middle-of-the-day time does not work. False otherwise.',
      };
    }
    if (!('findTooFar' in properties)) {
      properties.findTooFar = {
        type: 'boolean',
        description:
          'True when they said the offered class is too far, in any wording or language. False when they asked for another nearby option, or they did not say the offered class is too far.',
      };
    }
  }
  return { ...schema, properties, required };
}

/** About two short lines on a phone. A longer bubble is sent back while the walk is lit. */
export const KAT_BUBBLE_MAX = 160;

/** A kat-walk reply is cut into bubbles of about this many characters, at sentence ends. */
export const KAT_BUBBLE_SOFT = 80;

/** A sentence stays whole through this length. Past it, the break is a space. */
export const KAT_BUBBLE_HOLD = 120;

const KAT_WALK_FIELDS = [
  'droppedAsk',
  'privacyScript',
  'tooLong',
  'closedAgain',
  'labelsStep',
] as const;

const KAT_WALK_JSON: Record<
  (typeof KAT_WALK_FIELDS)[number],
  { type: 'boolean'; description: string }
> = {
  droppedAsk: {
    type: 'boolean',
    description:
      'True only when their message asked for something and this reply does not answer it. False otherwise.',
  },
  privacyScript: {
    type: 'boolean',
    description:
      'True only when this reply describes what an account shares, what you keep, what you send, or what you never do. False otherwise.',
  },
  tooLong: {
    type: 'boolean',
    description: 'True only when a bubble runs past two short lines on a phone. False otherwise.',
  },
  closedAgain: {
    type: 'boolean',
    description:
      'True only when this reply asks for something they already closed with a no, a later, or a skip. False otherwise.',
  },
  labelsStep: {
    type: 'boolean',
    description:
      'True only when a line of this reply labels or announces a step of the walk instead of just asking it. False otherwise.',
  },
};

/** Lit walk only. A dark turn's tool does not carry these, so its bytes stay. */
function withKatWalkSchema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T): T {
  if (!intakeKatWalkEnabled()) return schema;
  return {
    ...schema,
    properties: { ...schema.properties, ...KAT_WALK_JSON },
    required: [...schema.required, ...KAT_WALK_FIELDS],
  };
}

/** VIL-721. The fields the lit walk reads. Optional: the model fills what this message gives. */
const THREAD_V2_FIELDS_JSON = {
  activities: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        child: { type: ['string', 'null'] },
        activity: { type: 'string' },
        when: { type: ['string', 'null'] },
        health: { type: 'boolean' },
      },
      required: ['activity'],
    },
  },
  activitiesNone: {
    type: 'boolean',
    description:
      'True when they said there is nothing yet, or they would rather not say, in any wording. False when they named an activity.',
  },
  connectGoogle: { type: ['boolean', 'null'] },
  googleLater: { type: 'boolean' },
  handOff: { type: ['string', 'null'], enum: [...WALK_HAND_OFFS, null] },
  findAsk: {
    type: ['string', 'null'],
    description:
      'The first catalog keyword when they named an activity or asked you to find one: music, art, dance, soccer, gymnastics, camp, swim, skate. Null when they did not name an activity. On a later ask, set it again when that earlier activity still holds, including when they only ask anything cheaper or what about Sunday. Age and a city still run a live class search.',
  },
  findKeywords: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 3,
    description:
      'Up to 3 catalog keywords or synonyms for that search. art, young artist, painting. music, making music. No age and no name. Empty when they did not name an activity. Set them again when that earlier activity still holds, including when they only ask anything cheaper or what about Sunday. A follow-up that adjusts one limit of the current search keeps the activity. A new stand-alone request that restates the limits and names no activity is a new search: leave them empty. Age and a city still run a live class search.',
  },
  findWindow: {
    type: ['string', 'null'],
    description:
      'weekend when they want this weekend. A weekday they named, such as sunday. A month or season they named, such as july or summer. Null otherwise.',
  },
  asksHalePrice: {
    type: 'boolean',
    description:
      'True only when they asked what Hale itself costs. A class or camp price is not that. False otherwise.',
  },
  watchRef: {
    type: ['string', 'null'],
    description:
      "The ref of a full class on this turn's find lines, when this reply says Hale will watch it. Null otherwise.",
  },
  findArea: {
    type: ['string', 'null'],
    description:
      'The neighbourhood or part of the city they named, as they said it. A find is ranked from this place. Null when they named none.',
  },
  findExclude: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 3,
    description:
      'A style they already tried, or a class they declined, including a digit in the class name. Empty when they named none.',
  },
  findPreferCheap: {
    type: 'boolean',
    description: 'True when they asked for something not too expensive. False otherwise.',
  },
  findShortCommitment: {
    type: 'boolean',
    description: 'True when they do not want a long commitment. False otherwise.',
  },
  saysNothing: {
    type: 'boolean',
    description:
      'True only when this reply says nothing is available, posted, or on for what they asked, in any language. False otherwise. The words are not read.',
  },
} as const;

/**
 * Dark returns the schema unchanged, so a recorded tool request keeps its bytes.
 * Lit adds the activities and the one-link Google answer.
 */
const THREAD_V2_CHILD_FIELDS = {
  corrects: {
    type: ['string', 'null'],
    description:
      'The stored name this child corrects. Set only when this message corrects that child. Empty when they add a child, name a twin, mention another family child, or use a nickname.',
  },
  theirs: {
    type: ['boolean', 'null'],
    description:
      "True only when this child is one of this parent's own children. False for a friend's child, a cousin's child, or a nickname of a child already listed. List only this family's own children, once each.",
  },
} as const;

function withThreadV2Schema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T): T {
  if (!threadOnboardingV2Enabled()) return schema;
  const children = schema.properties.children as
    | { type?: string; items?: { type?: string; properties?: Record<string, unknown> } }
    | undefined;
  return {
    ...schema,
    properties: {
      ...schema.properties,
      ...THREAD_V2_FIELDS_JSON,
      ...(children?.items
        ? {
            children: {
              ...children,
              items: {
                ...children.items,
                properties: { ...children.items.properties, ...THREAD_V2_CHILD_FIELDS },
              },
            },
          }
        : {}),
    },
  };
}

/** Fields the lit path requires. None of them start with `par` (that prefix leaked markup). */
const MODEL_FIELD_NAMES = [
  'asksCount',
  'asksName',
  'speaksAsParent',
  'joinInProse',
  'messageIsYes',
  'messageOnlyName',
  'questionBeforeList',
] as const;

const MODEL_FIELDS_JSON = {
  asksCount: { type: 'number' },
  asksName: { type: 'boolean' },
  speaksAsParent: { type: 'boolean' },
  joinInProse: { type: 'boolean' },
  messageIsYes: { type: 'boolean' },
  messageOnlyName: { type: ['string', 'null'] },
  questionBeforeList: { type: 'boolean' },
} as const;

/**
 * Dark returns the schema unchanged, so a recorded tool request keeps its bytes.
 * Lit adds the decision fields and requires them.
 */
function withModelFieldSchema<
  T extends { properties: Record<string, unknown>; required: readonly string[] },
>(schema: T): T {
  if (!friendVoiceModelFieldsEnabled()) return schema;
  return {
    ...schema,
    properties: { ...schema.properties, ...MODEL_FIELDS_JSON },
    required: [...schema.required, ...MODEL_FIELD_NAMES],
  };
}

const BANNED_PHRASE =
  /reply with the number you want|text me if that changes|i['’]ll note it|i['’]ll keep track|je le note|reponds avec le numero|réponds avec le numéro/i;

const COMPLIANCE =
  /unsubscribe|d[ée]sabonner|reply stop|r[ée]pondez arret|r[ée]pondez stop|\bSTOP\b/;

/** Adding to the calendar is a reminder. These words claim a registration Hale did not make. */
const REGISTRATION_CLAIM =
  /\b(booked|enrolled|signed[- ]up|signed (?:you|them|her|him|\w+) up|registered|registration (?:is )?done|inscrit[es]?\b|réservé)\b/i;

const ACTIVITY_WORD =
  /\b(swims?|swimming|soccer|gym|gymnastics|librar(?:y|ies)|zoo|museum|hockey|dance|ballet|music|storytime|story time|camps?|daycare|earlyon|farm|natation|scouts?|beavers)\b/gi;

const WEEKDAY =
  /\b(mon|tues|wednes|thurs|fri|satur|sun)days?\b|\b(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/gi;

const PRICE = /\$\s?\d+(?:\.\d{2})?/g;
/** Hale's price is not in the facts: the site has it. "Free" or "not free" are both claims. */
const PRICE_WORD =
  /\bfree\b|\bno (?:cost|charge|fee)s?\b|\bgratuit\w*|\bcosts? (?:nothing|money)\b/i;

function priceTalk(text: string, input: FriendVoiceInput): string[] {
  const prose = text.replace(/\bfeel free\b/gi, '');
  if (!PRICE_WORD.test(prose)) return [];
  // An activity line or a synced item may say it is free; Hale's own price is never given.
  const given = [...input.findLines, ...(input.findGroups ?? []).flatMap((group) => group.lines)];
  if (given.some((line) => PRICE_WORD.test(line))) return [];
  // A find with no price may say the fee is not listed. "No fee" and "free" stay claims.
  if (findLinesHaveNoPrice(given) && unlistedFeeOnly(prose)) return [];
  return ['price'];
}

/** True when every price-word in the reply is a report that the listing has no fee. */
function unlistedFeeOnly(prose: string): boolean {
  if (/\bfree\b|\bno (?:cost|charge)s?\b|\bgratuit\w*|\bcosts? (?:nothing|money)\b/i.test(prose)) {
    return false;
  }
  const fees = [...prose.matchAll(/\bno fees?\b/gi)];
  if (fees.length === 0) return false;
  return fees.every((match) => {
    const after = prose.slice((match.index ?? 0) + match[0].length);
    return /^\s+(?:is\s+)?listed\b/i.test(after);
  });
}

/**
 * A registration word is a claim unless a negation directly governs it.
 * "nothing is booked" and "isn't booked" are denials. "Never fear she is enrolled"
 * and "pas de souci tu es inscrit" are still claims.
 */
function claimsRegistration(text: string): boolean {
  const claim = new RegExp(REGISTRATION_CLAIM.source, 'gi');
  for (const match of text.matchAll(claim)) {
    const before = text.slice(0, match.index ?? 0);
    if (negationGovernsClaim(before)) continue;
    return true;
  }
  return false;
}

/** The words immediately before the claim are the negation that governs it. */
function negationGovernsClaim(before: string): boolean {
  return /(?:^|[^\p{L}\p{N}'’])(?:nothing(?:\s+(?:is|are|was|were)|['’]s)?|not|never|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|(?:is|are|was|were)\s+not|pas)\s*$/iu.test(
    before,
  );
}

/** A connector spoken of as already on, before the parent has tapped its link. */
const CONNECTED_CLAIM =
  /^\s*(?:all )?done\b|\b(?:you['’]re|you are|we['’]re|we are) (?:all )?set\b|\ball set\b|\b(?:is|['’]s) (?:now )?(?:set|done|live)\b|\b(?:got|have|has|is|are|now|already|i['’]ve)\b[^.?!]{0,25}\b(?:connected|linked|hooked up|synced|set up|access to)\b|\bi['’]m (?:now )?(?:connected|watching)\b/i;

/** "The link" as a thing to tap; "link your Gmail" is a verb and points at nothing. */
const DANGLING_LINK =
  /\b(?:the|this|that|a|my|our|your)\s+links?\b|\blinks?(?:['’]s| is)?\s+(?:right\s+)?(?:below|above|here|up there)\b|\blien\b/i;
/** Pointing back at a card that is already on the thread. True only when it is. */
const LINK_ABOVE =
  /\blink(?:['’]s| is)? (?:right )?(?:above|up there|there|i sent|i just sent|from earlier|earlier)\b|\blien (?:plus haut|ci-dessus|envoy[ée])/i;

/**
 * Privacy lines that are not true. Google shares the whole inbox or calendar;
 * Hale keeps and uses only what is about the kids. "I only read the kid
 * stuff", "I never see your work mail" and "work stays private" promise more
 * than that.
 */
const FALSE_PRIVACY =
  /\bnever (?:see|sees|read|reads|look at|looks at|open|opens)\b|\bnever touch(?:es)? (?:your |any )?(?:work|personal|private|other)\b|\b(?:won['’]?t|will not|don['’]?t|do not|can['’]?t|cannot) (?:see|read|look at|open|touch|access) (?:your |any )?(?:work|personal|private|other)\b|\bonly (?:read|reads|see|sees|look at|looks at|look for|looks for|scan|scans|watch|watches|check|checks|open|opens)\b|\b(?:see|sees|read|reads|look at|looks at)(?: [\w'’]+)? only\b|\bnever (?:see )?anything (?:personal|private)\b|\bnever see anything else\b|\bnever (?:your )?(?:work|personal|private)\b|\b(?:pick|choose|control|decide|limit)\b[^.?!]{0,30}\b(?:what|which)\b[^.?!]{0,30}\b(?:see|sees|read|reads|access)\b|\bdown to the (?:label|folder)\b|\bstays? between you\b|\b(?:work|personal|private)[\w\s'’-]{0,25}\b(?:never|not)\b[^.?!]{0,20}\b(?:touched|seen|read|opened|looked at)\b|\b(?:invisible|hidden|unseen|off[- ]limits) to (?:me|hale|us)\b|\b(?:stays?|remains?) (?:invisible|hidden|unseen|off[- ]limits)\b|(?:^|[.!?—–-]\s*)(?:no[,—–-]*\s*)?(?:only|just) (?:what['’]?s|the stuff|stuff|things|the things) (?:about|for|related)\b|\b(?:the rest|everything else|anything else|all else)\b[^.?!]{0,20}\b(?:don['’]?t|do not|never|won['’]?t|will not) (?:touch|see|read|look at|open)\b|\b(?:delete|deletes|erase|erases|discard|discards|throw away|toss)\b[^.?!]{0,15}\b(?:the rest|everything else|anything else|the others?|other)\b/i;

/**
 * The judge's checks that read the text alone, in its order: false privacy, a banned
 * phrase, compliance, a registration claim. VIL-706's door and caregiver evals score with
 * them, because a door line has no onboarding step for the rest of the judge to read.
 */
export function friendVoiceContextFreeRefusal(
  text: string,
): 'privacy' | 'banned' | 'compliance' | 'registration_claim' | null {
  if (FALSE_PRIVACY.test(text)) return 'privacy';
  if (BANNED_PHRASE.test(text)) return 'banned';
  if (COMPLIANCE.test(text)) return 'compliance';
  if (claimsRegistration(text)) return 'registration_claim';
  return null;
}

/** Asking what to call the parent. Only the name steps may. */
const NAME_ASK =
  /what (?:should|can|do|shall) i call you|what['’]?s your name|your name\?|comment (?:je )?(?:dois|peux)[- ]?(?:je )?t['’]appeler|ton (?:pr[ée]nom|nom)\s*\?/i;
const NAME_STEPS = new Set<FriendStep>(['names', 'name_confirm', 'name_reply', 'find_empty']);

/** Steps that end with no question. find_show shows; the name ask is the next bubble. */
const ZERO_QUESTION_STEPS = new Set<FriendStep>(['stop_asking', 'connected', 'ack', 'find_show']);

/** Steps that are not an ask: the walk's next item is not theirs to raise. */
const ASKS_NOTHING = new Set<FriendStep>(['connected', 'find_show', 'ack', 'stop_asking']);

/**
 * Steps that may end with no question or with one: the receipt for a name, or
 * the one ask again when they turned the held name down.
 */
const FLEX_QUESTION_STEPS = new Set<FriendStep>(['name_reply']);

/** Steps where the model may say "this link": the real URL follows. `google` is VIL-721's one link. */
const LINK_STEPS = new Set<FriendStep>(['calendar', 'email', 'google']);

/** After a no, these steps still make no new connect or group-chat offer. */
const HOLD_OFFER_STEPS = new Set<FriendStep>(['calendar', 'email', 'google', 'coparent']);

export function turnsFromTranscript(
  transcript: readonly {
    direction: 'in' | 'out';
    body: string;
    asked?: boolean;
    asksActivities?: boolean;
    asksKidsName?: boolean;
  }[],
): FriendTurn[] {
  return transcript.slice(-8).map((entry) => ({
    role: entry.direction === 'in' ? 'parent' : 'hale',
    body: entry.body,
    ...(entry.asked === true ? { asked: true } : {}),
    ...(entry.asksActivities === true ? { asksActivities: true } : {}),
    ...(entry.asksKidsName === true ? { asksKidsName: true } : {}),
  }));
}

interface DayLabel {
  date: string;
  label: string;
}

function dayLabel(dayKey: string, language: ReplyLanguage | null): string {
  const [year, month, day] = dayKey.split('-').map((part) => Number(part));
  if (!year || !month || !day) return dayKey;
  return new Intl.DateTimeFormat(localeFor(language), {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/** Today and the next three weeks, as the only dates the model may name. */
export function upcomingDays(
  now: Date,
  timeZone: string,
  language: ReplyLanguage | null,
): DayLabel[] {
  const today = dayKeyIn(now, timeZone);
  const days: DayLabel[] = [];
  for (let offset = 0; offset <= SCHEDULE_DAYS_AHEAD; offset += 1) {
    const date = addDaysToKey(today, offset);
    days.push({ date, label: dayLabel(date, language) });
  }
  return days;
}

/**
 * Under an hour the reply is still the answer to a message that just arrived —
 * including the sweep's own two-minute pause. Past that, the model gets the wait
 * as a number of minutes plus whether that text was overnight or yesterday.
 * No sentence and no apology: the model words whatever it says.
 */
const LAST_INBOUND_MARK_MINUTES = 60;

export function lastInboundFact(
  inboundAt: Date,
  now: Date,
  timeZone: string | null,
): LastInboundFact | null {
  const elapsedMs = now.getTime() - inboundAt.getTime();
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  const minutesAgo = Math.floor(elapsedMs / 60_000);
  if (minutesAgo < LAST_INBOUND_MARK_MINUTES) return null;
  if (timeZone === null) return { minutesAgo, overnight: null, yesterday: null };
  return {
    minutesAgo,
    overnight: isWithinQuietHours(
      inboundAt,
      timeZone,
      PROACTIVE_QUIET_HOURS.start,
      PROACTIVE_QUIET_HOURS.end,
    ),
    yesterday: dayKeyIn(inboundAt, timeZone) < dayKeyIn(now, timeZone),
  };
}

/**
 * An item code could not read is unknown to the model, never false. Lit (VIL-721),
 * `known` names exactly the items of the lit walk, so Gmail and the calendar are not
 * shown as two open items beside the one Google link. Dark, it is the checklist as
 * code built it, byte for byte.
 */
function knownForModel(
  checklist: OnboardingChecklist | null,
  unread: readonly OnboardingItem[] | undefined,
): Partial<Record<OnboardingItem, boolean | null>> | null {
  if (!checklist) return checklist;
  const lit = threadOnboardingV2Enabled();
  if (!unread || unread.length === 0) {
    if (!lit) return checklist;
    return Object.fromEntries(THREAD_V2_ORDER.map((item) => [item, checklist[item] === true]));
  }
  return Object.fromEntries(
    onboardingOrder().map((item) => [
      item,
      unread.includes(item) ? null : lit ? checklist[item] === true : checklist[item],
    ]),
  );
}

/** The checklist item this step is asking, when the walk is lit. */
function itemForStep(step: FriendStep): OnboardingItem | null {
  switch (step) {
    case 'place':
    case 'place_card':
      return 'postal';
    case 'kids_names':
      return 'kids';
    case 'ages':
      return 'ages';
    case 'names':
    case 'name_confirm':
    case 'name_reply':
      return 'name';
    case 'email':
      return 'gmail';
    case 'calendar':
      return 'calendar';
    case 'schedule':
      return 'schedule';
    case 'coparent':
      return 'coparent';
    case 'google':
      return 'google';
    case 'activities':
      return 'activities';
    default:
      return null;
  }
}

function alsoOpenAfter(
  answering: OnboardingItem | null,
  missing: readonly OnboardingItem[] | null,
): OnboardingItem | null {
  if (!missing || missing.length === 0) return null;
  if (!answering) return missing[0] ?? null;
  const index = missing.indexOf(answering);
  if (index >= 0) return missing[index + 1] ?? null;
  return missing[0] ?? null;
}

const ACCESS_ITEMS = new Set<OnboardingItem>(['gmail', 'calendar', 'google']);

function closedAccessOf(input: Pick<FriendVoiceInput, 'closed'>): readonly OnboardingItem[] {
  return input.closed ?? [];
}

function isAccessClosed(
  input: Pick<FriendVoiceInput, 'closed'>,
  item: OnboardingItem | null,
): boolean {
  return item != null && closedAccessOf(input).includes(item);
}

function captureClosesAccess(capture: OnboardingCapture, item: OnboardingItem): boolean {
  if (item === 'gmail') return capture.connectGmail === false || capture.gmailLater === true;
  if (item === 'calendar')
    return capture.connectCalendar === false || capture.calendarLater === true;
  if (item === 'google') return capture.connectGoogle === false || capture.googleLater === true;
  return false;
}

function captureYesToAccess(capture: OnboardingCapture, item: OnboardingItem): boolean {
  if (item === 'gmail') return capture.connectGmail === true;
  if (item === 'calendar') return capture.connectCalendar === true;
  if (item === 'google') return capture.connectGoogle === true;
  return false;
}

function closeAccessCapture(capture: OnboardingCapture, item: OnboardingItem): OnboardingCapture {
  if (item === 'gmail') return { ...capture, connectGmail: false, gmailLater: true };
  if (item === 'calendar') return { ...capture, connectCalendar: false, calendarLater: true };
  if (item === 'google') return { ...capture, connectGoogle: false, googleLater: true };
  return capture;
}

/**
 * Lit. A no, a later, or a skip to the outstanding access ask closes that item
 * in the capture, even when the model did not set the field. A question they
 * asked, or a yes, leaves it open.
 */
export function closeAccessOnNo(
  capture: OnboardingCapture,
  input: FriendVoiceInput,
  composed: Pick<FriendComposed, 'parentQuestion'>,
): OnboardingCapture {
  if (!intakeKatWalkEnabled()) return capture;
  const item = input.lastAsk ?? null;
  if (!item || !ACCESS_ITEMS.has(item)) return capture;
  if (composed.parentQuestion === true) return capture;
  // A message that gives a fact (a child, a place, their name, a schedule) is not a no.
  if (
    capture.children.length > 0 ||
    capture.postalCode != null ||
    capture.city != null ||
    capture.parentName != null ||
    capture.scheduleAdds.length > 0
  ) {
    return capture;
  }
  if (captureYesToAccess(capture, item)) return capture;
  if (captureClosesAccess(capture, item) || isAccessClosed(input, item)) return capture;
  return closeAccessCapture(capture, item);
}

function draftReopensClosed(
  input: FriendVoiceInput,
  capture: OnboardingCapture,
  composed: FriendComposed,
): boolean {
  if (!intakeKatWalkEnabled()) return false;
  const closed = new Set<OnboardingItem>([
    ...closedAccessOf(input),
    ...(captureClosesAccess(capture, 'gmail') ? (['gmail'] as const) : []),
    ...(captureClosesAccess(capture, 'calendar') ? (['calendar'] as const) : []),
    ...(captureClosesAccess(capture, 'google') ? (['google'] as const) : []),
  ]);
  if (closed.size === 0) return false;
  const offered = composed.connectorsOffered ?? [];
  if (closed.has('gmail') && offered.includes('gmail')) return true;
  if (closed.has('calendar') && offered.includes('calendar')) return true;
  // A parent question on this turn may still need an answer. Only a draft that
  // asks while they are not asking is a re-open of the closed item.
  if (composed.asks === true && composed.parentQuestion !== true) {
    const stepItem = itemForStep(input.step);
    if (stepItem && closed.has(stepItem)) return true;
  }
  return false;
}

/**
 * The user message one onboarding compose sends. Flag off: the full state JSON.
 * Flag on: the live append path, including earlier contents on a later turn.
 */
export function intakeComposerAppend(input: FriendVoiceInput): {
  priorMessages: IntakePromptMessage[];
  userMessage: string;
  currentJson: string;
} {
  const current = friendVoiceContext(input);
  const currentJson = JSON.stringify(current);
  if (!intakeAppendPromptEnabled()) {
    return { priorMessages: [], userMessage: currentJson, currentJson };
  }
  const append = intakeAppendMessages({
    prior: input.priorIntakePrompt ?? [],
    lastStateJson: input.priorIntakeState ?? null,
    current,
    currentJson,
  });
  return { ...append, currentJson };
}

/** What the model is handed. No link, no family id, no phone. */
export function friendVoiceContext(input: FriendVoiceInput): unknown {
  const offered = offeredKidName(input);
  const checklist = input.checklist ?? null;
  const now = input.now ?? null;
  const today = now ? dayKeyIn(now, familyZone(input)) : null;
  const closed = intakeKatWalkEnabled() ? closedAccessOf(input) : [];
  const rawMissing = checklist ? onboardingMissing(checklist) : null;
  const missing = rawMissing ? rawMissing.filter((item) => !closed.includes(item)) : null;
  // Lines carry their number, so an add points at the line the parent meant and
  // not at a zero-based array position.
  const numbered = input.findLines.map((text, index) => numberedFindLine(text, index + 1));
  let from = 0;
  const groups = input.findGroups
    ? input.findGroups.map((group) => {
        const lines = group.lines.map((text) => {
          from += 1;
          return numberedFindLine(text, from);
        });
        return { category: group.category, lines };
      })
    : null;
  // The parent's words decide the reply's language (#868). A stored tag is for a
  // message Hale sends on its own; beside their words it only pulled the retry
  // into French for an English parent (VIL-538).
  const theirWords = input.parentWords.trim().length > 0;
  const french = copyLanguage(input.language) === 'fr';
  return {
    step: input.step,
    languageHint: theirWords ? null : certainLanguageHint(input.language),
    // tu/vous is French-only; sent bare it pulled English and Chinese hellos into French.
    // A group's vous is the thread's, so it stays beside their words.
    ...(french && (!theirWords || input.address === 'vous') ? { address: input.address } : {}),
    introduce: input.introduce,
    parentWords: input.parentWords,
    // A message Hale sends on its own (after a connect, a card) answers nothing.
    ...(input.parentWords.trim().length === 0
      ? {
          occasion: 'your own message: the parent has not written since your last text',
        }
      : {}),
    // Hours later, or the next morning: the wait, as facts. A just-arrived text omits it.
    ...(input.lastInbound ? { lastInbound: input.lastInbound } : {}),
    recentTurns: input.recentTurns,
    order: [...onboardingOrder()],
    known: knownForModel(checklist, input.unread),
    missing,
    // Lit only. Dark does not grow the prompt with a closed list.
    ...(intakeKatWalkEnabled() && closed.length > 0 ? { closed } : {}),
    ...(intakeKatWalkEnabled() && input.lastAsk ? { lastAsk: input.lastAsk } : {}),
    ...(intakeKatWalkEnabled() && input.holdOffers === true ? { holdOffers: true } : {}),
    // A lone word may be the kids' name, even while the checklist still has the place first.
    // A greeting is not a name. Any other lone word is kept as the child's name.
    // Lit, `answering` is the thing this step (and Hale's last ask) is about, even when
    // an earlier optional item is still in `missing`. Dark keeps missing[0] so a
    // recorded prompt keeps its bytes.
    answering: ASKS_NOTHING.has(input.step)
      ? null
      : offered
        ? 'kids'
        : intakeKatWalkEnabled()
          ? (itemForStep(input.step) ?? missing?.[0] ?? null)
          : (missing?.[0] ?? null),
    reading: offered
      ? `parentWords is one word (${offered}). If it is a greeting, it is not a child's name. Otherwise it is the child's name, including an unusual name: keep it in children and warmly acknowledge it as the child's name, not as the person you are texting. Do not address them by that name. Do not ask the child's name again, and do not ask what to call the parent. Gently pick up one opener item that is still unanswered, the age or the city, and ask that one question. Continuing an unanswered opener item is not a re-ask. A re-ask is asking for something they already gave. If the city and the ages are both already known, do not ask either. This reading wins on this turn, including over a later note that would ask the kids' names or treat the unanswered city or age as already answered.`
      : readingForModel(input),
    // Lit, a field named `next` is spoken as "Next up". The same item rides as
    // `alsoOpen`, after `answering`. Dark keeps `next` so a recorded prompt keeps its bytes.
    ...(intakeKatWalkEnabled()
      ? {
          // A no to the outstanding access ask is this reply; the next item waits.
          alsoOpen:
            ASKS_NOTHING.has(input.step) ||
            input.holdOffers === true ||
            (input.lastAsk != null && input.lastAsk === itemForStep(input.step))
              ? null
              : alsoOpenAfter(offered ? 'kids' : (itemForStep(input.step) ?? null), missing),
        }
      : { next: ASKS_NOTHING.has(input.step) ? null : (missing?.[1] ?? null) }),
    facts: {
      placeLabel: input.placeLabel,
      ...(input.findArea ? { findArea: input.findArea } : {}),
      // The town a ZIP is. Absent when this message has no ZIP, so other turns keep their bytes.
      ...(input.zipTown ? { zipTown: input.zipTown } : {}),
      ...(input.placeAmbiguous ? { placeAmbiguous: true } : {}),
      ...(input.catalogOutside ? { catalogOutside: input.catalogOutside } : {}),
      // Absent unless set, so a turn without it keeps its prompt bytes.
      ...(input.coarseCodeAsked === true ? { coarseCodeAsked: true } : {}),
      agesLabel: input.agesLabel,
      ageMonths: input.ageMonths,
      children: input.children ?? null,
      findLines: numbered,
      ...(input.search ? { search: input.search } : {}),
      ...(input.findPending === true ? { findPending: true } : {}),
      findGroups: groups,
      activity: input.activity,
      day: input.day,
      parentName: input.parentName,
      parentRole: input.parentRole ?? null,
      coParentRoleLikely: likelyCoParentRole(input.parentRole),
      connector: input.connector ?? null,
      granted: input.granted ?? null,
      synced: syncedForModel(input),
      today: today ? { date: today, label: dayLabel(today, input.language) } : null,
      upcomingDays:
        input.step === 'schedule' && now
          ? upcomingDays(now, familyZone(input), input.language)
          : null,
      scheduled: input.scheduled ?? [],
      // Code puts the join data under the reply; the model only knows it is there.
      // Flag off is today's phrase. Flag on names the choice and never a phrase to text.
      coparentJoin: coparentStepOffersLink()
        ? input.coparentLink
          ? coparentJoinFact(input.coparentPage ?? null)
          : null
        : input.coparentJoin
          ? linqGroupOnboardingV2Enabled()
            ? {
                below:
                  'when coparentGroupMode is existing, the number on its own line under the reply',
                how: 'they add Hale to the iMessage group they already have, or Hale starts a new one. A plain yes names neither. An MMS, Android, or green-bubble group cannot add this number.',
              }
            : {
                below: 'the number and a short phrase, on their own lines',
                how: 'start a group text with the other parent and the number below, then send the phrase below in it',
              }
          : null,
      coparentGroup: input.coparentGroup ?? null,
      ...(input.currency ? { currency: input.currency } : {}),
      ...(input.photo ? { photo: photoForModel(input.photo) } : {}),
      // Absent when not in play, so a turn with no group in it keeps its prompt bytes.
      ...(input.householdGroup ? { householdGroup: input.householdGroup } : {}),
      // Who runs Hale is for when they ask; otherwise the founder's name is
      // one more name the model could take for the parent's.
      identity: input.introduce || input.identityAsked ? HALE_IDENTITY : null,
      // The Kat walk leaves the access script off, so a recorded prompt keeps its
      // bytes. The one Google link is the ask that answers what connecting does,
      // so those facts stay on that turn even while the Kat walk is on. Dark, the
      // lines stay on the connector ask.
      access:
        threadOnboardingV2Enabled() && input.step === 'google'
          ? { true: GOOGLE_ACCESS_FACTS, untrue: ACCESS_UNTRUE }
          : intakeKatWalkEnabled()
            ? null
            : input.step === 'email' || input.step === 'calendar'
              ? { true: ACCESS_FACTS[input.step], untrue: ACCESS_UNTRUE }
              : input.step === 'google'
                ? { true: GOOGLE_ACCESS_FACTS, untrue: ACCESS_UNTRUE }
                : null,
      // VIL-721. Lit only, so a dark turn keeps its prompt bytes: what the kids
      // already do (kept from earlier turns), and on the one-link ask, what the
      // link is and the Google screen in front of it.
      ...(input.kidActivities ? { kidActivities: input.kidActivities } : {}),
      ...(input.healthFacts && input.healthFacts.length > 0
        ? { healthFacts: input.healthFacts }
        : {}),
      ...(googleScreenInFacts(input.step) ? { googleLink: GOOGLE_LINK_FACTS } : {}),
      // Only a Google-step turn answering an ask already sent, so other turns keep their bytes.
      ...(answeringSentGoogleAsk(input) ? { googleAskAnswer: GOOGLE_ASK_ANSWER } : {}),
      // Only after the model captured that the baby has not arrived, so other turns keep their bytes.
      ...(input.expecting === true ? { expecting: EXPECTING_BEFORE_CITY } : {}),
      // Absent unless this turn already read the city's page, so other turns keep their bytes.
      ...(input.registrationOpening
        ? {
            registrationOpening: input.registrationOpening,
            openingStatesDate: input.openingStatesDate === true,
          }
        : {}),
      // Set only after Hale has already asked what they do, so other turns keep their bytes.
      ...(activitiesAlreadyStored(input.recentTurns) ||
      input.activitiesAsked === true ||
      Boolean(input.findAsk?.trim())
        ? { activitiesAsked: true }
        : {}),
      ...(kidsNameAlreadyStored(input.recentTurns, input.kidsNameAsked)
        ? { kidsNameAsked: true }
        : {}),
      ...(input.findAsk ? { findAsk: input.findAsk } : {}),
      ...(input.findKeywords && input.findKeywords.length > 0
        ? { findKeywords: input.findKeywords }
        : {}),
      ...(input.findWindow ? { findWindow: input.findWindow } : {}),
      ...(input.findArea ? { findArea: input.findArea } : {}),
      ...(input.findExclude && input.findExclude.length > 0
        ? { findExclude: input.findExclude }
        : {}),
      ...(input.findPreferCheap === true ? { findPreferCheap: true } : {}),
      ...(input.findShortCommitment === true ? { findShortCommitment: true } : {}),
      ...(input.findPreferTransit === true ? { findPreferTransit: true } : {}),
      ...(input.findTimeOfDay ? { findTimeOfDay: input.findTimeOfDay } : {}),
      ...(input.findDay ? { findDay: input.findDay } : {}),
      ...(typeof input.findMaxPrice === 'number' ? { findMaxPrice: input.findMaxPrice } : {}),
      ...(input.findAvoidMidday === true ? { findAvoidMidday: true } : {}),
    },
    ...(input.retry ? { retry: input.retry } : {}),
  };
}

const PLAIN_YES =
  /^(?:ok(?:ay)?(?: fine| sure)?|fine|sure(?: thing)?|yes(?: please)?|yeah|yep|yup|go ahead|sounds good|let['’]?s do it|do it|oui|d['’]accord|ok d['’]accord)[.!]*$/i;
const NOT_A_NAME = /^(?:no|nope|nah|hi|hey|hello)$/i;

/**
 * VIL-948. A whole message that is one word, while the kids' names are still open.
 * The model decides whether that word is a name. "Yes" and a short English greeting
 * already on the existing list are not offered. Dark, and once the kids are named,
 * this is null so the context keeps its bytes.
 */
export function offeredKidName(
  input: Pick<FriendVoiceInput, 'parentWords'> & {
    checklist?: Pick<OnboardingChecklist, 'kids'> | null;
  },
): string | null {
  if (!firstTextFriendReadEnabled()) return null;
  if (input.checklist?.kids === true) return null;
  const trimmed = input.parentWords.trim().replace(/[.!]+$/u, '');
  if (!/^\p{L}[\p{L}'’-]*$/u.test(trimmed)) return null;
  if (PLAIN_YES.test(trimmed) || NOT_A_NAME.test(trimmed)) return null;
  return trimmed;
}
const LONE_NAME = /^\p{Lu}[\p{L}'’-]+(?:\s\p{Lu}[\p{L}'’-]+)?[.!]?$/u;
const YES_ITEMS = new Set<OnboardingItem>(['gmail', 'calendar', 'coparent']);

function answeringItem(input: FriendVoiceInput): OnboardingItem | null {
  if (ASKS_NOTHING.has(input.step) || !input.checklist) return null;
  return onboardingMissing(input.checklist)[0] ?? null;
}

/**
 * The open name ask, as the name-capture reader hands it to the model. The ask
 * is the structured `answering` fact; no Hale turn is written here. `stored` is
 * the family's onboarding checklist; null when it cannot be read, and then every
 * item but the name is unknown and nothing else is asked.
 */
export function nameAskVoiceInput(
  parentWords: string,
  language: ReplyLanguage | null,
  stored: OnboardingChecklist | null,
): FriendVoiceInput {
  const unread = stored ? [] : onboardingOrder().filter((item) => item !== 'name');
  // Every item but the name counts as answered, the VIL-721 ones included, so the lit
  // walk does not read an unknown activities or Google item as the open ask. Dark,
  // `known` is projected onto today's order (unread is set), so its bytes hold.
  const checklist = stored
    ? { ...stored, name: false }
    : (Object.fromEntries(
        [...ONBOARDING_ORDER, ...THREAD_V2_ORDER].map((item) => [item, item !== 'name']),
      ) as OnboardingChecklist);
  return {
    step: 'names',
    language,
    address: 'tu',
    introduce: false,
    parentWords,
    recentTurns: [],
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    children: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    checklist,
    ...(unread.length > 0 ? { unread } : {}),
  };
}

/**
 * What code can read from the parent's words without the model: a lone name
 * after the name ask, or a plain yes to a connector or the group chat. The
 * model is told, and the capture is held to it. A model `nameDeclined` is not
 * replaced by that lone name.
 */
export function parentReading(
  input: FriendVoiceInput,
): { kind: 'name'; name: string } | { kind: 'yes'; item: OnboardingItem } | null {
  const words = input.parentWords.trim();
  const item = answeringItem(input);
  if (!item) return null;
  // A plain "ok" answers only when the previous reply's model field said it asked.
  // A question mark in that text, in any script, is not the signal.
  const lastHale = [...input.recentTurns].reverse().find((turn) => turn.role === 'hale');
  if (lastHale?.asked !== true) return null;
  if (item === 'name' && LONE_NAME.test(words)) {
    const name = words.replace(/[.!]+$/u, '');
    const kids = (input.children ?? []).map((kid) => (kid.name ?? '').toLowerCase());
    if (!kids.includes(name.toLowerCase())) return { kind: 'name', name };
  }
  const yesItem =
    YES_ITEMS.has(item) || (item === 'schedule' && (input.scheduled ?? []).length > 0);
  if (yesItem && PLAIN_YES.test(words.replace(/,/g, ''))) return { kind: 'yes', item };
  return null;
}

function readingForModel(input: FriendVoiceInput): string | null {
  // Lit, the model decides a yes and a lone name. A code reading would be the word list.
  if (friendVoiceModelFieldsEnabled()) return null;
  const reading = parentReading(input);
  if (!reading) return null;
  return reading.kind === 'name'
    ? `parentWords is their name (${reading.name}): it answers the name ask`
    : `parentWords is a yes to ${reading.item}`;
}

/**
 * The group the model read. Flag off clears it, so a yes stays today's new-group
 * claim. Flag on keeps the model's enum and never a regex, and never defaults a
 * plain yes to the group they already have. An existing group only counts when
 * this chat can hold the iMessage number. MMS and a green bubble cannot, so an
 * existing-group reading becomes a new group Hale starts.
 */
function withGroupMode(
  capture: OnboardingCapture,
  input: FriendVoiceInput,
  cardRides: (step: FriendStep) => boolean,
): OnboardingCapture {
  if (!linqGroupOnboardingV2Enabled() || capture.coparentGroup !== true) {
    return { ...capture, coparentGroupMode: null };
  }
  if (coparentStepOffersLink()) return withCoparentLink(capture, input, cardRides);
  const mode =
    capture.coparentGroupMode === 'existing' || capture.coparentGroupMode === 'new'
      ? capture.coparentGroupMode
      : null;
  if (mode === 'existing' && input.coparentJoin == null) {
    return { ...capture, coparentGroupMode: 'new' };
  }
  return { ...capture, coparentGroupMode: mode };
}

/**
 * A yes is an answer only when the model reads it as the join link, so the step stays open
 * for anything else they want, a group included. The page goes under the reply that takes
 * the pick, so a pick waits for its turn: when the co-parent item is the one left to ask
 * after the rest of this message, or when they end the asking. A reply a connector card
 * carries has no line under it, and neither has one that takes a yes to a connector.
 */
function withCoparentLink(
  capture: OnboardingCapture,
  input: FriendVoiceInput,
  cardRides: (step: FriendStep) => boolean,
): OnboardingCapture {
  const open = { ...capture, coparentGroup: null, coparentGroupMode: null };
  const pageGoes =
    input.coparentLink === true &&
    input.coparentPage !== undefined &&
    (capture.stopAsking || coparentIsClosed(input) || coparentIsLeft(input, open)) &&
    !saysYesToAConnector(input, capture) &&
    !cardRides(judgeInputFor(input, capture).step);
  return pageGoes && capture.coparentGroupMode === 'link' ? capture : open;
}

/** Told no before, or their group is claimed: the item has no turn to wait for. */
function coparentIsClosed(input: FriendVoiceInput): boolean {
  return input.checklist?.coparent === true;
}

/** A yes this message gives, so its card is the next thing to send. */
function saysYesToAConnector(input: FriendVoiceInput, capture: OnboardingCapture): boolean {
  return (
    (capture.connectGoogle === true && input.checklist?.google === false) ||
    (capture.connectGmail === true && input.checklist?.gmail === false) ||
    (capture.connectCalendar === true && input.checklist?.calendar === false)
  );
}

/** Nothing else is left to ask. The ladder's last message carries no checklist. */
function coparentIsLeft(input: FriendVoiceInput, capture: OnboardingCapture): boolean {
  if (!input.checklist) return true;
  const left = onboardingMissing(checklistAfter(input.checklist, capture));
  return left.every((item) => item === 'coparent');
}

/**
 * A question is not a yes. The model says so with `parentQuestion`; a question
 * mark in the parent's words, in any script, is not the signal.
 */
function noYesInAQuestion(capture: OnboardingCapture, parentQuestion: boolean): OnboardingCapture {
  if (!parentQuestion) return capture;
  return {
    ...capture,
    connectGmail: capture.connectGmail === true ? null : capture.connectGmail,
    connectCalendar: capture.connectCalendar === true ? null : capture.connectCalendar,
    coparentGroup: capture.coparentGroup === true ? null : capture.coparentGroup,
    // VIL-721. Present only on a lit capture, so a dark one keeps its shape.
    ...(capture.connectGoogle !== undefined
      ? { connectGoogle: capture.connectGoogle === true ? null : capture.connectGoogle }
      : {}),
  };
}

/**
 * The turn that records reminders confirms them; the schedule closes on the
 * parent's next message, so their "sounds good" to the confirmation is not
 * read as a yes to the question after it.
 */
function settleSchedule(capture: OnboardingCapture): OnboardingCapture {
  return capture.scheduleAdds.length > 0 && capture.scheduleDone
    ? { ...capture, scheduleDone: false }
    : capture;
}

/**
 * A yes or a lone name, from the model's fields. Held only when Hale's last reply
 * said it asked. A question mark in either text is not the signal.
 */
function withModelReading(
  capture: OnboardingCapture,
  input: FriendVoiceInput,
  composed: FriendComposed,
): OnboardingCapture {
  const item = answeringItem(input);
  if (!item) return capture;
  const lastHale = [...input.recentTurns].reverse().find((turn) => turn.role === 'hale');
  if (lastHale?.asked !== true) return capture;
  if (item === 'name') {
    const name = composed.messageOnlyName?.trim() ?? '';
    if (!name) return capture;
    if (capture.nameDeclined || capture.nameTakenBack) return capture;
    const kids = (input.children ?? []).map((kid) => (kid.name ?? '').toLowerCase());
    if (capture.parentName || kids.includes(name.toLowerCase())) return capture;
    return { ...capture, parentName: name };
  }
  // VIL-721. The one Google item is answered by a yes too, read from the model's
  // fields only (it is not in YES_ITEMS, so the dark word-list reader never sees it).
  const yesItem =
    YES_ITEMS.has(item) ||
    item === 'google' ||
    (item === 'schedule' && (input.scheduled ?? []).length > 0);
  // Consent needs an explicit "not a question". A missing parentQuestion is not that.
  if (!yesItem || composed.messageIsYes !== true || composed.parentQuestion !== false)
    return capture;
  if (item === 'gmail') return { ...capture, connectGmail: true, gmailLater: false };
  if (item === 'calendar') return { ...capture, connectCalendar: true, calendarLater: false };
  if (item === 'google') return { ...capture, connectGoogle: true, googleLater: false };
  if (item === 'schedule') return { ...capture, scheduleDone: true };
  return { ...capture, coparentGroup: true };
}

/** Lit, an omitted decision field is a failed reply. A default would be a guess. */
function modelFieldsMissing(composed: FriendComposed): boolean {
  const name = composed.messageOnlyName;
  return (
    typeof composed.asksCount !== 'number' ||
    !Number.isInteger(composed.asksCount) ||
    composed.asksCount < 0 ||
    typeof composed.asksName !== 'boolean' ||
    typeof composed.speaksAsParent !== 'boolean' ||
    typeof composed.joinInProse !== 'boolean' ||
    typeof composed.messageIsYes !== 'boolean' ||
    !(name === null || typeof name === 'string') ||
    typeof composed.questionBeforeList !== 'boolean'
  );
}

/** The capture, held to what code read for certain. */
function withReading(capture: OnboardingCapture, input: FriendVoiceInput): OnboardingCapture {
  const reading = parentReading(input);
  if (!reading) return capture;
  if (reading.kind === 'name') {
    // A take-back or a lasting no is the model's. A lone capital word does not replace it.
    if (capture.nameDeclined || capture.nameTakenBack) return capture;
    const kids = (input.children ?? []).map((kid) => (kid.name ?? '').toLowerCase());
    if (capture.parentName || kids.includes(reading.name.toLowerCase())) return capture;
    return { ...capture, parentName: reading.name };
  }
  if (reading.item === 'gmail') return { ...capture, connectGmail: true, gmailLater: false };
  if (reading.item === 'calendar') {
    return { ...capture, connectCalendar: true, calendarLater: false };
  }
  // "Sounds good" to the reminders just confirmed closes the schedule.
  if (reading.item === 'schedule') return { ...capture, scheduleDone: true };
  return { ...capture, coparentGroup: true };
}

/**
 * The family's zone, for a dated fact. A dated fact with no zone would be said on
 * someone else's clock: a caller bug, not a reply to write.
 */
function familyZone(input: FriendVoiceInput): string {
  if (!input.timeZone) throw new Error('friend voice: dated facts need the family time zone');
  return input.timeZone;
}

/** Labels the model may quote. Both languages are slots, so a French reply can name samedi. */
function syncedForModel(input: FriendVoiceInput): unknown {
  const synced = input.synced;
  if (!synced) return null;
  return {
    read: synced.read,
    calendar: synced.calendar.map((item) => ({
      title: item.title,
      when: ahaWhenLabel(item.start, item.allDay, familyZone(input), input.language),
      clock: item.allDay ? null : ahaClockLabel(item.start, familyZone(input)),
      location: item.location,
      declined: item.declined,
    })),
    email: synced.email.map((item) => ({
      subject: item.subject,
      fromName: item.fromName,
      when: item.receivedAt
        ? ahaWhenLabel(item.receivedAt, false, familyZone(input), input.language)
        : null,
      snippet: item.snippet,
    })),
    overlaps: synced.overlaps,
  };
}

/** "18:30" on a line is "6:30" in a text; the same time, said the usual way. */
function twelveHourTimes(line: string): string[] {
  return [...line.matchAll(/\b(\d{1,2}):(\d{2})\b/gu)].flatMap((match) => {
    const hour = Number(match[1]);
    return hour > 12 && hour < 24 ? [`${hour - 12}:${match[2]}`] : [];
  });
}

export function friendFactSlots(input: FriendVoiceInput, link?: string | null): string[] {
  const slots = [input.parentWords, input.agesLabel ?? '', input.placeLabel ?? ''];
  for (const turn of input.recentTurns) slots.push(turn.body);
  for (const line of input.findLines) slots.push(line, ...twelveHourTimes(line));
  for (const group of input.findGroups ?? []) {
    for (const line of group.lines) slots.push(line, ...twelveHourTimes(line));
    for (const page of group.pages ?? []) if (page) slots.push(page);
  }
  for (const months of input.ageMonths) slots.push(String(months));
  if (input.activity) slots.push(input.activity);
  if (input.day) slots.push(input.day);
  if (input.parentName) slots.push(input.parentName);
  if (input.catalogOutside) slots.push(input.catalogOutside, 'Toronto', 'City of Toronto');
  if (input.connector === 'gcal') slots.push('calendar', 'calendrier');
  if (input.connector === 'gmail') slots.push('gmail', 'Gmail');
  // VIL-721. The one link connects both, and the screen in front of it is a fact the
  // ask may name and quote; the activities the parent already gave are theirs.
  if (input.connector === 'google' || googleScreenInFacts(input.step)) {
    slots.push('calendar', 'calendrier', 'gmail', 'Gmail', ...GOOGLE_LINK_FACTS.connects);
    slots.push(GOOGLE_LINK_FACTS.screen.screen, GOOGLE_LINK_FACTS.screen.shownBy);
    slots.push(...GOOGLE_LINK_FACTS.screen.wayPast);
  }
  for (const item of input.kidActivities ?? []) {
    slots.push(item.activity);
    if (item.when) slots.push(item.when);
    if (item.child) slots.push(item.child);
  }
  for (const fact of input.healthFacts ?? []) slots.push(fact.summary);
  if (link) slots.push(link);
  if (input.registrationOpening) slots.push(input.registrationOpening);
  if (input.coparentJoin) slots.push(input.coparentJoin.line, input.coparentJoin.phrase);
  if (input.coparentLink) slots.push('Family page', 'page Famille');
  for (const item of input.scheduled ?? []) slots.push(item.title, item.when);
  if (input.now) {
    const zone = familyZone(input);
    for (const day of upcomingDays(input.now, zone, 'en')) slots.push(day.label);
    for (const day of upcomingDays(input.now, zone, 'fr')) slots.push(day.label);
  }
  for (const slot of syncedFactSlots(input)) slots.push(slot);
  slots.push(
    HALE_IDENTITY.company,
    HALE_IDENTITY.site,
    `https://${HALE_IDENTITY.site}`,
    HALE_IDENTITY.person,
    HALE_IDENTITY.contact,
  );
  return slots.filter((slot) => slot.length > 0);
}

/**
 * Every true way to say when a synced item is: the long label in both
 * languages, the weekday on its own, the day of the month ("17", "17th"),
 * the month, and the clock as "10:00", "10 am", "10am" and "10 h". The
 * judge is checking the fact, not the model's phrasing of it.
 */
export function instantFactSlots(start: string, allDay: boolean, timeZone: string): string[] {
  const slots: string[] = [];
  const instant = allDay ? new Date(`${start}T12:00:00Z`) : new Date(start);
  if (Number.isNaN(instant.getTime())) return slots;
  const zone = allDay ? 'UTC' : timeZone;
  for (const locale of ['en-CA', 'fr-CA']) {
    const parts = new Intl.DateTimeFormat(locale, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      timeZone: zone,
    }).formatToParts(instant);
    for (const part of parts) {
      if (part.type === 'weekday' || part.type === 'month') slots.push(part.value);
      if (part.type === 'day') {
        const day = Number(part.value);
        slots.push(
          part.value,
          `${part.value}th`,
          `${part.value}st`,
          `${part.value}nd`,
          `${part.value}rd`,
        );
        if (day === 1) slots.push('1er');
      }
    }
    slots.push(
      new Intl.DateTimeFormat(locale, {
        weekday: 'short',
        timeZone: zone,
      }).format(instant),
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        timeZone: zone,
      }).format(instant),
    );
  }
  if (!allDay) {
    const parts = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: false,
      timeZone,
    }).formatToParts(instant);
    const hour24 = Number(parts.find((part) => part.type === 'hour')?.value ?? Number.NaN);
    const minute = parts.find((part) => part.type === 'minute')?.value ?? '';
    if (!Number.isNaN(hour24) && minute) {
      const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
      const meridiem = hour24 < 12 ? 'am' : 'pm';
      const padded = String(hour24).padStart(2, '0');
      slots.push(`${padded}:${minute}`, `${hour24}:${minute}`, `${hour12}:${minute}`);
      slots.push(
        `${hour12} ${meridiem}`,
        `${hour12}${meridiem}`,
        `${hour12}:${minute} ${meridiem}`,
      );
      slots.push(`${hour12} ${meridiem === 'am' ? 'a.m.' : 'p.m.'}`);
      slots.push(
        `${padded} h ${minute}`,
        `${hour24} h ${minute}`,
        `${hour24}h${minute}`,
        `${hour24} h`,
      );
      if (minute === '00') slots.push(`${hour24}h`);
    }
  }
  return slots;
}

function syncedFactSlots(input: FriendVoiceInput): string[] {
  const synced = input.synced;
  if (!synced) return [];
  const slots: string[] = [];
  for (const item of synced.calendar) {
    const zone = familyZone(input);
    slots.push(item.title);
    if (item.location) slots.push(item.location);
    slots.push(ahaWhenLabel(item.start, item.allDay, zone, 'en'));
    slots.push(ahaWhenLabel(item.start, item.allDay, zone, 'fr'));
    const clock = item.allDay ? null : ahaClockLabel(item.start, zone);
    if (clock) slots.push(clock);
    slots.push(...instantFactSlots(item.start, item.allDay, zone));
  }
  for (const item of synced.email) {
    slots.push(item.subject);
    if (item.fromName) slots.push(item.fromName);
    if (item.snippet) slots.push(item.snippet);
    if (item.receivedAt) {
      const zone = familyZone(input);
      slots.push(ahaWhenLabel(item.receivedAt, false, zone, 'en'));
      slots.push(ahaWhenLabel(item.receivedAt, false, zone, 'fr'));
      const clock = ahaClockLabel(item.receivedAt, zone);
      if (clock) slots.push(clock);
      slots.push(...instantFactSlots(item.receivedAt, false, zone));
    }
  }
  return slots;
}

/**
 * A find line as the model sees it. The line's ref is lifted beside n, so
 * the square-bracket citation copies the ref and not the line number, which
 * reached parents as "[3]". A line with no ref keeps its earlier shape.
 */
export function numberedFindLine(text: string, n: number): { n: number; ref?: string; text: string } {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { ref?: unknown };
      if (typeof parsed.ref === 'string' && /^link-[0-9a-f]{6}$/i.test(parsed.ref)) {
        return { n, ref: parsed.ref, text };
      }
    } catch {
      // Not fields; the line is shown as written.
    }
  }
  return { n, text };
}

/**
 * Activities wait until ages are known. A week list is never the ages ask.
 */
export function friendWeekAction(agesKnown: boolean, _lineCount: number): 'skip' | 'ask_ages' {
  return agesKnown ? 'skip' : 'ask_ages';
}

export function numberedFindLines(lines: readonly string[], from = 1): string {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, index) => `${from + index}. ${line}`)
    .join('\n');
}

/**
 * Split model prose so the question can sit under a list. A question with no
 * earlier sentence stays whole, as the last line.
 */
export function peelFriendAsk(prose: string): { lead: string; ask: string } {
  const trimmed = prose.trim();
  const mark = trimmed.indexOf('?');
  if (mark < 0) return { lead: trimmed, ask: '' };
  const before = trimmed.slice(0, mark);
  let splitAt = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    const char = before[i];
    if (char === '.' || char === '!' || char === '\n') {
      splitAt = i;
      break;
    }
  }
  if (splitAt < 0) return { lead: '', ask: trimmed };
  return {
    lead: trimmed.slice(0, splitAt + 1).trim(),
    ask: trimmed.slice(splitAt + 1).trim(),
  };
}

/**
 * A find bubble the model already kept short stays as written. A longer one is
 * split at the model's own sentence ends into bubbles of about 80 characters
 * and at most two lines. A single sentence past that stays whole, and a bubble
 * that is only a URL stays whole. Nothing is dropped.
 */
export function splitFindShowText(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (absoluteHttpsUrl(trimmed) === trimmed) return [trimmed];
  const lineCount = (value: string) => value.split('\n').length;
  const fits = (value: string) => value.length <= KAT_BUBBLE_SOFT && lineCount(value) <= 2;
  if (fits(trimmed)) return [trimmed];
  const bubbles: string[] = [];
  let current = '';
  const push = () => {
    if (current) bubbles.push(current);
    current = '';
  };
  for (const line of trimmed.split(/\n+/u)) {
    const row = line.trim();
    if (!row) continue;
    for (const piece of sentencePieces(row)) {
      if (!current) {
        current = piece;
        continue;
      }
      const onNextLine = `${current}\n${piece}`;
      if (!current.includes('\n') && fits(onNextLine)) current = onNextLine;
      else {
        push();
        current = piece;
      }
    }
  }
  push();
  return bubbles;
}

/** One line, cut only at the model's sentence ends. A sentence past the limit stays whole. */
function sentencePieces(line: string): string[] {
  const sentences = sentencesOf(line);
  if (sentences.length <= 1) return [line];
  const pieces: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    const joined = current ? `${current} ${sentence}` : sentence;
    if (current && joined.length > KAT_BUBBLE_SOFT) {
      pieces.push(current);
      current = sentence;
    } else {
      current = joined;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

/**
 * The activity map as bubbles, every one written by the model: the opener,
 * then the bubble it wrote for each group, in group order. A group with no
 * lines has no bubble; speakFriend refuses a map short of any other group.
 * Code adds no numbers and no lines. A long bubble is split at sentence ends
 * before it is sent; a page URL stays its own bubble.
 */
export function assembleFindShowBubbles(
  opener: string,
  groups: readonly FriendFindGroup[],
  leads: readonly string[] | null | undefined,
): string[] {
  const bubbles: string[] = [];
  for (const piece of splitFindShowText(opener)) bubbles.push(piece);
  groups.forEach((group, index) => {
    if (!group.lines.some((line) => line.trim().length > 0)) return;
    const written = (leads?.[index] ?? '').trim();
    for (const piece of splitFindShowText(written)) bubbles.push(piece);
    for (const page of group.pages ?? []) {
      const pageUrl = absoluteHttpsUrl(page);
      if (pageUrl && !bubbles.includes(pageUrl)) bubbles.push(pageUrl);
    }
  });
  return bubbles;
}

export function assembleFriendBody(
  prose: string,
  input: Pick<FriendVoiceInput, 'language' | 'findLines' | 'listKind'>,
  link?: string | null,
  trailer?: string | null,
): string {
  const trimmed = prose.trim();
  const lines = input.findLines.map((line) => line.trim()).filter((line) => line.length > 0);
  let body = trimmed;
  if (lines.length > 0 && input.listKind !== 'none') {
    const { lead, ask } = peelFriendAsk(trimmed);
    const parts: string[] = [];
    if (lead.length > 0) parts.push(lead);
    const numbered = numberedFindLines(lines.slice(0, 3));
    if (numbered.length > 0) parts.push(numbered);
    if (ask.length > 0) parts.push(ask);
    body = parts.join('\n');
  }
  if (typeof trailer === 'string' && trailer.trim().length > 0) body = `${body}\n${trailer.trim()}`;
  if (typeof link === 'string' && link.startsWith('https://')) body = `${body}\n${link}`;
  return body;
}

function questionMarks(text: string): number {
  const prose = text.replace(/https?:\/\/\S+/g, '');
  return [...prose].filter((char) => QUESTION_MARKS.has(char)).length;
}

/** The parent wrote a question mark. The model's parentQuestion flag can miss a real ask. */
function parentWordsAsk(words: string): boolean {
  return questionMarks(words) > 0;
}

function parentAskedThisTurn(
  input: Pick<FriendVoiceInput, 'parentWords'>,
  parentAsked: boolean | undefined,
): boolean {
  return parentAsked === true || parentWordsAsk(input.parentWords);
}

function questionsBeyondFacts(body: string, facts: readonly string[]): number {
  const inFacts = facts.reduce((count, line) => count + questionMarks(line), 0);
  return questionMarks(body) - inFacts;
}

function mentionsOutsideSlots(text: string, pattern: RegExp, slots: readonly string[]): string[] {
  const found = text.match(pattern) ?? [];
  const unique = [...new Set(found.map((token) => token.toLowerCase()))];
  return unique.filter((token) => !slots.some((slot) => slot.toLowerCase().includes(token)));
}

/** "swimming" against a line that says "Swim", "camps" against "Day Camp", "storytime" against "Story Time". */
function activityStem(token: string): string {
  return token
    .toLowerCase()
    .replace(/[\s-]+/g, '')
    .replace(/(?:mming|ing|ies|es|s)$/u, (suffix) =>
      suffix === 'mming' ? 'm' : suffix === 'ies' ? 'i' : '',
    );
}

function activitiesOutsideSlots(text: string, slots: readonly string[]): string[] {
  const found = text.match(ACTIVITY_WORD) ?? [];
  const unique = [...new Set(found.map((token) => token.toLowerCase()))];
  const haystack = slots.map((slot) => slot.toLowerCase().replace(/[\s-]+/g, ''));
  return unique.filter((token) => {
    const stem = activityStem(token);
    return !haystack.some((slot) => slot.includes(token) || slot.includes(stem));
  });
}

const WEEKDAY_KEYS: Record<string, string[]> = {
  mon: ['mon', 'lundi'],
  tues: ['tue', 'tues', 'mardi'],
  wednes: ['wed', 'wednes', 'mercredi'],
  thurs: ['thu', 'thur', 'thurs', 'jeudi'],
  fri: ['fri', 'vendredi'],
  satur: ['sat', 'satur', 'samedi'],
  sun: ['sun', 'dimanche'],
  lundi: ['mon', 'lundi'],
  mardi: ['tue', 'tues', 'mardi'],
  mercredi: ['wed', 'wednes', 'mercredi'],
  jeudi: ['thu', 'thur', 'thurs', 'jeudi'],
  vendredi: ['fri', 'vendredi'],
  samedi: ['sat', 'satur', 'samedi'],
  dimanche: ['sun', 'dimanche'],
};

/** One spelling of a weekday, as a whole word or with "day" / "days" after it. */
function weekdayFormPresent(text: string, form: string): boolean {
  return new RegExp(`\\b${form}(?:days?|\\.|\\b)`, 'u').test(text);
}

/**
 * A weekday the reply names must be one a slot names too, in either language
 * or abbreviated the way a subject line does ("Thu Oct 8"). The day itself is
 * the fact; its spelling is not.
 */
function weekdaysOutsideSlots(text: string, slots: readonly string[]): string[] {
  const found = text.match(WEEKDAY) ?? [];
  const unique = [...new Set(found.map((token) => token.toLowerCase()))];
  const lowered = slots.map((slot) => slot.toLowerCase());
  return unique.filter((token) => {
    const key = Object.keys(WEEKDAY_KEYS).find((candidate) => token.startsWith(candidate));
    const forms = key ? WEEKDAY_KEYS[key] : undefined;
    if (!forms) return !lowered.some((slot) => slot.includes(token));
    return !lowered.some((slot) => forms.some((form) => weekdayFormPresent(slot, form)));
  });
}

/** A phone number in prose: code puts the real one under the reply, never the model. */
const PHONE = /\+?\d[\d\s().-]{8,}\d/u;

/** Capitalised words any reply may use: Hale's own names and the services it talks about. */
const ALLOWED_NAMES = new Set([
  'hale',
  'village',
  'technologies',
  'inc',
  'google',
  'gmail',
  'calendar',
  'imessage',
  'gta',
  // Hale's coverage, said when a place falls outside it.
  'toronto',
  'ontario',
  'advanced',
  'continue',
  // Days and months are checked as facts on their own (weekday and date checks).
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
  'oct',
  'nov',
  'dec',
  'sept',
  'sep',
]);

/**
 * A proper name the model wrote mid-sentence (a town, a school, a venue) that
 * is not in the facts or the parent's words. "That's the Dundas area" for an
 * postal code is a guess, and a guess said as fact.
 */
function namesOutsideSlots(text: string, slots: readonly string[]): string[] {
  const haystack = slots.join(' ').toLowerCase();
  const out = new Set<string>();
  for (const sentence of sentencesOf(text)) {
    const words = sentence.split(/[\s—–-]+/u);
    words.forEach((raw, index) => {
      if (index === 0) return;
      const word = raw.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '').replace(/['’]s$/u, '');
      if (!/^\p{Lu}\p{Ll}{2,}$/u.test(word)) return;
      const lower = word.toLowerCase();
      if (ALLOWED_NAMES.has(lower) || haystack.includes(lower)) return;
      out.add(word);
    });
  }
  return [...out];
}

/** Words in quotes are a claim of exact text (a phrase to send, a title): they must be given. */
function quotesOutsideSlots(text: string, slots: readonly string[]): string[] {
  const lowered = slots.map((slot) => slot.toLowerCase());
  return [...text.matchAll(/["“]([^"”\n]{2,60})["”]/gu)]
    .map((match) => (match[1] ?? '').trim())
    .filter(
      (quote) => quote.length > 0 && !lowered.some((slot) => slot.includes(quote.toLowerCase())),
    );
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The weekday of each month-and-day date the slots carry ("October 14" is a
 * Wednesday in 2026). Naming the true weekday of a given date is not invention.
 */
function weekdaysOfDates(slots: readonly string[], now: Date | undefined): string[] {
  const today = now ?? new Date();
  const out = new Set<string>();
  for (const slot of slots) {
    for (const match of slot.matchAll(
      /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/giu,
    )) {
      const month = MONTHS.indexOf((match[1] ?? '').toLowerCase());
      const day = Number(match[2]);
      if (month < 0 || day < 1 || day > 31) continue;
      // "Thu Oct 8" already names its day, so the calendar year is not a second one.
      const at = match.index ?? 0;
      const around = slot.slice(Math.max(0, at - 16), at + match[0].length + 16).toLowerCase();
      const named = Object.values(WEEKDAY_KEYS).some((forms) =>
        forms.some((form) => weekdayFormPresent(around, form)),
      );
      if (named) continue;
      let date = new Date(Date.UTC(today.getUTCFullYear(), month, day, 12));
      if (date.getTime() < today.getTime() - 60 * 86_400_000) {
        date = new Date(Date.UTC(today.getUTCFullYear() + 1, month, day, 12));
      }
      out.add(date.toLocaleDateString('en-CA', { weekday: 'long', timeZone: 'UTC' }));
    }
  }
  return [...out];
}

/** The one question ends the message. A URL or trailer code appended after it does not count. */
export function questionIsLast(body: string, trailer?: string | null): boolean {
  let withoutUrl = body.replace(/\nhttps:\/\/\S+\s*$/u, '').trim();
  if (trailer && withoutUrl.endsWith(trailer.trim())) {
    withoutUrl = withoutUrl.slice(0, withoutUrl.length - trailer.trim().length).trim();
  }
  const mark = withoutUrl.lastIndexOf('?');
  if (mark < 0) return false;
  if (withoutUrl.slice(mark + 1).trim().length > 0) return false;
  const before = withoutUrl
    .slice(0, mark)
    .split('\n')
    .filter((line) => !/^\d+\.\s/u.test(line.trim()));
  return !before.join('\n').includes('?');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A fact check on Hale's draft, not a reading of the parent: the model has
 * already marked this message as a take-back or a turned-down name
 * (`nameTakenBack`), and the draft still uses that whole message as a name
 * (quoted, capitalised, or ending a sentence). The parent's words are only the
 * literal compared against; nothing here decides what they meant.
 */
function replyAddressesByOtherName(reply: string, input: FriendVoiceInput): boolean {
  if (!input.nameTakenBack) return false;
  const message = input.parentWords.trim().replace(/[.!]+$/u, '');
  const folded = foldMessage(message);
  if (folded.length === 0) return false;
  for (const match of reply.matchAll(/["“«']\s*([^"”»']+?)\s*["”»']/gu)) {
    if (foldMessage(match[1] ?? '') === folded) return true;
  }
  const title = message.replace(/(^|\s)(\p{L})/gu, (_gap, space: string, letter: string) => {
    return `${space}${letter.toUpperCase()}`;
  });
  if (new RegExp(`(?<![\\p{L}\\p{M}])${escapeRegExp(title)}(?![\\p{L}\\p{M}])`, 'u').test(reply)) {
    return true;
  }
  const sentences = reply.split(/(?<=[.!?])\s+|\n+/u);
  for (const sentence of sentences) {
    const token =
      sentence
        .replace(/[.!?]+$/u, '')
        .trim()
        .split(/\s+/u)
        .at(-1) ?? '';
    if (foldMessage(token) === folded) return true;
  }
  return false;
}

/** "I'm Barton" from Hale, when Barton is the parent. */
function speaksAsParent(text: string, parentName: string | null | undefined): boolean {
  const name = parentName?.trim() ?? '';
  if (name.length < 2) return false;
  const pattern = new RegExp(
    `\\b(?:i['’]?m|i am|this is|it['’]?s|je suis|c['’]est)\\s+${escapeRegExp(name)}\\b`,
    'iu',
  );
  // "Barton's calendar" to Barton: Hale talks to the parent, not about them.
  const aboutThem = new RegExp(`\\b${escapeRegExp(name)}['’]s\\b`, 'iu');
  return pattern.test(text) || aboutThem.test(text);
}

export type FriendJudgeFailure =
  | 'privacy'
  | 'empty'
  | 'question'
  | 'banned'
  | 'compliance'
  | 'invented'
  | 'link'
  | 'registration_claim'
  | 'identity'
  | 'topic'
  | 'premature';

function trailerFacts(options: JudgeOptions): string[] {
  return options.trailer ? [options.trailer] : [];
}

/**
 * The link allow-list: the only words a reply's links may be. The fact slots ground names,
 * dates and places, but they hold third-party text (synced calendar titles and locations,
 * email subjects and snippets, listing lines, Hale's own earlier turns that repeated
 * them), so a link is never grounded by one. A link may be the one code handed this
 * bubble, Hale's own site, a line code appends under the prose, or a bare domain the
 * parent wrote. A scheme link from the parent's words is still refused: scheme words are
 * found in the handset reading, so a full-width ':' or '/' is a scheme too.
 */
function linkAllowList(input: FriendVoiceInput, options: JudgeOptions): string[] {
  const theirs = [
    input.parentWords,
    ...input.recentTurns.filter((turn) => turn.role === 'parent').map((turn) => turn.body),
  ].map((words) =>
    asHandsetReads(words)
      .split(/\s+/)
      .filter((word) => !word.includes('://'))
      .join(' '),
  );
  return [
    ...theirs,
    ...(options.link ? [options.link] : []),
    ...trailerFacts(options),
    ...(input.registrationOpening ? linksOutside(input.registrationOpening, []) : []),
    HALE_IDENTITY.site,
    `https://${HALE_IDENTITY.site}`,
    HALE_IDENTITY.contact,
    ...(input.findGroups ?? []).flatMap((group) => group.pages ?? []),
  ];
}

/**
 * `detail` is for the retry and may quote the draft. `kinds` is what a log may
 * carry: fixed codes, never the draft's words.
 */
export type FriendJudgeRefusal = {
  ok: false;
  reason: FriendJudgeFailure;
  detail?: string;
  kinds?: readonly string[];
  /** How many draft strings the judge matched. */
  count?: number;
};

/**
 * A parent question on the Google ask is answered before any offer is repeated.
 * The model says whether they asked (`parentQuestion`) and writes the answer
 * (`questionAnswer`). The answer comes first. It may span the opening bubbles,
 * because a short bubble can hold only part of it. An offer, if there is one,
 * comes after the answer. No word list: the check is the model's own field, and
 * that the reply finishes that answer before it asks.
 */
export function googleAnswerMiss(
  body: string,
  step: string,
  parentAsked: boolean,
  questionAnswer: string | null | undefined,
): 'answer_missing' | 'answer_not_first' | 'answer_asks' | null {
  if (!threadOnboardingV2Enabled() || step !== 'google') return null;
  const provided = questionAnswer !== undefined && questionAnswer !== null;
  const answer = provided ? questionAnswer.trim() : '';
  if (!parentAsked && answer.length === 0) return null;
  if (provided && answer.length === 0) return 'answer_missing';
  if (provided && /[?\uFF1F\u061F]/u.test(answer)) return 'answer_asks';
  const first = splitBlankLineBubbles(body)[0] ?? '';
  if (provided && !answerFinishesBeforeAsk(body, answer)) return 'answer_not_first';
  if (!provided && (first.length === 0 || /[?\uFF1F\u061F]/u.test(first))) return 'answer_missing';
  return null;
}

function findLineFields(line: string): { name?: string; price?: string; ref?: string } {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return {};
  try {
    const parsed = JSON.parse(trimmed) as { name?: unknown; price?: unknown; ref?: unknown };
    return {
      ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
      ...(typeof parsed.price === 'string' ? { price: parsed.price } : {}),
      ...(typeof parsed.ref === 'string' ? { ref: parsed.ref } : {}),
    };
  } catch {
    return {};
  }
}

function findLinesHaveNoPrice(lines: readonly string[]): boolean {
  if (lines.length === 0) return false;
  return lines.every((line) => {
    const price = findLineFields(line).price?.trim() ?? '';
    return price.length === 0;
  });
}

const FIND_REF_CITE = /\[\s*(link-[0-9a-f]{6})\s*\]/gi;

function citesFindRef(body: string, lines: readonly string[]): boolean {
  const refs = new Set(
    lines
      .map((line) => findLineFields(line).ref?.toLowerCase())
      .filter((ref): ref is string => Boolean(ref)),
  );
  if (refs.size === 0) return false;
  for (const match of body.matchAll(FIND_REF_CITE)) {
    const ref = match[1]?.toLowerCase();
    if (ref && refs.has(ref)) return true;
  }
  return false;
}

function replyHasUnpricedNextStep(
  body: string,
  lines: readonly string[],
  lastDitch = false,
): boolean {
  if (/[?\uFF1F\u061F]/u.test(body)) return true;
  // A class name, or a ref the send has not turned into that camp's URL, is not
  // the page. The URL itself is the next step when the reply asks nothing.
  if (hasLinkShape(body) && lines.some((line) => Boolean(findLineFields(line).ref))) return true;
  // Last-ditch already took the question out. The send turns a cited class ref
  // into that camp's URL, so the ref is the page on this path only.
  return lastDitch && citesFindRef(body, lines);
}

/** They asked, the find has no price, and the reply neither asks nor carries the class page. */
function unpricedFindMiss(body: string, input: FriendVoiceInput, options: JudgeOptions): boolean {
  if (!threadOnboardingV2Enabled() || options.parentAsked !== true) {
    return false;
  }
  if (options.allowUnpricedSend === true) return false;
  if (options.asksHalePrice === true) return false;
  if (!findLinesHaveNoPrice(input.findLines)) return false;
  // A question that is not about the stored find is answered on its own. The
  // unpriced next step is for a reply that names that find or cites its ref.
  if (!replyAboutStoredFind(body, input.findLines)) return false;
  return !replyHasUnpricedNextStep(body, input.findLines, options.lastDitch === true);
}

/** The reply names a stored class, or cites that class's ref. */
function replyAboutStoredFind(body: string, lines: readonly string[]): boolean {
  if (citesFindRef(body, lines)) return true;
  const lower = body.toLowerCase();
  return lines.some((line) => {
    const name = findLineFields(line).name?.trim() ?? '';
    return name.length >= 2 && lower.includes(name.toLowerCase());
  });
}

/** The answer may cross a bubble break. A question mark before it ends is asking first. */
function answerFinishesBeforeAsk(body: string, answer: string): boolean {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const reply = flat(body);
  const needle = flat(answer);
  if (needle.length === 0) return false;
  const at = reply.indexOf(needle);
  if (at < 0) return false;
  const questionAt = reply.search(/[?\uFF1F\u061F]/u);
  return questionAt < 0 || questionAt >= at + needle.length;
}

export function judgeFriendReply(
  body: string,
  input: FriendVoiceInput,
  options: JudgeOptions = {},
): { ok: true } | FriendJudgeRefusal {
  const trimmed = body.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  const nothing = bareNothingProblem(trimmed, input, options.saysNothing === true);
  if (nothing) {
    return { ok: false, reason: 'invented', detail: nothing, kinds: [nothing] };
  }
  // VIL-943. A printed date was handed, and the model says this reply claims
  // the page gives no opening date. The words are not scanned.
  if (input.openingStatesDate === true && options.deniesOpeningDate === true) {
    return {
      ok: false,
      reason: 'invented',
      detail: 'registration_unposted',
      kinds: ['registration_unposted'],
    };
  }
  const needed = ZERO_QUESTION_STEPS.has(input.step) ? 0 : 1;
  const groupLines = (input.findGroups ?? []).flatMap((group) => group.lines);
  const fields = friendVoiceModelFieldsEnabled();
  const asked = fields
    ? options.asksCount
    : questionsBeyondFacts(trimmed, [...input.findLines, ...groupLines, ...trailerFacts(options)]);
  if (fields && (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 0)) {
    return { ok: false, reason: 'question', detail: 'asks_count_missing' };
  }
  const receipt =
    (options.yesToLink === true && LINK_STEPS.has(input.step)) || options.scheduleRecorded === true;
  const parentAskedNow = parentAskedThisTurn(input, options.parentAsked);
  const answerFirst =
    (intakeKatWalkEnabled() || threadOnboardingV2Enabled()) && options.parentAsked === true;
  // A later question is not the decline. closedThis stays for the no itself.
  const closedThis = intakeKatWalkEnabled() && options.closedThis === true && !parentAskedNow;
  // After a no, a connect step still asks nothing. A find answer may ask one next question.
  const heldSetupAsk =
    intakeKatWalkEnabled() &&
    input.holdOffers === true &&
    HOLD_OFFER_STEPS.has(input.step) &&
    parentAskedNow;
  const lastDitch =
    (intakeKatWalkEnabled() || threadOnboardingV2Enabled()) && options.lastDitch === true;
  // The repeated name question was taken out. The class lines still go, even
  // when that leaves the step with no question.
  const nameAskRemoved = options.nameAskRemoved === true;
  const flex =
    FLEX_QUESTION_STEPS.has(input.step) || receipt || answerFirst || input.findPending === true;
  // Lit, a receipt asks nothing. Code no longer deletes the question, so a
  // count of one is a refusal, not a trim. name_reply may still ask one or none.
  if (lastDitch || nameAskRemoved) {
    // No count: the draft says something, and a re-ask was already taken out.
  } else if (closedThis || heldSetupAsk) {
    if ((asked ?? 0) !== 0) return { ok: false, reason: 'question', detail: 'asks_nothing' };
  } else if (fields && receipt) {
    if (asked !== 0) return { ok: false, reason: 'question', detail: 'asks_nothing' };
  } else if (flex) {
    // A yes to the one Google link is a receipt. One more question is not sent.
    if (threadOnboardingV2Enabled() && options.yesToLink === true && (asked ?? 0) !== 0) {
      return { ok: false, reason: 'question', detail: 'asks_nothing' };
    }
    if ((asked ?? 0) > 1) return { ok: false, reason: 'question' };
  } else if (asked !== needed) {
    return { ok: false, reason: 'question' };
  }
  if (
    input.search?.ran === true &&
    input.findPending !== true &&
    !lastDitch &&
    !nameAskRemoved &&
    !receipt &&
    (asked ?? 0) < 1
  ) {
    return { ok: false, reason: 'question', detail: 'needs_next' };
  }
  if (fields) {
    // A question above a list is the model's field. A mark in the text is not.
    if (options.questionBeforeList == null) {
      return { ok: false, reason: 'question', detail: 'question_before_list_missing' };
    }
    if (options.questionBeforeList) return { ok: false, reason: 'question' };
    if (options.asksName == null) {
      return { ok: false, reason: 'question', detail: 'asks_name_missing' };
    }
    if (options.asksName && !NAME_STEPS.has(input.step) && !lastDitch) {
      return { ok: false, reason: 'question' };
    }
    if (options.speaksAsParent == null) {
      return { ok: false, reason: 'identity', detail: 'speaks_as_parent_missing' };
    }
    if (options.speaksAsParent) return { ok: false, reason: 'identity' };
  } else {
    // The question may sit anywhere in the prose, but never above a list it asks about.
    if (asked === 1 && /[?\uFF1F\u061F][\s\S]*\n\s*\d+\.\s/u.test(trimmed))
      return { ok: false, reason: 'question' };
    if (NAME_ASK.test(trimmed) && !NAME_STEPS.has(input.step) && !lastDitch) {
      return { ok: false, reason: 'question' };
    }
    // Hale is Hale. A reply that answers "Barton" with "I'm Barton" has the roles backwards.
    if (speaksAsParent(trimmed, input.parentName)) return { ok: false, reason: 'identity' };
  }
  if (replyAddressesByOtherName(trimmed, input)) {
    return { ok: false, reason: 'identity', detail: 'unknown_name', kinds: ['unknown_name'] };
  }
  const contextFree = friendVoiceContextFreeRefusal(trimmed);
  if (contextFree) return { ok: false, reason: contextFree };
  // Who is behind this number is a disclosure: when they asked, the company is named.
  if (input.identityAsked && !NAMES_HALE_COMPANY.test(trimmed)) {
    return { ok: false, reason: 'identity' };
  }
  // A find with no price still needs a next step: a question, or the class page.
  if (unpricedFindMiss(trimmed, input, options)) {
    return { ok: false, reason: 'question', detail: 'unpriced_next' };
  }
  // Hale's own price is not quoted. A class or camp price is answered from the find.
  // Lit, the model says whether they asked what Hale itself costs. Dark keeps the
  // earlier parent-words check so a recorded turn stays as it was.
  if (threadOnboardingV2Enabled()) {
    if (
      !ASKS_NOTHING.has(input.step) &&
      options.asksHalePrice === true &&
      !/villagehale\.com|\b(?:the|our) (?:web)?site\b|\bsite web\b/i.test(trimmed)
    ) {
      return { ok: false, reason: 'identity', detail: 'price', kinds: ['price'] };
    }
  } else if (
    !ASKS_NOTHING.has(input.step) &&
    /\b(?:free|cost|costs|price|pricing|pay|charge|gratuit|co[uû]te?)\b/i.test(input.parentWords) &&
    !/villagehale\.com|\b(?:the|our) (?:web)?site\b|\bsite web\b/i.test(trimmed)
  ) {
    return { ok: false, reason: 'identity', detail: 'price', kinds: ['price'] };
  }

  const slots = friendFactSlots(input, options.link);
  for (const fact of trailerFacts(options)) slots.push(fact);
  const domainLinks = linksOutside(trimmed, linkAllowList(input, options));
  if (domainLinks.length > 0) noteLinkGate('friend-voice', 'redraft');
  const found: [kind: string, matched: string[]][] = [
    ['fact', findInventedFacts(trimmed, slots)],
    ['price', mentionsOutsideSlots(trimmed, PRICE, slots)],
    ['weekday', weekdaysOutsideSlots(trimmed, [...slots, ...weekdaysOfDates(slots, input.now)])],
    ['price_talk', priceTalk(trimmed, input)],
    ['quote', quotesOutsideSlots(trimmed, slots)],
    ['name', namesOutsideSlots(trimmed, slots)],
    ['phone', PHONE.test(trimmed) ? ['phone number'] : []],
    ['domain', domainLinks],
    ['activity', input.step !== 'email' ? activitiesOutsideSlots(trimmed, slots) : []],
  ];
  const invented = found.flatMap(([, matched]) => matched);
  if (invented.length > 0) {
    return {
      ok: false,
      reason: 'invented',
      detail: invented.join(','),
      count: invented.length,
      kinds: found.filter(([, matched]) => matched.length > 0).map(([kind]) => kind),
    };
  }

  // "The link" is true only when a link rides this bubble, or when the card is
  // already on the thread and the reply points back at it.
  if (DANGLING_LINK.test(trimmed)) {
    const attached = Boolean(options.link && trimmed.includes(options.link));
    const above = options.linkAbove === true && LINK_ABOVE.test(trimmed);
    const follows = options.linkFollows === true && LINK_STEPS.has(input.step);
    // The join link on the Family page: offered at the co-parent step, or placed under this
    // reply because they picked it.
    const join =
      options.joinPageBelow === true || (input.step === 'coparent' && input.coparentLink === true);
    if (!attached && !follows && !above && !join) return { ok: false, reason: 'link' };
  }
  // Nothing is connected until they tap the link: the ask and the reply to a yes say so.
  if (LINK_STEPS.has(input.step) && CONNECTED_CLAIM.test(trimmed)) {
    return { ok: false, reason: 'premature' };
  }
  // The connector ask carries that connector's card: the prose has to be about it.
  // A question they asked is the reply, on the Kat walk and on the lit walk. A no
  // that just closed the connector is the reply on the Kat walk.
  const walkHoldsTheAsk =
    (intakeKatWalkEnabled() &&
      (options.parentAsked === true ||
        options.closedThis === true ||
        options.lastDitch === true)) ||
    (threadOnboardingV2Enabled() && options.parentAsked === true);
  if (LINK_STEPS.has(input.step) && options.yesToLink !== true && !walkHoldsTheAsk) {
    if (input.step === 'google') {
      // VIL-721. One link connects both, so the ask is about both, by the model's
      // own field (no word match on the reply or on the parent's words).
      const offered = options.connectorsOffered ?? options.offered ?? [];
      if (!offered.includes('gmail') || !offered.includes('calendar')) {
        return { ok: false, reason: 'topic' };
      }
    } else if (friendVoiceModelFieldsEnabled()) {
      const wanted = input.step === 'email' ? 'gmail' : 'calendar';
      if (!options.connectorsOffered?.includes(wanted)) {
        return { ok: false, reason: 'topic' };
      }
    } else {
      const topic =
        input.step === 'email'
          ? /\b(gmail|inbox|e-?mails?|mail|courriels?)\b/i
          : /\b(calendars?|calendrier|agenda)\b/i;
      // An answer to their own question about it is on topic without naming it again.
      if (!topic.test(trimmed) && !topic.test(input.parentWords)) {
        return { ok: false, reason: 'topic' };
      }
    }
  }

  if (input.step === 'find_empty' && /^\s*\d+\.\s/m.test(trimmed)) {
    return { ok: false, reason: 'invented' };
  }
  if (input.step === 'connected') {
    const named = options.ahaMention?.trim() ?? '';
    if (friendVoiceModelFieldsEnabled()) {
      const other =
        input.connector === 'gcal' ? 'gmail' : input.connector === 'gmail' ? 'calendar' : null;
      if (other && options.connectorsOffered?.includes(other)) {
        return {
          ok: false,
          reason: 'invented',
          detail: other === 'gmail' ? 'gmail on calendar wow' : 'calendar on gmail wow',
          kinds: ['other_connector'],
        };
      }
    } else {
      const outside = named.length > 0 ? trimmed.replace(named, ' ') : trimmed;
      const namesGmail = /\bgmail\b/i.test(outside);
      const namesCalendar = /\b(calendar|calendrier|agenda)\b/i.test(outside);
      if (input.connector === 'gcal' && namesGmail) {
        return {
          ok: false,
          reason: 'invented',
          detail: 'gmail on calendar wow',
          kinds: ['other_connector'],
        };
      }
      if (input.connector === 'gmail' && namesCalendar) {
        return {
          ok: false,
          reason: 'invented',
          detail: 'calendar on gmail wow',
          kinds: ['other_connector'],
        };
      }
    }
    const grounded = ahaGrounding(trimmed, input, named);
    if (grounded) return { ok: false, reason: 'invented', detail: grounded, kinds: ['aha'] };
  }
  if (threadOnboardingV2Enabled() && LEADS_WITH_NO_ANSWER.test(trimmed)) {
    return { ok: false, reason: 'topic', detail: 'negative_frame' };
  }
  const shape = v2ReplyShape(trimmed, input, options.lengthSettled === true);
  if (shape) return shape;
  const answer = googleAnswerMiss(
    trimmed,
    input.step,
    options.parentAsked === true,
    options.questionAnswer,
  );
  if (answer) return { ok: false, reason: 'question', detail: answer };
  return { ok: true };
}

/** Health activities the model marked, long enough that a substring match is the name. */
function healthPhrases(activities: readonly { activity: string; health?: boolean }[]): string[] {
  return activities
    .filter((item) => item.health === true)
    .map((item) => item.activity.trim())
    .filter((phrase) => phrase.length >= 4);
}

function replyNamesHealth(reply: string, phrases: readonly string[]): boolean {
  const folded = reply.toLowerCase();
  return phrases.some((phrase) => folded.includes(phrase.toLowerCase()));
}

/** Drop sentences that name a health activity. No words are added. */
function replyWithoutHealthNames(reply: string, phrases: readonly string[]): string {
  return modelSentences(reply)
    .filter((sentence) => !replyNamesHealth(sentence, phrases))
    .join(' ');
}

/** About two short lines. The Kat walk keeps {@link KAT_BUBBLE_MAX}. */
const LIT_WALK_BUBBLE_MAX = 80;

/**
 * Lit walk only. Short bubbles, no program list before they have said what the
 * kids do, and at most two catalog lines after that. Structural: blank lines
 * and lines already in the facts. No word list for what the parent meant.
 */
function v2ReplyShape(
  trimmed: string,
  input: FriendVoiceInput,
  lengthSettled = false,
): { ok: false; reason: 'topic' | 'invented'; detail: string } | null {
  if (!threadOnboardingV2Enabled() || input.step === 'find_show') return null;
  const bubbles = splitBlankLineBubbles(trimmed);
  // Four short bubbles is one point each: the answer, one more point, the offer,
  // and the heads-up. Five is too many. A bubble past the cap is refused here;
  // the sender asks once, then splits the model's own sentences. After that
  // split, length and the bubble count it produced are not a reason to send nothing.
  if (!lengthSettled && bubbles.some((bubble) => bubble.length > LIT_WALK_BUBBLE_MAX)) {
    return { ok: false, reason: 'topic', detail: 'bubble_length' };
  }
  if (!lengthSettled && bubbles.length > 4) {
    return { ok: false, reason: 'topic', detail: 'too_many_bubbles' };
  }
  const lines = input.findLines.map((line) => line.trim()).filter((line) => line.length >= 12);
  const named = lines.filter((line) => trimmed.includes(line));
  if (
    input.checklist?.activities === false &&
    (input.kidActivities?.length ?? 0) === 0 &&
    named.length > 0
  ) {
    return {
      ok: false,
      reason: 'invented',
      detail: 'listings before they said what the kids do',
    };
  }
  if (named.length > 2) return { ok: false, reason: 'invented', detail: 'more than two picks' };
  return null;
}

function ahaTitles(input: FriendVoiceInput): string[] {
  const synced = input.synced;
  if (!synced) return [];
  return [
    ...synced.calendar.map((item) => item.title),
    ...synced.email.map((item) => item.subject),
  ];
}

/** A snippet this long, copied whole, is the email quoted verbatim. */
const VERBATIM_SNIPPET_CHARS = 40;

/** Lower case, no possessive, one space between words: "Mia's swim" reads as "mia swim". */
function looseText(value: string): string {
  return value
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const DATE_TOKEN =
  /^(?:\d{1,2}(?:st|nd|rd|th)?|\d{1,2}:\d{2}|\d{1,2}(?:am|pm)|am|pm|at|on|le|à|a|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|(?:mon|tues|wednes|thurs|fri|satur|sun)day|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|may|june|july|august|september|october|november|december|janv|févr|fevr|mars|avr|mai|juin|juil|août|aout|déc|dec|janvier|février|fevrier|avril|juillet|septembre|octobre|novembre|décembre|decembre)$/u;

/**
 * The title with the date and time a subject line carries at either end
 * taken off: "Picture Day at Park Public School Thu Oct 8" is about picture
 * day at Park Public School. What is left is what the reply must carry.
 */
export function mentionCore(title: string): string {
  const words = looseText(title)
    .split(' ')
    .filter((word) => word.length > 0);
  let start = 0;
  let end = words.length;
  while (start < end && DATE_TOKEN.test(words[start] ?? '')) start += 1;
  while (end > start && DATE_TOKEN.test(words[end - 1] ?? '')) end -= 1;
  const core = words.slice(start, end).join(' ');
  return core.length >= 3 ? core : words.join(' ');
}

/** Words that do not tell one title from another. */
const TITLE_FILLER = new Set([
  'the',
  'and',
  'for',
  'with',
  'your',
  'from',
  'des',
  'les',
  'pour',
  'avec',
]);

/**
 * The reply names this title: its core words in order, or, in the reply's own
 * words, both words of a two-word title or two of a longer one ("picture day
 * at Park Public" is the Park Public School picture day).
 */
export function bodyCarriesTitle(body: string, title: string): boolean {
  const core = mentionCore(title);
  if (core.length === 0) return false;
  const text = ` ${looseText(body)} `;
  if (text.includes(` ${core} `)) return true;
  const words = core
    .replace(/\s+-\s+.*$/u, '')
    .split(' ')
    .filter((word) => word.length >= 3 && !TITLE_FILLER.has(word));
  if (words.length === 0) return false;
  const hits = words.filter((word) => text.includes(` ${word} `) || text.includes(` ${word}s `));
  return words.length <= 2 ? hits.length === words.length : hits.length >= 2;
}

/**
 * What a wow line may carry: up to two synced titles or subjects (one item, or
 * two kid items worth naming together), none when the read was not `ok`, and
 * never an email quoted whole. The titles are found in the reply itself; the
 * declared mention is a hint, and a declared title that is not in the snapshot
 * is an invention. Everything in `synced` is already kid-only.
 */
function ahaGrounding(body: string, input: FriendVoiceInput, named: string): string | null {
  if (!input.synced) return null;
  const titles = ahaTitles(input);
  for (const item of input.synced.email) {
    const snippet = item.snippet?.trim() ?? '';
    if (snippet.length >= VERBATIM_SNIPPET_CHARS && body.includes(snippet))
      return 'verbatim snippet';
  }
  // The declared mention is a pointer, not a test of spelling: "Mia swim and
  // Mia birthday party" points at two real titles.
  const loose = looseText(named);
  if (
    loose.length > 0 &&
    !titles.some((title) => {
      const t = looseText(title);
      return t.length > 0 && (loose.includes(t) || t.includes(loose));
    })
  ) {
    return 'ahaMention not in synced';
  }
  const carried = titles.filter((title) => title.length >= 3 && bodyCarriesTitle(body, title));
  if (carried.length > 0 && input.synced.read !== 'ok') return 'synced item on a failed read';
  if (carried.length > 2) return 'more than two items';
  return null;
}

export class FriendAttemptTimeout extends Error {
  constructor() {
    super('onboarding-friend: attempt timed out');
    this.name = 'FriendAttemptTimeout';
  }
}

function withTimeout<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  if (ms <= 0) return work;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(new FriendAttemptTimeout());
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function attemptTimedOut(err: unknown): boolean {
  return err instanceof FriendAttemptTimeout || (err instanceof Error && err.name === 'AbortError');
}

function unsent(reason: FriendFallback, step: FriendStep): FriendVoiceResult {
  return {
    body: '',
    prose: '',
    bubbles: [],
    source: 'unsent',
    fallback: reason,
    step,
    capture: acceptOnboardingCapture(null),
    asks: false,
  };
}

/** The step a reply is written for, once this message's facts are counted. */
export function stepAfterCapture(current: FriendStep, gap: OnboardingItem | undefined): FriendStep {
  switch (gap) {
    case 'postal':
      return current === 'place_card' ? 'place_card' : 'place';
    case 'kids':
      return 'kids_names';
    case 'ages':
      return 'ages';
    case 'name':
      return current === 'find_empty' || current === 'name_confirm' ? current : 'names';
    case 'gmail':
      return 'email';
    case 'calendar':
      return 'calendar';
    case 'activities':
      return 'activities';
    case 'google':
      return 'google';
    case 'schedule':
      return 'schedule';
    case 'coparent':
      return 'coparent';
    default:
      return current;
  }
}

/**
 * The judge sees the step the reply was written for. A yes that finishes the
 * current ask is judged as the next gap, so the pull-back is not graded against
 * the question that just got answered. A finished ladder or a stop is a receipt.
 */
/**
 * The parent just said yes to the connector this turn asked about. The reply
 * is the receipt for that yes; the next ask waits for the connect receipt.
 */
export function yesToLink(input: FriendVoiceInput, capture: OnboardingCapture): boolean {
  if (input.step === 'google') return capture.connectGoogle === true && !input.checklist?.google;
  if (input.step === 'email') return capture.connectGmail === true && !input.checklist?.gmail;
  if (input.step === 'calendar') {
    return capture.connectCalendar === true && !input.checklist?.calendar;
  }
  return false;
}

function judgeInputFor(given: FriendVoiceInput, capture: OnboardingCapture): FriendVoiceInput {
  // A name this message gave is the parent's for every check below.
  const input =
    capture.parentName && !given.parentName ? { ...given, parentName: capture.parentName } : given;
  if (input.step === 'find_show' || input.step === 'connected') return input;
  if (yesToLink(input, capture)) return input;
  if (!input.checklist && !capture.stopAsking) return input;
  const remaining = input.checklist
    ? onboardingMissing(checklistAfter(input.checklist, capture))
    : [];
  if (capture.stopAsking || (input.checklist != null && remaining.length === 0)) {
    return { ...input, step: capture.stopAsking ? 'stop_asking' : 'ack' };
  }
  const step = stepAfterCapture(input.step, remaining[0]);
  return step === input.step ? input : { ...input, step };
}

/**
 * The #ops page for an unsent reply, at most once per scope (a family or an
 * onboarding session) per kind per day. A limiter that cannot answer pages
 * anyway: a missed page is worse than a repeated one.
 */
export function pageOncePerDay(
  limiter: RateLimiter | undefined,
  scope: string,
  post: (text: string) => Promise<unknown> = (text) =>
    postOpsSlack(text, fetch, { outsideProduction: true }),
): (text: string) => Promise<unknown> {
  return async (text) => {
    if (limiter) {
      try {
        const verdict = await limiter.check(`${scope}:${text}`, 'onboarding_ops_page', {
          limit: 1,
          windowSec: 86_400,
        });
        if (!verdict.allowed) {
          console.info({ page: 'suppressed' }, 'onboarding-friend: #ops already paged today');
          return;
        }
      } catch (err) {
        console.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'onboarding-friend: page limiter failed - paging anyway',
        );
      }
    }
    return post(text);
  };
}

/** Step, reason, and a trace. Parent words and the phone stay out of #ops. */
function unsentPage(step: FriendStep, reason: FriendFallback, trace?: UnsentPageTrace): string {
  return unsentPageText(step, reason, trace);
}

function scheduleLimits(input: FriendVoiceInput): ScheduleLimits {
  return {
    findLineCount: input.findLines.length,
    today: input.now ? dayKeyIn(input.now, familyZone(input)) : null,
    lines: input.findLines,
    children: input.children ?? [],
    scheduledLines: (input.scheduled ?? []).flatMap((row) => (row.line ? [row.line] : [])),
  };
}

/** The co-parent item is one to ask only on a turn that holds the join link it offers. */
function coparentAskNeedsLink(input: FriendVoiceInput): FriendVoiceInput {
  return input.checklist && coparentStepOffersLink() && input.coparentLink !== true
    ? { ...input, checklist: { ...input.checklist, coparent: true } }
    : input;
}

export async function speakFriend(
  composer: FriendVoiceComposer | undefined,
  turn: FriendVoiceInput,
  options: SpeakOptions = {},
): Promise<FriendVoiceResult> {
  const given = coparentAskNeedsLink(turn);
  // A lone name after the name ask is read by code: the reply is written from
  // the step after it, so the model greets them and moves on instead of asking again.
  // Lit, a lone name is the model's field, read after it writes. Code does not
  // decide one from a capital letter before the reply exists.
  const reading = friendVoiceModelFieldsEnabled() ? null : parentReading(given);
  const pre =
    reading?.kind === 'name'
      ? advancedInput(given, {
          ...acceptOnboardingCapture(null),
          parentName: reading.name,
        })
      : null;
  const base = pre?.input ?? given;
  const lookedUp = base.zipTown ? null : await zipTownFor(base.parentWords);
  const input = lookedUp ? { ...base, zipTown: lookedUp } : base;
  const withPre = (capture: OnboardingCapture): OnboardingCapture => {
    if (!pre) return capture;
    const merged = mergeCaptures(pre.settled, capture);
    if (!capture.nameDeclined && !capture.nameTakenBack) return merged;
    return {
      ...merged,
      parentName: capture.parentName,
      // A later take-back must not wipe a refusal an earlier pass already settled.
      nameDeclined: merged.nameDeclined || capture.nameDeclined,
      nameTakenBack: capture.nameTakenBack,
    };
  };
  let signupAskSeen = false;
  let signupPageSeen: string | null = null;
  const withSignupAsk = (result: FriendVoiceResult): FriendVoiceResult => {
    const next = signupAskSeen ? { ...result, signupAsk: true } : result;
    return signupPageSeen ? { ...next, signupPage: signupPageSeen } : next;
  };
  const finish = (
    prose: string,
    bubbles: string[],
    source: FriendVoiceResult['source'],
    turnCapture: OnboardingCapture,
    step: FriendStep,
    asks: boolean,
    placeAsk: PlaceAsk | null,
    marks?: { asksActivities?: boolean; asksKidsName?: boolean; wantsLinks?: boolean },
  ): FriendVoiceResult => {
    const capture = withPre(turnCapture);
    const sent = bubblesWithOfficialPages(
      input.step === 'find_show' ? bubbles : [prose],
      input.findGroups,
      marks?.wantsLinks === true,
    );
    const body =
      input.step === 'find_show'
        ? sent.join('\n\n')
        : assembleFriendBody(sent[0] ?? prose, input, options.link, options.trailer);
    const outbound = input.step === 'find_show' ? sent : [body, ...sent.slice(1)];
    return withSignupAsk({
      body: input.step === 'find_show' ? body : (outbound[0] ?? body),
      prose: prose.trim(),
      bubbles: outbound.map((bubble) => openEscapedNewlines(bubble)),
      source,
      fallback: null,
      step,
      capture,
      asks,
      placeAsk,
      ...(marks?.asksActivities ? { asksActivities: true } : {}),
      ...(marks?.asksKidsName ? { asksKidsName: true } : {}),
      ...(marks?.wantsLinks ? { wantsLinks: true } : {}),
    });
  };

  const page = async (reason: FriendFallback): Promise<void> => {
    const traffic = intakePageTraffic(options.pageTrace);
    // Gate, canary, and eval numbers are not a real family's page. The log
    // names the traffic so the turn is still traceable.
    if (traffic !== 'live') {
      console.info(
        { traffic, fallback: reason, step: input.step },
        `onboarding friend voice unsent test traffic=${traffic}`,
      );
      return;
    }
    const text = unsentPage(input.step, reason, options.pageTrace);
    console.error({ fallback: reason, step: input.step }, 'onboarding-friend: reply not sent');
    try {
      // Preview withholds every other #ops post. An unsent parent turn still pages.
      await (
        options.page ?? ((body: string) => postOpsSlack(body, fetch, { outsideProduction: true }))
      )(text);
    } catch (err) {
      console.error(
        { err: err instanceof Error ? err.name : 'unknown', step: input.step },
        'onboarding-friend: ops page failed',
      );
    }
  };

  if (!composer) {
    await page('voice_unavailable');
    return unsent('voice_unavailable', input.step);
  }

  /**
   * Extra composer passes when the last draft is only the repeated child-name
   * question. The model writes the continuation. Code does not.
   */
  let kidsNameAgainEmptyRetries = 2;
  /** The last other-model write already ran. A later empty remainder does not ask Gemini again. */
  let kidsNameAgainFallbackUsed = false;
  /** One more model write after that other model also returned only the name question. */
  let kidsNameAgainContinueUsed = false;

  const cardRides = (step: FriendStep): boolean =>
    typeof options.linkFollows === 'function'
      ? options.linkFollows(step)
      : options.linkFollows === true;

  const attempt = async (
    prompt: 'full' | 'short',
    input: FriendVoiceInput = base,
    /** A refusal of a last attempt is the error. An earlier short draft, while more are allowed, is a warning. */
    last = prompt === 'short',
    /**
     * The one clean rewrite after a name the model refused. That rewrite is sent
     * even when the flag is still set, so the turn does not end with nothing.
     */
    sendFlagged = false,
    /** A timeout's one faster pass. It does not start another hang of the same size. */
    fast = false,
    /**
     * Gemini already spent the bounded name-ask retries. This pass is the
     * parent-reply Bedrock failover model.
     */
    fallback = false,
  ): Promise<
    | {
        prose: string;
        bubbles: string[];
        capture: OnboardingCapture;
        step: FriendStep;
        asks: boolean;
        placeAsk: PlaceAsk | null;
        asksActivities?: boolean;
        asksKidsName?: boolean;
        wantsLinks?: boolean;
      }
    | {
        fail: FriendFallback;
        capture: OnboardingCapture;
        retry?: FriendVoiceInput['retry'];
        timedOut?: boolean;
      }
  > => {
    // The full attempt still has the short retry, so a refusal that can still
    // recover is a warning. The last attempt's refusal is the error, and failed()
    // pages #ops through page() (a log alone pages nobody).
    const terminal = last;
    const noteRefusal = (fields: Record<string, unknown>, kind: 'unusable' | 'compose'): void => {
      if (terminal) {
        console.error(
          fields,
          kind === 'compose'
            ? 'onboarding-friend: compose failed'
            : 'onboarding-friend: unusable reply',
        );
        return;
      }
      console.warn(fields, 'onboarding-friend: attempt refused');
    };
    const empty = acceptOnboardingCapture(null);
    const timeoutMs = fast ? FAST_ATTEMPT_TIMEOUT_MS : friendAttemptBudget(input, options);
    const controller = new AbortController();
    // The lane timer ends the first Gemini attempt. The router retries Gemini
    // once on a fresh window, then gives Bedrock its own 25s. A budget longer
    // than the short opening has to stay open for that retry and the failover
    // reply. The opening's 4.5s still ends the call; the first-reply sweep
    // retries with the full budget. Bedrock does not use this signal.
    const outerMs = friendComposeOuterMs(timeoutMs);
    const attemptTimer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof attemptTimer.unref === 'function') attemptTimer.unref();
    try {
      let composed = normalizeComposed(
        await withTimeout(
          composer.compose(input, {
            prompt,
            signal: controller.signal,
            ...(fast ? { fast: true } : {}),
            ...(fallback ? { fallback: true } : {}),
          }),
          outerMs,
          () => controller.abort(),
        ),
      );
      if (composed.signupAsk === true) signupAskSeen = true;
      const signupPage = composed.signupPage?.trim();
      if (signupPage) signupPageSeen = signupPage;
      const marks = replyMarks(composed);
      const limits = scheduleLimits(input);
      // A message Hale sends on its own (a card, a receipt) answers nothing:
      // there are no parent words to read a yes or a fact from.
      const parsed = acceptOnboardingCapture(composed.capture, limits);
      // Lit, the field reading runs first, then the name and question guards, so a
      // yes the model also marked as a question does not connect anything.
      const decided =
        input.parentWords.trim().length === 0
          ? parsed
          : friendVoiceModelFieldsEnabled()
            ? noYesInAQuestion(
                ownNameOnly(withModelReading(parsed, input, composed), input),
                marks.parentQuestion,
              )
            : withReading(
                noYesInAQuestion(ownNameOnly(parsed, input), marks.parentQuestion),
                input,
              );
      let capture =
        input.parentWords.trim().length > 0
          ? placeOpenUntilCoarseAsked(
              dropTakeBackName(
                input.parentWords,
                withGroupMode(settleSchedule(decided), input, cardRides),
              ),
              input,
            )
          : empty;
      if (input.parentWords.trim().length > 0) {
        capture = closeAccessOnNo(capture, input, composed);
      }
      if (firstTextFriendReadEnabled() && composed.expecting === true) capture.expecting = true;
      // The model's fields, not the parent's words. An omitted field changes nothing.
      if (input.parentWords.trim().length > 0) capture = applyModelAnswer(capture, composed);
      // A this-turn name skip with no question of their own keeps the correction
      // and adds the skip note. A correction that asks for a question or the next
      // step is replaced. Answer retries stay as they are. When they also asked,
      // answering stays first.
      const turnRetry = (
        reason: Parameters<typeof retryProblem>[0],
        detail?: string,
        judgeInput?: FriendVoiceInput,
      ): string => {
        if (
          nameSkippedThisTurn(input, capture) &&
          !parentAskedThisTurn(input, composed.parentQuestion === true)
        ) {
          // The open name turn, not the step the skip would advance to. A
          // google-step correction would tell Hale they said yes to the link.
          return skippedNameRetry(reason, detail, input).problem;
        }
        return retryProblem(reason, detail, judgeInput);
      };
      // A find's first speak is replaced. Keep the capture, skip prose-only
      // checks, and still refuse a draft that argued a child's name, a missing
      // model field, or a refused schedule add. Those three can still change
      // what this turn stores. Walk hand-off stays on replyDiscardedWhen below.
      if (await options.proseHeldWhen?.(capture)) {
        if (await options.replyDiscardedWhen?.(capture)) {
          return {
            prose: '',
            bubbles: [],
            capture,
            step: input.step,
            asks: marks.asks,
            placeAsk: marks.placeAsk,
          };
        }
        const heldDraft = composed.reply.trim();
        if (composed.arguedName === true) {
          noteRefusal({ reason: 'argued_name', step: input.step, prompt }, 'unusable');
          return {
            fail: 'unusable',
            capture,
            retry: {
              draft: heldDraft,
              problem: turnRetry('argued_name', undefined, input),
            },
          };
        }
        if (friendVoiceModelFieldsEnabled() && modelFieldsMissing(composed)) {
          noteRefusal({ reason: 'model_fields', step: input.step, prompt }, 'unusable');
          return {
            fail: 'unusable',
            capture: captureKeepingNameSkip(capture, empty),
            retry: { draft: heldDraft, problem: turnRetry('model_fields') },
          };
        }
        const refusedAdds = countRejectedScheduleAdds(composed.capture, limits);
        if (refusedAdds > 0) {
          noteRefusal(
            {
              reason: 'schedule_add_refused',
              refusedAdds,
              step: input.step,
              prompt,
            },
            'unusable',
          );
          return {
            fail: 'unusable',
            capture,
            retry: { draft: heldDraft, problem: turnRetry('schedule') },
          };
        }
        return {
          prose: heldDraft,
          bubbles: [],
          capture,
          step: input.step,
          asks: marks.asks,
          placeAsk: marks.placeAsk,
        };
      }
      if (composed.deniesCapability === true) {
        noteRefusal({ reason: 'denies_capability', step: input.step, prompt }, 'unusable');
        if (!last) {
          return {
            fail: 'unusable',
            capture,
            retry: {
              draft: composed.reply.trim(),
              problem: turnRetry('denies_capability', undefined, input),
            },
          };
        }
        return { fail: 'unusable', capture };
      }
      const friendRead = firstTextFriendReadEnabled() ? friendReadProblem(input, composed) : null;
      const lastTryEarly = prompt === 'short' && last;
      // A last reasked draft used to come back as another retry and then send
      // nothing. The last try falls through to the rewrite below.
      if (friendRead && !(lastTryEarly && friendRead === 'reasked')) {
        noteRefusal({ reason: friendRead, step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: {
            draft: composed.reply.trim(),
            problem: turnRetry(friendRead, undefined, input),
          },
        };
      }
      let lastDitch = false;
      let nameAskRemoved = false;
      // A flag on the draft says the name was refused, the question was asked again,
      // or an expecting parent was asked for an age. An earlier draft goes back.
      // The last draft does not go out when that flag is the whole reply.
      const activitiesAgain = activitiesAskProblem(composed, input.recentTurns, {
        findAsk: capture.findAsk ?? input.findAsk,
        activitiesAsked: input.activitiesAsked,
      });
      const kidsNameAgain =
        kidsNameAskProblem(composed, input.recentTurns, input.kidsNameAsked) ??
        (kidsNameAlreadyStored(input.recentTurns, input.kidsNameAsked) &&
        replyRepeatsKidsNameAsk(composed.reply, input.recentTurns)
          ? 'kids_name_again'
          : null);
      const wordProblem = activitiesAgain
        ? activitiesAgain
        : kidsNameAgain
          ? kidsNameAgain
          : input.parentWords.trim().length > 0
            ? draftAnswerProblem(composed)
            : null;
      const lastTry = prompt === 'short' && last;
      if (wordProblem && !lastTry) {
        noteRefusal({ reason: wordProblem, step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: {
            draft: composed.reply.trim(),
            problem: turnRetry(wordProblem, undefined, input),
          },
        };
      }
      if (wordProblem && lastTry) {
        const kept = flaggedDraftRemainder(composed, wordProblem, input);
        if (kept) {
          composed = {
            ...composed,
            reply: kept,
            arguedName: false,
            reasked: false,
            stillAsksAge: false,
            asks: false,
            asksActivities: false,
            asksKidsName: false,
            asksCount: 0,
            connectorsOffered: [],
          };
          lastDitch = true;
          if (wordProblem === 'kids_name_again') nameAskRemoved = true;
        } else if ((wordProblem === 'argued_name' || wordProblem === 'reasked') && !sendFlagged) {
          const rewritten = await attempt(
            'short',
            {
              ...input,
              retry: {
                draft: composed.reply.trim(),
                problem: turnRetry(wordProblem, undefined, input),
              },
            },
            true,
            true,
          );
          if ('prose' in rewritten) return rewritten;
          noteRefusal({ reason: wordProblem, step: input.step, prompt }, 'unusable');
          return { fail: 'unusable', capture };
        } else if (wordProblem === 'expecting_age' && !sendFlagged) {
          noteRefusal({ reason: wordProblem, step: input.step, prompt }, 'unusable');
          return { fail: 'unusable', capture };
        } else if (
          wordProblem === 'argued_name' &&
          sendFlagged &&
          composed.nameArgument != null &&
          composed.nameArgument.trim().length > 0 &&
          composed.reply.trim() === composed.nameArgument.trim()
        ) {
          noteRefusal({ reason: wordProblem, step: input.step, prompt }, 'unusable');
          return { fail: 'unusable', capture };
        } else if (wordProblem === 'kids_name_again') {
          // The repeated name question was the whole draft. Ask the model to
          // continue without it. Do not send that question, and do not invent a line.
          noteRefusal({ reason: 'kids_name_again_empty', step: input.step, prompt }, 'unusable');
          if (kidsNameAgainEmptyRetries > 0) {
            kidsNameAgainEmptyRetries -= 1;
            return attempt(
              'short',
              {
                ...input,
                retry: {
                  draft: composed.reply.trim(),
                  problem: turnRetry('kids_name_again', undefined, input),
                },
              },
              true,
              sendFlagged,
              fast,
              fallback,
            );
          }
          if (!fallback) {
            console.error(
              { reason: 'kids_name_again_empty', step: input.step, prompt },
              'onboarding-friend: repeated child-name question was the whole draft after bounded retries',
            );
            kidsNameAgainFallbackUsed = true;
            return attempt(
              'short',
              {
                ...input,
                retry: {
                  draft: composed.reply.trim(),
                  problem: turnRetry('kids_name_again', undefined, input),
                },
              },
              true,
              sendFlagged,
              false,
              true,
            );
          }
          if (!kidsNameAgainContinueUsed) {
            console.error(
              { reason: 'kids_name_again_empty', step: input.step, prompt, fallback: true },
              'onboarding-friend: last other model also returned only the repeated child-name question',
            );
            kidsNameAgainContinueUsed = true;
            return attempt(
              'short',
              {
                ...input,
                retry: {
                  draft: composed.reply.trim(),
                  problem: turnRetry('kids_name_again', 'continue', input),
                },
              },
              true,
              sendFlagged,
              false,
              true,
            );
          }
          console.error(
            { reason: 'kids_name_again_empty', step: input.step, prompt, fallback: true },
            'onboarding-friend: extra attempt also returned only the repeated child-name question',
          );
          return { fail: 'unusable', capture };
        } else {
          lastDitch = true;
        }
      }
      let katWalk = katWalkProblem(input, composed);
      const reopened = draftReopensClosed(input, capture, composed);
      if (!katWalk && reopened) katWalk = 'closed_again';
      // Length never costs the parent a reply. The first draft goes back once; a long
      // bubble that comes back long is split at its own sentence ends and sent.
      // A closed topic that comes back is retried; on the last try, question
      // sentences come out below and the rest still goes, so the parent is not left silent.
      // A dropped ask or a labelled step on the last try also goes out.
      if (lastTry && (katWalk === 'closed_again' || reopened)) {
        const stripped = dropQuestionSentences(composed.reply);
        // Never an empty send: a draft that is only a question keeps its own words.
        if (stripped.trim().length > 0) {
          composed = {
            ...composed,
            reply: stripped,
            asks: false,
            asksCount: 0,
            connectorsOffered: [],
          };
        }
        katWalk = null;
        lastDitch = true;
      } else if (lastTry && (katWalk === 'dropped_ask' || katWalk === 'labels_step')) {
        katWalk = null;
        lastDitch = true;
      } else if (katWalk === 'connect_with_answer' && prompt === 'short') {
        // An answer that also offers a connect still reaches them; silence is worse.
      } else if (katWalk === 'too_long' && prompt === 'short') {
        // Split below, with the rest of the lit walk's replies.
      } else if (katWalk) {
        noteRefusal({ reason: katWalk, step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: {
            draft: composed.reply.trim(),
            problem: turnRetry(katWalk, undefined, input),
          },
        };
      }
      // Lit, a bubble past about one phone line is repacked from the model's own
      // sentences. A sentence stays whole. Nothing is added or dropped.
      if (intakeKatWalkEnabled()) composed = splitLongBubbles(composed, KAT_BUBBLE_SOFT);
      // A health activity stays with the parent who said it. The reply does not repeat it.
      if (threadOnboardingV2Enabled()) {
        const phrases = healthPhrases(capture.activities ?? []);
        if (phrases.length > 0 && replyNamesHealth(composed.reply, phrases)) {
          if (!last) {
            noteRefusal({ reason: 'health_echo', step: input.step, prompt }, 'unusable');
            return {
              fail: 'unusable',
              capture,
              retry: { draft: composed.reply.trim(), problem: turnRetry('health_echo') },
            };
          }
          const kept = replyWithoutHealthNames(composed.reply, phrases).trim();
          if (kept.length === 0) {
            noteRefusal({ reason: 'health_echo', step: input.step, prompt }, 'unusable');
            return { fail: 'unusable', capture };
          }
          composed = { ...composed, reply: kept };
        }
      }
      const draft = composed.reply.trim();
      if (await options.replyDiscardedWhen?.(capture)) {
        return {
          prose: '',
          bubbles: [],
          capture,
          step: input.step,
          asks: marks.asks,
          placeAsk: marks.placeAsk,
        };
      }
      if (friendVoiceModelFieldsEnabled() && modelFieldsMissing(composed)) {
        noteRefusal({ reason: 'model_fields', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture: captureKeepingNameSkip(capture, empty),
          retry: { draft, problem: turnRetry('model_fields') },
        };
      }
      // A refused add means the reply may confirm a reminder that was never written.
      const refusedAdds = countRejectedScheduleAdds(composed.capture, limits);
      if (refusedAdds > 0) {
        noteRefusal(
          {
            reason: 'schedule_add_refused',
            refusedAdds,
            step: input.step,
            prompt,
          },
          'unusable',
        );
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('schedule') },
        };
      }
      // The claim gate, onboarding's half (VIL-538): this lane sends straight to the
      // transport, past the dispatch choke point. The only calendar write onboarding
      // makes is this turn's accepted adds, so a reply that says something was saved
      // is checked against them, in any language, by the model's own field.
      if (marks.claimsSaved && capture.scheduleAdds.length === 0) {
        noteRefusal({ reason: 'unbacked_save', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('unbacked_save') },
        };
      }
      // VIL-641: once the place is declined, a reply that asks for one goes back to
      // the model, read from its own field. An omitted field is not a refusal.
      const placeClosed = capture.placeDeclined || input.placeDeclined === true;
      if (placeClosed && (marks.placeAsk === 'full' || marks.placeAsk === 'coarse')) {
        noteRefusal({ reason: 'place_closed', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('place_closed') },
        };
      }
      const judgeInput = {
        ...judgeInputFor(input, capture),
        nameTakenBack:
          capture.nameTakenBack ||
          capture.nameDeclined ||
          (capture.nameConfirmed === false && capture.parentName === null),
      };
      // A stop closes intake and tidyProse would strip its question, so a stop
      // that still asks goes back to the model rather than out with the ask cut.
      const stopStillAsks = friendVoiceModelFieldsEnabled()
        ? marks.asks || (composed.asksCount ?? 0) > 0
        : marks.asks || draft.normalize('NFKC').includes('?');
      if (capture.stopAsking && stopStillAsks) {
        noteRefusal({ reason: 'stop_still_asking', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('stop_still_asking') },
        };
      }
      // After a yes, the link is the next step: the reply points at it and asks nothing.
      // A turn that records reminders confirms them and asks nothing; the
      // parent's next message closes the schedule (see settleSchedule).
      const prose = tidyProse(
        composed.reply,
        input,
        judgeInput.step,
        yesToLink(input, capture) || capture.scheduleAdds.length > 0,
      );
      // Under a yes to the group, code adds the number and phrase. The model
      // says whether the reply points at them. Words are not the signal.
      const v2 = linqGroupOnboardingV2Enabled();
      const joinBelow = !v2 && input.coparentJoin != null && capture.coparentGroup === true;
      if (joinBelow && marks.joinPointer !== 'below') {
        noteRefusal(
          { reason: 'join_not_pointed', joinPointer: marks.joinPointer, step: input.step, prompt },
          'unusable',
        );
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('join') },
        };
      }
      // The step offers only the link the parent sends themselves, so a reply that says
      // Hale starts the group is a promise nothing keeps.
      if (coparentStepOffersLink() && marks.joinPointer === 'hale_starts') {
        noteRefusal({ reason: 'hale_starts_group', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('join') },
        };
      }
      // With the group flag on, code puts the number under the reply only for their
      // existing group (machine.ts coparentTrailer). A reply that points below at
      // anything else points at nothing.
      const numberBelow =
        input.coparentJoin != null &&
        capture.coparentGroup === true &&
        capture.coparentGroupMode === 'existing';
      const pageBelow =
        input.coparentPage === 'follows' ||
        (capture.coparentGroup === true && capture.coparentGroupMode === 'link');
      if (pageBelow && marks.joinPointer !== 'below') {
        noteRefusal(
          { reason: 'page_not_pointed', joinPointer: marks.joinPointer, step: input.step, prompt },
          'unusable',
        );
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('join', 'page') },
        };
      }
      if (
        v2 &&
        friendVoiceModelFieldsEnabled() &&
        marks.joinPointer === 'below' &&
        !numberBelow &&
        !pageBelow
      ) {
        noteRefusal({ reason: 'join_points_at_nothing', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: {
            draft,
            problem: turnRetry(
              'join',
              cardRides(judgeInput.step) || saysYesToAConnector(input, capture)
                ? 'card'
                : undefined,
            ),
          },
        };
      }
      const joinWritten =
        input.coparentJoin != null &&
        (friendVoiceModelFieldsEnabled()
          ? composed.joinInProse === true
          : carriesJoin(prose, input.coparentJoin));
      if (joinWritten) {
        noteRefusal({ reason: 'join_in_prose', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('join') },
        };
      }
      const { linkFollows: _linkFollows, ...rest } = options;
      const judgeOptions = {
        ...rest,
        linkFollows: cardRides(judgeInput.step),
        joinPageBelow: pageBelow,
        ahaMention: composed.ahaMention ?? null,
        yesToLink: yesToLink(input, capture),
        scheduleRecorded: capture.scheduleAdds.length > 0,
        offered: marks.offered,
        ...(friendVoiceModelFieldsEnabled()
          ? {
              asksCount: composed.asksCount,
              asksName: composed.asksName,
              speaksAsParent: composed.speaksAsParent,
              questionBeforeList: composed.questionBeforeList,
              connectorsOffered: composed.connectorsOffered,
            }
          : {}),
        ...(intakeKatWalkEnabled() || threadOnboardingV2Enabled()
          ? {
              parentAsked: composed.parentQuestion === true,
              ...(composed.questionAnswer !== undefined
                ? { questionAnswer: composed.questionAnswer }
                : {}),
              ...(intakeKatWalkEnabled()
                ? {
                    closedThis:
                      (connectorJustClosed(capture) ||
                        input.holdOffers === true ||
                        nameSkippedThisTurn(input, capture)) &&
                      !parentAskedThisTurn(input, composed.parentQuestion === true),
                  }
                : {}),
              ...(lastDitch ? { lastDitch: true } : {}),
              ...(composed.asksHalePrice !== undefined
                ? { asksHalePrice: composed.asksHalePrice }
                : {}),
            }
          : {}),
        ...(nameAskRemoved ? { nameAskRemoved: true } : {}),
        ...(composed.deniesOpeningDate !== undefined
          ? { deniesOpeningDate: composed.deniesOpeningDate }
          : {}),
        ...(composed.saysNothing !== undefined ? { saysNothing: composed.saysNothing } : {}),
        findAsk: capture.findAsk ?? null,
        findExclude: capture.findExclude ?? [],
      };
      // A card is for one connector. The model lists what the reply offers to connect.
      const linkInPlay = judgeOptions.linkFollows === true || Boolean(judgeOptions.link);
      const other = OTHER_CONNECTOR[judgeInput.step];
      if (linkInPlay && other && marks.offered.includes(other)) {
        noteRefusal({ reason: 'other_connector', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('other_connector') },
        };
      }
      const bubblesFor = (text: string): { bubbles: string[]; judgedText: string } | null => {
        if (input.step === 'find_show') {
          const groups = input.findGroups ?? [];
          const leads = findShowGroupBubbles(composed.groupLeads ?? null, groups, input);
          // A map short of a group would go out as the whole map, and the
          // missing group would no longer be owed. Every group with lines needs
          // its own usable bubble, or nothing goes.
          const short = groups.some(
            (group, index) => group.lines.some((line) => line.trim().length > 0) && !leads?.[index],
          );
          if (!leads || short) return null;
          const bubbles = assembleFindShowBubbles(text, groups, leads);
          return { bubbles, judgedText: bubbles.join('\n\n') };
        }
        if (text.length === 0) return null;
        return {
          bubbles: [],
          judgedText: assembleFriendBody(text, input, options.link, options.trailer),
        };
      };
      // A registration claim is rewritten here: the claim sentence comes out and
      // the rest is judged again. Anything else the judge refuses is asked once
      // more; if that also fails, nothing is sent.
      const assembled = bubblesFor(prose);
      if (!assembled && input.step === 'find_show') {
        noteRefusal({ reason: 'no_group_bubble', step: input.step, prompt }, 'unusable');
        return {
          fail: 'unusable',
          capture,
          retry: { draft, problem: turnRetry('no_group_bubble') },
        };
      }
      if (!assembled) return { fail: 'unusable', capture };
      let judged = judgeFriendReply(assembled.judgedText, judgeInput, judgeOptions);
      let sentProse = prose;
      let sentBubbles = assembled.bubbles;
      let sentText = assembled.judgedText;
      if (!judged.ok && judged.reason === 'registration_claim') {
        const cleaned = dropClaimSentences(prose);
        const cleanedLeads = composed.groupLeads?.map((lead) => dropClaimSentences(lead));
        const leadsChanged =
          cleanedLeads != null &&
          composed.groupLeads != null &&
          cleanedLeads.some((lead, index) => lead !== (composed.groupLeads ?? [])[index]);
        if ((cleaned.trim().length > 0 && cleaned.trim() !== prose.trim()) || leadsChanged) {
          const priorReply = composed.reply;
          const priorLeads = composed.groupLeads;
          composed = {
            ...composed,
            reply: cleaned.trim().length > 0 ? cleaned : composed.reply,
            ...(cleanedLeads ? { groupLeads: cleanedLeads } : {}),
          };
          const again = bubblesFor((cleaned.trim().length > 0 ? cleaned : prose).trim());
          if (again) {
            const rejudged = judgeFriendReply(again.judgedText, judgeInput, judgeOptions);
            if (rejudged.ok) {
              judged = rejudged;
              sentProse = (cleaned.trim().length > 0 ? cleaned : prose).trim();
              sentBubbles = again.bubbles;
              sentText = again.judgedText;
            } else {
              composed = { ...composed, reply: priorReply, groupLeads: priorLeads };
            }
          } else {
            composed = { ...composed, reply: priorReply, groupLeads: priorLeads };
          }
        }
      }
      // Lit, the last draft of the turn. A count or topic miss (a name asked again after a
      // skip, no ask where the next step wants one) costs the parent the whole reply. Its
      // question sentences come out and the rest is judged without the count. A draft that
      // is only a question keeps its words. Every other check still holds.
      if (
        !judged.ok &&
        intakeKatWalkEnabled() &&
        prompt === 'short' &&
        last &&
        (judged.reason === 'question' || judged.reason === 'topic') &&
        input.step !== 'find_show'
      ) {
        const stripped = dropQuestionSentences(prose);
        const text = stripped.trim().length > 0 ? stripped : prose;
        const again = bubblesFor(text);
        if (again) {
          const lenient = judgeFriendReply(again.judgedText, judgeInput, {
            ...judgeOptions,
            lastDitch: true,
            asksCount: 0,
            connectorsOffered: [],
            asksName: false,
          });
          if (lenient.ok) {
            judged = lenient;
            sentProse = text;
            sentBubbles = again.bubbles;
            sentText = again.judgedText;
          }
        }
      }
      // The last try still sends the model's own unpriced answer. The send then
      // places that find's class page when the reply asks nothing and has no URL.
      if (
        !judged.ok &&
        threadOnboardingV2Enabled() &&
        prompt === 'short' &&
        last &&
        judged.detail === 'unpriced_next'
      ) {
        const again = bubblesFor(prose);
        if (again) {
          const rest = judgeFriendReply(again.judgedText, judgeInput, {
            ...judgeOptions,
            allowUnpricedSend: true,
          });
          if (rest.ok) {
            judged = rest;
            sentProse = prose;
            sentBubbles = again.bubbles;
            sentText = again.judgedText;
          }
        }
      }
      // The promises no row can ever back, refused here as dispatch refuses them.
      // The model names the kind. A failed read invents no claim and leaves this draft.
      if (judged.ok) {
        const kindRead = await readOutboundClaimKinds({
          body: sentText,
          language: input.language,
          timeZone: input.timeZone,
          now: input.now,
        });
        if (neverBackableFromRead(kindRead).length > 0) {
          noteRefusal({ reason: 'unbacked_claim', step: input.step, prompt }, 'unusable');
          return {
            fail: 'unusable',
            capture,
            retry: { draft, problem: turnRetry('unbacked_claim') },
          };
        }
      }
      // The judge refuses a bubble past the cap. Ask once for shorter bubbles.
      // A rewrite that is still over, or a last draft, is split at the model's
      // own sentences and judged again. Nothing is added or dropped.
      let lengthSettledHere = false;
      if (!judged.ok && judged.reason === 'topic' && judged.detail === 'bubble_length') {
        const askedLength = (input.retry?.problem ?? '').includes('about 80 characters');
        if (askedLength || last) {
          const settled = settleLitWalkReply(sentProse);
          const again = bubblesFor(settled.text);
          if (again) {
            const rejudged = judgeFriendReply(again.judgedText, judgeInput, {
              ...judgeOptions,
              lengthSettled: true,
            });
            if (rejudged.ok) {
              lengthSettledHere = true;
              judged = rejudged;
              sentProse = settled.text;
              sentBubbles = again.bubbles;
              sentText = again.judgedText;
            }
          }
        }
      }
      if (judged.ok) {
        // The length ask and the split already ran above when the judge refused
        // the long draft. A draft the judge accepted still takes that same ask.
        const overCap =
          threadOnboardingV2Enabled() &&
          input.step !== 'find_show' &&
          splitBlankLineBubbles(sentProse).some((bubble) => bubble.length > LIT_WALK_BUBBLE_MAX);
        const askedLength = (input.retry?.problem ?? '').includes('about 80 characters');
        if (overCap && !askedLength && !last && !lengthSettledHere) {
          const closedSchedule = capture.scheduleDone && capture.scheduleAdds.length === 0;
          const problem = turnRetry(
            'topic',
            'bubble_length',
            closedSchedule ? judgeInput : input,
          );
          noteRefusal(
            { reason: 'topic', detail: 'bubble_length', step: input.step, prompt },
            'unusable',
          );
          return {
            fail: 'unusable',
            capture: closedSchedule ? capture : captureKeepingNameSkip(capture, empty),
            retry: { draft: sentProse, problem },
          };
        }
        // A question about what connecting does that only re-asks, or that
        // answers and stops, is asked once more: answer, then the offer.
        const offerMissed =
          threadOnboardingV2Enabled() &&
          input.step === 'google' &&
          marks.parentQuestion &&
          !(marks.offered.includes('gmail') && marks.offered.includes('calendar'));
        const askedOffer = (input.retry?.problem ?? '').includes('facts.access');
        if (offerMissed && !askedOffer && !last) {
          noteRefusal(
            { reason: 'question', detail: 'parent_asked', step: input.step, prompt },
            'unusable',
          );
          return {
            fail: 'unusable',
            capture,
            retry: {
              draft: sentProse,
              problem: turnRetry('question', 'parent_asked', input),
            },
          };
        }
        const proseOut = overCap ? settleLitWalkReply(sentProse).text : sentProse;
        // The draft's own field, not the parent's words. Only the first draft:
        // the one rewrite is sent either way, and this check never drops the turn.
        if (composed.expecting === true && prompt === 'full' && input.retry == null) {
          const reader: ExpectingDraftReader | null =
            options.readExpectingDraft ?? sharedExpectingDraftReader();
          let reading: { asksDueOrNewbornBeforeCity: boolean } | null = null;
          if (!reader) {
            console.info(
              { reason: 'expecting_check_unavailable', step: input.step },
              'onboarding-friend: expecting draft check skipped',
            );
          } else {
            try {
              reading = await reader(composed.reply.trim());
            } catch (err) {
              console.info(
                {
                  reason: 'expecting_check_failed',
                  detail: err instanceof Error ? err.constructor.name : 'unknown',
                  step: input.step,
                },
                'onboarding-friend: expecting draft check unreadable',
              );
            }
          }
          if (reading?.asksDueOrNewbornBeforeCity === false) {
            noteRefusal({ reason: 'expecting_before_city', step: input.step, prompt }, 'unusable');
            return {
              fail: 'unusable',
              capture,
              retry: {
                draft: composed.reply.trim(),
                problem: turnRetry('expecting_before_city', undefined, input),
              },
            };
          }
        }
        return {
          prose: proseOut,
          bubbles: sentBubbles,
          capture,
          step: judgeInput.step,
          asks: sentProse === prose ? marks.asks : false,
          placeAsk: sentProse === prose ? marks.placeAsk : null,
          ...(sentProse === prose && composed.asksActivities === true
            ? { asksActivities: true }
            : {}),
          ...(sentProse === prose && composed.asksKidsName === true ? { asksKidsName: true } : {}),
          ...(composed.wantsLinks === true ? { wantsLinks: true } : {}),
        };
      }
      return reject(judged);

      function reject(judged: FriendJudgeRefusal) {
        noteRefusal(
          {
            reason: judged.reason,
            ...(judged.kinds ? { kinds: judged.kinds } : {}),
            ...(judged.count ? { count: judged.count } : {}),
            step: input.step,
            judgedAs: judgeInput.step,
            prompt,
          },
          'unusable',
        );
        const nameDecline =
          firstTextFriendReadEnabled() &&
          judged.reason === 'privacy' &&
          (capture.nameDeclined || capture.kidsNamesDeclined);
        const parentAsked =
          judgeOptions.parentAsked === true &&
          (judged.reason === 'question' || judged.reason === 'topic') &&
          (judged.detail == null || judged.detail === 'asks_nothing');
        return {
          fail: 'unusable' as const,
          capture,
          retry: {
            draft,
            problem: turnRetry(
              judged.reason,
              nameDecline ? 'name_declined' : parentAsked ? 'parent_asked' : judged.detail,
              judgeInput,
            ),
          },
        };
      }
    } catch (err) {
      // The place lookup ran out. One more compose answers without it.
      // A caller that set its own budget (the opening turn) is already at that
      // ceiling. Recovering the place would spend it twice. The 20s place
      // lookup is the one that continues without the place.
      if (
        err instanceof FriendAttemptTimeout &&
        !fast &&
        placeInPlay(input) &&
        options.attemptTimeoutMs == null
      ) {
        return attempt(prompt, { ...input, placeSkipped: true }, last, sendFlagged, fast, fallback);
      }
      noteRefusal(
        {
          err: err instanceof Error ? err.name : 'unknown',
          ...(err instanceof StructuredOutputError
            ? { outcome: err.outcome, stopReason: err.stopReason }
            : {}),
          ...(err instanceof z.ZodError
            ? {
                issues: err.issues
                  .slice(0, 5)
                  .map((issue) => `${issue.path.join('.')}:${issue.code}`),
              }
            : {}),
          step: input.step,
          prompt,
        },
        'compose',
      );
      return { fail: 'model_failed', capture: empty, timedOut: attemptTimedOut(err) };
    } finally {
      clearTimeout(attemptTimer);
    }
  };

  // Only the reply that goes out carries its capture. A refused draft's
  // decisions (a no to the co-parent, a schedule add) were never confirmed to
  // the parent; when nothing goes out, only plain facts they gave are kept.
  const failed = async (reason: FriendFallback, capture: OnboardingCapture) => {
    await page(reason);
    const result = unsent(reason, input.step);
    return withSignupAsk({ ...result, capture: factsOnly(withPre(capture)) });
  };

  // A hang is not three more hangs. One faster Haiku pass still writes the reply.
  // If that pass also fails, the page is the same empty send as before.
  const fastReply = async (turn: FriendVoiceInput, prior: OnboardingCapture) => {
    const fastInput: FriendVoiceInput = {
      ...turn,
      retry: turn.retry ?? {
        draft: '',
        problem:
          'The last reply did not come back in time. Write it again in one or two bubbles, each under about 80 characters. Answer what they just said, then the one next thing this step asks.',
      },
    };
    const fast = await attempt('short', fastInput, true, false, true);
    if ('prose' in fast) {
      console.info(
        { recovered: true, step: input.step, lane: 'fast' },
        'onboarding-friend: fast lane recovered',
      );
      return finish(
        fast.prose,
        fast.bubbles,
        'retry',
        mergeCaptures(prior, fast.capture),
        fast.step,
        fast.asks,
        fast.placeAsk,
        {
          asksActivities: fast.asksActivities,
          asksKidsName: fast.asksKidsName,
          wantsLinks: fast.wantsLinks,
        },
      );
    }
    console.info(
      { step: input.step, fallback: fast.fail, lane: 'fast' },
      'onboarding-friend: fast lane unsent',
    );
    return failed(fast.fail, mergeCaptures(prior, fast.capture));
  };

  // The refusals ran out. One more draft, and that one has to pass. If it does
  // not, the turn pages #ops. It does not end with no reply and no page.
  const recoverOrPage = async (
    reason: FriendFallback,
    capture: OnboardingCapture,
    turn: FriendVoiceInput,
    priorRetry: FriendVoiceInput['retry'],
  ) => {
    if (!threadOnboardingV2Enabled() || reason !== 'unusable') return failed(reason, capture);
    // Bedrock already wrote the last attempt. Another Gemini pass is not that last model.
    if (kidsNameAgainFallbackUsed) return failed(reason, capture);
    const told = priorRetry?.problem?.trim() ?? '';
    const problem = told
      ? `${told} The last draft was not sent. Write one reply that passes.`
      : 'The last draft was not sent. Answer what they just said, then the one next thing. Each bubble is about 80 characters. Write one reply that passes.';
    const againInput: FriendVoiceInput = {
      ...turn,
      retry: { draft: priorRetry?.draft ?? '', problem },
    };
    const again = await attempt('short', againInput, true);
    if ('prose' in again) {
      console.info(
        { recovered: true, step: input.step, pass: 'final' },
        'onboarding-friend: retry recovered',
      );
      return finish(
        again.prose,
        again.bubbles,
        'retry',
        mergeCaptures(capture, again.capture),
        again.step,
        again.asks,
        again.placeAsk,
        {
          asksActivities: again.asksActivities,
          asksKidsName: again.asksKidsName,
          wantsLinks: again.wantsLinks,
        },
      );
    }
    if (again.timedOut && options.attemptTimeoutMs == null) {
      return fastReply(againInput, mergeCaptures(capture, again.capture));
    }
    return failed(again.fail, mergeCaptures(capture, again.capture));
  };

  const firstPrompt = options.prompt === 'short' ? 'short' : 'full';
  const first = await attempt(firstPrompt);
  if ('prose' in first) {
    return finish(
      first.prose,
      first.bubbles,
      firstPrompt === 'short' ? 'retry' : 'composed',
      first.capture,
      first.step,
      first.asks,
      first.placeAsk,
      {
        asksActivities: first.asksActivities,
        asksKidsName: first.asksKidsName,
        wantsLinks: first.wantsLinks,
      },
    );
  }
  // A caller that set the budget (the opening turn, 4.5s twice, under ten seconds)
  // keeps that ceiling. The faster pass is for a hang at the normal 12s budget.
  if (first.fail === 'model_failed' && first.timedOut && options.attemptTimeoutMs == null) {
    return fastReply(input, first.capture);
  }
  if (firstPrompt === 'short') {
    return recoverOrPage(first.fail, first.capture, input, first.retry ?? input.retry ?? null);
  }

  // The parent's message settled the current item (a name, a yes) but the
  // reply was off: the retry writes from where the walk now is, so the model
  // is not left asking for what it was just told.
  const declinedName = first.retry?.problem.startsWith('They would rather not share a name.');
  const heldName = first.retry?.problem.includes("Do not ask the child's name again");
  // A closed connector stays the step for the retry, so the rewrite accepts the no
  // instead of being pointed at the next connect.
  const holdAsk =
    intakeKatWalkEnabled() &&
    (first.retry?.problem.includes("Leave the walk's next question out") === true ||
      first.retry?.problem.includes('They skipped a name.') === true ||
      connectorJustClosed(first.capture) ||
      nameSkippedThisTurn(input, first.capture));
  const advanced =
    first.fail === 'unusable' && !holdAsk ? advancedInput(input, first.capture) : null;
  const retryBase = advanced?.input ?? input;
  const nextStep = judgeInputFor(retryBase, first.capture).step;
  // A length rewrite keeps the draft's own question. Told the step's next
  // question too, a find answer that ran a few characters long came back
  // asking the child's name instead.
  const lengthOnly =
    threadOnboardingV2Enabled() &&
    (first.retry?.problem ?? '').includes('about 80 characters') &&
    retryBase.findLines.length > 0;
  const activitiesAgainRetry = (first.retry?.problem ?? '').startsWith(
    'You already asked what activities',
  );
  const askNote =
    holdAsk || lengthOnly || activitiesAgainRetry
      ? ''
      : declinedName
      ? ` Then ask the next thing the way a friend would, in one short line. If that is email, ask about school and camp email, not a setup step. ${intakeKatWalkEnabled() ? 'Write it plainly, in your own words.' : 'Do not say next, next up, or to start.'} Do not describe what you see, read, or keep.`
      : heldName
        ? ''
        : ZERO_QUESTION_STEPS.has(nextStep) ||
            FLEX_QUESTION_STEPS.has(nextStep) ||
            yesToLink(retryBase, first.capture)
          ? ''
          : ` This message should ${askInWords(nextStep, retryBase)}.`;
  const retryInput = {
    ...retryBase,
    // The first draft's own capture. The retry prompt can carry the expecting fact
    // even when the walk step did not move.
    ...(first.capture.expecting === true ? { expecting: true } : {}),
    retry: first.retry ? { ...first.retry, problem: `${first.retry.problem}${askNote}` } : null,
  };
  const keepAnswering = friendVoiceKeepAnsweringEnabled();
  const second = await attempt('short', retryInput, !keepAnswering);
  if ('prose' in second) {
    console.info({ recovered: true, step: input.step }, 'onboarding-friend: retry recovered');
    const capture = mergeCaptures(
      first.capture,
      advanced ? mergeCaptures(advanced.settled, second.capture) : second.capture,
    );
    return finish(
      second.prose,
      second.bubbles,
      'retry',
      capture,
      second.step,
      second.asks,
      second.placeAsk,
      {
        asksActivities: second.asksActivities,
        asksKidsName: second.asksKidsName,
        wantsLinks: second.wantsLinks,
      },
    );
  }
  if (second.timedOut && options.attemptTimeoutMs == null) {
    return fastReply(retryInput, mergeCaptures(first.capture, second.capture));
  }
  if (!keepAnswering) {
    return recoverOrPage(
      second.fail,
      mergeCaptures(first.capture, second.capture),
      retryInput,
      second.retry ?? retryInput.retry ?? null,
    );
  }

  // VIL-883, lit. Two unusable drafts are not the end of the turn. Up to two more
  // short drafts are asked. The first usable one goes out. If every one is
  // unusable, the page and the empty send are the same as the one retry.
  let priorCapture = mergeCaptures(first.capture, second.capture);
  let lastFail = second.fail;
  let lastRetry = second.retry ?? first.retry ?? null;
  let lastTurn: FriendVoiceInput = retryInput;
  for (let extra = 0; extra < 2; extra += 1) {
    const againInput: FriendVoiceInput = {
      ...retryBase,
      retry: lastRetry
        ? { draft: lastRetry.draft, problem: `${lastRetry.problem}${askNote}` }
        : null,
    };
    lastTurn = againInput;
    const again = await attempt('short', againInput, extra === 1);
    if ('prose' in again) {
      console.info(
        { recovered: true, step: input.step, extra: extra + 1 },
        'onboarding-friend: retry recovered',
      );
      const capture = mergeCaptures(
        priorCapture,
        advanced ? mergeCaptures(advanced.settled, again.capture) : again.capture,
      );
      return finish(
        again.prose,
        again.bubbles,
        'retry',
        capture,
        again.step,
        again.asks,
        again.placeAsk,
        {
          asksActivities: again.asksActivities,
          asksKidsName: again.asksKidsName,
          wantsLinks: again.wantsLinks,
        },
      );
    }
    if (again.timedOut && options.attemptTimeoutMs == null) {
      return fastReply(againInput, mergeCaptures(priorCapture, again.capture));
    }
    priorCapture = mergeCaptures(priorCapture, again.capture);
    lastFail = again.fail;
    if (again.retry) lastRetry = again.retry;
  }
  return recoverOrPage(lastFail, priorCapture, lastTurn, lastRetry);
}

/**
 * The parent's name comes from their own words, never from a kid's name or a
 * name elsewhere in the facts (the founder's, a sender's).
 */
function ownNameOnly(capture: OnboardingCapture, input: FriendVoiceInput): OnboardingCapture {
  const name = capture.parentName?.trim();
  if (!name) return capture;
  const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const first = fold(name).split(/\s+/u)[0] ?? '';
  const words = new Set(fold(input.parentWords).split(/[^\p{L}'’-]+/u));
  const kids = [...(input.children ?? []), ...capture.children].map((kid) => fold(kid.name ?? ''));
  if (words.has(first) && !kids.includes(fold(name)) && !kids.includes(first)) return capture;
  return { ...capture, parentName: null };
}

/** The join number or phrase, written into the prose instead of riding below it. */
function carriesJoin(prose: string, join: { line: string; phrase: string }): boolean {
  const digits = join.line.replace(/\D/g, '');
  const proseDigits = prose.replace(/\D/g, '');
  return (
    (digits.length >= 7 && proseDigits.includes(digits.slice(-7))) ||
    prose.toLowerCase().includes(join.phrase.toLowerCase())
  );
}

/**
 * VIL-948. The model's own fields. An omitted field is not a refusal: only an
 * explicit miss is sent back. Nothing here reads the parent's words except the
 * US ZIP shape, which is the same postal parse the place reader already uses.
 */
function replyAsksCityAndAges(reply: string): boolean {
  return /\bcity\b|\btown\b/i.test(reply) && /\bhow old\b|\bages?\b/i.test(reply);
}

function replyAsksCity(reply: string): boolean {
  return /\bcity\b|\btown\b/i.test(reply);
}

function replyAsksAges(reply: string): boolean {
  return /\bhow old\b|\bages?\b/i.test(reply);
}

/** Checklist and stored labels, not the parent's words. */
function cityAlreadyGiven(input: FriendVoiceInput): boolean {
  return Boolean(input.placeLabel?.trim()) || input.checklist?.postal === true;
}

function agesAlreadyGiven(input: FriendVoiceInput): boolean {
  return (
    Boolean(input.agesLabel?.trim()) ||
    (input.ageMonths?.length ?? 0) > 0 ||
    input.checklist?.ages === true
  );
}

export function friendReadProblem(
  input: FriendVoiceInput,
  composed: FriendComposed,
): 'argued_name' | 'reasked' | 'expecting_age' | 'zip_unreacted' | 'postal_opener' | null {
  // The model decides whether a lone word is a child's name. A greeting is not
  // forced into children. Retry only when the draft itself says a name is not a name.
  if (composed.arguedName === true) return 'argued_name';
  const prior = [...input.recentTurns].reverse().find((turn) => turn.role === 'hale');
  // Continuing an unanswered opener item is not a re-ask. Asking the opener
  // pair again, or asking an item they already gave, is.
  if (composed.reasked === true) return 'reasked';
  if (prior != null && replyAsksCityAndAges(prior.body)) {
    const asksCity = replyAsksCity(composed.reply);
    const asksAges = replyAsksAges(composed.reply);
    if (asksCity && asksAges) return 'reasked';
    if (asksCity && cityAlreadyGiven(input)) return 'reasked';
    if (asksAges && agesAlreadyGiven(input)) return 'reasked';
  }
  if (composed.expecting === true && composed.stillAsksAge === true) return 'expecting_age';
  const town = input.zipTown?.city;
  if (
    messageHasUsZip(input.parentWords) &&
    (composed.placeReacted === false ||
      (town != null && !foldMessage(composed.reply).includes(foldMessage(town))))
  ) {
    return 'zip_unreacted';
  }
  if (
    firstTextCityAgesForInbound() &&
    input.introduce === true &&
    !input.placeLabel &&
    composed.placeAsk === 'full'
  ) {
    return 'postal_opener';
  }
  return null;
}

export type KatWalkProblem =
  | 'dropped_ask'
  | 'privacy_script'
  | 'too_long'
  | 'closed_again'
  | 'labels_step'
  | 'connect_with_answer'
  | 'connector_closed';

/**
 * Kat walk. This turn skipped a name whose checklist item was still open.
 * A later turn, after that item is already closed, does not count.
 */
export function nameSkippedThisTurn(
  input: Pick<FriendVoiceInput, 'checklist'>,
  capture: Pick<OnboardingCapture, 'nameDeclined' | 'kidsNamesDeclined'>,
): boolean {
  if (!intakeKatWalkEnabled() || !input.checklist) return false;
  const parentSkip = capture.nameDeclined === true && input.checklist.name !== true;
  const kidsSkip = capture.kidsNamesDeclined === true && input.checklist.kids !== true;
  return parentSkip || kidsSkip;
}

/** Retry text for a this-turn name skip. Accept the skip. Ask nothing. */
const NAME_SKIPPED_RETRY =
  'They skipped a name. Accept that in a few words. This reply asks nothing: not that name, not the next item. Set asksCount to 0. Write it again.';

export type SkippedNameRetryAction = 'kept' | 'replaced' | 'left';

/**
 * This-turn name skip, and the parent did not ask. Decide by reason and detail.
 * Keep a correction that does not ask for a question, and add the skip note.
 * Where a correction mixes a real fix with a question or next-step ask, keep
 * the fix and drop the ask. Replace a correction that is only that ask. Leave
 * answer retries alone.
 */
export function skippedNameRetry(
  reason: Parameters<typeof retryProblem>[0],
  detail?: string,
  input?: FriendVoiceInput,
): { action: SkippedNameRetryAction; problem: string } {
  const original = retryProblem(reason, detail, input);
  if (
    reason === 'dropped_ask' ||
    reason === 'connect_with_answer' ||
    detail === 'parent_asked' ||
    detail === 'answer_missing' ||
    detail === 'answer_not_first' ||
    detail === 'answer_asks'
  ) {
    return { action: 'left', problem: original };
  }
  if (reason === 'too_long' || (reason === 'topic' && detail === 'bubble_length')) {
    const length = retryProblem('topic', 'bubble_length', input);
    return {
      action: reason === 'too_long' ? 'replaced' : 'kept',
      problem: `${length} ${NAME_SKIPPED_RETRY}`,
    };
  }
  const mixed = skippedNameMixedCorrection(reason, detail, input);
  if (mixed) return { action: 'replaced', problem: `${mixed} ${NAME_SKIPPED_RETRY}` };
  if (skippedNameAsksQuestionOrNext(reason, detail)) {
    return { action: 'replaced', problem: NAME_SKIPPED_RETRY };
  }
  return { action: 'kept', problem: `${original} ${NAME_SKIPPED_RETRY}` };
}

/** Corrections that ask for a question or the next walk step, with no separate fix to keep. */
function skippedNameAsksQuestionOrNext(
  reason: Parameters<typeof retryProblem>[0],
  detail?: string,
): boolean {
  if (reason === 'question') {
    return detail !== 'asks_nothing';
  }
  if (reason === 'topic') {
    return (
      detail !== 'negative_frame' &&
      detail !== 'too_many_bubbles' &&
      detail !== 'listings before they said what the kids do'
    );
  }
  return false;
}

/** A real fix mixed with a question or next-step ask. Keep the fix. Drop the ask. */
function skippedNameMixedCorrection(
  reason: Parameters<typeof retryProblem>[0],
  detail: string | undefined,
  input: FriendVoiceInput | undefined,
): string | null {
  if (reason === 'expecting_age') {
    return 'They are expecting, and that answers ages. One warm short line in your own words. Do not ask how old the baby is. Do not invent an age or a birth date. Write the reply again.';
  }
  if (reason === 'activities_again') {
    return 'You already asked what activities, lessons, or sports they do, or they already asked to find a class. Do not ask that again. When facts.findLines has lines, name up to two of them. Keep the activity in facts.findAsk. Do not answer a drum or piano ask with a different activity. Do not say nothing unless facts.search ran and facts.search.empty is true. When it is empty, name the nearest alternative in the lines. Write the reply again.';
  }
  if (reason === 'kids_name_again' && detail !== 'continue') {
    return "You already asked the child's name. Do not ask it again. When facts.findLines has lines, name up to two of them. Write the reply again.";
  }
  if (reason === 'place_closed') {
    return 'They turned the place down twice, so it is settled, and the draft asked for it again. Accept the no, with no code, ZIP or town in it.';
  }
  if (reason === 'topic' && detail === 'too_many_bubbles') {
    return 'Too many bubbles. At most two picks, one line each. A blank line between bubbles. Write it again.';
  }
  if (reason === 'invented' && detail === 'bare_nothing') {
    return 'The search came back empty. Do not stop at nothing. Say first that nothing fits, then name the nearest alternative in facts.findLines. Set saysNothing only when facts.search.empty is true. Write it again.';
  }
  if (reason === 'invented' && detail === 'unsearched_nothing') {
    return 'Do not say nothing. Nothing is allowed only when facts.search ran and facts.search.empty is true. When facts.findLines has lines, name up to two. When the only lines have misses, say first that nothing fits, then name that alternative. Write it again.';
  }
  if (reason === 'stop_still_asking') {
    return 'It set stopAsking and still asked a question. stopAsking ends the conversation, so that question would never be answered. If the parent asked Hale to stop, write a close that asks nothing; if not, set stopAsking false.';
  }
  if (reason === 'identity' && detail === 'price' && threadOnboardingV2Enabled()) {
    return 'They asked what Hale itself costs. Do not quote a Hale price. Say villagehale.com has those details. A class or camp price is not this: say the price from the find line when it is there, and when it is not, say that. Write it again.';
  }
  if (reason === 'premature') {
    return 'It says the connector is already on. It is not until they tap the link.';
  }
  if (reason === 'other_connector') {
    return "The draft offered to connect the connector this step is not (Gmail on the calendar step, the calendar on the Gmail step), but the link under it connects only this step's.";
  }
  if (reason === 'labels_step') {
    return "Leave the walk's next question out. A line labels or announces a step.";
  }
  if (reason === 'postal_opener') {
    return 'Do not lead with a postal code or a ZIP. Set placeAsk to none. Write the reply again.';
  }
  if (reason === 'topic' && detail === 'listings before they said what the kids do') {
    return 'It listed classes before they said what the kids do. Name only what facts or the parent gave.';
  }
  if (reason === 'invented' && detail === 'listings before they said what the kids do') {
    return 'It listed classes before they said what the kids do. Name only what facts or the parent gave.';
  }
  if (reason === 'argued_name' && input && offeredKidName(input)) {
    const name = offeredKidName(input);
    return `parentWords is one word (${name}). If it is a greeting, it is not a name. Otherwise accept it the first time, including an unusual name, and put it in children. Warmly acknowledge it as the child's name. Do not ask the child's name again, and do not ask what to call the parent. Write the reply again.`;
  }
  if (reason === 'reasked') {
    const again =
      input && offeredKidName(input)
        ? "You asked again for something they already gave, or you asked the opener again. Say the child's name back. Do not ask the child's name again, and do not ask what to call the parent. Write the reply again."
        : 'You acknowledged an answer and asked the same thing again. Write the reply again.';
    if (input && input.findLines.length > 0) {
      return `${again} Name a class from the find lines. Do not ask the name in place of naming the class.`;
    }
    return again;
  }
  return null;
}

/** A refused draft still carries a this-turn name skip, so the retry does not advance. */
function captureKeepingNameSkip(
  capture: OnboardingCapture,
  fallback: OnboardingCapture,
): OnboardingCapture {
  if (!capture.nameDeclined && !capture.kidsNamesDeclined) return fallback;
  return {
    ...fallback,
    nameDeclined: capture.nameDeclined,
    kidsNamesDeclined: capture.kidsNamesDeclined,
  };
}

/** The open connector this draft just closed. A name is not one: the walk may move on. */
export function connectorJustClosed(capture: OnboardingCapture): boolean {
  return (
    capture.connectGmail === false ||
    capture.gmailLater === true ||
    capture.connectCalendar === false ||
    capture.calendarLater === true ||
    capture.connectGoogle === false ||
    capture.googleLater === true ||
    capture.coparentGroup === false
  );
}

/**
 * Lit walk. The model marks a reply that dropped their question, recited access,
 * ran long, or asked something they already closed. A line over 160 characters
 * is refused only when it cannot split into three bubbles of that length. Dark,
 * this is null.
 */
export function katWalkProblem(
  _input: FriendVoiceInput,
  composed: FriendComposed,
): KatWalkProblem | null {
  if (!intakeKatWalkEnabled()) return null;
  if (composed.droppedAsk === true) return 'dropped_ask';
  if (composed.privacyScript === true) return 'privacy_script';
  if (composed.closedAgain === true) return 'closed_again';
  if (composed.labelsStep === true) return 'labels_step';
  if (composed.tooLong === true) return 'too_long';
  // Their message asked for something, and this reply answers it and also offers to
  // connect. The model's own field says so; the offer waits for a later message.
  // The lit Google step answers what connecting does and then offers. That reply
  // sets both fields on purpose. Every other step still keeps the offer for later.
  if (
    composed.parentQuestion === true &&
    (composed.connectorsOffered?.length ?? 0) > 0 &&
    !(threadOnboardingV2Enabled() && _input.step === 'google')
  ) {
    return 'connect_with_answer';
  }
  const bubbles = [...composed.reply.split(/\n+/u), ...(composed.groupLeads ?? [])]
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (bubbles.some((line) => !lineFitsInThree(line))) return 'too_long';
  return null;
}

/** A line over 160 characters that still splits into at most three bubbles of that length. */
function lineFitsInThree(line: string): boolean {
  if (line.length <= KAT_BUBBLE_MAX) return true;
  const pieces = splitAtSentences(line, KAT_BUBBLE_MAX)
    .split(/\n\n/u)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0);
  return (
    pieces.length > 0 &&
    pieces.length <= 3 &&
    pieces.every((piece) => piece.length <= KAT_BUBBLE_MAX)
  );
}

/**
 * Splits one text at its own sentence ends so no piece runs past {@link KAT_BUBBLE_MAX}.
 * Whole sentences only, in order, none added or dropped. A single sentence past the
 * limit stays whole. Pieces ride as separate bubbles (a blank line between them).
 */
/** Drops sentences that ask, keeps the rest in order. Used only so a last retry after a closed topic still reaches them. */
export function dropQuestionSentences(text: string): string {
  const kept = sentencesOf(text).filter((sentence) => !sentence.includes('?'));
  return kept.join(' ');
}

/**
 * The model's own sentence that refuses the name, taken out of the reply.
 * The rest is what the model wrote. Nothing is added. Null when the mark is
 * missing or removing it would leave nothing to send.
 */
export function replyWithoutNameArgument(
  reply: string,
  argument: string | null | undefined,
): string | null {
  const mark = argument?.trim() ?? '';
  if (!mark) return null;
  const sentences = sentencesOf(reply);
  const kept = sentences.filter((sentence) => sentence !== mark);
  if (kept.length === 0 || kept.length === sentences.length) return null;
  return kept.join(' ');
}

/**
 * What can still be sent from a flagged draft, using only the model's fields
 * and its own sentences. Null when that would be empty or would need new words.
 */
function flaggedDraftRemainder(
  composed: FriendComposed,
  problem: 'argued_name' | 'reasked' | 'expecting_age' | 'activities_again' | 'kids_name_again',
  input?: Pick<FriendVoiceInput, 'recentTurns' | 'kidsNameAsked'>,
): string | null {
  if (problem === 'argued_name') {
    return replyWithoutNameArgument(composed.reply, composed.nameArgument);
  }
  if (problem === 'kids_name_again') {
    return replyWithoutRepeatedKidsNameAsk(
      composed.reply,
      input?.recentTurns ?? [],
      input?.kidsNameAsked,
    );
  }
  const stripped = dropQuestionSentences(composed.reply).trim();
  return stripped.length > 0 ? stripped : null;
}

/** Drops a sentence that claims a registration Hale did not make. */
function dropClaimSentences(text: string): string {
  return sentencesOf(text)
    .filter((sentence) => !REGISTRATION_CLAIM.test(sentence))
    .join(' ');
}

export function splitAtSentences(text: string, max: number = KAT_BUBBLE_MAX): string {
  return splitSentencesToBubbles(text, max);
}

function splitLongBubbles(composed: FriendComposed, max: number = KAT_BUBBLE_MAX): FriendComposed {
  const pack = (text: string) => {
    const lines = text
      .split(/\n+/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const pieces = lines.flatMap((line) => {
      if (line.length <= max) return [line];
      const packed = packSentencesWhole(line) ?? line;
      return packed
        .split(/\n\n/u)
        .map((piece) => piece.trim())
        .filter((piece) => piece.length > 0);
    });
    return pieces.join('\n\n');
  };
  return {
    ...composed,
    reply: pack(composed.reply),
    ...(composed.groupLeads ? { groupLeads: composed.groupLeads.map((lead) => pack(lead)) } : {}),
  };
}

/** What the retry is told about the draft that was not sent. Plain words for the model. */
export function retryProblem(
  reason:
    | FriendJudgeFailure
    | 'schedule'
    | 'join'
    | 'other_connector'
    | 'unbacked_save'
    | 'health_echo'
    | 'unbacked_claim'
    | 'no_group_bubble'
    | 'stop_still_asking'
    | 'place_closed'
    | 'model_fields'
    | 'argued_name'
    | 'reasked'
    | KatWalkProblem
    | 'expecting_age'
    | 'expecting_before_city'
    | 'denies_capability'
    | 'zip_unreacted'
    | 'postal_opener'
    | 'activities_again'
    | 'kids_name_again',
  detail?: string,
  input?: FriendVoiceInput,
): string {
  switch (reason) {
    case 'model_fields':
      return 'The reply left out a decision field. Fill asksCount, asksName, speaksAsParent, joinInProse, messageIsYes, messageOnlyName, and questionBeforeList. Write the reply again.';
    case 'argued_name': {
      const name = input ? offeredKidName(input) : null;
      return name
        ? `parentWords is one word (${name}). If it is a greeting, it is not a name. Otherwise accept it the first time, including an unusual name, and put it in children. Warmly acknowledge it as the child's name. Do not ask the child's name again, and do not ask what to call the parent. Pick up one opener item that is still unanswered, the age or the city, unless both are already known. Write the reply again.`
        : 'If they gave a child\'s name, accept it the first time, including an unusual name. A greeting is not a name. Write the reply again.';
    }
    case 'reasked': {
      const again =
        input && offeredKidName(input)
          ? "You asked again for something they already gave, or you asked the opener again. Say the child's name back. Do not ask the child's name again, and do not ask what to call the parent. Pick up one opener item that is still unanswered, the age or the city, unless both are already known. Write the reply again."
          : 'You acknowledged an answer and asked the same thing again. Move on. Write the reply again.';
      if (input && input.findLines.length > 0) {
        return `${again} Name a class from the find lines. Do not ask the name in place of naming the class.`;
      }
      return again;
    }
    case 'expecting_age':
      return 'They are expecting, and that answers ages. One warm short line in your own words, then one question about what they are looking for: an older sibling, prenatal or new-baby classes, or nothing yet. Do not ask how old the baby is. Do not invent an age or a birth date. Write the reply again.';
    case 'expecting_before_city':
      return 'They are expecting. Ask the due date, or what a newborn needs, before the city. Do not ask how old the baby is. Do not invent an age or a birth date. Write the reply again.';
    case 'denies_capability':
      return 'You can open an activity link and you can offer to sign a child up, stopping at payment. Do not say you cannot. Write the reply again.';
    case 'zip_unreacted': {
      const town = input?.zipTown;
      const where = town ? `${town.city}${town.region ? `, ${town.region}` : ''}` : null;
      return where
        ? `They live in ${where}. Say that town. Do not say only the country, and do not file the digits and move on. Write the reply again.`
        : 'They gave a US ZIP. React to it like a friend. Do not file the digits and move on as if it were local. Write the reply again.';
    }
    case 'postal_opener':
      return 'The first text is two short bubbles: who you are, then which city and how old the kids are. Do not lead with a postal code or a ZIP. Set placeAsk to none. Write the reply again.';
    case 'activities_again':
      return 'You already asked what activities, lessons, or sports they do, or they already asked to find a class. Do not ask that again. When facts.findLines has lines, name up to two of them, then exactly one question. Keep the activity in facts.findAsk. Do not answer a drum or piano ask with a different activity. Do not say nothing unless facts.search ran and facts.search.empty is true. When it is empty, name the nearest alternative in the lines, or ask whether a nearby age, another part of the city, or another session would do. The reply ends with one question. Write the reply again.';
    case 'kids_name_again':
      if (detail === 'continue') {
        return "The parent's latest message still needs an answer. You already asked the child's name. Do not ask it again. The reply must continue the conversation. Write the reply again.";
      }
      return "You already asked the child's name. Do not ask it again. When facts.findLines has lines, name up to two of them, then exactly one question you have not asked. Write the reply again.";
    case 'place_closed':
      return 'They turned the place down twice, so it is settled, and the draft asked for it again. Accept the no and ask `next`, with no code, ZIP or town in it.';
    case 'no_group_bubble':
      return "A group bubble could not be sent: it was missing, or named a time, day, price, name or activity that is not in that group's own lines. Write one bubble per group in findGroups, from that group's lines only.";
    case 'stop_still_asking':
      return 'It set stopAsking and still asked a question. stopAsking ends the conversation, so that question would never be answered. If the parent asked Hale to stop, write a close that asks nothing; if not, set stopAsking false and ask.';
    case 'join':
      if (coparentStepOffersLink()) {
        if (detail === 'page') {
          return 'Code puts their Family page on its own line right below this reply, and the draft does not point at it. Say it is right below and how the join link works, and set joinPointer to below. Do not write the page address.';
        }
        if (detail === 'card') {
          return 'A connector card goes under this reply, so nothing about the other parent does: the join link waits for its own step. Do not say the Family page is below. joinPointer is null: it is never about the card.';
        }
        return 'You cannot start, set up or create a group, and you never text anyone first. Adding you to a group does not bring the other parent in. Offer only the join link in facts.coparentJoin, and nothing when it is null. Code places the Family page under the reply when they picked it: set joinPointer to below only when coparentGroupMode is link. Do not write a number or a page address. While coparentGroupMode is null nothing is below, so joinPointer is null.';
      }
      return linqGroupOnboardingV2Enabled()
        ? 'When coparentGroupMode is existing, code places the number on its own line under the reply. Set joinPointer to below when the reply points at it. Do not write the digits or a phrase to text. When it is new, say you will start the group and set joinPointer to hale_starts. A plain yes leaves coparentGroupMode null and joinPointer null.'
        : "Under their yes, code puts Hale's number and the phrase on their own lines right below. Set joinPointer to below when the reply points at them, wrong_owner when that number is the other parent's, placeholder when a stand-in sits where they go, hale_starts when Hale starts the group, or missing when the reply does not point at them. Do not write the number or the phrase.";
    case 'other_connector':
      return "The draft offered to connect the connector this step is not (Gmail on the calendar step, the calendar on the Gmail step), but the link under it connects only this step's. Ask about this step's connector only; the other one comes later.";
    case 'schedule': {
      const missed =
        'A scheduleAdd pointed at a line that does not fit that child or is not on the map, so nothing was saved. Use the n of a map line that matches, for a child its ages suit. When no line matches, nothing was saved: do not say it was. Do not contradict the reminder they asked for, and do not say you only have reminders for local programs or that an existing class cannot have one. Say plainly that this one is not on the calendar from here yet.';
      return threadOnboardingV2Enabled()
        ? `${missed} Each bubble about 80 characters. Do not also say you will watch it, remind them, keep an eye on it, keep it in mind, or keep the reminder. Do not say you got it, that it stays between you, or that you will hold or remember it. Do not name a day or a time as if it were saved. Stay on that reminder; do not leave it for the group chat.`
        : missed;
    }
    case 'health_echo':
      return 'The reply names a health or care activity. Someone else may be reading this thread. Acknowledge it without the name or the kind of care, and name the other activities they said. Write it again.';
    case 'unbacked_save': {
      const claim =
        'It says something was saved, noted, added or set, and nothing was saved this turn. Take that claim out. Keep the acknowledgement of what they already do. Do not take it back by saying you only have reminders for programs from the map, for local programs, or for programs nearby, and do not say an existing class cannot have a reminder. Do not confirm a day or time for a reminder that was not saved.';
      return threadOnboardingV2Enabled()
        ? `${claim} Do not say you will watch it, remind them, or keep an eye on it either.`
        : claim;
    }
    case 'unbacked_claim':
      return 'It promised something Hale does not do from here (an invite, or a change to how Hale texts). Leave that promise out.';
    case 'question':
      if (
        detail === 'parent_asked' ||
        detail === 'answer_missing' ||
        detail === 'answer_not_first' ||
        detail === 'answer_asks'
      ) {
        if (threadOnboardingV2Enabled() && input?.step === 'google') {
          return 'They asked what connecting does. The first bubble answers that in plain words from facts.access: the whole inbox and calendar are shared, Hale keeps only what is about the kids, Hale never sends mail or changes events, and they can disconnect any time. The next bubble is the offer, one question about watching Gmail and the calendar, then the unverified-app heads-up. Each bubble about 80 characters. Set parentQuestion true. questionAnswer is that first bubble, with no question mark. connectorsOffered lists gmail and calendar. Leave connectGoogle empty. Do not answer by only asking the question again. Write it again.';
        }
        return 'They asked something. Answer what they asked, in one short bubble of about 80 characters, then exactly one question. Use facts.findLines only when the question is about that find. Set asksCount to 1 and parentQuestion true. Leave connectGoogle empty. connectorsOffered is empty. Do not say nothing unless facts.search ran and facts.search.empty is true. When it is empty, ask which of a nearby age, another part of the city, or another session they want. Write it again.';
      }
      if (detail === 'needs_next') {
        return 'This reply asks nothing, and a search just ran. End with exactly one question: the listing, a nearby age, another part of the city, or another session. Set asksCount to 1. Write it again.';
      }
      if (detail === 'unpriced_next') {
        return 'They asked the price, and the find line has no price. Say that, and give the closest real next step: put that class ref in square brackets, or ask one question. Do not stall, and do not send them to villagehale.com. Write it again.';
      }
      if (detail === 'name_skipped') {
        return NAME_SKIPPED_RETRY;
      }
      if (detail === 'asks_nothing') {
        if (threadOnboardingV2Enabled() && input?.step === 'google') {
          return 'They said yes to the Google link. One bubble, no question mark. Set asks false, connectGoogle true, and connectorsOffered to gmail and calendar. The words "the link" come before "above". Do not ask about reminders or a next step.';
        }
        return intakeKatWalkEnabled()
          ? "This reply only accepts what they just closed. It has no question at all: not the kids' names, not Gmail, not the calendar, not anything else. Set asksCount to 0."
          : 'This message asks nothing. Set asksCount to 0.';
      }
      if (threadOnboardingV2Enabled() && input?.step === 'schedule') {
        return 'Exactly one question mark in the whole reply. Ask which reminders they want, with the options inside that one question. Do not write a second question. Do not mention a link, Gmail, or above.';
      }
      return input && ZERO_QUESTION_STEPS.has(input.step)
        ? friendVoiceModelFieldsEnabled()
          ? 'This message asks nothing. Set asksCount to 0.'
          : 'This message asks nothing. No question mark.'
        : `Exactly one question: ${askInWords(input?.step, input)}. Never ask for something already known.`;
    case 'privacy':
      if (detail === 'name_declined') {
        if (intakeKatWalkEnabled()) {
          return 'They would rather not share a name. Accept that in a few words. This reply asks nothing: not that name, not the next item. Do not describe what you see, read, or keep.';
        }
        return 'They would rather not share a name. Accept that and ask the next thing the way a friend would, in one short line. Do not say next, next up, or to start. Do not describe what you see, read, or keep.';
      }
      if (intakeKatWalkEnabled()) {
        return "Leave the walk's next question out. It described access in a way that is not true. Do not describe what is shared or kept. Write it again in one or two short lines.";
      }
      return 'It made a privacy claim that is not true. Google shares the whole inbox or calendar with Hale; Hale keeps and uses only what is about the kids. Do not say Hale only reads, only sees, or never sees some of it.';
    case 'invented':
      if (detail === 'unsearched_nothing' || detail === 'bare_nothing') {
        return detail === 'bare_nothing'
          ? 'The search came back empty. Do not stop at nothing. Say first that nothing fits, then name the nearest alternative in facts.findLines, or ask whether a nearby age, another part of the city, or another session would do. End with exactly one question. Set saysNothing only when facts.search.empty is true. Write it again.'
          : 'Do not say nothing. Nothing is allowed only when facts.search ran and facts.search.empty is true. When facts.findLines has lines, name up to two and ask one question. When the only lines have misses, say first that nothing fits, then name that alternative. Write it again.';
      }
      if (detail === 'registration_unposted') {
        return 'The reply claims the page gives no opening date, and the page states one. Set deniesOpeningDate to false and do not claim there is no opening date. Write the reply again.';
      }
      return `It named something not in facts${detail ? ` (${detail})` : ''}. Name only what facts or the parent gave.`;
    case 'premature':
      return 'It says the connector is already on. It is not until they tap the link: on a yes, point them to the link above; on the ask, just ask.';
    case 'topic':
      if (detail === 'parent_asked') {
        return 'They asked something. Answer it in one short bubble, in the affirmative. The reply ends with one question. Do not turn this into the connect ask. Leave connectGoogle empty and connectorsOffered empty. Write it again.';
      }
      if (detail === 'negative_frame') {
        return 'Say what is true, in the affirmative. Do not say you do not have an answer. Write it again.';
      }
      if (detail === 'bubble_length') {
        const shorter =
          'A bubble runs past about 80 characters, two short lines on a phone. One thought each, a blank line between bubbles. No trust essay. Write it again.';
        return threadOnboardingV2Enabled() && input?.step === 'schedule'
          ? `${shorter} Do not say you will watch it, remind them, keep an eye on it, keep it in mind, or keep the reminder. Do not name a day or a time as if it were saved. Stay on that reminder.`
          : shorter;
      }
      if (detail === 'too_many_bubbles') {
        return 'Too many bubbles. At most two picks, one line each, and one question. A blank line between bubbles. Write it again.';
      }
      if (intakeKatWalkEnabled()) {
        return "Leave the walk's next question out. One short question, in their words, about this connector only. Do not describe what is shared or kept.";
      }
      if (input?.step === 'google') {
        return 'This message asks to connect Gmail and Google Calendar together, with the one link code puts under it: a trust line from facts.access, a word about the screen in facts.googleLink, then that question. List both gmail and calendar in connectorsOffered.';
      }
      return input?.step === 'calendar'
        ? 'This message asks to connect their Google Calendar: a trust line from facts.access, then that question.'
        : 'This message asks to connect their Gmail: a trust line from facts.access, then that question.';
    case 'link':
      return input?.coparentLink
        ? 'It mentioned a link that does not go with this message. Do not mention a link. If they asked about the other parent, name their Family page instead.'
        : 'It mentioned a link that does not go with this message. Do not mention a link.';
    case 'identity':
      return detail === 'price'
        ? threadOnboardingV2Enabled()
          ? 'They asked what Hale itself costs. Do not quote a Hale price. Say villagehale.com has those details. A class or camp price is not this: say the price from the find line when it is there, and when it is not, say that and give the closest real next step. Write it again.'
          : 'They asked about price: say in a clause that villagehale.com has the details, including price. Never say it is free or quote a price.'
        : detail === 'unknown_name'
          ? 'unknown_name'
          : 'You are Hale; talk to the parent, never about them by name, and never call yourself by their name. When they asked who this is, name the company from facts.identity.';
    case 'dropped_ask':
      return "Leave the walk's next question out. They asked for something and this reply does not answer it. Answer that. Do not ask to connect anything in this reply.";
    case 'privacy_script':
      return "Leave the walk's next question out. This reply describes what is shared or kept. Take that out. One or two short lines, in your own words.";
    case 'too_long':
      return "Leave the walk's next question out. A bubble runs past two short lines on a phone. One thought each, most of them a single short line.";
    case 'connect_with_answer':
      return "Leave the walk's next question out. They asked for something: answer it and stop there. Do not offer to connect Gmail or the calendar in this reply. connectorsOffered is empty.";
    case 'labels_step':
      return "Leave the walk's next question out. A line labels or announces a step. Ask the question itself, plainly, the way you would text a friend, with nothing in front of it.";
    case 'closed_again':
      return "Leave the walk's next question out. They already closed that. Do not ask it again. This reply only accepts the no.";
    case 'connector_closed':
      return "Leave the walk's next question out. They just closed that connector. This reply only accepts the no and asks nothing else.";
    default:
      return `It broke a rule (${reason}). Write it again, plainly, keeping every rule.`;
  }
}

export function askInWords(
  step: FriendStep | undefined,
  input?: Pick<FriendVoiceInput, 'coarseCodeAsked'>,
): string {
  switch (step) {
    case 'email':
      return intakeKatWalkEnabled()
        ? 'ask whether they want to connect Gmail, in one short line, in their words'
        : 'ask whether they want to connect their Gmail (one trust line from facts.access first)';
    case 'calendar':
      return intakeKatWalkEnabled()
        ? 'ask whether they want to connect their calendar, in one short line, in their words'
        : 'ask whether they want to connect their Google Calendar (one trust line from facts.access first)';
    case 'activities':
      return 'ask what the kids already do (classes, sports, lessons), as one question';
    case 'google':
      return threadOnboardingV2Enabled()
        ? 'two short bubbles with a blank line between them, each about 80 characters: one question about watching Gmail and the calendar, then the unverified-app screen and the way past it from facts.googleLink. No URL'
        : intakeKatWalkEnabled()
          ? 'ask whether they want to connect Gmail and the calendar with the one link, in one short line, in their words'
          : "ask whether they want to connect Gmail and Google Calendar with the one link (one trust line from facts.access and a word about Google's screen from facts.googleLink first)";
    case 'schedule':
      return 'ask which of the map activities they want reminders for (suggest one per kid first)';
    case 'coparent':
      return coparentStepOffersLink()
        ? "ask whether they would like the other parent in on the kids' plans, through the join link"
        : 'ask whether a group chat with the other parent would help';
    case 'names':
    case 'name_confirm':
      return 'ask what to call them';
    case 'kids_names':
      return "ask the kids' first names";
    case 'ages':
      return 'ask how old each kid is';
    case 'place':
      return input?.coarseCodeAsked === true
        ? 'ask the coarse code, or, when they declined it again, ask `next` instead'
        : 'ask their postal code or ZIP, or, when they just declined it, the coarse code instead, with `placeDeclined` false';
    default:
      return 'ask the open item';
  }
}

/**
 * A first no to the place gets the coarse code, so only a no after that ask, or a
 * place already declined, closes it, whatever the draft marked.
 */
function placeOpenUntilCoarseAsked(
  capture: OnboardingCapture,
  input: Pick<FriendVoiceInput, 'coarseCodeAsked' | 'placeDeclined'>,
): OnboardingCapture {
  if (!capture.placeDeclined || input.coarseCodeAsked === true || input.placeDeclined === true)
    return capture;
  return { ...capture, placeDeclined: false };
}

/** The capture fields a retry may build on: facts, a connector answer, a declined place, a closed schedule. */
function settledFacts(capture: OnboardingCapture): OnboardingCapture {
  return {
    ...factsOnly(capture),
    nameConfirmed: capture.nameConfirmed,
    connectGmail: capture.connectGmail,
    connectCalendar: capture.connectCalendar,
    ...(capture.connectGoogle !== undefined ? { connectGoogle: capture.connectGoogle } : {}),
    // A no to reminders survives a refused draft. A schedule add is a confirmation,
    // not a close, and does not.
    ...(capture.scheduleDone && capture.scheduleAdds.length === 0
      ? { scheduleDone: true as const }
      : {}),
    // The parent's second no settles the place whatever the draft said next.
    placeDeclined: capture.placeDeclined,
    // VIL-948. A no to a name survives a refused draft, so the retry asks the
    // next thing. Dark, a refused draft still drops it.
    ...(firstTextFriendReadEnabled() || intakeKatWalkEnabled()
      ? {
          nameDeclined: capture.nameDeclined,
          kidsNamesDeclined: capture.kidsNamesDeclined,
        }
      : {}),
    ...(intakeKatWalkEnabled()
      ? {
          ...(capture.gmailLater ? { gmailLater: true as const } : {}),
          ...(capture.calendarLater ? { calendarLater: true as const } : {}),
          ...(capture.coparentGroup === false ? { coparentGroup: false as const } : {}),
        }
      : {}),
  };
}

/**
 * The input as it stands after a capture that moved the walk on, or null when
 * the capture did not. Facts, a connector answer, a declined place, and a closed
 * schedule carry over. A schedule add does not: a confirmation is not a close.
 */
function advancedInput(
  input: FriendVoiceInput,
  capture: OnboardingCapture,
): { input: FriendVoiceInput; settled: OnboardingCapture } | null {
  if (!input.checklist || input.step === 'find_show' || input.step === 'connected') return null;
  const settled = settledFacts(capture);
  const judged = judgeInputFor(input, settled);
  if (judged.step === input.step) return null;
  return {
    input: {
      ...judged,
      checklist: checklistAfter(input.checklist, settled),
      ...(settled.placeDeclined ? { placeDeclined: true } : {}),
      ...(settled.expecting === true ? { expecting: true } : {}),
    },
    settled,
  };
}

/** The facts a parent stated, without the decisions a refused draft read into them. */
function factsOnly(capture: OnboardingCapture): OnboardingCapture {
  return {
    ...acceptOnboardingCapture(null),
    postalCode: capture.postalCode,
    city: capture.city,
    children: capture.children,
    parentName: capture.parentName,
    parentRole: capture.parentRole,
    // VIL-721. What the kids do is a fact the parent stated, kept like their names.
    ...(capture.expecting === true ? { expecting: true } : {}),
    ...(capture.dueDate ? { dueDate: capture.dueDate } : {}),
    ...(capture.ageGiven === true ? { ageGiven: true } : {}),
    ...(capture.activities !== undefined ? { activities: capture.activities } : {}),
    ...(capture.findAsk ? { findAsk: capture.findAsk } : {}),
    ...(capture.findKeywords ? { findKeywords: capture.findKeywords } : {}),
    ...(capture.findWindow ? { findWindow: capture.findWindow } : {}),
    ...(capture.watchRef ? { watchRef: capture.watchRef } : {}),
    ...(capture.findArea ? { findArea: capture.findArea } : {}),
    ...(capture.findExclude ? { findExclude: capture.findExclude } : {}),
    ...(capture.findPreferCheap === true ? { findPreferCheap: true } : {}),
    ...(capture.findShortCommitment === true ? { findShortCommitment: true } : {}),
    ...(capture.findPreferTransit === true ? { findPreferTransit: true } : {}),
    ...(capture.findTimeOfDay ? { findTimeOfDay: capture.findTimeOfDay } : {}),
    ...(capture.findDay ? { findDay: capture.findDay } : {}),
    ...(typeof capture.findMaxPrice === 'number' ? { findMaxPrice: capture.findMaxPrice } : {}),
    ...(capture.findAvoidMidday === true ? { findAvoidMidday: true } : {}),
    ...(capture.findTooFar === true ? { findTooFar: true } : {}),
    ...googleDeclineKept(capture),
  };
}

/**
 * VIL-883, lit. A no or a later to the one Google link, as the model read it, only ever has
 * Hale ask less. Dropped with a refused draft, it left Google the open item: the retry was
 * written for the Google step, and after a turn that sent nothing the judge held every next
 * reply to asking for it again. A yes is never kept from a draft that did not go out.
 */
function googleDeclineKept(capture: OnboardingCapture): Partial<OnboardingCapture> {
  if (!googleDeclineKeptEnabled()) return {};
  return {
    ...(capture.connectGoogle === false ? { connectGoogle: false } : {}),
    ...(capture.googleLater === true ? { googleLater: true } : {}),
  };
}

/** Sentences, split after . ! ? or at a line break. Each keeps its punctuation. */
function sentencesOf(text: string): string[] {
  return modelSentences(text);
}

/**
 * What the lit walk sends when a bubble is still past about 80 characters.
 * Sentence ends first. A sentence past the limit breaks at a pause, then a
 * word, never inside a name, a URL, or a number. A blank line the model wrote
 * stays a bubble break, including when that bubble has no closing punctuation.
 */
export function settleLitWalkReply(reply: string): { text: string; settled: boolean } {
  if (!threadOnboardingV2Enabled()) return { text: reply, settled: false };
  const bubbles = splitBlankLineBubbles(reply);
  const over = bubbles.some((bubble) => bubble.length > LIT_WALK_BUBBLE_MAX);
  if (!over) return { text: reply, settled: false };
  // A sentence past about 80 breaks at a pause the model already wrote. A
  // sentence with no such pause stays whole through 120, then breaks at a space.
  // Pack each bubble on its own so a missing period does not glue the next bubble.
  const packed = bubbles.flatMap((bubble) => {
    if (bubble.length <= LIT_WALK_BUBBLE_MAX) return [bubble];
    const settled =
      prefixSentencesToBubbles(bubble, LIT_WALK_BUBBLE_MAX, 8, KAT_BUBBLE_HOLD) ?? bubble;
    return splitBlankLineBubbles(settled);
  });
  return { text: packed.join('\n\n'), settled: true };
}

/**
 * Code may take words out of a model reply, never put any in. On a step that
 * asks nothing (the map, a wow line, a receipt) a question the model added is
 * dropped rather than failing the whole reply; on a wow line a sentence about
 * the other connector (the next step rides its own bubble) goes too.
 */
export function tidyProse(
  reply: string,
  input: FriendVoiceInput,
  judgedStep: FriendStep,
  asksNothing = false,
): string {
  // Lit, code never takes a sentence out. A question or the other connector is
  // the model's field, and a draft that breaks it is not sent.
  if (friendVoiceModelFieldsEnabled()) return reply.trim();
  let sentences = sentencesOf(reply.trim());
  if (ZERO_QUESTION_STEPS.has(judgedStep) || asksNothing) {
    sentences = sentences.filter((sentence) => !sentence.includes('?'));
  }
  // A wow line, or the reply to a yes whose link is out, is about that one
  // connector: a sentence about the other one goes (its ask comes later).
  // VIL-721: the one-link receipt is about both, so nothing about either is cut.
  const about =
    input.step === 'connected'
      ? input.connector === 'google'
        ? null
        : input.connector
      : asksNothing && judgedStep === 'email'
        ? 'gmail'
        : asksNothing && judgedStep === 'calendar'
          ? 'gcal'
          : null;
  if (about) {
    const other = about === 'gmail' ? /\b(calendars?|calendrier|agenda)\b/i : /\bgmail\b/i;
    sentences = sentences.filter((sentence) => !other.test(sentence));
  }
  // The map opener is one framing sentence; the group leads say the rest.
  // Length is not a reason to drop it.
  if (input.step === 'find_show') {
    const opener = sentences.find(
      (sentence) => !sentence.includes('?') && sentence.split(/\s+/u).length >= 3,
    );
    sentences = opener ? [opener] : [];
  }
  // Lit walk. The model's own line breaks are its bubbles; joining them with spaces
  // would turn two short bubbles back into one long one.
  const joiner = intakeKatWalkEnabled() && /\n/u.test(reply.trim()) ? '\n' : ' ';
  return ZERO_QUESTION_STEPS.has(judgedStep) || input.step === 'connected' || asksNothing
    ? sentences.join(joiner)
    : reply.trim();
}

/**
 * What one group's bubble may say: that group's lines, plus what every bubble
 * shares (the parent's words, the place, the kids' ages and names, the
 * parent's name). Another group's lines are not in here.
 */
function groupBubbleSlots(group: FriendFindGroup, input: FriendVoiceInput): string[] {
  const slots = [input.parentWords, input.agesLabel ?? '', input.placeLabel ?? ''];
  for (const line of group.lines) slots.push(line, ...twelveHourTimes(line));
  for (const page of group.pages ?? []) if (page) slots.push(page);
  for (const months of input.ageMonths) slots.push(String(months));
  for (const child of input.children ?? []) if (child.name) slots.push(child.name);
  if (input.parentName) slots.push(input.parentName);
  return slots.filter((slot) => slot.length > 0);
}

/** The facts in a group bubble that its own group's lines do not hold. */
function groupBubbleInventions(
  bubble: string,
  group: FriendFindGroup,
  input: FriendVoiceInput,
): string[] {
  const slots = groupBubbleSlots(group, input);
  const prose = bubble.replace(/\bfeel free\b/gi, '');
  return [
    ...findInventedFacts(bubble, slots),
    ...mentionsOutsideSlots(bubble, PRICE, slots),
    ...weekdaysOutsideSlots(bubble, [...slots, ...weekdaysOfDates(slots, input.now)]),
    ...(PRICE_WORD.test(prose) &&
    !group.lines.some((line) => PRICE_WORD.test(line)) &&
    !(findLinesHaveNoPrice(group.lines) && unlistedFeeOnly(prose))
      ? ['price']
      : []),
    ...quotesOutsideSlots(bubble, slots),
    ...namesOutsideSlots(bubble, slots),
    ...activitiesOutsideSlots(bubble, group.lines),
  ];
}

/**
 * The model's bubble for each group, checked against that group's own lines.
 * A clean bubble is returned as written, including its line breaks. A bubble
 * that names a time, day, price, name, activity, or registration its group does
 * not hold keeps only the sentences that are clean. Nothing is written in place
 * of a sentence that is not. Null when the model did not write one per group.
 */
export function findShowGroupBubbles(
  leads: readonly string[] | null,
  groups: readonly FriendFindGroup[],
  input: FriendVoiceInput,
): string[] | null {
  if (!leads || leads.length !== groups.length) return null;
  return groups.map((group, index) => {
    const bubble = (leads[index] ?? '').trim();
    if (bubble.length === 0) return '';
    const dirty =
      groupBubbleInventions(bubble, group, input).length > 0 || REGISTRATION_CLAIM.test(bubble);
    if (!dirty) return bubble;
    return sentencesOf(bubble)
      .filter(
        (sentence) =>
          !REGISTRATION_CLAIM.test(sentence) &&
          groupBubbleInventions(sentence, group, input).length === 0,
      )
      .join(' ');
  });
}

/**
 * The system text for one compose. The co-parent choice and the household-group
 * addendum ride only on the turns that need them, so every other turn keeps its bytes.
 */
function photoForModel(photo: NonNullable<FriendVoiceInput['photo']>): unknown {
  if (photo.read === 'unread') return { read: 'unread' };
  return {
    read: 'facts',
    kind: photo.facts.kind,
    title: photo.facts.title,
    venue: photo.facts.venue,
    when: photo.facts.whenText,
    notes: photo.facts.notes,
    child: photo.facts.childName,
  };
}

export async function friendVoiceSystem(
  input: Pick<
    FriendVoiceInput,
    | 'step'
    | 'householdGroup'
    | 'coarseCodeAsked'
    | 'placeDeclined'
    | 'photo'
    | 'registrationOpening'
  > & { parentWords?: string; placeLabel?: string | null },
  short: boolean,
) {
  const skill = short ? await loadOnboardingFriendShortSkill() : await loadOnboardingFriendSkill();
  // `coparent-ways` replaces what both skills say of the co-parent item, and a parent may
  // raise the other parent on any turn, so neither goes without it.
  const choice = coparentStepOffersLink()
    ? await loadCronSkill('coparent-ways')
    : linqGroupOnboardingV2Enabled() && input.step === 'coparent'
      ? await loadCronSkill('group-onboarding-voice')
      : null;
  const group = input.householdGroup ? await loadCronSkill('household-group') : null;
  const place = placeInPlay(input) ? await loadCronSkill('onboarding-friend-place') : null;
  // VIL-568: the age-fit correction addendum rides only when the flag is on, so
  // every other onboarding turn (and its eval cache key) keeps its bytes.
  const ageFit = ageFitCorrectionEnabled() ? await loadCronSkill('age-fit-correction') : null;
  const statedPlace = intakeStatedPlaceEnabled()
    ? await loadCronSkill('onboarding-stated-place')
    : null;
  const photo = input.photo ? await loadCronSkill('intake-photo-read') : null;
  // VIL-541: the decision-field addendum rides only when the flag is on, so a
  // dark turn (and its eval cache key) keeps today's skill bytes.
  const modelFields = friendVoiceModelFieldsEnabled()
    ? await loadCronSkill('onboarding-friend-model-fields')
    : null;
  // VIL-721: the in-thread walk (activities, one Google link) rides only when its flag
  // is on, so a dark turn (and its eval cache key) keeps today's skill bytes.
  const threadV2 = threadOnboardingV2Enabled()
    ? await loadCronSkill('onboarding-friend-thread-v2')
    : null;
  // VIL-915. A city is a place only while the city-ages flag is on, so a dark
  // turn keeps today's skill bytes and its cache key. The read is the one for this inbound.
  const coldStartWeek = firstTextCityAgesForInbound()
    ? await loadCronSkill('cold-start-week')
    : null;
  // VIL-948. The name, the re-ask, the expecting parent and the ZIP reaction
  // ride only while the friend-read flag is on, so a dark turn keeps its bytes.
  const friendRead = firstTextFriendReadEnabled() ? await loadCronSkill('first-text-friend') : null;
  // VIL-943. Only the turn that already has the page's opening, so every other
  // onboarding turn (and its eval cache key) keeps today's skill bytes.
  const registration = input.registrationOpening
    ? await loadCronSkill('onboarding-registration-opening')
    : null;
  // The walk is off: today's skill bytes, so a dark turn keeps its cache key.
  const katWalk = intakeKatWalkEnabled() ? await loadCronSkill('intake-kat-walk') : null;
  // Flag-only, so a dark turn keeps today's skill bytes and its eval cache key.
  const appendPrompt = intakeAppendPromptEnabled()
    ? await loadCronSkill('intake-append-prompt')
    : null;
  // Gemini 4 caches only an identical request prefix, and only from 4,096 tokens.
  // Addenda that depend on the turn (the household group, the place, a photo, a
  // registration opening, the step's co-parent voice) therefore ride AFTER the
  // addenda that depend only on flags, so every turn of a deployment shares the
  // longest possible prefix. The same parts are sent; only their order changes.
  const stepChoice = choice !== null && !coparentStepOffersLink();
  const baseExtras = [
    stepChoice ? null : choice,
    ageFit,
    statedPlace,
    modelFields,
    coldStartWeek,
    friendRead,
    threadV2,
    appendPrompt,
    stepChoice ? choice : null,
    group,
    place,
    photo,
    registration,
    katWalk,
  ].flatMap((part) => (part ? [part.instructions] : []));
  const extras = katWalk
    ? baseExtras.map((text) => (text === katWalk.instructions ? text : withoutAccessScript(text)))
    : baseExtras;
  const instructions = katWalk ? withoutAccessScript(skill.instructions) : skill.instructions;
  const spoken = instructions === skill.instructions ? skill : { ...skill, instructions };
  const system = [spoken.instructions, ...extras].join('\n\n');
  return { skill: spoken, system, extras };
}

/**
 * The prompt the live composer sends. The names addendum rides here, not in
 * {@link friendVoiceSystem}, so a recorded system prompt keeps its bytes.
 */
export async function friendComposePrompt(
  input: Parameters<typeof friendVoiceSystem>[0],
  short: boolean,
) {
  const built = await friendVoiceSystem(input, short);
  const extras = [...built.extras];
  if (!firstTextFriendReadEnabled() && namesExpectingSkillInPlay(input)) {
    extras.push((await loadCronSkill('onboarding-names-expecting')).instructions);
  }
  // Live only. A recorded system prompt is friendVoiceSystem and stays byte-identical.
  // intake-live-turn rides on every live turn, so it goes straight after the skill,
  // ahead of the flag and turn addenda, to lengthen the shared cache prefix.
  const liveTurn = (await loadCronSkill('intake-live-turn')).instructions;
  let ordered = [intakeKatWalkEnabled() ? withoutAccessScript(liveTurn) : liveTurn, ...extras];
  // The walk is the last word on a lit onboarding turn, including a live names
  // addendum that would otherwise ride after it.
  if (intakeKatWalkEnabled()) {
    const kat = (await loadCronSkill('intake-kat-walk')).instructions;
    ordered = [...ordered.filter((text) => text !== kat), kat];
  }
  return {
    ...built,
    extras: ordered,
    system: [built.skill.instructions, ...ordered].join('\n\n'),
  };
}

/**
 * Lit only. The trust-line sentences stay in the skill files so a dark turn's
 * prompt is unchanged. They are not what this turn sends.
 */
function withoutAccessScript(text: string): string {
  return text
    .replaceAll(
      'one short trust line from `facts.access` (true; in your words), then the question. Asked whether Hale reads everything, say yes plainly (Google shares all of it), then what Hale keeps. ',
      'one short question, in their words. ',
    )
    .replaceAll(
      'one short trust line from `facts.access`, then the question. ',
      'one short question, in their words. ',
    )
    .replaceAll('One short trust line from `facts.access` (true, in your words). Then ', '')
    .replaceAll('Do not say next, next up, or to start. ', 'Write it plainly, in your own words. ')
    .replaceAll(
      'If the next thing is email, ask about school and camp email, not a setup step. ',
      'If that is email, ask about their email in your own words, not as a setup step. ',
    )
    .replaceAll(
      'Accept it and ask the next thing in the order, the way a friend would, in one short line.',
      'Accept it in a few words. Then, in one short line of its own, ask `alsoOpen` if it is set, the way a friend would.',
    )
    .replaceAll(
      '`missing` is what is still open, in order; `answering` is its first item, the thing Hale asked last; `next` is the one after it.',
      '`missing` is what is still open, in order; `answering` is its first item, the thing Hale asked last.',
    )
    .replaceAll(
      'When the message answers `answering`, store it and ask `next` (or, when nothing is left, write the closing receipt).',
      'When the message answers `answering`, store it and ask `alsoOpen` if it is set (or, when nothing is left, write the closing receipt).',
    )
    .replaceAll(
      'and asks what to call them again later, in new words, not `next`.',
      'and asks what to call them again later, in new words, not `alsoOpen`.',
    )
    .replaceAll(
      'accept it, and ask `next`, with no code, ZIP or town in it.',
      'accept it, and ask `alsoOpen` if it is set, with no code, ZIP or town in it.',
    )
    .replaceAll(
      'greet them by it and ask `next`.',
      'greet them by it and ask `alsoOpen` if it is set.',
    )
    .replaceAll(
      'then ask `next`. A no to the schedule also sets it.',
      'then ask `alsoOpen` if it is set. A no to the schedule also sets it.',
    )
    .replaceAll(
      'accept it, and ask `next`, so `placeAsk` is `none`.',
      'accept it, and ask `alsoOpen` if it is set, so `placeAsk` is `none`.',
    )
    .replaceAll(
      'Read `answering`, `next`, `known`, `parentWords` and `recentTurns`',
      'Read `answering`, `missing`, `known`, `parentWords` and `recentTurns`',
    )
    .replaceAll(
      'If the message answers `answering`, ask `next`; otherwise answer what they said, then ask `answering` again.',
      'If the message answers `answering`, ask `alsoOpen` if it is set; otherwise answer what they said, then ask `answering` again.',
    )
    .replaceAll(
      'Their next ok sets `scheduleDone`, then ask `next`.',
      'Their next ok sets `scheduleDone`, then ask `alsoOpen` if it is set.',
    );
}

/** The parsed tool value as the composer hands it to speakFriend. */
/** A model reply often carries the two characters `\` and `n` where a line break belongs. */
function normalizeEscapedNewlines(text: string): string {
  return openEscapedNewlines(text);
}

function normalizeComposed<T extends { reply: string; groupLeads?: readonly string[] | null }>(
  composed: T,
): T {
  return {
    ...composed,
    reply: normalizeEscapedNewlines(composed.reply),
    ...(composed.groupLeads
      ? { groupLeads: composed.groupLeads.map((lead) => normalizeEscapedNewlines(lead)) }
      : {}),
  };
}

function composedFromReply(value: z.infer<typeof replySchema>): FriendComposed {
  return {
    reply: normalizeEscapedNewlines(value.reply),
    groupLeads: value.groupLeads?.map((lead) => normalizeEscapedNewlines(lead)) ?? value.groupLeads,
    capture: {
      postalCode: value.postalCode,
      city: value.city,
      children: value.children,
      parentName: value.parentName,
      parentRole: value.parentRole,
      parentRoleBasis: value.parentRoleBasis,
      nameConfirmed: value.nameConfirmed,
      connectCalendar: value.connectCalendar,
      connectGmail: value.connectGmail,
      scheduleAdds: value.scheduleAdds,
      scheduleDone: value.scheduleDone,
      coparentGroup: value.coparentGroup,
      coparentGroupMode: value.coparentGroupMode,
      nameDeclined: value.nameDeclined,
      nameTakenBack: value.nameTakenBack,
      kidsNamesDeclined: value.kidsNamesDeclined,
      placeDeclined: value.placeDeclined,
      ...(value.country ? { country: value.country } : {}),
      ...(value.region ? { region: value.region } : {}),
      calendarLater: value.calendarLater,
      gmailLater: value.gmailLater,
      stopAsking: value.stopAsking,
      language: acceptReplyLanguage(value.language),
      // VIL-721. Passed through as the model gave them; acceptOnboardingCapture keeps
      // them only while the flag is on.
      ...(value.activities !== undefined ? { activities: value.activities } : {}),
      ...(value.activitiesNone !== undefined ? { activitiesNone: value.activitiesNone } : {}),
      ...(value.connectGoogle !== undefined ? { connectGoogle: value.connectGoogle } : {}),
      ...(value.googleLater !== undefined ? { googleLater: value.googleLater } : {}),
      ...(value.handOff !== undefined ? { handOff: value.handOff } : {}),
      ...(typeof value.findAsk === 'string' ? { findAsk: value.findAsk } : {}),
      ...(Array.isArray(value.findKeywords) ? { findKeywords: value.findKeywords } : {}),
      ...(typeof value.findWindow === 'string' ? { findWindow: value.findWindow } : {}),
      ...(typeof value.watchRef === 'string' ? { watchRef: value.watchRef } : {}),
      ...(typeof value.findArea === 'string' ? { findArea: value.findArea } : {}),
      ...(Array.isArray(value.findExclude) ? { findExclude: value.findExclude } : {}),
      ...(value.findPreferCheap === true ? { findPreferCheap: true } : {}),
      ...(value.findShortCommitment === true ? { findShortCommitment: true } : {}),
      ...(value.findPreferTransit === true ? { findPreferTransit: true } : {}),
      ...(() => {
        const findTimeOfDay = acceptFindTimeOfDay(value.findTimeOfDay);
        return findTimeOfDay ? { findTimeOfDay } : {};
      })(),
      ...(() => {
        const findDay = acceptFindDay(value.findDay);
        return findDay ? { findDay } : {};
      })(),
      ...(() => {
        const findMaxPrice = acceptFindMaxPrice(value.findMaxPrice);
        return findMaxPrice != null ? { findMaxPrice } : {};
      })(),
      ...(value.findAvoidMidday === true ? { findAvoidMidday: true } : {}),
      ...(value.findTooFar === true ? { findTooFar: true } : {}),
    },
    ahaMention: value.ahaMention,
    asks: value.asks,
    parentQuestion: value.parentQuestion,
    ...(typeof value.questionAnswer === 'string' ? { questionAnswer: value.questionAnswer } : {}),
    connectorsOffered: value.connectorsOffered,
    joinPointer: value.joinPointer,
    claimsSaved: value.claimsSaved,
    placeAsk: value.placeAsk,
    asksCount: value.asksCount,
    asksName: value.asksName,
    speaksAsParent: value.speaksAsParent,
    joinInProse: value.joinInProse,
    messageIsYes: value.messageIsYes,
    messageOnlyName: value.messageOnlyName,
    questionBeforeList: value.questionBeforeList,
    ...(value.arguedName !== undefined ? { arguedName: value.arguedName } : {}),
    ...(value.reasked !== undefined ? { reasked: value.reasked } : {}),
    ...(value.expecting !== undefined ? { expecting: value.expecting } : {}),
    ...(value.stillAsksAge !== undefined ? { stillAsksAge: value.stillAsksAge } : {}),
    ...(value.childName !== undefined ? { childName: value.childName } : {}),
    ...(value.dueDate !== undefined ? { dueDate: value.dueDate } : {}),
    ...(value.ageGiven !== undefined ? { ageGiven: value.ageGiven } : {}),
    ...(value.nameArgument !== undefined ? { nameArgument: value.nameArgument } : {}),
    ...(value.parentNameMisfiled !== undefined
      ? { parentNameMisfiled: value.parentNameMisfiled }
      : {}),
    ...(value.placeReacted !== undefined ? { placeReacted: value.placeReacted } : {}),
    ...(value.droppedAsk !== undefined ? { droppedAsk: value.droppedAsk } : {}),
    ...(value.privacyScript !== undefined ? { privacyScript: value.privacyScript } : {}),
    ...(value.tooLong !== undefined ? { tooLong: value.tooLong } : {}),
    ...(value.closedAgain !== undefined ? { closedAgain: value.closedAgain } : {}),
    ...(value.labelsStep !== undefined ? { labelsStep: value.labelsStep } : {}),
    ...(value.deniesOpeningDate !== undefined
      ? { deniesOpeningDate: value.deniesOpeningDate }
      : {}),
    ...(value.saysNothing === true ? { saysNothing: true } : {}),
    ...(value.asksHalePrice !== undefined ? { asksHalePrice: value.asksHalePrice } : {}),
    ...(value.asksActivities !== undefined ? { asksActivities: value.asksActivities } : {}),
    ...(value.asksKidsName !== undefined ? { asksKidsName: value.asksKidsName } : {}),
    ...(value.wantsLinks !== undefined ? { wantsLinks: value.wantsLinks } : {}),
    ...(value.signupAsk !== undefined ? { signupAsk: value.signupAsk } : {}),
    ...(value.signupPage !== undefined ? { signupPage: value.signupPage } : {}),
    ...(value.deniesCapability !== undefined ? { deniesCapability: value.deniesCapability } : {}),
  };
}

/** A recorded tool value, read as the live composer reads it. For the eval harness. */
export function parseReplyTool(raw: unknown): FriendComposed {
  return composedFromReply(replySchema.parse(raw));
}

/**
 * The parent_reply peer. A configured Bedrock fallback wins; otherwise the
 * same Sonnet profile Gemini already fails over to.
 */
function parentReplyBedrockFallbackClient(): AgentClient {
  const configured = resolveTaskFallback('parent_reply');
  const model =
    configured?.provider === 'bedrock' && configured.model
      ? configured.model
      : resolveBedrockFailoverModel();
  return budgetedAnthropic(
    { timeout: BEDROCK_FAILOVER_TIMEOUT_MS, maxRetries: 0 },
    {
      stage: 'onboarding',
      taskClass: 'parent_reply',
      env: {
        ...process.env,
        MODEL_ROUTE_PARENT_REPLY: `bedrock:${model}`,
      },
      failover: false,
    },
  ) as unknown as AgentClient;
}

export function createFriendVoiceComposer(
  client: AgentClient | null,
  fallbackClient?: AgentClient | null,
): FriendVoiceComposer {
  let lastAppend: IntakeAppendRequest | null = null;
  let cachedFallback: AgentClient | null | undefined = fallbackClient;
  return {
    lastAppendRequest: () => lastAppend,
    async compose(input, options) {
      const fallback = options?.fallback === true;
      let active = client;
      if (fallback) {
        try {
          if (cachedFallback === undefined) cachedFallback = parentReplyBedrockFallbackClient();
          active = cachedFallback;
        } catch (err) {
          console.error(
            {
              reason: 'kids_name_again_fallback_unavailable',
              err: err instanceof Error ? err.message : 'unknown',
            },
            'onboarding-friend: another model cannot write the continuation',
          );
          throw err;
        }
      }
      if (!active) {
        if (fallback) {
          console.error(
            { reason: 'kids_name_again_fallback_unavailable' },
            'onboarding-friend: another model cannot write the continuation',
          );
        }
        throw new Error(
          fallback
            ? 'onboarding-friend: fallback_unavailable'
            : 'onboarding-friend: voice_unavailable',
        );
      }
      const short = options?.prompt === 'short';
      const { skill, extras } = await friendComposePrompt(input, short);
      // Annotated: a ternary with pickLane widens `model` to string, which is not a lane.
      // The last other-model pass stays on that model's own lane, not the timeout Haiku pass.
      const lane: LaneConfig =
        options?.fast && !fallback
          ? { model: HAIKU_MODEL, thinking: 'disabled', effort: 'low' }
          : pickLane(skill.meta.task);
      const append = intakeComposerAppend(input);
      lastAppend = intakeAppendPromptEnabled()
        ? {
            priorMessages: append.priorMessages,
            userMessage: append.userMessage,
            currentJson: append.currentJson,
          }
        : null;
      const { value } = await forceToolJson({
        client: active,
        lane,
        system: skill.instructions,
        systemExtras: extras,
        cacheTtl: SPARSE_CACHE_TTL,
        userMessage: append.userMessage,
        ...(append.priorMessages.length > 0
          ? {
              priorMessages: append.priorMessages.map((message) => ({
                role: message.role,
                content: message.content,
              })),
            }
          : {}),
        toolName: 'reply',
        toolDescription:
          input.openingStatesDate === true
            ? 'Return the onboarding reply and any facts the parent just gave. deniesOpeningDate is true only when the reply claims the page gives no opening date.'
            : 'Return the onboarding reply and any facts the parent just gave.',
        inputJsonSchema: await friendReplySchemaForTurn(input),
        schema: replySchema,
        maxTokens: options?.fast && !fallback ? 800 : onboardingReplyMaxTokens(),
        transport: llmTransport(),
        signal: options?.signal,
      });
      return composedFromReply(value);
    },
  };
}
