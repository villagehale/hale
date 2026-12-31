import { AsyncLocalStorage } from 'node:async_hooks';
import { type Database, schema } from '@hale/db';
import { ageInMonths } from '@hale/types';
import { factsForContext } from '@hale/worker/memory-context';
import { waitUntil } from '@vercel/functions';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { AnalyticsEvent } from '~/lib/analytics/events';
import { signupFunnelExtras } from '~/lib/analytics/funnel';
import { withLlmContext } from '~/lib/analytics/llm-trace';
import { noteMessage } from '~/lib/analytics/product-hooks';
import { captureServerEvent, captureWebEvent, hashFamilyId } from '~/lib/analytics/server-capture';
import { connectLinkFamilyEnabled } from '~/lib/auth/connect-link-family';
import {
  type FindDay,
  type FindTimeOfDay,
  acceptCatalogKeywords,
  acceptCatalogWindow,
  acceptFindDay,
  acceptFindExcludes,
  acceptFindMaxPrice,
  acceptFindTimeOfDay,
  windowWeekdayName,
} from '~/lib/channel/activity/catalog-keyword';
import {
  defaultActivityPromisePorts,
  recordActivityPromise,
} from '~/lib/channel/activity/commitment';
import type { ActivityFinder } from '~/lib/channel/activity/lane';
import { activityPlaceOfPostal } from '~/lib/channel/activity/place';
import { splitBlankLineBubbles } from '~/lib/channel/blank-line-bubbles';
import type { AddThemYourselfVoice } from '~/lib/channel/caregiver/add-them-yourself';
import {
  declineOpenInviteOnStop,
  loadLapsedInviteByPhone,
  loadOpenInviteByPhone,
} from '~/lib/channel/caregiver/invites';
import {
  type AddThemYourselfOutcome,
  type CaregiverDeps,
  type CaregiverOutcome,
  type CoParentOutcome,
  type LapsedInviteOutcome,
  type OpenQuestionsForParent,
  handleInviteReply,
  handleKnownNumberInbound,
  handleLapsedInviteReply,
} from '~/lib/channel/caregiver/route';
import { dropUnresolvedLinkMarkers, linkRef } from '~/lib/channel/coach/activity-links';
import { coachBubblesEnabled } from '~/lib/channel/coach/bubbles';
import { coachKnownFindSignupEnabled } from '~/lib/channel/coach/known-find-signup-flag';
import { rememberKnownFindPages } from '~/lib/channel/coach/known-finds';
import {} from '~/lib/channel/connect/detect';
import { readConsent } from '~/lib/channel/consent-reply';
import { joinDoorModelCopyEnabled } from '~/lib/channel/door-line';
import { defaultFounderPingPorts, offerFounderWelcome } from '~/lib/channel/founder/ping';
import { isGarbledRefusal, recordGarbledRefusal } from '~/lib/channel/garbled-refusal';
import { type HealthPlace, healthLineFacts } from '~/lib/channel/health-line';
import { householdTimezone, knownTimezone } from '~/lib/channel/household-timezone';
import type { IdentityAskVoice } from '~/lib/channel/identity/ask-voice';
import { PARENT_NAME_ASK_TEMPLATE_KEY } from '~/lib/channel/identity/asked';
import { parentNeedsName, storeModelParentName } from '~/lib/channel/identity/name-reply';
import {
  confirmHeldGivenName,
  loadParentCallName,
  maybeSendParentCallName,
  releaseGoogleGivenName,
  safeGivenName,
} from '~/lib/channel/identity/parent-call-name';
import { type ParentRoleGuess, storeParentRole } from '~/lib/channel/identity/parent-role';
import type { InboundMediaPart } from '~/lib/channel/inbound-media';
import { type IgnoreReason, senderNotAPhone } from '~/lib/channel/inbound-outcome';
import { isJoinCode } from '~/lib/channel/join/code';
import { type JoinOutcome, handleJoinArrival } from '~/lib/channel/join/route';
import { type ReplyLanguage, localeFor } from '~/lib/channel/language';
import { acceptedStatus } from '~/lib/channel/ledger';
import { bubbleGaps } from '~/lib/channel/linq/bubble-gap';
import {
  linqFromE164,
  linqGroupOnboardingV2Enabled,
  oneLinqKeyPerMessage,
} from '~/lib/channel/linq/config';
import {
  deliverHaleLinqContactCard,
  finishCardWithinReplyBudget,
  haleContactCardDay,
  shareHaleContactCardOnce,
} from '~/lib/channel/linq/contact-card';
import { parseCoParentNumberReply } from '~/lib/channel/linq/coparent-invite';
import { LINQ_GROUP_TRIGGER_PHRASE, formatLinqLineForParent } from '~/lib/channel/linq/group';
import { liftPreviewLink, sendLinkOnce } from '~/lib/channel/linq/link-preview';
import { openChosenHouseholdGroup } from '~/lib/channel/linq/open-chosen-group';
import {
  optOutSecretSantaOnStop,
  sharedSecretSantaLineWriter,
} from '~/lib/channel/linq/secret-santa';
import { answerGuestDraws, owedGuestDraws } from '~/lib/channel/linq/secret-santa-send';
import {
  GARBLED_TEXT,
  type LinqChatService,
  LinqSendError,
  refuseGarbledText,
} from '~/lib/channel/linq/transport';
import { provinceOfPostal, soleLargeCensusPlace } from '~/lib/channel/off-domain/place';
import {
  linqRefusedForCertain,
  plainTextWithoutLinks,
  readSendRefusal,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import { endUnconfirmedParentSend } from '~/lib/channel/parent-send';
import {
  type ParentTextTurn,
  currentParentTextTurn,
  ensureParentTextTurnState,
  isParentTextUnsent,
  newParentTextTurn,
  withApprovedSignupStartSend,
  withParentTextTurn,
  withSignupAskSend,
} from '~/lib/channel/parent-text-send-gate';
import type { threadProactiveMessage } from '~/lib/channel/thread';
import { urlOwnBubbleEnabled, urlOwnBubbles } from '~/lib/channel/url-own-bubble';
import {
  type CrisisPager,
  type SaidLineWriter,
  crisisReplyLanguage,
  deliverCrisisReply,
} from '~/lib/channel/voice/said-line';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { resolveVerifiedChannelByHash, revokeSmsChannel } from '~/lib/channels/sms-consent-core';
import { recordCommitment } from '~/lib/commitments/ledger';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { recordCheckpointTold } from '~/lib/health/told';
import { readHeldConnectAnswer, settleHeldConnect } from '~/lib/integrations/held-connect';
import { takeHeldReply } from '~/lib/integrations/held-reply';
import { writeFact } from '~/lib/memory/facts';
import {
  failurePageCrisisPager,
  failurePageOpsPager,
  noteCrisisReplyLeaving,
  noteCrisisReplySent,
  pageOps,
  releaseCrisisReply,
  reportFirstHelloFailure,
} from '~/lib/monitoring/failure-page';
import { optOutGuestRemindersOnStop } from '~/lib/party/store';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import type { RateLimiter } from '~/lib/rate-limit/limiter';
import { inboundSignupConsumed } from '~/lib/signup/consumed';
import { authorizedSignupEnabled } from '~/lib/signup/flag';
import { answerPendingLoginSave } from '~/lib/signup/login-save';
import type { SignupLoginSaveReader } from '~/lib/signup/login-save-reader';
import type { PlanPrepWriter } from '~/lib/signup/plan/prep';
import type { SignupRunDeps } from '~/lib/signup/run';
import { rememberVolunteeredBirthDates } from '~/lib/signup/terms/remember-exact-dob';
import { bodyWithoutTextStartToken } from '~/lib/text-start/grammar';
import type { TextStartJoinOutcome } from '~/lib/text-start/join';
import { rememberTextStart } from '~/lib/text-start/store';
import { recordActivityOffers, withSourceUrl } from '~/lib/village/live';
import {
  type IntakeActivityOffer,
  childrenForProvision,
  httpsUrlsIn,
  intakeActivityReply,
} from './activity-handoff';
import { groupsFromFindBody, officialPages } from './activity-map';
import {
  type IntakeAnswerComposer,
  type IntakeRegistrationAsk,
  OWED_LINES,
  type RegistrationHand,
} from './answer';
import { acceptCalendarDate } from './calendar-date';
import {
  type RevokedChannelOwner,
  findRestartedChannel,
  findRevokedChannelOwner,
  recordStopAgain,
  reenrolOnStart,
} from './channel-state';
import { attachFindPages, attachUnpricedFindPage, replyNamesFind } from './cited-find-pages';
import {
  cityOnlyAsCrossStreet,
  readColdStartAges,
  readColdStartMessage,
  resolveColdStartPlace,
} from './cold-start/city';
import { coldStartLadderEnabled } from './cold-start/flags';
import { ageCorrectionFact, kidFirstName } from './cold-start/ladder';
import { declineOptionalAsk, gateOptionalAsk, recordOptionalAsk } from './cold-start/ledger';
import { katThread } from './cold-start/week';
import {
  type ConnectorOfferLabel,
  sendGoogleConnectorCard,
  sendYearConnectorCards,
} from './connector-offer';
import { coparentStepOffersLink } from './coparent-step-flag';
import { familyPageUrl } from './coparent-way-facts';
import { coparentAnswered, coparentLinkAtStep, coparentStepMoot } from './coparent-ways';
import {
  COPARENT_STEP_TEMPLATE_KEY,
  INTAKE_COPARENT_ASK_TEMPLATE_KEY,
  type IntakeGap,
  sourceCodeFromBody,
  venueForCode,
} from './copy';
import {
  type PostalContext,
  crisisRegionForPlace,
  deriveDateOfBirth,
  fillAgesFromDates,
  parseIntakePostal,
  summarizeChildren,
} from './derive';
import type { EmailHandleOutcome, EmailHandlePorts } from './email-handle';
import { emailHandleIntakeEnabled } from './email-handle-flag';
import type { ExtractedChild, IntakeCollected, IntakeExtractor } from './extract';
import { FIND_LEAD_BUDGET_MS, type FindLeadClock, runFindLead } from './find-lead';
import { findReplacesFirstSpeak, withoutHeldProse } from './find-replace';
import { findOneThisWeek } from './first-touch-find';
import { firstTouchLocationCardEnabled } from './first-touch-flag';
import {
  type FirstTouchPlace,
  firstTextFriendReadEnabled,
  intakeKatWalkEnabled,
  intakeLiveRegCityEnabled,
  placeFromVenue,
} from './first-touch-place';
import {
  type FriendChild,
  type FriendFallback,
  type FriendStep,
  type FriendVoiceComposer,
  type FriendVoiceInput,
  type FriendVoiceResult,
  type SpeakOptions,
  connectorJustClosed,
  openEscapedNewlines,
  openingAttemptTimeoutMs,
  pageOncePerDay,
  speakFriend,
  turnsFromTranscript,
} from './friend-voice';
import { householdGroupChat, householdGroupForTurn } from './household-group';
import { identityChallengeReply } from './identity-challenge';
import { dialableOrUnaddressed, imessageEmailParentKey } from './imessage-email';
import { foldIntakeBurst } from './inbound-burst';
import { priorForIntakeAppend } from './intake-append-prompt';
import { rememberIntakeAppend } from './intake-append-record';
import { intakePhotoReadEnabled } from './intake-photo';
import type { ReplyIntent, ReplyIntentReader } from './intent';
import { keepKidActivities } from './kid-activity-facts';
import { keepKidProfiles } from './kid-profile-facts';
import { intakeAsksLiveOpening, intakeAsksLiveOpeningFor } from './live-registration';
import { linesNamedInReply, mergeOfferedKeys, runNamedFind } from './named-find';
import { type NumberOrigin, sourceCodeIsQr } from './number-origin';
import {
  type CoparentGroupMode,
  type KidActivity,
  type OnboardingCapture,
  type OnboardingChecklist,
  type OnboardingItem,
  activitiesAnswered,
  addAgesTheTextStated,
  agesAreComplete,
  checklistAfter,
  coldStartQuestionIsStale,
  findKeywordsThisTurnOrKept,
  googleAnswered,
  kidsAreNamed,
  lastTranscriptAt,
  mergeCaptures,
  namesAChild,
  newActivities,
  onboardingMissing,
  storedFromCapture,
  threadV2Checklist,
} from './onboarding-turn';
import {
  isHeldStop,
  markStopPending,
  placeHold,
  recordStopRan,
  releaseHeldMessage,
  releaseStoppedMessage,
  releaseUncommittedStop,
  stopAlreadyRan,
} from './opt-out-hold';
import {
  type OptOutReadInput,
  type OptOutReader,
  type OptOutReading,
  isCrisisReading,
  isIdentityReading,
  optOutReadingsAreStored,
  readIntentOnce,
  readTurnOnce,
  sharedOptOutReader,
} from './opt-out-reader';
import { readKnownOptOut, rememberOptOut } from './opt-out-store';
import { optOutHoldUntilStopCommitsEnabled } from './opt-out-turn-flags';
import {
  answerIntakeSignupTurn,
  intakeSignupAskOpen,
  stampIntakeOfferSend,
} from './pending-signup';
import { withIntakePhoneLock } from './phone-lock';
import { bindFirstTextInbound, firstTextCityAgesForInbound } from './plan-v2-turn';
import { type ProvisionChild, childNameForStorage, provisionFromIntake } from './provision';
import { INTAKE_RADAR_WEEKEND_PICK_TEMPLATE_KEY, type RadarComposer } from './radar';
import { FIRST_FIND_BEAT, FIRST_FIND_DUE_HOURS } from './radar-voice';
import { registrationLinesAlreadySent } from './registration-bubbles';
import { writeScheduleAdds } from './schedule-adds';
import {
  type ColdStartProgress,
  type FirstTouchGiven,
  type FirstTouchPersisted,
  type FirstTouchScheduled,
  type IntakeLadderStep,
  type IntakeSession,
  type IntakeState,
  type TranscriptEntry,
  createSession,
  linqContactCardShareBlocked,
  loadOpenSession,
  loadOpenSessionByFamily,
  placeSettled,
  saveSession,
  transcriptHasOutbound,
} from './session';
import type { SignupStepReader } from './signup-step';
import {
  type IntakeLocation,
  currencyOfPlace,
  intakeLocationFromPlace,
  intakeStatedPlaceEnabled,
  resolveStatedPlace,
} from './stated-place';
import { threadOnboardingV2Enabled } from './thread-onboarding-v2';
import type { ChannelTransport } from './transport';
import {
  completeIntakeTurn,
  completeOwnedTurn,
  intakeBubbleSendKey,
  intakePhoneLeaseId,
  ownIntakeTurn,
  ownedTurnState,
  readIntakeTurnClaim,
  releaseIntakeTurn,
  releaseOwnedTurn,
  yieldOwnedTurn,
} from './turn-claim';
import { recordOnboardingTurnServe } from './turn-serve';
import type { UnsentPageTrace } from './unsent-page';
import { urlOnlyBubble } from './url-only';
import { type WalkHandOff, walkHandOffFrom, walkTurnHandedOff } from './walk-hand-off';
import { IMPLIED_WATCH_BASIS, recordWatchConsent } from './watch-consent';

/**
 * VIL-237 · M2 — the conversational SMS intake state machine.
 *
 * ONE entry point, `handleInboundSms`, and a strict order of operations that the whole
 * design rests on:
 *
 *   1. normalize the number   — a number we can't parse can't be replied to at all
 *   2. read the CASL keyword  — a pure string test, so it costs nothing to do first
 *   3. rate limit             — before any spend, any write, any model call
 *   4. duplicate check        — a carrier retry must be a no-op, not a second reply
 *   5. act on the keyword     — STOP is a legal instruction, never an interpretation
 *   6. the stored state       — read from the row, never inferred from the transcript
 *   7. only then, the model
 *
 * Steps 1–5 are deterministic and cannot be reordered: every one of them exists
 * because doing it AFTER the model call would mean a model deciding something that
 * isn't a model's to decide, or spending money on traffic we should have dropped.
 * The keyword is READ (2) before the limit and ACTED ON (5) after the duplicate check,
 * which is what lets step 3 drop a flood without ever dropping an unsubscribe.
 */

const INTAKE_ROUTE = 'sms-inbound';

export interface IntakeDeps {
  transport: ChannelTransport;
  /**
   * Put an outbound in the parent's own coach thread — REQUIRED (rule #11), for the
   * seam this machine sits on rather than for anything it does itself.
   *
   * Intake answers its own questions right up until it stops. The moment the session
   * closes the NEXT text is a C1 turn, and C1 reads `messages` and only `messages`
   * (`channel_messages` stores `body: null`, rule #1). The last thing intake says is the
   * consent ack carrying the name ask — so without this, the coach picks up a
   * conversation on its second sentence and cannot see the first one.
   *
   * Only reachable AFTER provisioning, and that is structural rather than a skip: see
   * {@link sendAndRecord}.
   */
  threadMessage: typeof threadProactiveMessage;
  /**
   * What Hale is still waiting to hear back about from this parent — handed straight to
   * the caregiver/co-parent lane, the one branch on this machine that reads it (VIL-355:
   * a bare YES may not claim a co-parent invite while another question is open).
   *
   * Required, never nullable (rule #11): the absence of this reader is the absence of the
   * arbitration, and the failure it prevents is an unsolicited text to a stranger.
   */
  openQuestions: OpenQuestionsForParent;
  extractor: IntakeExtractor;
  intentReader: ReplyIntentReader;
  radar: RadarComposer;
  /**
   * Friend-voice onboarding replies. Required in production wiring. A test that
   * leaves it off gets the named fallback inside {@link speakFriend}.
   */
  friendVoice?: FriendVoiceComposer;
  /**
   * Reads a photo sent during intake, including HEIC. Absent is named
   * `not_configured` when the flag is on and the turn has an image: the
   * friend voice is told the image was unread, and nothing is invented.
   */
  readIntakePhoto?: (input: {
    media: readonly InboundMediaPart[];
    parentWords: string;
    now: Date;
    timeZone: string | null;
  }) => Promise<NonNullable<FriendVoiceInput['photo']>>;
  /**
   * #868 · the model reads an opt-out from any wording. Read after the carrier STOP
   * keyword (which still revokes first) and before any onboarding or group turn.
   * Absent in tests that do not exercise it.
   */
  optOutReader?: OptOutReader;
  /** #868: writes the lines that used to be fixed (identity, a crisis the answer model flagged). */
  saidLine?: SaidLineWriter;
  /** Pages #ops when a crisis gets no reply. Optional because the DEFAULT IS THE REAL
   * EFFECT (failure-page.ts on this turn's database): a test seam, never a way to
   * withhold the page. */
  crisisPager?: CrisisPager;
  /** #868 · failed-read hold store; defaults to opt_out_held_messages (VIL-553). */
  optOutHold?: OptOutHoldPort;
  /** Answers a question the parent asked INSTEAD of answering intake's (answer.ts).
   * Required, never nullable (rule #11): withholding it would restore the exact bug it
   * closed — an off-script question silently becoming a re-ask — and its own "there was
   * nothing to answer" is a named outcome, so absence has no meaning left to carry. */
  answerComposer: IntakeAnswerComposer;
  /**
   * Whether a mid-signup text answers the open step. The model reads it, in
   * any wording and any language. Absent is `not_configured` and the ladder
   * continues. A failed read, or a read that says this is not an answer,
   * closes the session so the door can hand the parent's own words to the
   * coach, which replies in the language they wrote in.
   */
  signupStepReader?: SignupStepReader;
  /** Reads a consent reply during intake. Absence is named and assents to nothing. */
  consent?: import('~/lib/channel/consent-reply').ConsentReader;
  /** Writes a consent ask during intake. Absence is named and sends nothing. */
  consentAsk?: import('~/lib/channel/consent-ask').ConsentAskWriter;
  /** VIL-759 · the add command's reply with ADD_COMMAND_NO_COLD_TEXT_ENABLED on. Absence
   * is named (`voice_absent`), pages #ops and sends nothing. */
  addThemYourself?: AddThemYourselfVoice;
  /** What to call this parent, after a real radar win (PR #689). Intake's consent
   * tail does not call it: a name ask on the assent acknowledgment is the bot voice
   * this turn exists to stop. The dep stays required so a missing composer is a
   * wiring error, not a silent skip of the later ask. */
  identityAsk: IdentityAskVoice;
  limiter: RateLimiter;
  /** VIL-777 · writes and sends the reply to an Apple ID email. Optional because the
   * DEFAULT IS THE REAL EFFECT: a test seam, never a way to withhold the reply. */
  emailHandle?: EmailHandlePorts;
  /**
   * Live "this week" lookup for the first-touch ladder. Absent is named
   * `not_configured` and the locked empty line goes out — never a guess.
   */
  weekFinder?: ActivityFinder | null;
  /**
   * Reads which city a neighbourhood or part of a city is in. The model decides.
   * Absent is named `not_configured` and the place stays unknown.
   */
  readAreaPlace?: import('./area-place').AreaPlaceReader;
  /**
   * Arm a watch for a full class whose ref this reply named. Absent is logged
   * when a reply set watchRef: the promise is not treated as kept (rule #11).
   */
  armFindWatch?: (watch: {
    familyId: string;
    parentUserId: string;
    url: string;
    label: string;
    parentWords: string;
    pages: readonly { title: string; url: string }[];
    channelMessageId: string | null;
    now: Date;
  }) => Promise<void>;
  /**
   * Clear the iMessage typing bubble before a reply goes out. The inbound door
   * arms it. Absent on SMS and on a test that never armed one: there is no
   * bubble to clear, and that is not a skipped send. A throw is logged and
   * the reply still leaves.
   */
  stopTyping?: () => Promise<void>;
  /**
   * Send another typing start. The inbound door arms the bubble at receipt.
   * A search or a model call can outlive Linq's hold, so each slow step
   * re-arms. Absent when nothing was armed.
   */
  keepTyping?: () => void;
  /**
   * The clock the find lead races. Production uses the wall clock. A test
   * fires the budget by hand so the first bubble can be asserted before the
   * search resolves.
   */
  findLeadClock?: FindLeadClock;
  /** The funnel's two milestones. Optional because the DEFAULT IS THE REAL EFFECT —
   * `captureServerEvent`, which already names its own absence on a dead PostHog key
   * (rule #11) — so this is a test seam, never a way to withhold the send. */
  capture?: typeof captureServerEvent;
  /**
   * Joins the browser distinct id on a text-start token to this intake session.
   * Optional because the DEFAULT IS THE REAL EFFECT (`aliasTextStartPerson`),
   * which names `not_configured` when the product key is unset. A test seam,
   * never a way to withhold the join. The token row is written either way.
   */
  textStartJoin?: (distinctId: string, sessionId: string) => Promise<TextStartJoinOutcome>;
  /**
   * Reads whether a cold-start text asks to save or update a pending offer's login.
   * Undefined uses the signup-login-save skill. Tests inject the reading.
   */
  loginSaveReader?: SignupLoginSaveReader;
  /** Writes the login-save line. Undefined uses the signup-provider-notice skill. */
  loginSaveWriter?: PlanPrepWriter;
  /**
   * The authorized-signup path the router uses. Undefined uses the production
   * readers, writers, and browser. Tests inject the consent reading and the
   * browser so a cold-start yes can start a run without a live model.
   */
  authorizedSignup?: SignupRunDeps;
  /**
   * After a successfully sent intake reply, extract durable family facts from
   * this turn. Same post-reply extract the coach uses, and the same flag gate
   * inside that extract. Optional so a test that never needs it does not grow
   * a dependency. Production always sets it. The parent is not waiting: the
   * call is scheduled and not awaited.
   */
  rememberFamilyFacts?(input: {
    familyId: string;
    parentUserId: string;
    parentText: string;
    haleText: string;
    audience: 'direct' | 'group';
    now: Date;
  }): Promise<void>;
  now?: Date;
}

export type KeywordAck = 'sent' | 'provider_answered' | 'provider_refused' | 'voice_unsent';

export type IntakeOutcome =
  /**
   * A pre-family turn sent nothing: the model could not write it. Never a step,
   * because a step says Hale replied (rule #11). The parent's own re-text re-runs the
   * turn. On the opening the session stays awaiting_details with an inbound and no
   * outbound, so the first-reply sweep also owes it one reply.
   */
  | { status: 'first_touch_unsent'; reason: FriendFallback }
  /**
   * VIL-683 · the send seam refused this turn's reply as garbled, after its writer was
   * asked once more. Nothing was sent, and the rest of the turn did not run.
   */
  | { status: 'reply_garbled' }
  | { status: 'greeted' }
  /**
   * VIL-686 · a guest (no Hale channel of their own) whose Secret Santa draw waited on
   * their first text got it as this turn's reply, in place of intake's greeting.
   * `delivered` is how many draws landed; zero means nothing was sent this turn.
   */
  | { status: 'secret_santa_draw'; delivered: number }
  /**
   * VIL-758 · a parent's own word about the Google consent waiting for it. `spoke` false:
   * nothing reached them this turn, whatever it settled.
   */
  | { status: 'google_connect_answered'; spoke: boolean }
  /** VIL-385 ladder beat that is not yet a provisioned family. */
  | {
      status: 'first_touch';
      step:
        | 'place_asked'
        | 'place_waiting'
        | 'find_sent'
        | 'ages_waiting'
        | 'login_save'
        | 'authorized_signup';
    }
  | { status: 'follow_up_asked' }
  /** Something Hale will not invent is still missing after the one follow-up. */
  | { status: 'details_blocked'; missing: IntakeGap[] }
  /** `mapOwed` names an activity map that did not reach the parent and is retried next turn. */
  | { status: 'provisioned'; familyId: string; mapOwed?: 'unsent' | 'send_failed' }
  /**
   * One ladder beat. `step` is the job this reply settled. `closed` is the
   * co-parent ask, after which the next text belongs to the coach. `held` is set
   * only when a health reply was owed and nothing went out (VIL-589).
   */
  | { status: 'ladder_advanced'; step: IntakeLadderStep; closed: boolean; held?: HealthHeld }
  /** `nameAsked` is whether "What should I call you?" went out as its own text,
   * after the turtle card and before the inbox. Never a tail on the assent line.
   * A French reply skips the English line (PR #689). A parent who already has a
   * name is not asked.
   *
   * `connectorOffer` says what became of the inbox ask: `not_offered` is a decline
   * or a first reply that named nothing, and every other value is
   * {@link sendConnectorOffer}'s own named outcome (rule #11).
   *
   * `coParentAsk` is last, its own text. `sent` means the locked co-parent line
   * went out. `not_offered` is the same gate as the inbox ask. */
  | {
      status: 'watch_recorded';
      intent: ReplyIntent;
      granted: boolean;
      nameAsked: boolean;
      connectorOffer: ConnectorOfferLabel | 'not_offered';
      coParentAsk: 'sent' | 'not_offered';
    }
  | { status: 'clarified' }
  /**
   * The parent asked Hale something instead of answering it, and Hale answered them —
   * then asked its own question again in different words. The step DOES NOT MOVE: no
   * consent is read out of a question, no follow-up budget is spent on one, and the
   * next inbound is handled by the same branch as if this turn had not happened.
   *
   * `source` separates the two very different messages that can go out: `composed` is
   * the answer, `safety` is the fixed 811/911 line with no signup question after it.
   */
  | { status: 'question_answered'; source: 'composed' | 'safety' | 'identity' }
  /**
   * VIL-348 — the three CASL keyword turns, each carrying what became of HALE'S OWN
   * acknowledgment. The ledger work is identical in every case; only the reply differs,
   * so the reply is what the outcome names (rule #11):
   *
   *   `sent`              — Hale answered, as it does whenever it is the only answerer.
   *   `provider_answered` — the provider matched this keyword and replied first, so
   *                         Hale's ack is suppressed and no outbound row is written.
   *                         Two confirmations for one STOP is one too many.
   *   `provider_refused`  — Hale tried and the provider permanently refused to deliver.
   *                         Only reachable on the re-enrolment ack, and it means the
   *                         provider's own opt-out list still holds this number while
   *                         Hale's ledger says enrolled. Named rather than thrown: it is
   *                         a configuration fact about someone else's product, and a
   *                         500 here just earns a webhook retry that fails the same way.
   */
  | { status: 'stopped'; ack: KeywordAck }
  | { status: 'helped'; ack: KeywordAck }
  | { status: 'restarted'; ack: KeywordAck }
  | { status: 'region_unavailable' }
  | { status: 'rate_limited' }
  | { status: 'duplicate' }
  /** VIL-830. Another delivery holds this text inside its lease. Linq redelivers. */
  | { status: 'intake_running' }
  /** VIL-830. The opt-out read failed, the hold was not stored, and this number
   * has no session and no channel. Linq redelivers. A known parent is handed on. */
  | { status: 'opt_out_reread' }
  /**
   * `group_stop` — a STOP inside the family group, with group onboarding v2 on. It is
   * about the group (linq/roster-stop.ts answers it), so it revokes no channel here and
   * nothing is acknowledged into the group from this door.
   */
  | {
      status: 'ignored';
      // `group_turn_during_intake` (group onboarding v2): a family-group message from a
      // number whose own 1:1 intake is still open. Onboarding is a 1:1 conversation, so
      // nothing of it is answered into the group.
      reason: Extract<
        IgnoreReason,
        | 'invalid_number'
        | 'email_handle'
        | 'email_handle_chat_unknown'
        | 'email_handle_known_chat'
        | 'no_open_conversation'
        | 'group_turn_during_intake'
        | 'opted_out'
      >;
      /**
       * On the hand-off (`no_open_conversation`) only, set by {@link handleInboundSms}: this
       * turn's opt-out read failed, so the text may be a stop. It rides to the router with
       * the text, so no ask moves on it whether or not the hold row was written.
       */
      optOutUnread?: true;
      /** VIL-721. On the hand-off only: the model read this text as leaving the walk. */
      walkHandOff?: WalkHandOff;
    }
  // VIL-241 · M6 — the caregiver branches. They share this entry point because a
  // caregiver texts the SAME number a parent does; what differs is who the number
  // belongs to, which is a lookup, not a second inbox.
  | CaregiverOutcome
  // VIL-355 · the co-parent SMS invite's own outcomes. Kept out of CaregiverOutcome for
  // the reason the whole ticket exists: the two lanes text different people about
  // different things, and one bucket would make an operator read the wrong story.
  | CoParentOutcome
  // VIL-355 follow-up · a late answer to an invitation that lapsed. Its own outcome
  // because it is neither lane's: nothing was invited, refused or seated.
  | LapsedInviteOutcome
  // VIL-759 · the add command's answer with ADD_COMMAND_NO_COLD_TEXT_ENABLED on: one
  // reply to the parent, nobody else texted.
  | AddThemYourselfOutcome
  // VIL-777 · a 1:1 text from an Apple ID email, which no phone-keyed branch can hold.
  | EmailHandleOutcome
  // The co-parent join link's two ends. Kept OUT of `ignored` deliberately: that
  // outcome's `no_open_conversation` reason is what hands the turn to C1
  // (inbound-route.ts), and a redemption has already been answered.
  | JoinOutcome;

export interface Inbound {
  from: string;
  body: string;
  providerId: string;
  receivedAt: Date;
  /** See `InboundMessage.sentAt` (intake/transport.ts). */
  sentAt?: Date | null;
  /** The pipe this text arrived on. Absent is SMS — every caller written before
   * iMessage. An iMessage turn carries `chatId` so the ledger can return to it. */
  transport?: 'sms' | 'whatsapp' | 'imessage';
  chatId?: string;
  /** A Linq group turn. The Name and Photo card is 1:1 only and never shares here. */
  isGroup?: boolean;
  /** See `InboundMessage.service` (intake/transport.ts): what says the chat is iMessage. */
  service?: LinqChatService;
  /** See `InboundMessage.answerBy` (intake/transport.ts). */
  answerBy?: Date;
  /** See `InboundMessage.budget` (intake/transport.ts). Absent is the sender's. */
  budget?: 'sender' | 'chat';
  /** VIL-348 — the provider already answered this keyword itself; see
   * `InboundMessage.providerAnsweredKeyword` (intake/transport.ts) for what that means
   * and what it does NOT suppress. Optional here for the same reason it is optional
   * there: a caller written before the provider could answer a keyword means "it
   * answered nothing", which is exactly what absent resolves to. */
  providerAnsweredKeyword?: ProviderKeyword | null;
  /** Linq parts that were not text. Absent on a text-only turn. */
  media?: readonly InboundMediaPart[];
}

/** The caregiver lane's ports, taken off intake's deps. The names differ on purpose. */
function caregiverPorts(deps: IntakeDeps): CaregiverDeps {
  return {
    transport: deps.transport,
    threadMessage: deps.threadMessage,
    openQuestions: deps.openQuestions,
    consent: deps.consent,
    ask: deps.consentAsk,
    addThemYourself: deps.addThemYourself,
  };
}

/**
 * Hale text that left on this intake turn, collected so the extract can run
 * once after the last successful send rather than once per bubble.
 */
type IntakeSentReply = {
  haleParts: string[];
  familyId: string | null;
  parentUserId: string | null;
};

const intakeSentReply = new AsyncLocalStorage<IntakeSentReply>();

function noteIntakeReplySent(ctx: SendContext, haleText: string): void {
  const sent = intakeSentReply.getStore();
  if (!sent) return;
  const text = haleText.trim();
  if (!text) return;
  sent.haleParts.push(text);
  if (ctx.session.familyId && ctx.session.userId) {
    sent.familyId = ctx.session.familyId;
    sent.parentUserId = ctx.session.userId;
  }
}

/**
 * The extract starts when the intake reply is already out. It is not part of
 * the turn: waiting would hold the parent on a model call that cannot change
 * the text they already have. `rememberFamilyFactsTurn` still owns the flag
 * gate, so a dark flag saves nothing.
 */
function scheduleIntakeFamilyFacts(
  inbound: Inbound,
  deps: IntakeDeps,
  sent: IntakeSentReply,
): void {
  if (!deps.rememberFamilyFacts) return;
  if (!sent.familyId || !sent.parentUserId || sent.haleParts.length === 0) return;
  const task = deps
    .rememberFamilyFacts({
      familyId: sent.familyId,
      parentUserId: sent.parentUserId,
      parentText: inbound.body,
      haleText: sent.haleParts.join('\n'),
      audience: inbound.isGroup === true ? 'group' : 'direct',
      now: deps.now ?? inbound.receivedAt,
    })
    .catch((err: unknown) => {
      console.error(
        { err: err instanceof Error ? err.name : 'unknown' },
        'intake: family fact extract failed',
      );
    });
  try {
    waitUntil(task);
  } catch {
    // Outside a request context waitUntil can throw; the promise still runs.
  }
}

export async function handleInboundSms(
  database: Database,
  inbound: Inbound,
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  return withLlmContext({ stage: 'onboarding' }, async () => {
    const sentReply: IntakeSentReply = {
      haleParts: [],
      familyId: null,
      parentUserId: null,
    };
    try {
      return await intakeSentReply.run(sentReply, () =>
        bindFirstTextInbound(() => handleBoundInbound(database, inbound, deps)),
      );
    } finally {
      scheduleIntakeFamilyFacts(inbound, deps, sentReply);
      await recordOnboardingTurnServe(database, inbound.providerId);
    }
  });
}

async function handleBoundInbound(
  database: Database,
  inbound: Inbound,
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  const read = { optOutUnread: false };
  let outcome: IntakeOutcome;
  try {
    outcome = await runIntakeTurn(database, inbound, deps, read);
  } catch (err) {
    // VIL-683 · the send seam refused a garbled reply its writer had already drafted
    // twice. Nothing went out and nothing stands in for it; the turn ends here by name
    // rather than as a webhook failure. sendAndRecord put it on the family's audit trail.
    if (!isGarbledRefusal(err)) throw err;
    console.warn({ code: GARBLED_TEXT }, 'intake: a garbled reply was refused - nothing sent');
    return { status: 'reply_garbled' };
  }
  // The hand-off carries a failed opt-out read with the text itself, so the router's guard
  // never rests on the hold row alone: settleOptOutHold may fail to write it.
  if (
    outcome.status === 'ignored' &&
    outcome.reason === 'no_open_conversation' &&
    read.optOutUnread
  ) {
    return { ...outcome, optOutUnread: true };
  }
  return outcome;
}

/**
 * A read that outlives the burst hold lets the first bubble answer alone: the
 * sibling's channel row is written only after this returns, and the router stops
 * waiting at 8s. A URL-only bubble is not a stop. Anything else gets three seconds,
 * under that hold, and a miss is the unread flag a known parent already hands off with.
 *
 * Milliseconds only in the log. The text this read just saw stays out of it.
 */
const OPT_OUT_READ_BUDGET_MS = 3_000;

function readWithinBudget(
  work: Promise<OptOutReading | null>,
): Promise<{ reading: OptOutReading | null; fail: 'slow' | 'malformed' | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, OPT_OUT_READ_BUDGET_MS);
  });
  return Promise.race([work, timeout])
    .then((reading) => {
      if (reading) return { reading, fail: null };
      return { reading: null, fail: timedOut ? ('slow' as const) : ('malformed' as const) };
    })
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

async function readOptOut(
  database: Database,
  reader: OptOutReader,
  turn: object,
  input: OptOutReadInput,
): Promise<OptOutReading | null> {
  const started = Date.now();
  const store = optOutReadingsAreStored(reader) && input.late === undefined;
  let cached = 0;
  let fail: 'slow' | 'malformed' | null = null;
  try {
    if (urlOnlyBubble(input.text)) {
      return { intent: 'none', confirmation: '', language: null };
    }
    if (store) {
      const known = await readKnownOptOut(database, input);
      if (known) {
        cached = 1;
        return await readTurnOnce({ read: async () => known }, turn, input);
      }
    }
    const read = await readWithinBudget(readTurnOnce(reader, turn, input));
    fail = read.fail;
    if (store && read.reading) await rememberOptOut(database, input, read.reading);
    return read.reading;
  } finally {
    console.info(
      cached === 1
        ? { optOutReadMs: Date.now() - started, cached }
        : fail
          ? { optOutReadMs: Date.now() - started, fail }
          : { optOutReadMs: Date.now() - started },
      'intake: opt-out read',
    );
  }
}

async function runIntakeTurn(
  database: Database,
  inbound: Inbound,
  deps: IntakeDeps,
  read: { optOutUnread: boolean },
): Promise<IntakeOutcome> {
  const now = deps.now ?? inbound.receivedAt;

  // 1. A number we cannot canonicalize is a number we cannot hash, look up, or text
  // back. A 1:1 iMessage from an Apple ID email is a parent: the address is the key.
  // Anything else that is not a phone is dropped — there is nobody to answer.
  const phoneE164 = normalizePhoneE164(inbound.from) ?? imessageEmailParentKey(inbound);
  if (!phoneE164) return senderWithNoPhone(database, inbound, deps);
  const phoneHash = phoneBlindIndex(phoneE164);
  if (inbound.isGroup !== true) await takeHeldReply(database, inbound);

  // 2. #868 · no keyword list. The opt-out reader reads every turn, in any wording and
  // any language; a stop is never throttled away (step 3 still reads an over-limit turn).
  const reader = deps.optOutReader ?? sharedOptOutReader();

  // 3. Rate limit, keyed by the BLIND INDEX (the raw number never reaches the limiter
  // table). Over the limit we go SILENT rather than replying "slow down": a reply is
  // itself an outbound SMS, so answering a flood would hand an SMS-pumping attacker
  // exactly the amplification they came for. The turn is still read, so a stop in any
  // wording still revokes; nothing else runs over the limit.
  // A family-group turn the Linq door already charged to the chat spends nothing here.
  if (inbound.budget !== 'chat') {
    const decision = await deps.limiter.check(phoneHash, INTAKE_ROUTE, RATE_LIMITS[INTAKE_ROUTE]);
    if (!decision.allowed) {
      const reading = await readOptOut(database, reader, inbound, {
        text: inbound.body,
        language: null,
      });
      const settled = await settleOptOutHold(
        database,
        phoneHash,
        inbound,
        reading,
        now,
        deps.optOutHold,
      );
      // A turn with no words (a photo) has nothing to read, so a null reading is not an
      // unread stop. An over-limit turn stays silent when the hold did not land:
      // asking Linq to redeliver would re-run the read for a flood. The miss is
      // already logged. Step 5 is where a number that stored nothing answers 503.
      if (reading?.intent === 'stop' || settled === 'kept_for_stop') {
        return stopThenReleaseHold(
          database,
          {
            phoneE164,
            inbound,
            session: await loadOpenSession(database, phoneE164),
            now,
            providerAnswered: inbound.providerAnsweredKeyword === 'stop',
            confirmation: stopConfirmationOf(reading),
          },
          deps,
          settled,
        );
      }
      return { status: 'rate_limited' };
    }
  }

  const found = await loadOpenSession(database, phoneE164);

  // 4. The carrier retried. The provider id is the same, so this is not a parent
  // texting twice — replying again would double every message in the conversation.
  // This in-row check is the CHEAP layer and only sees a retry of the LAST completed
  // turn; the branches below that intake itself ACTS on each take a durable CLAIM
  // (turn-claim.ts, audit P1-4) covering what this never could — a resend racing a
  // turn still running (lastProviderId is written only at the end), the pre-session
  // greet (no row to remember anything), and an out-of-order redelivery of an older
  // message. The fall-through paths to C1 (ignored/no_open_conversation) deliberately
  // claim NOTHING: that seam has its own 0085 claim, and an intake-side refusal there
  // would swallow the retry that heals a crash before the hand-off row existed.
  if (found && found.lastProviderId === inbound.providerId) {
    const claim = await readIntakeTurnClaim(database, inbound.providerId);
    // An unfinished claim is a lease, not a duplicate: a young one asks Linq to
    // come back, and a dead one is taken over below. No row, or a finished one,
    // is the carrier retry of a turn that already ended.
    if (!claim || claim.completedAt) return { status: 'duplicate' };
  }

  // 5. "Stop texting me" or "start again", in any wording, read by the model. A stop is
  // deliberately UNCLAIMED: it is a legal instruction, its handling is idempotent, and a
  // claim here would refuse the resend that re-runs a stop whose first attempt crashed. A
  // start takes its claim with the re-enrolment (restartFromReader). The model writes the
  // one confirmation; an empty one sends nothing (the revocation still runs).
  let turnIntent: string | null = null;
  if (inbound.body.trim().length > 0) {
    const reading = await readOptOut(database, reader, inbound, {
      text: inbound.body,
      language: found?.ladderLanguage ?? null,
      region: crisisRegionForSession(found),
      // A reply to the open Google offer. The reader sees that, so a short no
      // to the offer is not read as a stop. A wish for no more texts still is.
      ...(inbound.isGroup !== true && googleOfferAwaiting(found)
        ? { openAsk: 'google' as const }
        : {}),
    });
    turnIntent = reading?.intent ?? null;
    read.optOutUnread = reading === null;
    const settled = await settleOptOutHold(
      database,
      phoneHash,
      inbound,
      reading,
      now,
      deps.optOutHold,
    );
    // The hold row is what a later sweep re-reads. When it did not land, a number
    // with no session and no channel stored nothing else, so Linq delivers the
    // text again (VIL-830). A known parent still gets this turn: the hand-off
    // carries the unread flag, and that is the record the plan door reads (VIL-931).
    if (settled === 'unstored' && found == null) {
      const known = await resolveVerifiedChannelByHash(database, phoneHash);
      if (!known) return { status: 'opt_out_reread' };
    }
    // A reply to the open Google offer is not decided here. The onboarding model
    // says whether it declined that offer or wants no further texts. No word list.
    // A carrier STOP is the keyword itself, so it is not deferred.
    const googleOpen =
      inbound.isGroup !== true && reading?.intent === 'stop' && googleOfferAwaiting(found);
    const stopRan =
      googleOpen && optOutHoldUntilStopCommitsEnabled()
        ? await stopAlreadyRan(database, {
            phoneHash,
            providerMessageId: inbound.providerId,
          })
        : false;
    const deferGoogleStop = googleOpen && !stopRan && inbound.providerAnsweredKeyword !== 'stop';
    if ((reading?.intent === 'stop' || settled === 'kept_for_stop') && !deferGoogleStop) {
      return stopThenReleaseHold(
        database,
        {
          phoneE164,
          inbound,
          session: found,
          now,
          providerAnswered: inbound.providerAnsweredKeyword === 'stop',
          confirmation: stopConfirmationOf(reading),
        },
        deps,
        settled,
      );
    }
    if (deferGoogleStop && reading?.intent === 'stop') offerStops.set(inbound, reading);
    // A start re-enrols a number that stopped. Not a stopped number with a seat → the
    // turn goes on as ordinary conversation.
    if (reading?.intent === 'start') {
      const restarted = await restartFromReader(
        database,
        {
          phoneE164,
          inbound,
          now,
          confirmation: reading.confirmation,
          providerAnswered: inbound.providerAnsweredKeyword === 'start',
        },
        deps,
      );
      if (restarted) return restarted;
    }
  }

  // 5b. Group onboarding v2 — onboarding is this number's 1:1 conversation. A message they
  // send in the family group while it is open is not an onboarding turn, and its reply
  // must not land in front of the whole group. Named, and nothing is sent.
  // The one that lands in the group the family claimed may leave the walk nothing to ask.
  const groupTurnInWalk =
    inbound.isGroup === true &&
    found !== null &&
    found.state !== 'stopped' &&
    linqGroupOnboardingV2Enabled();
  if (groupTurnInWalk && !(await groupClosedTheWalk(database, found, inbound, now))) {
    return { status: 'ignored', reason: 'group_turn_during_intake' };
  }
  const session = groupTurnInWalk ? null : found;

  // 5c. VIL-686 · a guest whose Secret Santa draw waits on their first text to Hale. Only a
  // 1:1 turn the opt-out read cleanly called ordinary (not a stop, a start, a crisis or an
  // unread text) from a number that has not stopped intake: their draw is this turn's reply,
  // and the kid-oriented greeting does not run on it. Intake can start on a later turn.
  if (inbound.isGroup !== true && turnIntent === 'none' && session?.state !== 'stopped') {
    const owed = await owedGuestDraws(database, phoneHash);
    if (owed.length > 0) {
      return claimedTurn(database, inbound, now, async () => {
        const answered = await answerGuestDraws(
          database,
          {
            participantIds: owed,
            reply: (body) => deps.transport.send({ to: dialableOrUnaddressed(inbound.from), body }),
            now,
          },
          { writer: sharedSecretSantaLineWriter() },
        );
        return { status: 'secret_santa_draw', delivered: answered.delivered };
      });
    }
  }

  // 5d. VIL-758 · a Google consent waiting for this parent's own word. Only a 1:1 turn the
  // opt-out read cleanly called ordinary, and only a clear yes or no to the question still
  // standing in this very thread. Anything else goes on as the turn it always was.
  if (connectLinkFamilyEnabled() && inbound.isGroup !== true && turnIntent === 'none') {
    const owner = await resolveVerifiedChannelByHash(database, phoneHash);
    const answer = owner
      ? await readHeldConnectAnswer(
          database,
          { ...inbound, userId: owner.userId },
          deps.intentReader,
        )
      : null;
    if (answer) {
      return claimedTurn(database, inbound, now, async () => {
        const channelMessageId = await writeChannelMessage(
          database,
          { familyId: answer.parent.familyId, parentUserId: answer.parent.userId },
          {
            direction: 'in',
            body: inbound.body,
            providerId: inbound.providerId,
            at: inbound.receivedAt.toISOString(),
            channel: inbound.transport === 'imessage' ? 'imessage' : 'sms',
            chatId: inbound.chatId ?? null,
            ...(inbound.isGroup === undefined ? {} : { inGroup: inbound.isGroup }),
          },
          now,
        );
        deps.keepTyping?.();
        const { spoke } = await settleHeldConnect(database, answer, {
          channelMessageId,
          body: inbound.body,
          now,
        });
        return { status: 'google_connect_answered', spoke };
      });
    }
  }

  // 6. A live join code outranks whatever conversation this number is already in.
  //
  // It has to be read HERE rather than inside the greeting, because a session shadows
  // the greeting entirely: a partner who texted "Hello" before they tapped the link —
  // or who tapped a link that had already been spent, since that fallback opens a
  // session too — would hold an open conversation that routes every later message to
  // the intake handlers, and could never redeem. The failure reinforces itself, and
  // what it ends in is a SECOND household for a family that already has one.
  //
  // The link is the newer and far more specific instruction, so it wins, and the
  // conversation it interrupts is closed by the same turn.
  const joinTag = joinTagFromBody(inbound.body);
  if (joinTag) {
    const joined = await joinFromTag(
      database,
      { tag: joinTag, session, phoneE164, inbound, now },
      deps,
    );
    if (joined) return joined;
    // Spent, lapsed, forged, or a number that already has its own channel: nothing was
    // seated, so the turn carries on exactly as if the tag had not been there. A LIVE
    // link onto a filled seat is not one of those — it comes back as `join_seat_taken`
    // and is answered, because the person holding it is the household's real other
    // parent (VIL-355).
  }

  if (!session || session.state === 'stopped') {
    // No conversation is open. A first-ever text starts one; a text after the flow has
    // finished belongs to the loop's inbound-reply seam (A3/C3), not here — answering
    // it with a canned blurb would teach a parent that Hale doesn't listen.
    if (session) {
      return { status: 'ignored', reason: 'no_open_conversation' };
    }

    // VIL-241 · a number we have texted an invite to is answering a QUESTION we asked.
    // Checked before the greeting, or a caregiver's "yes" would be read as a stranger
    // starting an intake and they would be asked for their children's names.
    const invite = await loadOpenInviteByPhone(database, phoneE164, now);
    if (invite?.state === 'awaiting_caregiver_reply') {
      const answer = () =>
        handleInviteReply(database, { invite, phoneE164, inbound, now }, caregiverPorts(deps));
      // With the door lines lit, the line an answer earns is a model write inside Linq's
      // webhook window, and the answer has already closed the invite: an unclaimed resend
      // finds nothing open and greets the person who just said no.
      return joinDoorModelCopyEnabled() ? claimedTurn(database, inbound, now, answer) : answer();
    }

    const existing = await resolveVerifiedChannelByHash(database, phoneHash);
    if (existing) {
      // A yes above seated this number, so its resend arrives here rather than at the invite.
      // So does the resend of a word about Google, once 5d has acted on it.
      if (joinDoorModelCopyEnabled() || connectLinkFamilyEnabled()) {
        const held = await ownedTurnState(database, inbound.providerId, now);
        if (held === 'completed') return { status: 'duplicate' };
        if (held === 'running') return { status: 'intake_running' };
      }
      // Either a caregiver (who gets the one scoped line) or a parent adding one. Any
      // other message keeps the old silence.
      const outcome = await handleKnownNumberInbound(
        database,
        { owner: existing, phoneE164, inbound, now },
        caregiverPorts(deps),
      );
      return outcome ?? { status: 'ignored', reason: 'no_open_conversation' };
    }
    // VIL-355 follow-up · the YES that came on day four. `loadOpenInviteByPhone` above
    // applied the 72h bound on read — it closed the row as 'expired' and answered null —
    // and the fall-through below then greeted the stranger Hale had cold-texted once,
    // asking them for their children's names.
    //
    // It sits HERE, after the channel lookup, so a number that now has an account of its
    // own keeps its own path. And it is gated on the message actually BEING an answer:
    // the same person texting Hale months later to sign up their own family is not
    // answering anything, and must still reach the greeting (`loadLapsedInviteByPhone`
    // bounds the same shadow by time).
    if (!invite) {
      const lapsed = await loadLapsedInviteByPhone(database, phoneE164, now);
      if (lapsed) {
        const read = await readConsent(deps.consent, {
          question: 'caregiver_invite',
          text: inbound.body,
        });
        if (read && read.verdict !== 'neither') {
          return claimedTurn(database, inbound, now, () =>
            handleLapsedInviteReply(
              database,
              { invite: lapsed, phoneE164, inbound, now },
              caregiverPorts(deps),
            ),
          );
        }
      }
    }

    // #868 · an opt-out stops all texting at once. A number whose channel was
    // revoked (carrier STOP or a model-read opt-out) and not re-enrolled is never
    // greeted again, 1:1 or in a group, and is not handed to the coach either. Only
    // START (step 5) brings it back.
    if (await findRevokedChannelOwner(database, phoneE164)) {
      return { status: 'ignored', reason: 'opted_out' };
    }

    // The pre-session greet is the double-welcome bug's home: no session exists, so
    // nothing remembered the sid at all and a >15s first turn greeted twice.
    return claimedTurn(database, inbound, now, () =>
      greet(database, { phoneE164, inbound, now, joinTag }, deps),
    );
  }

  if (session.state === 'awaiting_watch_reply' || session.state === 'awaiting_clarify') {
    return claimedTurn(database, inbound, now, () =>
      handleWatchReply(database, { session, phoneE164, inbound, now }, deps),
    );
  }

  if (session.state === 'awaiting_place' || session.state === 'awaiting_ages') {
    return claimedTurn(database, inbound, now, () =>
      continueFirstTouch(database, { session, phoneE164, inbound, now }, deps),
    );
  }

  if (session.state === 'awaiting_cold_start') {
    return claimedTurn(database, inbound, now, () =>
      continueColdStart(database, { session, phoneE164, inbound, now }, deps),
    );
  }

  if (session.state === 'awaiting_ladder') {
    return claimedTurn(database, inbound, now, () =>
      handleLadder(database, { session, phoneE164, inbound, now }, deps),
    );
  }

  // VIL-332: createSession commits before send. A leftover awaiting_details
  // row with no outbound is not details — it is a first-hello that never
  // left. handleDetails would extract / HELP / provision and skip greeting().
  if (session.state === 'awaiting_details' && !transcriptHasOutbound(session.transcript)) {
    return claimedTurn(database, inbound, now, () =>
      deliverFirstHelloReporting(
        database,
        { session, phoneE164, inbound, now },
        deps,
        session.sourceCode,
      ),
    );
  }

  return claimedTurn(database, inbound, now, () =>
    handleDetails(database, { session, phoneE164, inbound, now }, deps),
  );
}

/**
 * A sender that is not a phone and not a 1:1 iMessage email. Groups, SMS, WhatsApp,
 * and a chat Linq did not call a 1:1 stay ignored. Resend inbound never reaches here.
 */
async function senderWithNoPhone(
  _database: Database,
  inbound: Inbound,
  _deps: IntakeDeps,
): Promise<IntakeOutcome> {
  const reason = senderNotAPhone(inbound.from);
  const { chatId, isGroup, transport } = inbound;
  if (
    reason === 'email_handle' &&
    transport === 'imessage' &&
    chatId &&
    isGroup !== true &&
    isGroup !== false &&
    emailHandleIntakeEnabled()
  ) {
    return { status: 'ignored', reason: 'email_handle_chat_unknown' };
  }
  return { status: 'ignored', reason };
}

/**
 * Run one intake turn under the P1-4 provider-id claim (turn-claim.ts): the first
 * delivery to claim the sid runs; every later one — including a Linq resend racing
 * this very turn — is the same named 'duplicate' step 4 has always produced. Wraps
 * ONLY the branches where intake itself acts (greet, an invite answer with the door
 * flag lit, the model-bound session turns): a stop stays unclaimed (its resend must
 * always be honoured), a start has a claim of its own, token-redeeming turns ride their
 * own consume-once claims, and the C1 fall-through claims nothing so the hand-off's 0085
 * arbitration and its crash-heal retry stay untouched.
 */
/**
 * The provision turn links the family and stamps lastProviderId before the model
 * writes. saveSession ignores a null id, so an unsent reply has to clear it here:
 * otherwise the retry reads as a duplicate and the parent stays unanswered.
 */
async function forgetUnsentProvider(
  database: Database,
  sessionId: string,
  now: Date,
): Promise<void> {
  await database
    .update(schema.smsIntakeSessions)
    .set({ lastProviderId: null, updatedAt: now })
    .where(eq(schema.smsIntakeSessions.id, sessionId));
}

/**
 * Drops lines this turn already sent, so a later bubble does not ask again.
 * A blank line is a bubble boundary and stays. A single newline stays inside
 * the bubble.
 */
function unseenBubble(sent: Set<string>, bubble: string): string | null {
  const trimmed = bubble.trim();
  if (!trimmed || sent.has(trimmed)) return null;
  const kept: string[] = [];
  for (const part of splitBlankLineBubbles(trimmed)) {
    const lines = part
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const fresh = lines.filter((line) => !sent.has(line));
    if (fresh.length === 0) continue;
    const text = fresh.join('\n');
    sent.add(text);
    for (const line of fresh) sent.add(line);
    kept.push(text);
  }
  if (kept.length === 0) return null;
  const text = kept.join('\n\n');
  sent.add(text);
  return text;
}

async function claimedTurn(
  database: Database,
  inbound: Inbound,
  now: Date,
  run: () => Promise<IntakeOutcome>,
): Promise<IntakeOutcome> {
  let phoneHash: string | null = null;
  try {
    phoneHash = phoneBlindIndex(
      normalizePhoneE164(inbound.from) ?? imessageEmailParentKey(inbound) ?? inbound.from,
    );
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: phone lock unavailable',
    );
  }
  // The lock covers the claim and the burst fold only. The phone lease below
  // covers the rest of the turn. A send that never returns must not hold the
  // in-process lock, or the parent's next text waits out the lock timeout.
  const start = () => startClaimedTurn(database, inbound, now, phoneHash);
  const started = phoneHash ? await withIntakePhoneLock(database, phoneHash, start) : await start();
  if (started.status !== 'owned') return { status: started.status };
  return finishClaimedTurn(database, inbound, now, started.lease, run);
}

interface TurnLease {
  token: string;
  phoneToken: string | null;
  siblings: readonly string[];
}

async function startClaimedTurn(
  database: Database,
  inbound: Inbound,
  now: Date,
  phoneHash: string | null,
): Promise<{ status: 'duplicate' | 'intake_running' } | { status: 'owned'; lease: TurnLease }> {
  const message = await ownIntakeTurn(database, inbound.providerId, now);
  if (message.status === 'completed') return { status: 'duplicate' };
  if (message.status === 'running') return { status: 'intake_running' };
  let phoneToken: string | null = null;
  try {
    if (phoneHash && !inbound.isGroup) {
      const phone = await ownIntakeTurn(database, intakePhoneLeaseId(phoneHash), now);
      if (phone.status !== 'owned') {
        // The message lease we just took must not sit there and answer the retry
        // as a duplicate. The phone's turn is the one Linq should wait on.
        await releaseOwnedTurn(database, message.token);
        if (phone.status === 'completed') {
          await releaseIntakeTurn(database, intakePhoneLeaseId(phoneHash));
        }
        return { status: 'intake_running' };
      }
      phoneToken = phone.token;
    }
    const siblings =
      phoneHash && !inbound.isGroup
        ? await foldIntakeBurst(database, inbound, phoneHash, now).catch((err: unknown) => {
            console.error(
              { err: err instanceof Error ? err.name : 'unknown' },
              'intake: burst fold failed',
            );
            return [] as string[];
          })
        : [];
    return { status: 'owned', lease: { token: message.token, phoneToken, siblings } };
  } catch (err) {
    await yieldOwnedTurn(database, message.token, now).catch((yieldErr: unknown) => {
      console.error(
        { err: yieldErr instanceof Error ? yieldErr.name : 'unknown' },
        'intake: turn lease not yielded',
      );
    });
    if (phoneToken) {
      await releaseOwnedTurn(database, phoneToken).catch((releaseErr: unknown) => {
        console.error(
          { err: releaseErr instanceof Error ? releaseErr.name : 'unknown' },
          'intake: phone lease not released',
        );
      });
    }
    throw err;
  }
}

async function finishClaimedTurn(
  database: Database,
  inbound: Inbound,
  now: Date,
  lease: TurnLease,
  run: () => Promise<IntakeOutcome>,
): Promise<IntakeOutcome> {
  const releaseSiblings = async () => {
    for (const providerId of lease.siblings) {
      await releaseIntakeTurn(database, providerId).catch((err: unknown) => {
        console.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'intake: burst claim release failed',
        );
      });
    }
  };
  const releasePhone = async () => {
    if (!lease.phoneToken) return;
    await releaseOwnedTurn(database, lease.phoneToken).catch((err: unknown) => {
      console.error(
        { err: err instanceof Error ? err.name : 'unknown' },
        'intake: phone lease not released',
      );
    });
  };
  try {
    const outcome = await run();
    // The router's record of a hand-off is written after this returns, so a claim kept here
    // would answer the resend of a failed write `duplicate`, and nothing would re-drive it.
    // An unsent reply is the same shape: the model did not write, the parent heard nothing,
    // and a claim left finished would make the retry a duplicate that sends nothing.
    // A map that did not land is owed on the session. The turn still stamps
    // lastProviderId, so deleting the claim would make the redelivery a duplicate
    // (no row, and the stamp matches). The row stays unfinished and already past
    // its life: the redelivery takes it over and sends the same bubbles.
    if (outcome.status === 'provisioned' && outcome.mapOwed != null) {
      await yieldOwnedTurn(database, lease.token, now);
      await releaseSiblings();
      return outcome;
    }
    if (
      (outcome.status === 'ignored' && outcome.walkHandOff) ||
      outcome.status === 'first_touch_unsent'
    ) {
      await releaseOwnedTurn(database, lease.token);
      await releaseSiblings();
      return outcome;
    }
    // Stamped only on a turn that returned, and only on the token this delivery
    // holds. A takeover rotates the row id, so a slow owner cannot finish the
    // new one's claim. completed_at NULL is the crash residue (rule #11).
    await completeOwnedTurn(database, lease.token, now);
    for (const providerId of lease.siblings) {
      await completeIntakeTurn(database, providerId, now);
    }
    return outcome;
  } catch (err) {
    try {
      const [held] = await database
        .select({ id: schema.smsIntakeTurnClaims.id })
        .from(schema.smsIntakeTurnClaims)
        .where(eq(schema.smsIntakeTurnClaims.providerMessageId, inbound.providerId))
        .limit(1);
      if (held?.id === lease.token) {
        await clearStampedProvider(database, inbound, now);
        await yieldOwnedTurn(database, lease.token, now);
      }
    } catch (yieldErr) {
      console.error(
        { err: yieldErr instanceof Error ? yieldErr.name : 'unknown' },
        'intake: turn lease not yielded',
      );
    }
    await releaseSiblings();
    throw err;
  } finally {
    await releasePhone();
  }
}

/** A throw after the turn stamped this provider id must not make the retry a
 * duplicate. Only the lease this process still holds is cleared. */
async function clearStampedProvider(
  database: Database,
  inbound: Inbound,
  now: Date,
): Promise<void> {
  const phone = normalizePhoneE164(inbound.from) ?? imessageEmailParentKey(inbound);
  if (!phone) return;
  const session = await loadOpenSession(database, phone);
  if (!session || session.lastProviderId !== inbound.providerId) return;
  await forgetUnsentProvider(database, session.id, now);
}

/**
 * The join tag on this inbound, or null — the ONE reader of "is somebody carrying a
 * co-parent link". Both callers ask the same question of the same string, and two
 * spellings of it is how the router and the greeting end up disagreeing about which
 * tags are capabilities.
 */
function joinTagFromBody(body: string): string | null {
  const tag = sourceCodeFromBody(body);
  return tag !== null && isJoinCode(tag) ? tag : null;
}

/**
 * Redeem a join tag, or hand the turn back.
 *
 * Null means NOTHING WAS SEATED AND NOTHING WAS SAID — a spent, lapsed or forged token,
 * or a number that is already enrolled — and the caller carries on with the routing it
 * would have done anyway. It is not an error and is never answered as one. `seat_taken`
 * also seats nobody, but it HAS been answered, so it ends the turn.
 */
async function joinFromTag(
  database: Database,
  args: {
    tag: string;
    session: IntakeSession | null;
    phoneE164: string;
    inbound: Inbound;
    now: Date;
  },
  deps: IntakeDeps,
): Promise<IntakeOutcome | null> {
  // A number that already owns an active verified channel cannot be SEATED by a link:
  // one active channel per number is a database constraint
  // (`parent_channels_phone_hash_active_idx`), so redeeming would fail the whole
  // transaction. They keep the known-number path they have always had. A number that
  // pressed STOP has no active channel, so their own text — which is what a forwarded
  // link makes them send — is an origination like any other, exactly as START is.
  if (
    await resolveVerifiedChannelByHash(
      database,
      phoneBlindIndex(normalizePhoneE164(args.phoneE164) ?? args.phoneE164),
    )
  )
    return null;

  const joined = await handleJoinArrival(
    database,
    { code: args.tag, phoneE164: args.phoneE164, inbound: args.inbound, now: args.now },
    deps,
  );
  if (!joined) return null;
  // Nobody was seated, so nothing supersedes the conversation this link interrupted:
  // they were told the seat is gone and are free to go on being whoever they were on
  // this number. The token is deliberately unburned, so the tap works if a seat frees.
  if (joined.status === 'join_seat_taken') return joined;

  // The conversation the link interrupted is closed in the same turn that seated them,
  // or it shadows their next text exactly as it shadowed this one. `superseded` rather
  // than `complete`: nothing was assembled here.
  if (args.session) {
    await saveSession(
      database,
      args.session,
      { state: 'superseded', closedAt: args.now, lastProviderId: args.inbound.providerId },
      args.now,
    );
  }
  return { ...joined, supersededSessionId: args.session?.id ?? null };
}

// ── outbound plumbing ────────────────────────────────────────────────────────

interface SendContext {
  session: IntakeSession;
  phoneE164: string;
  /** A phone, or the chat receipt token. Never an Apple ID email. */
  dial: string;
  now: Date;
  /** This inbound's provider id, and how many bubbles this turn has already sent.
   * The Linq key is `intake:<id>:<bubble>`, so a retry is the same bubble. */
  providerId: string;
  bubble: number;
  /** Shared across this inbound's bubbles so a false signup claim is corrected once. */
  parentTextTurn: ParentTextTurn;
  /** The pipe this turn arrived on. Outbound rows and the transcript replay
   * record it, so a later receipt can find the Linq chat. `service` is the one Linq said
   * carried the text, null when it did not say. `answerBy` is when the webhook it came on
   * stops waiting, null when none waits. */
  pipe: {
    channel: 'sms' | 'imessage';
    chatId: string | null;
    isGroup: boolean;
    service: LinqChatService | null;
    answerBy: Date | null;
  };
}

function messagingPipe(inbound: Inbound): SendContext['pipe'] {
  if (inbound.transport === 'imessage') {
    return {
      channel: 'imessage',
      chatId: inbound.chatId ?? null,
      isGroup: inbound.isGroup === true,
      service: inbound.service ?? null,
      answerBy: inbound.answerBy ?? null,
    };
  }
  return { channel: 'sms', chatId: null, isGroup: false, service: null, answerBy: null };
}

/** One in-flight share per session object, so a second bubble in the same turn cannot double-post. */
const linqCardStarted = new WeakSet<IntakeSession>();

function sendContext(args: {
  session: IntakeSession;
  phoneE164: string;
  inbound: Inbound;
  now: Date;
}): SendContext {
  return {
    session: args.session,
    phoneE164: args.phoneE164,
    dial: dialableOrUnaddressed(args.inbound.from),
    now: args.now,
    providerId: args.inbound.providerId,
    bubble: 0,
    parentTextTurn: newParentTextTurn(args.session.familyId),
    pipe: messagingPipe(args.inbound),
  };
}

/** The bubble this turn already composed for this inbound, if the transcript has it. */
function storedOutbound(
  transcript: readonly TranscriptEntry[],
  providerId: string,
  index: number,
): string | null {
  const start = transcript.findIndex(
    (entry) => entry.direction === 'in' && entry.providerId === providerId,
  );
  if (start < 0) return null;
  const outs: TranscriptEntry[] = [];
  for (const entry of transcript.slice(start + 1)) {
    if (entry.direction === 'in') break;
    if (entry.direction === 'out') outs.push(entry);
  }
  const found = outs[index];
  return found?.body.trim() ? found.body : null;
}

/**
 * Send one message and record it. Where the record LANDS depends on whether a family
 * exists yet: channel_messages.family_id and .parent_user_id are NOT NULL, so a
 * pre-provisioning message has no row it could legally occupy. Those live encrypted on
 * the intake session and are replayed into channel_messages at provisioning — so the
 * ledger ends up complete either way, it just cannot be written in real time.
 *
 * THE COACH THREAD rides the SAME branch, and for the same reason: `conversations` is
 * family-scoped, so a number that has only said "hi" has no thread a row could occupy
 * either. That is a structural absence, not a withheld effect — there is nothing to log
 * about it, because before provisioning there is no parent for the message to be to. It
 * also costs the coach nothing: everything from the radar on IS threaded, and those are
 * the only sentences a C1 turn ever picks up from (the handoff is the consent ack).
 *
 * The row id comes back (null before provisioning, exactly as {@link recordInbound}
 * does it) because a message that told a family something durable has to be able to say
 * WHICH row carried it — see the checkpoint marker in {@link provision}.
 */
async function quietStopTyping(deps: IntakeDeps): Promise<void> {
  if (!deps.stopTyping) return;
  try {
    await deps.stopTyping();
  } catch (err) {
    console.warn(
      { err: err instanceof Error ? err.name : 'unknown' },
      'linq: typing indicator did not stop',
    );
  }
}

/**
 * The map's bubbles in order, stopping at the first that does not land. A
 * transport that throws is a bubble that did not land: the map stays owed and
 * the turn goes on, instead of the error leaving the parent's turn unsaved.
 */
async function sendMapBubbles(
  database: Database,
  ctx: SendContext,
  bubbles: readonly string[],
  deps: IntakeDeps,
  transcript: TranscriptEntry[],
): Promise<'delivered' | 'send_failed'> {
  const toSend = bubbles.filter((bubble) => bubble.trim().length > 0);
  // VIL-683 · every bubble is checked before the first goes: a garbled one leaves the whole
  // map owed, so the parent never has the bubbles before it.
  try {
    for (const bubble of toSend) refuseGarbledText(bubble);
  } catch (err) {
    if (!isGarbledRefusal(err)) throw err;
    if (ctx.session.familyId) {
      await recordGarbledRefusal(database, { familyId: ctx.session.familyId, surface: 'intake' });
    }
    console.error(
      { reason: 'map_send_failed', err: GARBLED_TEXT, landed: 0, bubbles: toSend.length },
      'intake: activity map not delivered, still owed',
    );
    return 'send_failed';
  }
  // VIL-682 K5 · lit, on a chat Linq said is iMessage each bubble after the first waits
  // the bubble gap, none past the moment Linq stops waiting for this webhook.
  const familyId = ctx.session.familyId;
  const chatId = ctx.pipe.channel === 'imessage' ? ctx.pipe.chatId : null;
  const gaps =
    chatId && familyId && coachBubblesEnabled(familyId)
      ? bubbleGaps({
          chatId,
          service: ctx.pipe.service,
          answerBy: ctx.pipe.answerBy,
          log: console,
        })
      : null;
  for (const [index, bubble] of toSend.entries()) {
    let landed = false;
    let err: string | null = null;
    try {
      const send = () => sendAndRecord(database, ctx, bubble, deps, transcript);
      const sent =
        index > 0 && gaps ? await gaps(send, (out) => out.channelMessageId != null) : await send();
      landed = sent.channelMessageId != null;
    } catch (caught) {
      err = caught instanceof Error ? caught.name : 'unknown';
    }
    if (!landed) {
      console.error(
        {
          reason: 'map_send_failed',
          ...(err ? { err } : {}),
          landed: index,
          bubbles: toSend.length,
        },
        'intake: activity map not delivered, still owed',
      );
      return 'send_failed';
    }
    deps.keepTyping?.();
  }
  return toSend.length > 0 ? 'delivered' : 'send_failed';
}

/**
 * Official pages for a parent who asked for the links. Stored pages go first.
 * A map that never kept a page is read again. A miss is logged by name.
 */
async function pagesForLinkAsk(
  deps: IntakeDeps,
  session: IntakeSession,
  findBody: string,
  language: ReplyLanguage | null,
): Promise<string[]> {
  const stored = officialPages(findBody);
  if (stored.length > 0) return stored;
  const familyId = session.familyId;
  const place = session.firstTouch?.place;
  const timeZone = place?.timezone;
  if (!familyId || !place || !timeZone) {
    console.info({ reason: 'no_place' }, 'intake: links asked, official pages not read');
    return [];
  }
  try {
    const radar = await deps.radar.compose({
      familyId,
      children: session.collected.children,
      areaCoarse: place.areaCoarse,
      place: await activityPlaceOfPostal(place.postalCode ?? place.areaCoarse),
      timeZone,
      language,
      activityMap: true,
    });
    const fromGroups = (radar.groups ?? []).flatMap((group) => group.pages ?? []);
    const pages = [...fromGroups, ...officialPages(radar.message)].flatMap((page) => {
      const url = absoluteHttpsUrl(page);
      return url ? [url] : [];
    });
    const unique = [...new Set(pages)];
    if (unique.length === 0) {
      console.info({ reason: 'no_pages' }, 'intake: links asked, official pages not read');
    }
    return unique;
  } catch (err) {
    console.error(
      { reason: 'map_reread', err: err instanceof Error ? err.name : 'unknown' },
      'intake: links asked, official pages not read',
    );
    return [];
  }
}

async function sendAskedLinks(
  database: Database,
  ctx: SendContext,
  deps: IntakeDeps,
  transcript: TranscriptEntry[],
  spoken: FriendVoiceResult,
  findBody: string,
  language: ReplyLanguage | null,
): Promise<string[]> {
  if (spoken.wantsLinks !== true || spoken.step === 'find_show') return [];
  const carried = spoken.bubbles.flatMap((bubble) => {
    const url = absoluteHttpsUrl(bubble);
    return url && url === bubble.trim() ? [url] : [];
  });
  const pages =
    carried.length > 0 ? carried : await pagesForLinkAsk(deps, ctx.session, findBody, language);
  for (const page of pages) {
    await sendAndRecord(database, ctx, page, deps, transcript);
  }
  return pages;
}

async function sendAndRecord(
  database: Database,
  ctx: SendContext,
  body: string,
  deps: IntakeDeps,
  transcript: TranscriptEntry[],
  /** Stamped on the ledger row when this message is a QUESTION something later has to
   * recognise the answer to. Intake's messages are otherwise anonymous — the transcript
   * is the record — but a capture handler cannot read a transcript, so the one turn that
   * asks for the parent's name carries a key the name capture can query for. */
  templateKey?: string,
  splitUrls = true,
): Promise<{ transcript: TranscriptEntry[]; channelMessageId: string | null }> {
  if (!currentParentTextTurn()) {
    ctx.parentTextTurn.familyId = ctx.session.familyId;
    return withParentTextTurn(ctx.parentTextTurn, async () => {
      await ensureParentTextTurnState(database);
      return sendAndRecord(database, ctx, body, deps, transcript, templateKey, splitUrls);
    });
  }
  const opened = dropUnresolvedLinkMarkers(openEscapedNewlines(body), 'intake');
  if (opened.trim().length === 0) {
    console.error({ reason: 'empty_outbound' }, 'intake: outbound not sent');
    return { transcript, channelMessageId: null };
  }
  await quietStopTyping(deps);
  // VIL-573 · on iMessage a link goes once, after the text, as its own bubble.
  const lifted =
    ctx.session.familyId && ctx.session.userId && ctx.pipe.channel === 'imessage' && ctx.pipe.chatId
      ? liftPreviewLink(opened)
      : null;
  // Lit, a URL liftPreviewLink left in the text (SMS, two links, a policy page) still
  // goes out as its own bubble. The preview lift above stays the iMessage path.
  if (splitUrls && !lifted && urlOwnBubbleEnabled()) {
    const pieces = urlOwnBubbles(opened);
    if (pieces.length > 1) {
      let held = transcript;
      let channelMessageId: string | null = null;
      for (const [pieceIndex, piece] of pieces.entries()) {
        const sent = await sendAndRecord(
          database,
          ctx,
          piece,
          deps,
          held,
          pieceIndex === 0 ? templateKey : undefined,
          false,
        );
        held = sent.transcript;
        if (pieceIndex === 0) channelMessageId = sent.channelMessageId;
      }
      return { transcript: held, channelMessageId };
    }
    if (pieces.length === 1 && pieces[0] !== undefined && pieces[0] !== opened) {
      return sendAndRecord(database, ctx, pieces[0], deps, transcript, templateKey, false);
    }
  }
  const composed = lifted ? lifted.text : opened;
  const index = ctx.bubble;
  ctx.bubble += 1;
  const sendKey = intakeBubbleSendKey(ctx.providerId, index);
  const remembered = storedOutbound(transcript, ctx.providerId, index);
  const text = remembered ?? composed;
  const preFamily = !(ctx.session.familyId && ctx.session.userId);
  const pending: TranscriptEntry[] =
    preFamily && remembered === null
      ? [
          ...transcript,
          {
            direction: 'out',
            body: text,
            providerId: null,
            at: ctx.now.toISOString(),
            channel: ctx.pipe.channel,
            chatId: ctx.pipe.chatId,
          },
        ]
      : transcript;
  if (preFamily && remembered === null) {
    ctx.session.transcript = pending;
    await saveSession(database, ctx.session, { transcript: pending }, ctx.now);
  }
  let sent: Awaited<ReturnType<typeof sendResolvingNewChat>>;
  try {
    sent = await sendResolvingNewChat(deps.transport, {
      to: ctx.dial,
      body: text,
      sendKey,
      keyAlways: true,
      keyMayBeTaken: true,
    });
  } catch (err) {
    if (isParentTextUnsent(err)) {
      console.warn({ reason: 'signup_claim_unsent' }, 'intake: later false signup claim not sent');
      return { transcript, channelMessageId: null };
    }
    if (isGarbledRefusal(err) && ctx.session.familyId) {
      await recordGarbledRefusal(database, { familyId: ctx.session.familyId, surface: 'intake' });
    }
    throw err;
  }
  const wireBody = sent.linkOmitted ? plainTextWithoutLinks(text) : text;
  const channel = sent.transport === 'imessage' ? 'imessage' : ctx.pipe.channel;
  const chatId = sent.transport === 'imessage' ? (sent.chatId ?? ctx.pipe.chatId) : ctx.pipe.chatId;
  await finishCardWithinReplyBudget(
    shareLinqCardAfterFirstOutbound(database, ctx, { channel, chatId }),
  );
  const entry: TranscriptEntry = {
    direction: 'out',
    body: wireBody,
    providerId: sent.providerMessageId,
    at: ctx.now.toISOString(),
    channel,
    chatId,
  };
  if (ctx.session.familyId && ctx.session.userId) {
    const id = await writeChannelMessage(
      database,
      { familyId: ctx.session.familyId, parentUserId: ctx.session.userId },
      entry,
      ctx.now,
      templateKey,
      sendKey,
    );
    let threaded = wireBody;
    if (lifted) {
      const link = await sendLinkOnce({
        transport: deps.transport,
        to: ctx.dial,
        channel,
        chatId,
        url: lifted.url,
        database,
        familyId: ctx.session.familyId,
        parentUserId: ctx.session.userId,
        now: ctx.now,
        ...(oneLinqKeyPerMessage() ? { sendKey: `${id}:link` } : {}),
      });
      if (link.status !== 'not_sent') threaded = `${wireBody}\n${lifted.url}`;
      else if (link.unconfirmed) {
        await endUnconfirmedParentSend(database, {
          familyId: ctx.session.familyId,
          parentUserId: ctx.session.userId,
          category: 'intake',
          templateKey: 'linq:link_text',
          logicalKey: null,
          providerChatId: chatId,
          surface: ctx.pipe.isGroup ? 'group_line' : 'one_to_one',
          code: link.code,
          pager: failurePageOpsPager(() => database),
        });
      }
    }
    // What the parent reads back, and what the coach re-reads next turn. The body as
    // SENT: intake appends no CASL footer, so the wire and the thread are one string.
    noteIntakeReplySent(ctx, threaded);
    await deps.threadMessage(database, {
      familyId: ctx.session.familyId,
      parentUserId: ctx.session.userId,
      body: threaded,
    });
    return { transcript: pending, channelMessageId: id };
  }
  if (remembered !== null) {
    noteIntakeReplySent(ctx, wireBody);
    return { transcript: pending, channelMessageId: null };
  }
  const next = [...pending];
  next[next.length - 1] = entry;
  ctx.session.transcript = next;
  noteIntakeReplySent(ctx, entry.body);
  return { transcript: next, channelMessageId: null };
}

/**
 * Lit walk. A blank line is its own iMessage. Flag off, the body stays one send.
 * The name-ask key rides the last bubble, which is the question.
 */
async function sendSpokenBubbles(
  database: Database,
  ctx: SendContext,
  body: string,
  deps: IntakeDeps,
  transcript: TranscriptEntry[],
  templateKey?: string,
): Promise<{ transcript: TranscriptEntry[]; channelMessageId: string | null }> {
  const parts = threadOnboardingV2Enabled() ? splitBlankLineBubbles(body) : [body];
  const bubbles = parts.length > 0 ? parts : [body];
  let last = { transcript, channelMessageId: null as string | null };
  for (let index = 0; index < bubbles.length; index += 1) {
    const piece = bubbles[index] ?? body;
    last = await sendAndRecord(
      database,
      ctx,
      piece,
      deps,
      index === 0 ? transcript : last.transcript,
      index === bubbles.length - 1 ? templateKey : undefined,
    );
  }
  return last;
}

/**
 * VIL-943. The live opening when this text asks for the city's registration date.
 * Null when it does not, or the page was not read. A composer without the read
 * names that absence instead of pretending the date is unposted.
 */
/** The opening, for the friend turn: the sentence, and whether it states a date. */
function registrationVoice(hand: RegistrationHand | null | undefined): {
  registrationOpening?: string;
  openingStatesDate?: boolean;
} {
  if (!hand) return {};
  return { registrationOpening: hand.body, openingStatesDate: hand.openingStatesDate };
}

async function intakeRegistrationOpening(
  deps: IntakeDeps,
  input: IntakeRegistrationAsk,
): Promise<RegistrationHand | null> {
  const postal = input.postalCode?.trim() || null;
  const read = deps.answerComposer.registrationAnswer;
  if (!read) {
    const city = input.city?.trim() ?? '';
    if (
      (postal && intakeAsksLiveOpening(input.parentWords, postal)) ||
      (city && intakeAsksLiveOpeningFor(input.parentWords, city))
    ) {
      console.info({ skipped: 'not_configured' }, 'intake registration: live read not configured');
    }
    return null;
  }
  return read({ ...input, postalCode: postal });
}

/** Registration openings already in this chat. The hello is not one of them. */
function registrationAlreadySent(transcript: readonly TranscriptEntry[]): string | undefined {
  return registrationLinesAlreadySent(transcript);
}

/** The bubbles just sent are the registration opening, including when a family
 * already exists and the send itself does not append them to the session. */
function markRegistrationSend(
  transcript: TranscriptEntry[],
  before: number,
  body: string,
  ctx: SendContext,
): TranscriptEntry[] {
  if (transcript.length > before) {
    return transcript.map((entry, index) =>
      index >= before && entry.direction === 'out' ? { ...entry, registration: true } : entry,
    );
  }
  const trimmed = body.trim();
  if (!trimmed) return transcript;
  return [
    ...transcript,
    {
      direction: 'out',
      body: trimmed,
      providerId: null,
      at: ctx.now.toISOString(),
      channel: ctx.pipe.channel === 'imessage' ? 'imessage' : 'sms',
      chatId: ctx.pipe.chatId,
      registration: true,
    },
  ];
}

/** The opening, then the page on its own. iMessage lifts the one link into a preview
 * bubble; every other channel sends the page as its own message. */
async function sendIntakeRegistration(
  database: Database,
  ctx: SendContext,
  body: string,
  deps: IntakeDeps,
  transcript: TranscriptEntry[],
): Promise<{ transcript: TranscriptEntry[]; channelMessageId: string | null }> {
  const parts =
    ctx.pipe.channel === 'imessage'
      ? [body]
      : body
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
  let current = transcript;
  let channelMessageId: string | null = null;
  for (const part of parts) {
    const before = current.length;
    const sent = await sendAndRecord(database, ctx, part, deps, current);
    current = markRegistrationSend(sent.transcript, before, part, ctx);
    channelMessageId = sent.channelMessageId;
  }
  ctx.session.transcript = current;
  return { transcript: current, channelMessageId };
}

/** Record an inbound. Same pre/post-provisioning split as {@link sendAndRecord};
 * returns the channel_messages id when there was one to write (the consent evidence
 * points at it). */
async function recordInbound(
  database: Database,
  ctx: SendContext,
  inbound: Inbound,
  transcript: TranscriptEntry[],
): Promise<{ transcript: TranscriptEntry[]; channelMessageId: string | null }> {
  const entry: TranscriptEntry = {
    direction: 'in',
    body: inbound.body,
    providerId: inbound.providerId,
    at: inbound.receivedAt.toISOString(),
    channel: ctx.pipe.channel,
    chatId: ctx.pipe.chatId,
    ...(inbound.isGroup === undefined ? {} : { inGroup: inbound.isGroup }),
  };
  if (ctx.session.familyId && ctx.session.userId) {
    const id = await writeChannelMessage(
      database,
      { familyId: ctx.session.familyId, parentUserId: ctx.session.userId },
      entry,
      ctx.now,
    );
    return { transcript, channelMessageId: id };
  }
  if (
    transcript.some((item) => item.direction === 'in' && item.providerId === inbound.providerId)
  ) {
    return { transcript, channelMessageId: null };
  }
  const next = [...transcript, entry];
  ctx.session.transcript = next;
  await saveSession(database, ctx.session, { transcript: next }, ctx.now);
  return { transcript: next, channelMessageId: null };
}

/** One channel_messages row + its audit row (rule #6: no message without a trail).
 * Keyed on the OWNER rather than the session: the keyword acks (STOP/START/HELP)
 * can know who a number belongs to without holding an open session. */
export async function writeChannelMessage(
  database: Database,
  owner: { familyId: string; parentUserId: string },
  entry: TranscriptEntry,
  now: Date,
  templateKey?: string,
  dedupeKey?: string,
): Promise<string> {
  const { familyId, parentUserId } = owner;
  const channel = entry.channel === 'imessage' ? 'imessage' : 'sms';
  const [row] = await database
    .insert(schema.channelMessages)
    .values({
      familyId,
      parentUserId,
      channel,
      direction: entry.direction,
      category: 'intake',
      templateKey: templateKey ?? null,
      providerMessageId: entry.providerId,
      providerChatId: channel === 'imessage' ? (entry.chatId ?? null) : null,
      inGroup: entry.direction === 'in' ? (entry.inGroup ?? null) : null,
      status: entry.direction === 'in' ? 'delivered' : acceptedStatus(channel),
      // Verbatim bodies for INBOUND only — an outbound is reconstructable from the
      // copy module, and storing rendered child data is a liability (rule #1).
      body: entry.direction === 'in' ? entry.body : null,
      ...(dedupeKey ? { dedupeKey } : {}),
      sentAt: now,
      // Born marked: the machine consumed this text in this very request. The
      // reconciler re-drives any unmarked inbound row to C1, and an intake turn
      // re-driven is a parent answered twice — minutes later, out of context.
      handedOffAt: entry.direction === 'in' ? now : null,
    })
    .onConflictDoNothing(
      dedupeKey
        ? {
            target: schema.channelMessages.dedupeKey,
            where: sql`${schema.channelMessages.dedupeKey} IS NOT NULL`,
          }
        : {
            target: schema.channelMessages.providerMessageId,
            where: sql`${schema.channelMessages.direction} = 'in' AND ${schema.channelMessages.providerMessageId} IS NOT NULL`,
          },
    )
    .returning({ id: schema.channelMessages.id });
  // A retry of a turn that recorded the inbound and then sent nothing hits the
  // provider-id unique index. The row already exists; the retry owes the reply,
  // not a second ledger line.
  const id =
    row?.id ??
    (dedupeKey
      ? (
          await database
            .select({ id: schema.channelMessages.id })
            .from(schema.channelMessages)
            .where(eq(schema.channelMessages.dedupeKey, dedupeKey))
            .limit(1)
        )[0]?.id
      : entry.direction === 'in' && entry.providerId
        ? (
            await database
              .select({ id: schema.channelMessages.id })
              .from(schema.channelMessages)
              .where(
                and(
                  eq(schema.channelMessages.providerMessageId, entry.providerId),
                  eq(schema.channelMessages.direction, 'in'),
                ),
              )
              .limit(1)
          )[0]?.id
        : undefined);
  if (!id) {
    throw new Error('writeChannelMessage: channel_messages insert returned no row');
  }
  if (!row?.id) return id;
  await database.insert(schema.auditLog).values({
    familyId,
    actor: parentUserId,
    actionTaken: entry.direction === 'in' ? 'sms_intake_inbound' : 'sms_intake_outbound',
    targetTable: 'channel_messages',
    targetId: id,
  });
  noteMessage({
    direction: entry.direction,
    familyId,
    channel,
    isGroup: entry.inGroup,
    chatId: entry.chatId,
    database,
  });
  return id;
}

/**
 * THE ESCAPE FROM THE SCRIPT — the one shape both wobble seams share.
 *
 * Intake asks a question and then reads the next inbound as an answer to it. Every text
 * that is not one used to become a RE-ASK: a question mid-consent came back `ambiguous`
 * and Hale replied with its own question again (live, 2026-08-12, "Does Sebastian needs
 * eye exam?"). The parent was never answered.
 *
 * So before either seam sends its script reply, the parent's words get one chance to be
 * a question. When they are, the message that goes out is the ANSWER plus Hale's own
 * question again in different words — one text, the thread intact.
 *
 * Null is "there was nothing to answer" — a hedge, a pleasantry, more signup
 * detail — and the caller sends what it always sent. A real rec/camp question
 * that the composer declined or could not use is not null (VIL-326): that empty
 * fallback was the leak. Safety is the reviewed line alone.
 */
/** A turn that is answered by silence: the seam ends the turn and sends nothing. */
const HELD_SILENT = { body: '', source: 'safety' as const };

/** Why a health reply that was owed went unsent (rule #11). */
type HealthHeld = 'write_failed' | 'writer_absent';

/** The first token that is a Canadian or US code, with what it says. */
function firstIntakePostal(
  tokens: readonly (string | null | undefined)[],
): { token: string; parsed: PostalContext } | null {
  for (const token of tokens) {
    if (typeof token !== 'string') continue;
    const parsed = parseIntakePostal(token);
    if (parsed) return { token, parsed };
  }
  return null;
}

/** The health line's place, from the same token that gave the region. */
async function healthPlaceOf(
  hit: { token: string; parsed: PostalContext } | null,
): Promise<HealthPlace | null> {
  if (!hit) return null;
  if (hit.parsed.countryCode === 'US') return { country: 'US', provinceOrState: null };
  return { country: 'CA', provinceOrState: await provinceOfPostal(hit.token) };
}

async function offScriptReply(
  args: {
    parentWords: string;
    pendingAsk: string;
    children: readonly ExtractedChild[];
    postalCode?: string | null;
    city?: string | null;
    /** Every place the session holds, in order. The first Canadian or US code gives
     * the crisis region, the health line's province, and the country and province or
     * state the intake searches look in. Never guessed. */
    placeTokens: readonly (string | null | undefined)[];
    /** How Hale has this number: an intake session exists because they texted first. */
    numberOrigin?: NumberOrigin | null;
    language?: ReplyLanguage | null;
    /** Registration lines already in this chat. The live read must not restate them. */
    alreadySent?: string;
  },
  deps: IntakeDeps,
  turn: Inbound,
  page: { database: Database; familyId: string | null; parentUserId: string | null },
): Promise<{
  body: string;
  source: 'composed' | 'safety' | 'identity';
  /** The city's live opening: send the page as its own message. */
  registration?: true;
  held?: HealthHeld;
  /** A crisis reply: its send takes the reply mark, so a held copy is not answered again. */
  crisis?: true;
} | null> {
  // A crisis was already routed by the turn's reader before this seam (#868). The
  // identity disclosure is the whole turn, written by the model from the facts.
  const identity = await identityChallengeReply(
    args.parentWords,
    deps.saidLine,
    await readIntentOnce(deps.optOutReader, {
      text: args.parentWords,
      language: null,
    }),
    async () => args.numberOrigin ?? null,
  );
  if (identity.challenge) {
    return identity.body ? { body: identity.body, source: 'identity' } : HELD_SILENT;
  }
  const {
    numberOrigin: _origin,
    placeTokens: _placeTokens,
    city: _city,
    alreadySent,
    ...composeArgs
  } = args;
  const placed = firstIntakePostal(args.placeTokens);
  const outcome = await deps.answerComposer.compose({
    ...composeArgs,
    regionToken: placed?.token ?? null,
    city: args.city ?? null,
    familyId: page.familyId,
    parentUserId: page.parentUserId,
    ...(alreadySent ? { alreadySent } : {}),
  });
  if (outcome.status === 'mental_crisis') {
    // The answer model saw a crisis the reader did not. The same facts-only writer and
    // check as every crisis reply; a miss has already paged #ops. The turn's one read
    // still named the text's language.
    const language = args.language ?? null;
    const region = placed?.parsed.countryCode ?? null;
    const reading = await readTurnOnce(deps.optOutReader, turn, {
      text: args.parentWords,
      language,
      region,
    });
    const crisis = await deliverCrisisReply({
      kind: 'mental',
      language: crisisReplyLanguage(language, reading),
      region,
      // The answer model flagged this, not the reader: no situation or who was read.
      situation: null,
      who: null,
      where: 'intake answer crisis',
      ...crisisPage(page.database, deps, turn, page.familyId, page.parentUserId),
      writer: deps.saidLine,
    });
    return crisis.status === 'sent'
      ? { body: crisis.body, source: 'safety', crisis: true }
      : HELD_SILENT;
  }
  if (outcome.status === 'safety') {
    // #868, VIL-589: the model words the line for where this family is; the code checks
    // every number the facts require is in it. 811 is a dig line in the US.
    const health = healthLineFacts(await healthPlaceOf(placed));
    const written = deps.saidLine
      ? await deps.saidLine.write({
          purpose: 'health',
          language: null,
          parentWords: args.parentWords,
          facts: health.facts,
          mustInclude: health.mustInclude,
        })
      : null;
    if (!written) {
      const held: HealthHeld = deps.saidLine ? 'write_failed' : 'writer_absent';
      await pageOps(page.database, {
        site: 'intake_health_unwritten',
        facts: { basis: health.basis, reason: held },
      });
      return { body: '', source: 'safety', held };
    }
    return { body: written, source: 'safety' };
  }
  if (outcome.status === 'answered') {
    return {
      body: outcome.body,
      source: 'composed',
      ...(outcome.registration ? { registration: true as const } : {}),
    };
  }
  // VIL-326 / VIL-327: unavailable / empty must not fall back to the greet or
  // the pending ask alone when they asked a real question. Safety stays above.
  // #868: the not-posted / no-source / cheer-up lines are the model's words now, and
  // VIL-555: which one is owed is the composer's read of the ask, never the words.
  // Nothing written means nothing sent.
  if (outcome.status !== 'unavailable') return null;
  const purpose = OWED_LINES.find((line) => line === outcome.reason);
  if (purpose === undefined) return null;
  const written = await deps.saidLine?.write({
    purpose,
    language: null,
    parentWords: args.parentWords,
    facts: {},
  });
  if (!written) {
    console.error({ purpose }, 'intake answer fallback: no line written - nothing sent');
    return HELD_SILENT;
  }
  return { body: written, source: 'composed' };
}

/**
 * The opening turn of a number Hale has never heard from: `intake_started` plus
 * `first_text_received`, the SMS funnel's first step. Keyed on the intake session id,
 * like the rest of intake (no phone, no hash of one). `source_code` is the poster/site
 * code the first text carried (session.sourceCode, read by sourceCodeFromBody), and it
 * is ALSO set once on the person, so retention can break down by poster.
 */
async function reportOpening(
  deps: IntakeDeps,
  session: IntakeSession,
  inbound: Inbound,
  language: ReplyLanguage | null,
): Promise<void> {
  await reportIntakeStep(deps, 'intake_started', session.id, {
    source_code: session.sourceCode,
  });
  const channel = inbound.transport === 'imessage' ? 'imessage' : 'sms';
  try {
    await (deps.capture ?? captureServerEvent)(
      'first_text_received',
      session.id,
      {
        source_code: session.sourceCode,
        door: channel,
        channel,
        locale: language,
      },
      session.sourceCode ? { setOnce: { first_source_code: session.sourceCode } } : {},
    );
  } catch (err) {
    console.warn('intake analytics: first text not recorded', {
      err: err instanceof Error ? err.name : 'unknown',
    });
  }
}

/** Counts and elapsed time only — never a word of the transcript. Exported for tests. */
export function intakeShape(
  transcript: readonly TranscriptEntry[],
  now: Date,
): { step_count: number; duration_s?: number } {
  const inbound = transcript.filter((e) => e.direction === 'in');
  const first = inbound[0] ? Date.parse(inbound[0].at) : Number.NaN;
  return {
    step_count: inbound.length,
    ...(Number.isFinite(first)
      ? { duration_s: Math.max(0, Math.round((now.getTime() - first) / 1000)) }
      : {}),
  };
}

/**
 * One end of the F14 funnel, recorded.
 *
 * DISTINCT ID IS THE INTAKE SESSION'S OWN ROW ID — a random uuid minted before this
 * conversation has an account — so `intake_started` and `intake_completed` join into a
 * funnel without a phone number, a name, or a hash of either ever reaching PostHog
 * (hard rule #1). The session is also exactly the right grain: one row per attempt to
 * get in, which is the thing being counted.
 *
 * Never in front of a parent's reply, and never able to break one: it runs after the
 * message has gone out and the state has been saved, and a provider failure is logged
 * rather than thrown into the turn (rule #11 — the absence is named, not silent).
 */
async function reportIntakeStep(
  deps: IntakeDeps,
  event: Extract<AnalyticsEvent, 'intake_started' | 'intake_completed'>,
  sessionId: string,
  properties: Record<string, unknown> = {},
): Promise<void> {
  try {
    await (deps.capture ?? captureServerEvent)(event, sessionId, properties);
  } catch (err) {
    console.warn('intake analytics: milestone not recorded', {
      event,
      err: err instanceof Error ? err.name : 'unknown',
    });
  }
}

// ── branches ─────────────────────────────────────────────────────────────────

/**
 * A first-ever text, and the start of a new household.
 *
 * A DEAD JOIN TOKEN LANDS HERE, with the tag dropped. Spent, lapsed and forged all fall
 * through to this branch, and none of them is a fault of the person holding the link:
 * they are met like any other stranger rather than told they are too late by a product
 * they have never used.
 *
 * A LIVE one never reaches it — `handleInboundSms` diverts before `createSession`, and
 * that ordering is the whole of it. A session is the record of a household being
 * ASSEMBLED: it collects ages and a postal code, seeds a radar, feeds the founder ping
 * and the comp-poster promo, and ends by inserting a `families` row. None of that is
 * anything a partner joining an existing family should be put through, and every one of
 * those readers takes `session.sourceCode` — so diverting a step later would mean
 * unpicking each of them instead of never entering the flow.
 */
async function greet(
  database: Database,
  args: { phoneE164: string; inbound: Inbound; now: Date; joinTag: string | null },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  // Whatever the join tag was worth was decided before this branch was reached, so all
  // that is left of it here is a DROP: it is not carried onto the session, because a
  // source code rides on into the consent evidence and the provisioning audit row, and
  // a live-looking capability string has no business in either (rule #1).
  const tag = args.joinTag === null ? sourceCodeFromBody(args.inbound.body) : null;
  return greetNewFamily(database, args, deps, tag);
}

async function greetNewFamily(
  database: Database,
  args: { phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
  sourceCode: string | null,
): Promise<IntakeOutcome> {
  const session = await createSession(database, {
    phoneE164: args.phoneE164,
    state: 'awaiting_details',
    sourceCode,
  });
  // Voice already releases a claim when the opener cannot be sent. Intake did
  // not: createSession committed, send/model threw, and the open row swallowed
  // every Linq retry as details (VIL-332). Close the unfinished claim so the
  // retry can greet on a new session.
  try {
    return await deliverFirstHelloReporting(
      database,
      { session, phoneE164: args.phoneE164, inbound: args.inbound, now: args.now },
      deps,
      sourceCode,
    );
  } catch (err) {
    await saveSession(database, session, { closedAt: args.now }, args.now);
    throw err;
  }
}

/**
 * The first hello, and a page when it throws. Reporting happens before the
 * caller closes the session, and it never replaces the error the caller is
 * about to surface — a parent who got no hello is still a failed turn.
 */
async function deliverFirstHelloReporting(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
  sourceCode: string | null,
): Promise<IntakeOutcome> {
  const heard = bodyWithoutTextStartToken(args.inbound.body);
  const inbound = heard === args.inbound.body ? args.inbound : { ...args.inbound, body: heard };
  try {
    const outcome = await deliverFirstHello(database, { ...args, inbound }, deps, sourceCode);
    if (outcome.status === 'first_touch' || outcome.status === 'provisioned') {
      await rememberTextStart(database, {
        body: args.inbound.body,
        sessionId: args.session.id,
        phoneE164: args.phoneE164,
        now: args.now,
        join: deps.textStartJoin,
      });
    }
    return outcome;
  } catch (err) {
    await reportFirstHelloFailure(database, {
      sessionId: args.session.id,
      familyId: args.session.familyId,
      err,
    });
    throw err;
  }
}

async function deliverFirstHello(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
  _sourceCode: string | null,
): Promise<IntakeOutcome> {
  return friendOnboardingTurn(database, args, deps, true);
}

/**
 * VIL-385. New parent, flag on. Place first unless the message already has one,
 * then a live week find, then ages. One place ask. No area-code guess.
 */
const REASK_CAP = 2;

function pageTraceFrom(
  ctx: Pick<SendContext, 'session' | 'phoneE164'>,
  inbound?: { providerId?: string | null },
): UnsentPageTrace {
  return {
    sessionId: ctx.session.id,
    familyId: ctx.session.familyId,
    phoneE164: ctx.phoneE164,
    providerMessageId: inbound?.providerId ?? null,
  };
}

async function friendSpeak(
  deps: IntakeDeps,
  heard: {
    transcript: readonly Pick<
      TranscriptEntry,
      'direction' | 'body' | 'inGroup' | 'chatId' | 'asked' | 'asksActivities' | 'asksKidsName'
    >[];
    door: TurnDoor;
    session?: IntakeSession | null;
    database?: Database;
  },
  input: Omit<FriendVoiceInput, 'recentTurns'>,
  options?: Omit<SpeakOptions, 'page'> & {
    /** The family or session a miss is paged for: #ops hears once per kind per day. */
    pageScope?: string | null;
  },
) {
  deps.keepTyping?.();
  const { pageScope, pageTrace, ...speak } = options ?? {};
  // #868: whether they asked who Hale is comes from the turn's model read, not a regex.
  const identityAsked =
    input.identityAsked ??
    isIdentityReading(
      await readIntentOnce(deps.optOutReader, {
        text: input.parentWords,
        language: input.language,
      }),
    );
  const healthFacts = await intakeHealthFacts(deps, heard);
  const spoken = await speakFriend(
    deps.friendVoice,
    {
      ...input,
      identityAsked,
      recentTurns: turnsFromTranscript(sayableHere(heard)),
      ...(healthFacts.length > 0 ? { healthFacts } : {}),
      ...priorForIntakeAppend(heard.session?.intakeAppendPrompt),
    },
    {
      ...speak,
      ...(pageScope ? { page: pageOncePerDay(deps.limiter, pageScope) } : {}),
      ...(pageTrace ? { pageTrace } : {}),
    },
  );
  await rememberIntakeAppend(deps.friendVoice, heard, spoken);
  return spoken;
}

function healthFactSummary(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'summary' in value) {
    const summary = (value as { summary?: unknown }).summary;
    if (typeof summary === 'string') return summary;
  }
  if (value && typeof value === 'object' && 'activity' in value) {
    const activity = (value as { activity?: unknown }).activity;
    if (typeof activity === 'string') return activity;
  }
  return JSON.stringify(value) ?? '';
}

/**
 * Later intake turns only see the last eight transcript lines, so a stored
 * allergy has to ride on the writer facts. Group turns stay without health.
 * A failed read is logged and the turn still speaks.
 */
async function intakeHealthFacts(
  deps: IntakeDeps,
  heard: {
    door: TurnDoor;
    session?: IntakeSession | null;
    database?: Database;
  },
): Promise<{ factKey: string; summary: string }[]> {
  if (heard.door.isGroup) return [];
  const familyId = heard.session?.familyId;
  const parentUserId = heard.session?.userId;
  if (!heard.database || !familyId || !parentUserId) return [];
  try {
    const rows = await factsForContext(heard.database, familyId, {
      now: deps.now ?? new Date(),
      reader: { adult: parentUserId },
      factTypes: ['medical'],
      limit: 40,
    });
    return rows.flatMap((row) => {
      const summary = healthFactSummary(row.factValue).trim();
      return summary.length > 0 ? [{ factKey: row.factKey, summary }] : [];
    });
  } catch (err) {
    console.error(
      { fault: err instanceof Error ? err.name : typeof err },
      'intake: health facts unread',
    );
    return [];
  }
}

/** Where a turn arrived: whether it is a group, and which chat. */
type TurnDoor = Pick<SendContext['pipe'], 'isGroup' | 'chatId'>;

/**
 * VIL-721. A group turn is handed only what was said in that same group chat: a parent in
 * two groups never has one group's words reach the other. An entry with no bit or no chat
 * id predates this and is not assumed to be. Dark, the transcript goes through untouched.
 */
function sayableHere<T extends Pick<TranscriptEntry, 'inGroup' | 'chatId'>>(heard: {
  transcript: readonly T[];
  door: TurnDoor;
}): readonly T[] {
  const { door } = heard;
  if (!door.isGroup || !threadOnboardingV2Enabled()) return heard.transcript;
  if (!door.chatId) return [];
  return heard.transcript.filter((entry) => entry.inGroup === true && entry.chatId === door.chatId);
}

/** A judged model reply. Empty means the retries already paged #ops. */
function friendOutbound(spoken: FriendVoiceResult): string | null {
  if (spoken.source === 'unsent' || spoken.body.trim().length === 0) return null;
  return spoken.body;
}

/** The linked activity replaces the walk draft. A denial of a real feature does not go out. */
async function withLinkedActivity(
  database: Database,
  spoken: FriendVoiceResult,
  input: {
    parentWords: string;
    /** The same burst, not older turns. The folded burst is already in parentWords. */
    earlier: readonly string[];
    offeredPages?: readonly string[];
    familyId: string | null;
    parentUserId: string | null;
    language: string | null;
    now: Date;
    timeZone: string | null;
    childName: string | null;
  },
): Promise<FriendVoiceResult> {
  const offer = await intakeActivityReply(
    {
      parentWords: input.parentWords,
      earlier: input.earlier,
      signupAsk: spoken.signupAsk === true,
      signupPage: spoken.signupPage ?? null,
      offeredPages: input.offeredPages,
      childName: input.childName,
      language: input.language,
      now: input.now,
      timeZone: input.timeZone,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      database,
    },
    {},
  );
  if (!offer) return spoken;
  if ('unsent' in offer) {
    // A failed read must not replace a reply they would have gotten with silence.
    if (friendOutbound(spoken)) return spoken;
    return {
      ...spoken,
      source: 'unsent',
      body: '',
      prose: '',
      bubbles: [],
      fallback: spoken.fallback ?? 'unusable',
    };
  }
  return offerAsReply(spoken, offer);
}

function offerAsReply(spoken: FriendVoiceResult, offer: IntakeActivityOffer): FriendVoiceResult {
  return {
    ...spoken,
    body: offer.body,
    prose: offer.prose,
    bubbles: offer.bubbles,
    source: spoken.source === 'unsent' ? 'composed' : spoken.source,
    fallback: null,
    activityOffer: true,
    offerId: offer.offerId ?? null,
  };
}

/** Why a reply {@link friendOutbound} refused did not go out. A judged draft with no
 * words left carries no fallback of its own, and is the unusable case. */
function unsentReason(spoken: FriendVoiceResult): FriendFallback {
  return spoken.fallback ?? 'unusable';
}

function touchWithClarify(touch: FirstTouchPersisted, key: 'place' | 'ages'): FirstTouchPersisted {
  const prior = touch.clarify ?? { place: 0, ages: 0 };
  return {
    ...touch,
    clarify: { place: prior.place, ages: prior.ages, [key]: prior[key] + 1 },
  };
}

function linesOfFind(message: string): string[] {
  const rows = message
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const numbered = rows
    .filter((line) => /^\d+\.\s+/.test(line))
    .map((line) => line.replace(/^\d+\.\s+/, ''));
  if (numbered.length > 0) return numbered;
  // Named-find lines are JSON fields, one class per line, with no leading number.
  return rows.filter((line) => line.startsWith('{'));
}

function friendAddress(ctx: SendContext): 'tu' | 'vous' {
  return ctx.pipe.isGroup ? 'vous' : 'tu';
}

async function intakePhotoExtra(
  deps: IntakeDeps,
  inbound: Inbound,
  timeZone: string | null,
): Promise<{ photo: NonNullable<FriendVoiceInput['photo']> } | Record<string, never>> {
  if (!intakePhotoReadEnabled() || inbound.isGroup) return {};
  if (!inbound.media?.some((part) => part.kind === 'image')) return {};
  if (!deps.readIntakePhoto) {
    console.info({ skipped: 'not_configured' }, 'intake photo: reader absent');
    return { photo: { read: 'unread' } };
  }
  return {
    photo: await deps.readIntakePhoto({
      media: inbound.media,
      parentWords: inbound.body,
      now: inbound.receivedAt,
      timeZone,
    }),
  };
}

async function placeCurrency(
  place: Parameters<typeof currencyOfPlace>[0],
): Promise<{ currency: 'CAD' | 'USD' } | Record<string, never>> {
  const currency = currencyOfPlace(place, firstTextCityAgesForInbound());
  return currency ? { currency } : {};
}

function friendFields(
  step: FriendStep,
  language: ReplyLanguage | null,
  address: 'tu' | 'vous',
  extra: Partial<Omit<FriendVoiceInput, 'step' | 'language' | 'address' | 'recentTurns'>> = {},
): Omit<FriendVoiceInput, 'recentTurns'> {
  return {
    step,
    language,
    address,
    introduce: false,
    parentWords: '',
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    ...extra,
  };
}

/**
 * #868 · a crisis, routed by the model and answered by the model. The turn's one
 * reader call (opt-out-reader.ts, shared by {@link readTurnOnce}) decides an
 * emergency or a mental-health crisis in any wording; it only classifies.
 * {@link deliverCrisisReply} has the said-line writer answer from facts alone and
 * sends only a reply that passes the one crisis check. If none does, nothing is
 * sent and #ops is paged. There is no fixed line.
 * Null: not a crisis. `body` null: a crisis with nothing sendable — the turn
 * still ends there (no onboarding ask to a person in crisis).
 */
function crisisRegionForSession(session: IntakeSession | null): 'CA' | 'US' | null {
  return crisisRegionForPlace(sessionPlaceTokens(session));
}

function sessionPlaceTokens(session: IntakeSession | null): readonly (string | null | undefined)[] {
  if (!session) return [];
  return [
    session.collected.postalCode,
    session.firstTouch?.place?.postalCode,
    session.firstTouch?.place?.areaCoarse,
  ];
}

async function crisisReply(
  database: Database,
  session: IntakeSession | null,
  inbound: Inbound,
  language: ReplyLanguage | null,
  deps: IntakeDeps,
): Promise<{ body: string | null } | null> {
  const region = crisisRegionForSession(session);
  const reading = await readTurnOnce(deps.optOutReader, inbound, {
    text: inbound.body,
    language,
    region,
  });
  if (!isCrisisReading(reading)) return null;
  const kind = reading.intent === 'crisis_emergency' ? 'emergency' : 'mental';
  // Facts only: the parent's words and the reader's own text never reach the reply.
  const crisis = await deliverCrisisReply({
    kind,
    language: crisisReplyLanguage(language, reading),
    region,
    // Absent on a reading built without one (a test double): no situation was read.
    situation: reading.situation ?? null,
    who: reading.who ?? null,
    where: 'intake crisis',
    ...crisisPage(database, deps, inbound, session?.familyId ?? null, session?.userId ?? null),
    writer: deps.saidLine,
  });
  return { body: crisis.status === 'sent' ? crisis.body : null };
}

/**
 * Marks the pre-family inbound just recorded. `crisis`: it took the crisis path, and no
 * sweep follows it with an ask. `unsent`: its turn sent nothing, and only this marker
 * lets the first-reply sweep answer it.
 */
function markedLastInbound(
  transcript: TranscriptEntry[],
  mark: 'crisis' | 'unsent',
): TranscriptEntry[] {
  const last = transcript.at(-1);
  if (last?.direction !== 'in') return transcript;
  return [...transcript.slice(0, -1), { ...last, [mark]: true }];
}

/** Who hears about a crisis that got no reply, and which inbound, household and parent it was. */
function crisisPage(
  database: Database,
  deps: IntakeDeps,
  inbound: Inbound,
  familyId: string | null,
  parentUserId: string | null,
): { pager: CrisisPager; inboundId: string; familyId: string | null; parentUserId: string | null } {
  return {
    pager: deps.crisisPager ?? failurePageCrisisPager(database),
    inboundId: inbound.providerId,
    familyId,
    parentUserId,
  };
}

/** A crisis reply is owed until the transport accepts it. No body: the writer already
 * paged #ops. A send that throws releases the leaving mark so the retry still owes it. */
async function sendCrisisBody(
  database: Database,
  ctx: SendContext,
  deps: IntakeDeps,
  inbound: Inbound,
  transcript: TranscriptEntry[],
  body: string | null,
): Promise<TranscriptEntry[]> {
  if (!body) return transcript;
  await noteCrisisReplyLeaving(database, inbound.providerId, ctx.now);
  try {
    const parts = splitBlankLineBubbles(body);
    const bubbles = parts.length > 0 ? parts : [body];
    let sent = { transcript, channelMessageId: null as string | null };
    for (const piece of bubbles) {
      sent = await sendAndRecord(database, ctx, piece, deps, sent.transcript);
    }
    await noteCrisisReplySent(database, inbound.providerId, ctx.now);
    return sent.transcript;
  } catch (err) {
    await releaseCrisisReply(database, inbound.providerId).catch((releaseErr: unknown) => {
      console.error(
        { err: releaseErr instanceof Error ? releaseErr.name : 'unknown' },
        'intake: crisis reply mark not released',
      );
    });
    throw err;
  }
}

/** The kids as the model sees them: name and age only, so a line's age fit lands on the right kid. */
function friendChildren(
  children: readonly { name: string | null; ageMonths: number | null }[],
): FriendChild[] {
  return children.map((child) => ({ name: child.name, ageMonths: child.ageMonths }));
}

/** Post-family sends do not append to the session transcript. The next model turn reads it. */
function threadForNext(
  transcript: TranscriptEntry[],
  inboundBody: string,
  inboundAt: string,
  outboundBody: string | null,
  now: Date,
  asked = false,
  /** Lit only: where this turn was said. Undefined keeps a dark entry's bytes. */
  door?: TurnDoor,
  marks?: { asksActivities?: boolean; asksKidsName?: boolean },
): TranscriptEntry[] {
  const heard = door === undefined ? {} : { inGroup: door.isGroup, chatId: door.chatId };
  const last = transcript.at(-1);
  // A redelivery of this text already has the line, even when a later outbound
  // is now the last entry. Same words at a new time are a new text.
  const alreadyHeard = transcript.some(
    (entry) =>
      entry.direction === 'in' &&
      entry.body === inboundBody &&
      (entry.at === inboundAt || entry === last),
  );
  const base = alreadyHeard
    ? transcript
    : [
        ...transcript,
        {
          direction: 'in' as const,
          body: inboundBody,
          providerId: null,
          at: inboundAt,
          ...heard,
        },
      ];
  if (outboundBody === null) return base;
  return [
    ...base,
    {
      direction: 'out' as const,
      body: outboundBody,
      providerId: null,
      at: now.toISOString(),
      ...(asked ? { asked: true } : {}),
      ...(marks?.asksActivities ? { asksActivities: true } : {}),
      ...(marks?.asksKidsName ? { asksKidsName: true } : {}),
      ...heard,
    },
  ];
}

function friendStepForGap(gap: OnboardingItem | undefined, card: boolean): FriendStep {
  switch (gap) {
    case 'kids':
      return 'kids_names';
    case 'ages':
      return 'ages';
    case 'name':
      return 'names';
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
    case undefined:
      return 'ack';
    default:
      return card ? 'place_card' : 'place';
  }
}

/**
 * VIL-721. What the kids already do, as the model is handed it. Lit only, so a dark
 * turn's input (and its prompt bytes) is what it was.
 */
function kidActivitiesFor(
  given: FirstTouchGiven | null,
  inGroup: boolean,
): { kidActivities?: KidActivity[] } {
  if (!threadOnboardingV2Enabled()) return {};
  const activities = given?.activities ?? [];
  // Health stays in DMs: what a group turn is not handed, the model cannot say there.
  return { kidActivities: inGroup ? activities.filter((item) => !item.health) : activities };
}

/**
 * The model already captured that the baby has not arrived. Absent until that
 * capture is stored, so earlier turns keep their prompt bytes.
 */
function expectingFor(given: { expecting?: boolean } | null | undefined): { expecting?: true } {
  return given?.expecting === true ? { expecting: true } : {};
}

/**
 * VIL-721. The two lit checklist items from what the session holds. Dark adds nothing.
 * A group turn holds the Google item as settled so the walk moves past it: its link signs
 * the holder in, so the ask waits for this parent's own thread.
 */
function threadV2Known(
  given: FirstTouchGiven | null,
  inGroup: boolean,
): ReturnType<typeof threadV2Checklist> {
  return threadV2Checklist({
    activities: activitiesAnswered(given),
    google: inGroup || googleAnswered(given),
  });
}

/** Hale's iMessage line and the group phrase, when the chat is iMessage and the line is configured. */
function coparentJoinFor(ctx: SendContext, language: ReplyLanguage | null) {
  if (ctx.pipe.channel !== 'imessage') return null;
  const from = linqFromE164();
  if (!from) return null;
  const phrase =
    language === 'fr' || (language ?? '').startsWith('fr-')
      ? LINQ_GROUP_TRIGGER_PHRASE.fr
      : LINQ_GROUP_TRIGGER_PHRASE.en;
  return { line: formatLinqLineForParent(from), phrase };
}

/**
 * The real join data, appended under the model's prose like a URL. Never model-written.
 * Flag off is today's claim: the number and the phrase. Flag on appends the number
 * only after the model reads an existing iMessage group, and never a locked sentence
 * or a phrase to text.
 */
function coparentTrailer(
  join: { line: string; phrase: string } | null,
  mode: CoparentGroupMode | null,
): string | null {
  if (mode === 'link') return familyPageUrl();
  if (!join) return null;
  if (!linqGroupOnboardingV2Enabled()) return `${join.line}\n${join.phrase}`;
  return mode === 'existing' ? join.line : null;
}

/**
 * Flag on and the model chose a new group. Opens the household thread when a
 * co-parent phone is already confirmed, or starts the existing co-parent invite
 * when this message names a number that is not. Flag off returns before either.
 */
async function pursueNewHouseholdGroup(
  database: Database,
  args: {
    mode: CoparentGroupMode | null;
    familyId: string;
    parentUserId: string;
    parentPhoneE164: string;
    now: Date;
    inboundBody: string;
    ask?: import('~/lib/channel/consent-ask').ConsentAskWriter;
  },
  send: (body: string) => Promise<void>,
): Promise<void> {
  try {
    const outcome = await openChosenHouseholdGroup(database, {
      ...args,
      namedPhone: parseCoParentNumberReply(args.inboundBody),
      ask: args.ask,
    });
    if (outcome.status === 'invite_started') await send(outcome.reply);
  } catch (err) {
    console.warn(
      { familyId: args.familyId, code: err instanceof Error ? err.name : 'unknown' },
      'linq group: choosing a new group threw',
    );
  }
}

function scheduledForModel(given: FirstTouchGiven | null, language: ReplyLanguage | null) {
  return (given?.scheduled ?? []).map((row) => ({
    line: row.line,
    title: row.title,
    when: `${dayLabelFor(row.date, language)}${row.time ? ` ${row.time}` : ''}`,
    cadence: row.cadence,
  }));
}

function dayLabelFor(dayKey: string, language: ReplyLanguage | null): string {
  const [year, month, day] = dayKey.split('-').map((part) => Number(part));
  if (!year || !month || !day) return dayKey;
  return new Intl.DateTimeFormat(localeFor(language), {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

function givenFromStored(
  prior: FirstTouchGiven | null,
  stored: {
    parentName: string | null;
    parentRole: ParentRoleGuess | null;
    connectCalendar: boolean | null;
    connectGmail: boolean | null;
  },
  capture: {
    nameDeclined: boolean;
    kidsNamesDeclined: boolean;
    placeDeclined?: boolean;
    calendarLater: boolean;
    gmailLater: boolean;
    scheduleDone: boolean;
    coparentGroup: boolean | null;
    coparentGroupMode: CoparentGroupMode | null;
    activities?: KidActivity[];
    activitiesNone?: boolean;
    connectGoogle?: boolean | null;
    googleLater?: boolean;
    expecting?: boolean;
    dueDate?: string | null;
    ageGiven?: boolean;
    findAsk?: string;
    findKeywords?: string[];
    findWindow?: string;
    findArea?: string;
    findExclude?: string[];
    findPreferCheap?: boolean;
    findShortCommitment?: boolean;
    findPreferTransit?: boolean;
    findTimeOfDay?: FindTimeOfDay;
    findDay?: FindDay;
    findMaxPrice?: number;
    findAvoidMidday?: boolean;
  },
  extra: {
    scheduled?: FirstTouchScheduled[];
    coarseCodeAsked?: boolean;
    kidsNameAsked?: boolean;
    clearFindInterest?: boolean;
  } = {},
): FirstTouchGiven | null {
  const scheduled = [...(prior?.scheduled ?? []), ...(extra.scheduled ?? [])];
  // VIL-721. Kept from earlier turns plus what this message added, by kid and phrase.
  const priorActivities = prior?.activities ?? [];
  const activities = [
    ...priorActivities,
    ...newActivities(priorActivities, capture.activities ?? []),
  ];
  const activitiesNone =
    activities.length === 0 && (prior?.activitiesNone === true || capture.activitiesNone === true);
  const connectGoogle = capture.connectGoogle ?? prior?.connectGoogle ?? null;
  const googleLater = prior?.googleLater === true || capture.googleLater === true;
  const given: FirstTouchGiven = {
    parentName: stored.parentName,
    activityPick: prior?.activityPick ?? null,
    connectCalendar: stored.connectCalendar,
    connectGmail: stored.connectGmail,
    parentRole: stored.parentRole,
    nameDeclined: prior?.nameDeclined === true || capture.nameDeclined,
    kidsNamesDeclined: prior?.kidsNamesDeclined === true || capture.kidsNamesDeclined,
    placeDeclined: prior?.placeDeclined === true || capture.placeDeclined === true,
    coarseCodeAsked: prior?.coarseCodeAsked === true || extra.coarseCodeAsked === true,
    calendarLater: prior?.calendarLater === true || capture.calendarLater,
    gmailLater: prior?.gmailLater === true || capture.gmailLater,
    scheduleDone: prior?.scheduleDone === true || capture.scheduleDone,
    scheduled,
    coparentGroup: capture.coparentGroup ?? prior?.coparentGroup ?? null,
    coparentGroupMode: capture.coparentGroupMode ?? prior?.coparentGroupMode ?? null,
    // Absent unless set, so a dark session stores what it stored before.
    ...(activities.length > 0 ? { activities } : {}),
    ...(activitiesNone ? { activitiesNone } : {}),
    ...(connectGoogle != null ? { connectGoogle } : {}),
    ...(googleLater ? { googleLater } : {}),
    ...(prior?.expecting === true || capture.expecting === true ? { expecting: true } : {}),
    ...(prior?.dueDate || capture.dueDate
      ? { dueDate: capture.dueDate ?? prior?.dueDate ?? undefined }
      : {}),
    ...(prior?.ageGiven === true || capture.ageGiven === true ? { ageGiven: true } : {}),
  };
  const findKeywords = extra.clearFindInterest ? [] : findKeywordsThisTurnOrKept(capture, prior);
  const findAsk = findKeywords[0];
  const findWindow =
    acceptCatalogWindow(capture.findWindow) ?? acceptCatalogWindow(prior?.findWindow);
  const findArea = capture.findArea ?? prior?.findArea;
  const findExclude = acceptFindExcludes([
    ...(capture.findExclude ?? []),
    ...(prior?.findExclude ?? []),
  ]);
  const findPreferCheap = capture.findPreferCheap === true || prior?.findPreferCheap === true;
  const findShortCommitment =
    capture.findShortCommitment === true || prior?.findShortCommitment === true;
  const findPreferTransit = capture.findPreferTransit === true || prior?.findPreferTransit === true;
  const findTimeOfDay = capture.findTimeOfDay ?? prior?.findTimeOfDay;
  const findDay = capture.findDay ?? prior?.findDay;
  const findMaxPrice = capture.findMaxPrice ?? prior?.findMaxPrice;
  const findAvoidMidday = capture.findAvoidMidday === true || prior?.findAvoidMidday === true;
  const kidsNameAsked = prior?.kidsNameAsked === true || extra.kidsNameAsked === true;
  if (findAsk) {
    given.findAsk = findAsk;
    given.findKeywords = findKeywords;
  }
  if (findWindow) given.findWindow = findWindow;
  if (findArea) given.findArea = findArea;
  if (findExclude.length > 0) given.findExclude = findExclude;
  if (findPreferCheap) given.findPreferCheap = true;
  if (findShortCommitment) given.findShortCommitment = true;
  if (findPreferTransit) given.findPreferTransit = true;
  if (findTimeOfDay) given.findTimeOfDay = findTimeOfDay;
  if (findDay) given.findDay = findDay;
  if (findMaxPrice != null) given.findMaxPrice = findMaxPrice;
  if (findAvoidMidday) given.findAvoidMidday = true;
  if (kidsNameAsked) given.kidsNameAsked = true;
  if (
    !given.parentName &&
    given.activityPick == null &&
    given.connectCalendar == null &&
    given.connectGmail == null &&
    !given.parentRole &&
    !given.nameDeclined &&
    !given.kidsNamesDeclined &&
    !given.placeDeclined &&
    !given.coarseCodeAsked &&
    !given.calendarLater &&
    !given.gmailLater &&
    !given.scheduleDone &&
    scheduled.length === 0 &&
    given.coparentGroup == null &&
    activities.length === 0 &&
    !activitiesNone &&
    connectGoogle == null &&
    !googleLater &&
    given.expecting !== true &&
    !given.dueDate &&
    given.ageGiven !== true &&
    !given.findAsk &&
    !given.findWindow &&
    !given.findArea &&
    (given.findExclude?.length ?? 0) === 0 &&
    given.findPreferCheap !== true &&
    given.findShortCommitment !== true &&
    given.findPreferTransit !== true &&
    !given.findTimeOfDay &&
    !given.findDay &&
    given.findMaxPrice == null &&
    given.findAvoidMidday !== true &&
    given.kidsNameAsked !== true
  ) {
    return null;
  }
  return given;
}

/** What the walk holds before this message, but for the co-parent step. */
function coldTurnChecklist(
  session: IntakeSession,
  args: { needsName: boolean; lineCount: number; inGroup: boolean },
): Omit<OnboardingChecklist, 'coparent'> {
  const given = session.firstTouch?.given ?? null;
  return {
    postal: placeSettled(session.firstTouch),
    kids: kidsKnown(session.collected.children, given),
    ages: agesKnown(session.collected.children, given),
    name: nameKnown(given, args.needsName),
    gmail: gmailAnswered(given),
    calendar: calendarAnswered(given),
    schedule: scheduleKnown(given, args.lineCount),
    ...threadV2Known(given, args.inGroup),
  };
}

/**
 * This text came from the group the family claimed, and the co-parent step is not asked
 * once it has one. A walk with nothing else left closes, with no answer stored, and the
 * text is an ordinary group turn. A walk with more to ask stays open.
 */
async function groupClosedTheWalk(
  database: Database,
  session: IntakeSession,
  inbound: Inbound,
  now: Date,
): Promise<boolean> {
  const { familyId, userId, firstTouch } = session;
  const progress = firstTouch?.coldStart;
  const given = firstTouch?.given;
  if (!coparentStepOffersLink() || session.state !== 'awaiting_cold_start') return false;
  if (!familyId || !userId || !progress || !given || coparentAnswered(given)) return false;
  if (progress.findDelivered === false || pendingConnector(given, progress)) return false;
  if (!inbound.chatId || (await householdGroupChat(database, familyId)) !== inbound.chatId) {
    return false;
  }
  const missing = onboardingMissing({
    ...coldTurnChecklist(session, {
      needsName: await parentNeedsName(database, userId),
      lineCount: linesOfFind(progress.findBody).length,
      inGroup: false,
    }),
    coparent: true,
  });
  if (missing.length > 0) return false;
  await saveSession(database, session, { state: 'complete', closedAt: now, ladderNext: null }, now);
  return true;
}

/** Nothing to schedule when the map had no lines. */
function scheduleKnown(given: FirstTouchGiven | null, lineCount: number): boolean {
  return lineCount === 0 || given?.scheduleDone === true;
}

/**
 * What the model read in the reply to the ladder's name ask: a typed name, a
 * yes or no to the held Google name, and the soft role. Nothing is read from
 * the raw text here.
 */
async function keepLadderName(
  database: Database,
  args: {
    familyId: string;
    parentUserId: string;
    capture: OnboardingCapture;
    heldGivenName: string | null;
  },
): Promise<void> {
  const { familyId, parentUserId, capture } = args;
  if (capture.parentName) {
    await storeModelParentName(database, { familyId, parentUserId, name: capture.parentName });
  } else if (capture.nameConfirmed === true && args.heldGivenName) {
    await confirmHeldGivenName(database, { familyId, parentUserId });
  } else if (capture.nameConfirmed === false) {
    await releaseGoogleGivenName(database, {
      familyId,
      userId: parentUserId,
      reason: 'confirm_declined',
    });
  }
  await keepParentRole(database, { familyId, userId: parentUserId, guess: capture.parentRole });
}

/** The parent's role, if the model read one, on the users row (VIL-417). */
async function keepParentRole(
  database: Database,
  args: { familyId: string; userId: string; guess: ParentRoleGuess | null | undefined },
): Promise<void> {
  if (!args.guess) return;
  const wrote = await storeParentRole(database, {
    familyId: args.familyId,
    parentUserId: args.userId,
    guess: args.guess,
  });
  console.info({ wrote, basis: args.guess.basis }, 'onboarding-friend: parent role');
}

function agesKnown(
  children: readonly { ageMonths: number | null; dueDate?: string | null }[],
  given?: { expecting?: boolean; dueDate?: string | null; ageGiven?: boolean } | null,
): boolean {
  return (
    agesAreComplete(children) ||
    given?.expecting === true ||
    Boolean(given?.dueDate) ||
    given?.ageGiven === true ||
    children.some((child) => Boolean(child.dueDate))
  );
}

function nameKnown(given: FirstTouchGiven | null, needsName: boolean): boolean {
  return !needsName || Boolean(given?.parentName) || given?.nameDeclined === true;
}

function kidsKnown(
  children: readonly { name: string | null }[],
  given: FirstTouchGiven | null,
): boolean {
  return given?.kidsNamesDeclined === true || kidsAreNamed(children);
}

function calendarAnswered(given: FirstTouchGiven | null): boolean {
  return given?.connectCalendar != null || given?.calendarLater === true;
}

function gmailAnswered(given: FirstTouchGiven | null): boolean {
  return given?.connectGmail != null || given?.gmailLater === true;
}

function closedAccessItems(given: FirstTouchGiven | null): OnboardingItem[] {
  const closed: OnboardingItem[] = [];
  if (given?.connectGmail === false || given?.gmailLater === true) closed.push('gmail');
  if (given?.connectCalendar === false || given?.calendarLater === true) closed.push('calendar');
  if (given?.connectGoogle === false || given?.googleLater === true) closed.push('google');
  return closed;
}

/**
 * The one Google offer is out and still unanswered. Structural: the walk's open
 * access item, not the parent's words. A stop read on that turn waits for the
 * onboarding model to decide whether it declined that offer or asked Hale to stop.
 */
function googleOfferAwaiting(session: IntakeSession | null): boolean {
  if (!session || !threadOnboardingV2Enabled()) return false;
  if (session.state === 'stopped' || session.state === 'complete') return false;
  const given = session.firstTouch?.given ?? null;
  const progress = session.firstTouch?.coldStart ?? null;
  if (lastAccessAsk(given, progress) === 'google') return true;
  return session.firstTouch?.lastAsk === 'google' && !googleAnswered(given);
}

/** A stop the opt-out reader returned while the Google offer was still open. */
const offerStops = new WeakMap<Inbound, OptOutReading>();

function lastAccessAsk(
  given: FirstTouchGiven | null,
  progress: Pick<
    ColdStartProgress,
    'emailOffered' | 'calendarOffered' | 'googleOffered' | 'lastAsk'
  > | null,
): OnboardingItem | null {
  if (
    progress?.lastAsk === 'gmail' ||
    progress?.lastAsk === 'calendar' ||
    progress?.lastAsk === 'google'
  ) {
    return progress.lastAsk;
  }
  if (progress?.emailOffered && !gmailAnswered(given)) return 'gmail';
  if (progress?.calendarOffered && !calendarAnswered(given)) return 'calendar';
  if (progress?.googleOffered && !googleAnswered(given)) return 'google';
  return null;
}

function walkAskFields(
  given: FirstTouchGiven | null,
  progress: Pick<
    ColdStartProgress,
    'emailOffered' | 'calendarOffered' | 'googleOffered' | 'lastAsk'
  > | null,
): { closed?: OnboardingItem[]; lastAsk?: OnboardingItem } {
  const closed = closedAccessItems(given);
  const lastAsk = lastAccessAsk(given, progress);
  return {
    ...(closed.length > 0 ? { closed } : {}),
    ...(lastAsk ? { lastAsk } : {}),
  };
}

/** Lit. A no was accepted this turn, so the next reply holds its offers too. */
function heldAfterNo(capture: OnboardingCapture): boolean | undefined {
  return intakeKatWalkEnabled() && connectorJustClosed(capture) ? true : undefined;
}

function lastAskAfterTurn(
  spokenStep: FriendStep,
  after: OnboardingChecklist,
  prior: Pick<ColdStartProgress, 'lastAsk'> | null,
): ColdStartProgress['lastAsk'] {
  if (spokenStep === 'email' && !after.gmail) return 'gmail';
  if (spokenStep === 'calendar' && !after.calendar) return 'calendar';
  if (spokenStep === 'google' && after.google !== true) return 'google';
  if (prior?.lastAsk === 'gmail' && !after.gmail) return 'gmail';
  if (prior?.lastAsk === 'calendar' && !after.calendar) return 'calendar';
  if (prior?.lastAsk === 'google' && after.google !== true) return 'google';
  return undefined;
}

/**
 * City and ages, place known, ages not yet. One live pick for this week (or the
 * model's honest empty line), then the one ages ask. A missing finder is
 * logged `not_configured` and does not become an empty-week claim. No words
 * are invented here: an unsent model reply contributes nothing.
 */
async function deliverColdStartWeek(
  database: Database,
  ctx: SendContext,
  deps: IntakeDeps,
  args: {
    transcript: TranscriptEntry[];
    place: NonNullable<FirstTouchPersisted['place']>;
    language: ReplyLanguage | null;
    inbound: Inbound;
    collected: IntakeCollected;
    checklist: OnboardingChecklist;
    voiced: string | null;
    stalePlaceAsk: boolean;
    /** Already sent this turn, when the page was read. Null when it was not. */
    registrationOpening: RegistrationHand | null;
  },
): Promise<{
  transcript: TranscriptEntry[];
  sent: boolean;
  findBody: string;
  findSearched: boolean;
}> {
  const common = {
    parentWords: args.inbound.body,
    placeLabel: args.place.city || args.place.areaCoarse,
    ...(await placeCurrency(args.place)),
    agesLabel: summarizeChildren(args.collected.children),
    ageMonths: args.collected.children.flatMap((child) =>
      child.ageMonths == null ? [] : [child.ageMonths],
    ),
    children: friendChildren(args.collected.children),
    checklist: args.checklist,
    ...registrationVoice(args.registrationOpening),
  };
  const sentLines = new Set<string>();
  for (const entry of args.transcript) {
    if (entry.direction !== 'out') continue;
    const body = entry.body.trim();
    if (!body) continue;
    sentLines.add(body);
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) sentLines.add(trimmed);
    }
  }
  let transcript = args.transcript;
  const send = async (bubbles: readonly string[]) => {
    for (const bubble of bubbles) {
      const text = unseenBubble(sentLines, bubble);
      if (!text) continue;
      ({ transcript } = await sendAndRecord(database, ctx, text, deps, transcript));
    }
  };
  const prior = ctx.session.firstTouch?.coldStart;
  if (prior?.findSearched === true) {
    const knownBubbles = !args.stalePlaceAsk && args.voiced ? [args.voiced] : [];
    if (knownBubbles.length > 0) await send(knownBubbles);
    return {
      transcript,
      sent: knownBubbles.length > 0,
      findBody: prior.findBody,
      findSearched: true,
    };
  }
  const known = async (): Promise<string[]> => {
    if (!args.stalePlaceAsk) return args.voiced ? [args.voiced] : [];
    const ages = await friendSpeak(
      deps,
      { transcript, door: ctx.pipe, session: ctx.session, database },
      friendFields('ages', args.language, friendAddress(ctx), {
        ...common,
        checklist: { ...args.checklist, postal: true, kids: true, ages: false },
        listKind: 'none',
      }),
      { pageScope: ctx.session.id, pageTrace: pageTraceFrom(ctx, args.inbound) },
    );
    const text = friendOutbound(ages);
    return text ? [text] : [];
  };
  const lead = await runFindLead({
    find: findOneThisWeek({
      finder: deps.weekFinder ?? null,
      place: args.place as FirstTouchPlace,
      ageMonths: common.ageMonths,
    }),
    known,
    hasLine: (found) => found.outcome === 'found' && Boolean(found.line),
    isEmpty: (found) => found.outcome === 'empty',
    composeResults: async (found) => {
      if (!found.line) return [];
      const shown = await friendSpeak(
        deps,
        { transcript, door: ctx.pipe, session: ctx.session, database },
        friendFields('find_show', args.language, friendAddress(ctx), {
          ...common,
          findLines: [found.line],
          findGroups: [{ category: 'learning_sports_arts', lines: [found.line] }],
        }),
        { pageScope: ctx.session.id, pageTrace: pageTraceFrom(ctx, args.inbound) },
      );
      if (shown.source === 'unsent') return [];
      const prose = shown.bubbles.filter((bubble) => bubble.trim()).join('\n');
      if (!prose) return [];
      return katThread({ prose, url: found.url, ask: null });
    },
    composeEmpty: async () => {
      const shown = await friendSpeak(
        deps,
        { transcript, door: ctx.pipe, session: ctx.session, database },
        friendFields('find_empty', args.language, friendAddress(ctx), {
          ...common,
          findLines: [],
          listKind: 'none',
        }),
        { pageScope: ctx.session.id, pageTrace: pageTraceFrom(ctx, args.inbound) },
      );
      const prose = friendOutbound(shown) ?? '';
      if (!prose) return [];
      return katThread({ prose, url: null, ask: null });
    },
    deliver: send,
    budgetMs: FIND_LEAD_BUDGET_MS,
    ...(deps.findLeadClock ? { clock: deps.findLeadClock } : {}),
    keepTyping: () => deps.keepTyping?.(),
  });
  const found = lead.value;
  const findBody = found?.line?.trim() ? found.line : '';
  const findSearched =
    found != null &&
    (found.outcome === 'found' || found.outcome === 'empty' || found.outcome === 'refused');
  return {
    transcript,
    sent: lead.knownSent || lead.resultsSent,
    findBody,
    findSearched,
  };
}

function agesWaitColdStart(
  group: boolean,
  findBody: string,
  prior: ColdStartProgress | null | undefined,
): ColdStartProgress {
  return {
    step: prior?.step ?? 'pick',
    group,
    findBody,
    activity: prior?.activity ?? null,
    day: prior?.day ?? null,
    nameLineSent: prior?.nameLineSent === true,
    signupDateKnown: prior?.signupDateKnown === true,
    signupAsked: prior?.signupAsked === true,
    calendarAsked: prior?.calendarAsked === true,
    emailAsked: prior?.emailAsked === true,
    schoolMentioned: prior?.schoolMentioned === true,
    findSearched: true,
    ...(prior?.offeredFinds && prior.offeredFinds.length > 0
      ? { offeredFinds: prior.offeredFinds }
      : {}),
  };
}

/**
 * One model turn for the pre-family ladder. The model returns the reply and
 * every fact the message contained. Code stores those facts and, once a place
 * and ages are both stored, provisions. While the city-ages flag is on, a city or town
 * in the text is a place too. Otherwise code does not read the message to
 * decide which fact arrived.
 */
async function friendOnboardingTurn(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
  opening: boolean,
): Promise<IntakeOutcome> {
  const { session, inbound, now } = args;
  const ctx = sendContext(args);
  let language = session.ladderLanguage ?? session.firstTouch?.language ?? null;
  const recorded = await recordInbound(database, ctx, inbound, session.transcript);
  let transcript = recorded.transcript;
  const safety = await crisisReply(database, session, inbound, language, deps);
  if (safety) {
    transcript = markedLastInbound(transcript, 'crisis');
    transcript = await sendCrisisBody(database, ctx, deps, inbound, transcript, safety.body);
    await saveSession(
      database,
      session,
      {
        state: session.state === 'awaiting_ages' ? 'awaiting_ages' : 'awaiting_place',
        transcript,
        lastProviderId: inbound.providerId,
        ladderLanguage: language,
        firstTouch: session.firstTouch ?? {
          language,
          place: null,
          locationRequest: null,
        },
      },
      now,
    );
    return {
      status: 'first_touch',
      step: session.state === 'awaiting_ages' ? 'ages_waiting' : 'place_waiting',
    };
  }

  let place = session.firstTouch?.place ?? null;
  if (!place && opening) {
    const venue = venueForCode(session.sourceCode);
    const venuePlace = venue ? placeFromVenue(venue) : null;
    if (venuePlace) place = persistPlace(venuePlace);
  }
  const cityAges = firstTextCityAgesForInbound();
  const cold = cityAges ? await readColdStartMessage(inbound.body) : null;
  if (!place && cold?.place) place = persistPlace(cold.place);
  if (!place) {
    const area = await placeFromArea(deps, inbound.body, null);
    if (area.place) place = persistPlace(area.place);
  }
  const knownChildren =
    session.collected.children.length > 0 ? session.collected.children : (cold?.children ?? []);
  let locationRequest = session.firstTouch?.locationRequest ?? null;
  let card = false;
  if (opening && !place) {
    const located = await resolveFirstTouchLocation(ctx, deps);
    locationRequest = located.locationRequest;
    card = located.accepted;
  }
  const priorGiven = session.firstTouch?.given ?? null;
  const photo = await intakePhotoExtra(deps, inbound, place?.timezone ?? null);
  // Pre-family: the map, the schedule and the co-parent ask come after provisioning.
  // The city-ages path already has the place, so the one ask is ages, not the kids' names.
  const checklist: OnboardingChecklist = {
    postal: placeSettled({ place, given: priorGiven }),
    kids:
      cityAges && place != null && !agesKnown(knownChildren, priorGiven)
        ? true
        : kidsKnown(knownChildren, priorGiven),
    ages: agesKnown(knownChildren, priorGiven),
    name: Boolean(priorGiven?.parentName) || priorGiven?.nameDeclined === true,
    gmail: gmailAnswered(priorGiven),
    calendar: calendarAnswered(priorGiven),
    schedule: false,
    coparent: false,
    ...threadV2Known(priorGiven, ctx.pipe.isGroup),
  };
  const prior = {
    children: knownChildren,
    postalCode: session.collected.postalCode,
    place: place
      ? {
          kind: place.kind,
          areaCoarse: place.areaCoarse,
          postalCode: place.postalCode,
          municipality: place.municipality as FirstTouchPlace['municipality'],
          city: place.city,
          ...(place.country ? { country: place.country } : {}),
          ...(place.countryCode ? { countryCode: place.countryCode } : {}),
          ...(place.province ? { province: place.province } : {}),
          ...(place.timezone ? { timezone: place.timezone } : {}),
          ...(place.currency ? { currency: place.currency } : {}),
        }
      : null,
    parentName: priorGiven?.parentName ?? null,
    parentRole: priorGiven?.parentRole ?? null,
    connectCalendar: priorGiven?.connectCalendar ?? null,
    connectGmail: priorGiven?.connectGmail ?? null,
  };
  const postalNow = session.collected.postalCode ?? place?.postalCode ?? place?.areaCoarse ?? null;
  // Undefined: no postal yet, so a later provision may still read the page.
  // Null: this turn already asked the page and it had nothing to send.
  let registrationOpening: RegistrationHand | null | undefined;
  if (postalNow || (intakeLiveRegCityEnabled() && place?.city)) {
    registrationOpening = await intakeRegistrationOpening(deps, {
      parentWords: inbound.body,
      postalCode: postalNow,
      city: place?.city ?? null,
      language,
      now,
      familyId: session.familyId,
      parentUserId: session.userId,
      alreadySent: registrationAlreadySent(transcript),
    });
    if (registrationOpening) {
      ({ transcript } = await sendIntakeRegistration(
        database,
        ctx,
        registrationOpening.body,
        deps,
        transcript,
      ));
    }
  }
  const drafted = await friendSpeak(
    deps,
    { transcript, door: ctx.pipe, session: ctx.session, database },
    friendFields(
      friendStepForGap(onboardingMissing(checklist)[0], card),
      language,
      friendAddress(ctx),
      {
        introduce: opening && !transcriptHasOutbound(transcript),
        parentWords: inbound.body,
        placeLabel: place?.city || place?.areaCoarse || null,
        ...(cold?.placeStatus === 'ambiguous' && !place ? { placeAmbiguous: true } : {}),
        ...(await placeCurrency(place)),
        ...photo,
        agesLabel: summarizeChildren(knownChildren),
        ageMonths: knownChildren.flatMap((child) =>
          child.ageMonths == null ? [] : [child.ageMonths],
        ),
        children: friendChildren(knownChildren),
        parentName: priorGiven?.parentName ?? null,
        parentRole: priorGiven?.parentRole ?? null,
        checklist,
        ...(priorGiven?.coarseCodeAsked ? { coarseCodeAsked: true } : {}),
        ...(priorGiven?.placeDeclined ? { placeDeclined: true } : {}),
        ...kidActivitiesFor(priorGiven, ctx.pipe.isGroup),
        ...expectingFor(priorGiven),
        ...registrationVoice(registrationOpening),
        ...walkAskFields(priorGiven, {
          lastAsk: session.firstTouch?.lastAsk ?? session.firstTouch?.coldStart?.lastAsk,
          emailOffered: session.firstTouch?.coldStart?.emailOffered,
          calendarOffered: session.firstTouch?.coldStart?.calendarOffered,
          googleOffered: session.firstTouch?.coldStart?.googleOffered,
        }),
      },
    ),
    {
      pageScope: session.id,
      pageTrace: pageTraceFrom(ctx, inbound),
      ...(opening ? { attemptTimeoutMs: openingAttemptTimeoutMs() } : {}),
      // Place and an age provision this turn: the map and the name ask are the
      // reply, written next. This draft is read for its facts only.
      replyDiscardedWhen: async (capture) => {
        const next = storedFromCapture(prior, capture);
        next.place = await withStatedPlace(
          capture,
          next.place,
          next.collectedChildren,
          inbound.body,
        );
        if (!next.place) {
          const area = await placeFromArea(deps, inbound.body, null);
          if (area.place) next.place = area.place;
        }
        next.collectedChildren = fillAgesFromDates(next.collectedChildren, now);
        const kids = withKnownAges(next.collectedChildren, now);
        const settled = settledLocation(next.place ? persistPlace(next.place) : null, {
          placeDeclined: priorGiven?.placeDeclined === true || capture.placeDeclined,
        });
        return Boolean(kids && kids.length > 0 && settled);
      },
    },
  );
  const spoken = await withLinkedActivity(database, drafted, {
    parentWords: inbound.body,
    earlier: [],
    offeredPages: officialPages(session.firstTouch?.coldStart?.findBody ?? ''),
    familyId: session.familyId,
    parentUserId: session.userId,
    language: drafted.capture.language ?? language,
    now,
    timeZone: null,
    childName: drafted.capture.children.find((child) => child.name)?.name ?? null,
  });
  language = spoken.capture.language ?? language;
  const stored = storedFromCapture(prior, spoken.capture);
  stored.place = await withStatedPlace(
    spoken.capture,
    stored.place,
    stored.collectedChildren,
    inbound.body,
  );
  let areaHint = spoken.capture.findArea ?? priorGiven?.findArea ?? null;
  if (!stored.place) {
    const area = await placeFromArea(deps, inbound.body, null);
    if (area.place) stored.place = area.place;
    if (area.area) areaHint = areaHint ?? area.area;
  }
  stored.collectedChildren = addAgesTheTextStated(
    stored.collectedChildren,
    readColdStartAges(inbound.body).children,
  );
  stored.collectedChildren = fillAgesFromDates(stored.collectedChildren, now);
  const nextPlace = stored.place ? persistPlace(stored.place) : null;
  const collected: IntakeCollected = {
    children: stored.collectedChildren,
    postalCode: stored.postalCode,
  };
  // Kept only when the reply that asked it is the one going out.
  const given = givenFromStored(
    priorGiven,
    stored,
    areaHint && !spoken.capture.findArea
      ? { ...spoken.capture, findArea: areaHint }
      : spoken.capture,
    {
      coarseCodeAsked: friendOutbound(spoken) != null && spoken.placeAsk === 'coarse',
      kidsNameAsked: spoken.asksKidsName === true,
    },
  );
  const children = withKnownAges(collected.children, now);
  const settled = settledLocation(nextPlace, given);
  const afterAsk = lastAskAfterTurn(
    spoken.step,
    {
      postal: true,
      kids: true,
      ages: true,
      name: true,
      gmail: gmailAnswered(given),
      calendar: calendarAnswered(given),
      schedule: false,
      coparent: false,
      google: googleAnswered(given),
    },
    { lastAsk: session.firstTouch?.lastAsk ?? session.firstTouch?.coldStart?.lastAsk },
  );
  const baseTouch: FirstTouchPersisted = {
    language,
    place: nextPlace,
    locationRequest,
    given,
    clarify: session.firstTouch?.clarify ?? null,
    ...(session.firstTouch?.coldStart ? { coldStart: session.firstTouch.coldStart } : {}),
    ...(afterAsk ? { lastAsk: afterAsk } : {}),
  };
  const provisionKids = childrenForProvision(children, agesKnown(collected.children, given));
  if (!spoken.activityOffer && provisionKids && settled) {
    if (opening) await reportOpening(deps, session, inbound, language);
    return provision(
      database,
      {
        session: { ...session, collected, ladderLanguage: language, firstTouch: baseTouch },
        phoneE164: args.phoneE164,
        inbound,
        now,
      },
      deps,
      {
        collected,
        children: provisionKids,
        location: settled.location,
        transcript,
        registrationOpening,
      },
    );
  }
  const weekAlreadySearched = session.firstTouch?.coldStart?.findSearched === true;
  if (!spoken.activityOffer && cityAges && settled && nextPlace && !weekAlreadySearched) {
    const stalePlaceAsk = spoken.step === 'place' || spoken.step === 'place_card';
    const preview = await deliverColdStartWeek(database, ctx, deps, {
      transcript,
      place: nextPlace,
      language,
      inbound,
      collected,
      checklist: { ...checklist, postal: true, kids: true, ages: false },
      voiced: stalePlaceAsk ? null : friendOutbound(spoken),
      stalePlaceAsk,
      registrationOpening: registrationOpening ?? null,
    });
    if (preview.sent) {
      await saveSession(
        database,
        session,
        {
          state: 'awaiting_ages',
          transcript: preview.transcript,
          collected,
          lastProviderId: inbound.providerId,
          ladderLanguage: language,
          firstTouch: {
            ...baseTouch,
            ...(preview.findSearched
              ? {
                  coldStart: agesWaitColdStart(
                    ctx.pipe.isGroup,
                    preview.findBody,
                    session.firstTouch?.coldStart,
                  ),
                }
              : {}),
          },
        },
        now,
      );
      if (opening) await reportOpening(deps, session, inbound, language);
      return { status: 'first_touch', step: opening ? 'find_sent' : 'ages_waiting' };
    }
    if (stalePlaceAsk) {
      await saveSession(
        database,
        session,
        {
          state: 'awaiting_ages',
          transcript: markedLastInbound(transcript, 'unsent'),
          collected,
          lastProviderId: inbound.providerId,
          ladderLanguage: language,
          firstTouch: baseTouch,
        },
        now,
      );
      if (opening) await reportOpening(deps, session, inbound, language);
      return { status: 'first_touch_unsent', reason: 'unusable' };
    }
  }
  const voiced = friendOutbound(spoken);
  // Nothing went out, on the opening or a later turn: never a step (rule #11). The
  // first-reply sweep answers the text once, or the parent's next text re-runs this turn.
  if (!voiced) {
    await saveSession(
      database,
      session,
      {
        state: opening ? 'awaiting_details' : settled ? 'awaiting_ages' : 'awaiting_place',
        transcript: markedLastInbound(transcript, 'unsent'),
        collected,
        lastProviderId: inbound.providerId,
        ladderLanguage: language,
        firstTouch: baseTouch,
      },
      now,
    );
    if (opening) await reportOpening(deps, session, inbound, language);
    return { status: 'first_touch_unsent', reason: unsentReason(spoken) };
  }
  const openerBubbles =
    (cityAges && opening) || firstTextFriendReadEnabled()
      ? voiced
          .split(/\n+/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : [voiced];
  let openerMessageId: string | null = null;
  const sendOpener = async () => {
    for (const bubble of openerBubbles.length > 0 ? openerBubbles : [voiced]) {
      const sent = await sendAndRecord(database, ctx, bubble, deps, transcript);
      transcript = sent.transcript;
      openerMessageId = sent.channelMessageId;
    }
  };
  // A reply the model flagged as a signup ask, with no registration offer sent, is
  // marked. The send gate still reads the text: an offer or a question goes out.
  if (spoken.signupAsk === true && !spoken.activityOffer) await withSignupAskSend(sendOpener);
  else await sendOpener();
  if (
    spoken.activityOffer &&
    spoken.offerId &&
    openerMessageId &&
    session.familyId &&
    session.userId
  ) {
    await stampIntakeOfferSend(database, {
      familyId: session.familyId,
      parentUserId: session.userId,
      offerId: spoken.offerId,
      channelMessageId: openerMessageId,
    });
  }
  const waitingAges = settled != null;
  const clarifyKey = waitingAges ? 'ages' : 'place';
  const priorCount = session.firstTouch?.clarify?.[clarifyKey] ?? 0;
  const partial = knownAgeChildren(collected.children, now);
  if (settled && priorCount >= REASK_CAP && partial.length > 0) {
    return provision(
      database,
      {
        session: {
          ...session,
          collected,
          ladderLanguage: language,
          firstTouch: touchWithClarify(baseTouch, 'ages'),
        },
        phoneE164: args.phoneE164,
        inbound,
        now,
      },
      deps,
      {
        collected,
        children: partial,
        location: settled.location,
        transcript,
        registrationOpening,
      },
    );
  }
  const stuck =
    !opening &&
    ((session.state === 'awaiting_ages' && !agesKnown(collected.children, baseTouch.given)) ||
      (session.state !== 'awaiting_ages' && !settled));
  await saveSession(
    database,
    session,
    {
      state: waitingAges ? 'awaiting_ages' : 'awaiting_place',
      transcript,
      collected,
      lastProviderId: inbound.providerId,
      ladderLanguage: language,
      firstTouch: stuck ? touchWithClarify(baseTouch, clarifyKey) : baseTouch,
    },
    now,
  );
  if (opening) await reportOpening(deps, session, inbound, language);
  if (waitingAges) {
    return { status: 'first_touch', step: opening ? 'find_sent' : 'ages_waiting' };
  }
  return { status: 'first_touch', step: opening ? 'place_asked' : 'place_waiting' };
}

async function continueFirstTouch(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  return friendOnboardingTurn(database, args, deps, false);
}

async function resolveFirstTouchLocation(
  ctx: SendContext,
  deps: IntakeDeps,
): Promise<{ accepted: boolean; locationRequest: FirstTouchPersisted['locationRequest'] }> {
  const at = ctx.now.toISOString();
  if (!firstTouchLocationCardEnabled()) {
    return { accepted: false, locationRequest: { at, outcome: 'skipped' } };
  }
  const chatId = ctx.pipe.chatId;
  const canRequest =
    ctx.pipe.channel === 'imessage' &&
    !ctx.pipe.isGroup &&
    typeof chatId === 'string' &&
    chatId.length > 0 &&
    typeof deps.transport.requestLocation === 'function';
  if (!canRequest || !chatId || !deps.transport.requestLocation) {
    return {
      accepted: false,
      locationRequest: { at, outcome: ctx.pipe.isGroup ? 'skipped_group' : 'not_a_moment' },
    };
  }
  try {
    const result = await deps.transport.requestLocation({ chatId });
    if (result.status === 'sent')
      return { accepted: true, locationRequest: { at, outcome: 'sent' } };
    if (result.status === 'refused') {
      console.info({ outcome: 'refused', code: result.code }, 'first-touch location card: refused');
      return { accepted: false, locationRequest: { at, outcome: 'refused', code: result.code } };
    }
    console.info({ outcome: result.status }, 'first-touch location card: not sent');
    return { accepted: false, locationRequest: { at, outcome: result.status } };
  } catch (err) {
    console.warn(
      { outcome: 'unreachable', err: err instanceof Error ? err.name : 'unknown' },
      'first-touch location card: unreachable',
    );
    return { accepted: false, locationRequest: { at, outcome: 'unreachable' } };
  }
}

function withColdStart(
  session: IntakeSession,
  language: ReplyLanguage | null,
  progress: ColdStartProgress,
): FirstTouchPersisted {
  return {
    ...(session.firstTouch ?? { language, place: null, locationRequest: null }),
    coldStart: progress,
  };
}

/**
 * Close a cold-start session without answering, so the inbound door can hand
 * this text to the coach. The message is not recorded here.
 */
async function closeColdStartForCoach(
  database: Database,
  session: IntakeSession,
  inbound: Inbound,
  now: Date,
): Promise<void> {
  await saveSession(
    database,
    session,
    { state: 'complete', closedAt: now, lastProviderId: inbound.providerId, ladderNext: null },
    now,
  );
}

/**
 * The first-hello Name and Photo share runs after the reply is sent, and only
 * when the transcript has no outbound yet. A timeout there (unreachable,
 * httpStatus 0) is retried once in that turn and, if it still fails, stored
 * on the session. The next turn tries again after its own reply, never before
 * it. {@link shareHaleContactCardOnce} claims
 * parent_channels.linq_contact_card_shared_at before it posts, and a share
 * already recorded for this chat today returns without a second POST. The audit row is
 * linq_contact_card_shared. A miss is logged and does not fail the reply.
 */
async function retryFailedLinqContactCard(
  database: Database,
  args: {
    familyId: string;
    parentUserId: string;
    now: Date;
    inbound: Inbound;
  },
): Promise<void> {
  try {
    await shareFreshLinqContactCard(database, args);
  } catch (err) {
    console.warn(
      { err: err instanceof Error ? err.name : 'unknown' },
      'linq contact card: retry after a failed first share did not finish',
    );
  }
}

function sameKidName(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = statedKidName(left) ? kidFirstName(left)?.toLowerCase() : null;
  const b = statedKidName(right) ? kidFirstName(right)?.toLowerCase() : null;
  return Boolean(a && b && a === b);
}

/** The stand-in written when a parent has not given a name is not a child's name. */
function statedKidName(name: string | null | undefined): string | null {
  const trimmed = name?.trim() ?? '';
  if (!trimmed || trimmed.toLowerCase() === 'your child') return null;
  return trimmed;
}

function unnamedKid(name: string | null | undefined): boolean {
  return statedKidName(name) == null;
}

/**
 * Pair this turn's children with the ones already stored. Exact names and
 * corrections first, across the whole list, then unnamed children. A newly
 * named child does not take an unnamed child of a different age.
 */
function pairPriorChildren<T extends { name: string | null; ageMonths?: number | null }>(
  next: readonly { name: string | null; ageMonths?: number | null }[],
  prior: readonly T[],
  readings: readonly { name: string | null; corrects?: string | null }[],
): (T | undefined)[] {
  const used = new Set<number>();
  const paired: (T | undefined)[] = next.map(() => undefined);
  next.forEach((child, n) => {
    const reading = readings.find((row) => sameKidName(row.name, child.name));
    const wanted = reading?.corrects?.trim() || statedKidName(child.name);
    if (!wanted) return;
    const index = prior.findIndex((row, i) => !used.has(i) && sameKidName(row.name, wanted));
    if (index < 0) return;
    used.add(index);
    paired[n] = prior[index];
  });
  next.forEach((child, n) => {
    if (paired[n] || statedKidName(child.name)) return;
    const index = prior.findIndex((row, i) => !used.has(i) && unnamedKid(row.name));
    if (index < 0) return;
    used.add(index);
    paired[n] = prior[index];
  });
  next.forEach((child, n) => {
    if (paired[n] || !statedKidName(child.name)) return;
    const index = prior.findIndex((row, i) => {
      if (used.has(i) || !unnamedKid(row.name)) return false;
      if (child.ageMonths != null && row.ageMonths != null && child.ageMonths !== row.ageMonths) {
        return false;
      }
      return true;
    });
    if (index < 0) return;
    used.add(index);
    paired[n] = prior[index];
  });
  return paired;
}

function childAgesChanged(
  prior: readonly {
    name: string | null;
    ageMonths: number | null;
    dateOfBirth?: string | null;
  }[],
  next: readonly {
    name: string | null;
    ageMonths: number | null;
    dateOfBirth?: string | null;
  }[],
  readings: readonly { name: string | null; corrects?: string | null }[] = [],
): boolean {
  if (!threadOnboardingV2Enabled()) {
    return next.some((child, index) => {
      const before = prior[index];
      if (child.dateOfBirth && child.dateOfBirth !== before?.dateOfBirth) return true;
      return child.ageMonths != null && child.ageMonths !== before?.ageMonths;
    });
  }
  const before = pairPriorChildren(next, prior, readings);
  return next.some((child, index) => {
    const priorChild = before[index];
    if (child.dateOfBirth && child.dateOfBirth !== priorChild?.dateOfBirth) return true;
    return child.ageMonths != null && child.ageMonths !== priorChild?.ageMonths;
  });
}

function childNamesChanged(
  prior: readonly { name: string | null }[],
  next: readonly { name: string | null }[],
  readings: readonly { name: string | null; corrects?: string | null }[] = [],
): boolean {
  if (!threadOnboardingV2Enabled()) {
    return next.some((child, index) => {
      const name = child.name?.trim();
      if (!name) return false;
      return name !== prior[index]?.name;
    });
  }
  const before = pairPriorChildren(next, prior, readings);
  return next.some((child, index) => {
    const name = child.name?.trim();
    if (!name) return false;
    return name !== before[index]?.name;
  });
}

/** Onboarding never carries more children than this. The read is this family only. */
const ONBOARDING_CHILD_LIMIT = 24;

/**
 * When the family already exists, the children rows are the names replies
 * should use. A session that still holds an earlier name would otherwise
 * show that stale name beside the stored one.
 */
async function reconcileSessionChildrenWithFamily(
  database: Database,
  familyId: string,
  sessionChildren: readonly ExtractedChild[],
  now: Date,
): Promise<ExtractedChild[]> {
  const rows = await database
    .select({
      name: schema.children.name,
      dateOfBirth: schema.children.dateOfBirth,
      dobPrecision: schema.children.dobPrecision,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId))
    .orderBy(asc(schema.children.createdAt))
    .limit(ONBOARDING_CHILD_LIMIT);
  if (rows.length === 0) return sessionChildren.map((child) => ({ ...child }));
  const unused = sessionChildren.map((child) => ({ ...child }));
  const paired: (ExtractedChild | undefined)[] = rows.map(() => undefined);
  const take = (index: number): ExtractedChild | undefined => {
    if (index < 0) return undefined;
    return unused.splice(index, 1)[0];
  };
  rows.forEach((row, i) => {
    const dbName = statedKidName(row.name);
    const index = dbName
      ? unused.findIndex((child) => sameKidName(child.name, dbName))
      : unused.findIndex((child) => unnamedKid(child.name));
    paired[i] = take(index);
  });
  rows.forEach((row, i) => {
    if (paired[i]) return;
    // A rename outside the session leaves the old session name unmatched. Pair
    // that leftover with the stored row of the same age so the stale name does
    // not come back, and so another child's age is not copied onto this row.
    let best = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    unused.forEach((child, index) => {
      const delta = sessionChildAgeDelta(child, row, now);
      if (delta == null || delta >= bestDelta) return;
      best = index;
      bestDelta = delta;
    });
    paired[i] = take(best);
  });
  const unmatched = rows.flatMap((_, i) => (paired[i] ? [] : [i]));
  // One stored row and one session child left are the same child, even when
  // the ages no longer line up.
  const onlyUnmatched = unmatched[0];
  if (unmatched.length === 1 && unused.length === 1 && onlyUnmatched != null) {
    paired[onlyUnmatched] = take(0);
  }
  const reconciled = rows.map((row, i) => {
    const prior = paired[i];
    const dbName = statedKidName(row.name);
    const exact = row.dobPrecision === 'exact' ? row.dateOfBirth : (prior?.dateOfBirth ?? null);
    return {
      name: dbName ?? statedKidName(prior?.name) ?? null,
      ageMonths: prior?.ageMonths ?? ageInMonths(row.dateOfBirth, now),
      agePrecision: prior?.agePrecision ?? (row.dobPrecision === 'exact' ? 'months' : 'years'),
      ...(exact ? { dateOfBirth: exact } : {}),
      ...(prior?.dueDate ? { dueDate: prior.dueDate } : {}),
      ...(prior?.theirs === true ? { theirs: true } : {}),
    };
  });
  return [
    ...reconciled,
    ...unused.filter(
      (child) =>
        sessionOnlyChildToKeep(child) &&
        !(
          unnamedKid(child.name) &&
          child.ageMonths != null &&
          rows.some((row, i) => {
            if (!paired[i]) return false;
            if (paired[i]?.ageMonths != null && paired[i]?.ageMonths === child.ageMonths) {
              return true;
            }
            const delta = sessionChildAgeDelta(child, row, now);
            return delta != null && delta <= 2;
          })
        ),
    ),
  ];
}

function sessionChildAgeDelta(
  child: ExtractedChild,
  row: { dateOfBirth: string },
  now: Date,
): number | null {
  if (child.dateOfBirth && child.dateOfBirth === row.dateOfBirth) return 0;
  if (child.ageMonths == null) return null;
  const storedAge = ageInMonths(row.dateOfBirth, now);
  // A spoken year is stored at the middle of that year, so compare against that
  // midpoint. A later day moves the stored age by a month or so, not by a year.
  const midpoint = child.agePrecision === 'months' ? 0 : 6;
  const slack = child.agePrecision === 'months' ? 2 : 12;
  const delta = Math.abs(storedAge - (child.ageMonths + midpoint));
  return delta <= slack ? delta : null;
}

/** Sync cannot store these, so a missing children row is not a reason to drop them. */
function sessionOnlyChildToKeep(child: ExtractedChild): boolean {
  if (unnamedKid(child.name)) return true;
  if (child.dueDate && child.ageMonths == null && !child.dateOfBirth) return true;
  return child.ageMonths == null && !child.dateOfBirth;
}

/** Write a corrected age, a newly given first name, or a newly named child onto the family. */
async function syncOnboardingChildren(
  database: Database,
  familyId: string,
  prior: readonly {
    name: string | null;
    ageMonths: number | null;
    agePrecision: 'years' | 'months' | null;
    dateOfBirth?: string | null;
  }[],
  next: readonly {
    name: string | null;
    ageMonths: number | null;
    agePrecision: 'years' | 'months' | null;
    dateOfBirth?: string | null;
    theirs?: boolean;
  }[],
  now: Date,
  readings: readonly {
    name: string | null;
    corrects?: string | null;
    theirs?: boolean;
  }[] = [],
): Promise<void> {
  const mine = await database
    .select({
      id: schema.children.id,
      familyId: schema.children.familyId,
      name: schema.children.name,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId))
    .orderBy(asc(schema.children.createdAt))
    .limit(ONBOARDING_CHILD_LIMIT);
  // Dark keeps the main walk: update a row that is already there, and insert none.
  if (!threadOnboardingV2Enabled()) {
    for (let index = 0; index < next.length; index++) {
      const child = next[index];
      const before = prior[index];
      if (!child) continue;
      const row =
        mine[index] ??
        mine.find((candidate) => child.name != null && candidate.name === child.name);
      if (!row) continue;
      const patch: { name?: string; dateOfBirth?: string; dobPrecision?: string } = {};
      const first = kidFirstName(child.name);
      if (first && row.name !== first) patch.name = first;
      const exact = child.dateOfBirth ? acceptCalendarDate(child.dateOfBirth) : null;
      if (exact && exact !== before?.dateOfBirth) {
        patch.dateOfBirth = exact;
        patch.dobPrecision = 'exact';
      } else if (child.ageMonths != null && child.ageMonths !== before?.ageMonths && !exact) {
        patch.dateOfBirth = deriveDateOfBirth(child.ageMonths, child.agePrecision ?? 'years', now);
        patch.dobPrecision = 'derived';
      }
      if (patch.name == null && patch.dateOfBirth == null) continue;
      await database.update(schema.children).set(patch).where(eq(schema.children.id, row.id));
    }
    return;
  }
  const used = new Set<string>();
  // A stored name changes only when this turn's correction names that row, or
  // when the row is still unnamed. Pairing is by the name the child had before
  // this turn, not by list index.
  for (const reading of readings) {
    const corrects = reading.corrects?.trim() ?? '';
    const first = kidFirstName(reading.name);
    if (!corrects || !first) continue;
    const row = mine.find(
      (candidate) => !used.has(candidate.id) && sameKidName(candidate.name, corrects),
    );
    if (!row) continue;
    if (row.name === first) continue;
    await database
      .update(schema.children)
      .set({ name: first })
      .where(eq(schema.children.id, row.id));
    row.name = first;
  }
  const beforeTurn = pairPriorChildren(next, prior, readings);
  for (const [index, child] of next.entries()) {
    const before = beforeTurn[index];
    const first = statedKidName(child.name) ? kidFirstName(child.name) : null;
    const beforeName = statedKidName(before?.name);
    let row =
      (beforeName
        ? mine.find(
            (candidate) => !used.has(candidate.id) && sameKidName(candidate.name, beforeName),
          )
        : undefined) ??
      (first
        ? mine.find((candidate) => !used.has(candidate.id) && sameKidName(candidate.name, first))
        : undefined);
    if (!row && before && unnamedKid(before.name)) {
      row = mine.find((candidate) => !used.has(candidate.id) && unnamedKid(candidate.name));
    }
    if (!row) {
      // An unnamed age is not a new children row. A named child already stored
      // is that same row. A family with no child row yet does not get one here.
      // A family that already has a child gets a new row only when the model
      // read this named child as one of theirs.
      if (!first) continue;
      if (mine.length === 0) continue;
      if (mine.some((candidate) => sameKidName(candidate.name, first))) {
        continue;
      }
      if (child.theirs !== true) {
        continue;
      }
      const exact = child.dateOfBirth ? acceptCalendarDate(child.dateOfBirth) : null;
      if (!exact && child.ageMonths == null) continue;
      const [inserted] = await database
        .insert(schema.children)
        .values({
          familyId,
          name: childNameForStorage(child.name),
          dateOfBirth:
            exact ?? deriveDateOfBirth(child.ageMonths ?? 0, child.agePrecision ?? 'years', now),
          dobPrecision: exact ? 'exact' : 'derived',
        })
        .returning({
          id: schema.children.id,
          familyId: schema.children.familyId,
          name: schema.children.name,
        });
      if (!inserted) {
        throw new Error('syncOnboardingChildren: children insert returned no row');
      }
      mine.push(inserted);
      used.add(inserted.id);
      continue;
    }
    used.add(row.id);
    const patch: { name?: string; dateOfBirth?: string; dobPrecision?: string } = {};
    if (first && unnamedKid(row.name)) patch.name = first;
    const exact = child.dateOfBirth ? acceptCalendarDate(child.dateOfBirth) : null;
    if (exact && exact !== before?.dateOfBirth) {
      patch.dateOfBirth = exact;
      patch.dobPrecision = 'exact';
    } else if (child.ageMonths != null && child.ageMonths !== before?.ageMonths && !exact) {
      patch.dateOfBirth = deriveDateOfBirth(child.ageMonths, child.agePrecision ?? 'years', now);
      patch.dobPrecision = 'derived';
    }
    if (patch.name == null && patch.dateOfBirth == null) continue;
    await database.update(schema.children).set(patch).where(eq(schema.children.id, row.id));
    if (patch.name) row.name = patch.name;
  }
}

/** A no or a later is stored on the session and on the audit log. The ledger update is best-effort. */
async function recordOnboardingChoices(
  database: Database,
  args: {
    familyId: string;
    userId: string;
    sessionId: string;
    prior: FirstTouchGiven | null;
    capture: {
      nameDeclined: boolean;
      kidsNamesDeclined: boolean;
      connectCalendar: boolean | null;
      connectGmail: boolean | null;
      calendarLater: boolean;
      gmailLater: boolean;
      scheduleDone?: boolean;
      scheduleAdds?: readonly unknown[];
      coparentGroup?: boolean | null;
      connectGoogle?: boolean | null;
      googleLater?: boolean;
    };
    now: Date;
    timeZone?: string;
  },
): Promise<void> {
  const choices: { ask: string; choice: 'no' | 'later' }[] = [];
  // VIL-721. The one Google link: a no or a later, recorded like the two it replaces.
  if (args.capture.connectGoogle === false && args.prior?.connectGoogle !== false) {
    choices.push({ ask: 'google', choice: 'no' });
  }
  if (args.capture.googleLater && args.prior?.googleLater !== true) {
    choices.push({ ask: 'google', choice: 'later' });
  }
  if (
    args.capture.scheduleDone &&
    (args.capture.scheduleAdds ?? []).length === 0 &&
    (args.prior?.scheduled ?? []).length === 0 &&
    args.prior?.scheduleDone !== true
  ) {
    choices.push({ ask: 'schedule', choice: 'no' });
  }
  if (args.capture.coparentGroup === false && args.prior?.coparentGroup !== false) {
    choices.push({ ask: 'coparent', choice: 'no' });
  }
  if (args.capture.nameDeclined && args.prior?.nameDeclined !== true) {
    choices.push({ ask: 'names', choice: 'no' });
  }
  if (args.capture.kidsNamesDeclined && args.prior?.kidsNamesDeclined !== true) {
    choices.push({ ask: 'kids_names', choice: 'no' });
  }
  if (args.capture.connectCalendar === false && args.prior?.connectCalendar !== false) {
    choices.push({ ask: 'calendar', choice: 'no' });
  }
  if (args.capture.calendarLater && args.prior?.calendarLater !== true) {
    choices.push({ ask: 'calendar', choice: 'later' });
  }
  if (args.capture.connectGmail === false && args.prior?.connectGmail !== false) {
    choices.push({ ask: 'email', choice: 'no' });
  }
  if (args.capture.gmailLater && args.prior?.gmailLater !== true) {
    choices.push({ ask: 'email', choice: 'later' });
  }
  for (const choice of choices) {
    const sendClass =
      choice.ask === 'google' || choice.ask === 'calendar'
        ? 'calendar'
        : choice.ask === 'email'
          ? 'email'
          : choice.ask === 'names' || choice.ask === 'kids_names'
            ? 'names'
            : choice.ask === 'schedule'
              ? 'logistics'
              : undefined;
    const declined = await declineOptionalAsk(database, {
      familyId: args.familyId,
      askKey: choice.ask,
      ...(sendClass ? { sendClass, now: args.now, timeZone: args.timeZone } : {}),
    });
    if (!declined.updated) {
      console.info(
        { skipped: declined.skipped, ask: choice.ask },
        'onboarding: decline ledger not updated',
      );
    }
    await database.insert(schema.auditLog).values({
      familyId: args.familyId,
      actor: args.userId,
      actionTaken: 'onboarding_ask_declined',
      targetTable: 'sms_intake_sessions',
      targetId: args.sessionId,
      after: choice,
    });
  }
}

function findRefinedThisTurn(capture: OnboardingCapture): boolean {
  return (
    Boolean(capture.findArea?.trim()) ||
    (capture.findExclude?.length ?? 0) > 0 ||
    capture.findPreferCheap === true ||
    capture.findShortCommitment === true ||
    Boolean(acceptCatalogWindow(capture.findWindow))
  );
}

/**
 * Catalog words for this turn. The model sets findAsk and findKeywords. A class
 * they already take stays in `activities` and is not a search word. A named
 * find whose last search did not land stays the search on the next turn.
 * Empty words on this speak are not a clear.
 */
function keywordsForFind(
  capture: OnboardingCapture,
  given?: FirstTouchGiven | null,
  retryStoredFind = false,
): string[] {
  const askedNow = acceptCatalogKeywords([
    ...(capture.findAsk ? [capture.findAsk] : []),
    ...(capture.findKeywords ?? []),
  ]);
  if (askedNow.length > 0) return askedNow;
  if (!retryStoredFind) return [];
  return findKeywordsThisTurnOrKept(capture, given);
}

function findTimeOfDayFor(
  capture: OnboardingCapture,
  given?: FirstTouchGiven | null,
): FindTimeOfDay | null {
  return acceptFindTimeOfDay(capture.findTimeOfDay) ?? given?.findTimeOfDay ?? null;
}

function findDayFor(
  capture: OnboardingCapture,
  given?: FirstTouchGiven | null,
  window?: string | null,
): FindDay | null {
  return (
    acceptFindDay(capture.findDay) ??
    given?.findDay ??
    acceptFindDay(windowWeekdayName(window ?? capture.findWindow ?? given?.findWindow)) ??
    null
  );
}

function findMaxPriceFor(
  capture: OnboardingCapture,
  given?: FirstTouchGiven | null,
): number | null {
  return acceptFindMaxPrice(capture.findMaxPrice) ?? given?.findMaxPrice ?? null;
}

function statedFindFacts(
  given: FirstTouchGiven | null | undefined,
  capture?: OnboardingCapture | null,
  clearFindInterest = false,
): {
  findAsk?: string;
  findKeywords?: string[];
  findWindow?: string;
  findArea?: string;
  findExclude?: string[];
  findPreferCheap?: boolean;
  findShortCommitment?: boolean;
  findPreferTransit?: boolean;
  findTimeOfDay?: FindTimeOfDay;
  findDay?: FindDay;
  findMaxPrice?: number;
  findAvoidMidday?: boolean;
  kidsNameAsked?: boolean;
  activitiesAsked?: boolean;
} {
  const findKeywords = clearFindInterest
    ? []
    : capture
      ? findKeywordsThisTurnOrKept(capture, given)
      : findKeywordsThisTurnOrKept({}, given);
  const findAsk = findKeywords[0];
  const findWindow = capture?.findWindow ?? given?.findWindow;
  const findArea = capture?.findArea || given?.findArea;
  const findExclude = acceptCatalogKeywords([
    ...(capture?.findExclude ?? []),
    ...(given?.findExclude ?? []),
  ]);
  const findTimeOfDay = capture?.findTimeOfDay ?? given?.findTimeOfDay;
  const findDay = capture?.findDay ?? given?.findDay;
  const findMaxPrice = capture?.findMaxPrice ?? given?.findMaxPrice;
  return {
    // A clear has to overwrite the stored ask already spread onto the speak fields.
    ...(clearFindInterest
      ? { findAsk: undefined, findKeywords: [] }
      : {
          ...(findAsk ? { findAsk } : {}),
          ...(findKeywords.length > 0 ? { findKeywords } : {}),
        }),
    ...(findWindow ? { findWindow } : {}),
    ...(findArea ? { findArea } : {}),
    ...(findExclude.length > 0 ? { findExclude } : {}),
    ...(capture?.findPreferCheap === true || given?.findPreferCheap === true
      ? { findPreferCheap: true }
      : {}),
    ...(capture?.findShortCommitment === true || given?.findShortCommitment === true
      ? { findShortCommitment: true }
      : {}),
    ...(capture?.findPreferTransit === true || given?.findPreferTransit === true
      ? { findPreferTransit: true }
      : {}),
    ...(findTimeOfDay ? { findTimeOfDay } : {}),
    ...(findDay ? { findDay } : {}),
    ...(findMaxPrice != null ? { findMaxPrice } : {}),
    ...(capture?.findAvoidMidday === true || given?.findAvoidMidday === true
      ? { findAvoidMidday: true }
      : {}),
    ...(given?.kidsNameAsked === true ? { kidsNameAsked: true } : {}),
    ...(findAsk ? { activitiesAsked: true } : {}),
  };
}

function findWindowFor(
  capture: OnboardingCapture,
  given?: FirstTouchGiven | null,
  retryStoredFind = false,
): string | null {
  const now = acceptCatalogWindow(capture.findWindow);
  if (now) return now;
  if (!findRefinedThisTurn(capture) && !retryStoredFind) return null;
  return acceptCatalogWindow(given?.findWindow);
}

/** A named find was stored, and the last search for it did not finish. */
function storedNamedFindUnfinished(
  given: FirstTouchGiven | null | undefined,
  findSearched: boolean,
): boolean {
  if (findSearched) return false;
  return Boolean(
    given?.findAsk ||
      (given?.findKeywords?.length ?? 0) > 0 ||
      acceptCatalogWindow(given?.findWindow) ||
      given?.findDay ||
      given?.findTimeOfDay ||
      given?.findMaxPrice != null,
  );
}

function findAreaFor(
  capture: OnboardingCapture,
  given: FirstTouchGiven | null | undefined,
  fallback: string | null,
): string | null {
  return capture.findArea || given?.findArea || fallback;
}

function findExcludeFor(capture: OnboardingCapture, given?: FirstTouchGiven | null): string[] {
  return acceptFindExcludes([...(capture.findExclude ?? []), ...(given?.findExclude ?? [])]);
}

async function placeFromArea(
  deps: IntakeDeps,
  text: string,
  already: FirstTouchPlace | null,
): Promise<{ place: FirstTouchPlace | null; area: string | null }> {
  if (already) return { place: already, area: null };
  if (!deps.readAreaPlace) {
    console.info({ outcome: 'not_configured' }, 'intake: area place skipped: not_configured');
    return { place: null, area: null };
  }
  const reading = await deps.readAreaPlace(text);
  if (!reading?.city) return { place: null, area: reading?.area ?? null };
  const resolved = await resolveColdStartPlace({
    postalCode: null,
    city: reading.city,
    country: reading.country,
    region: reading.region,
  });
  return { place: resolved, area: reading.area };
}

async function rememberIntakeFindPages(
  database: Database,
  familyId: string,
  pages: readonly { title: string; url: string }[],
  now: Date,
): Promise<void> {
  if (!coachKnownFindSignupEnabled(familyId) || pages.length === 0) return;
  try {
    await rememberKnownFindPages(database, familyId, pages, now);
  } catch (err) {
    console.warn(
      { familyId, fault: err instanceof Error ? err.name : 'unknown' },
      'intake: known find pages not stored',
    );
  }
}

/**
 * A find line carries a ref, never the address. The page is paired by that ref,
 * so a line with no page cannot pick up the next line's URL.
 */
function findPagesFrom(found: {
  urls: readonly string[];
  lines: readonly string[];
}): { ref: string; url: string; title: string }[] {
  const urlsByRef = new Map<string, string>();
  for (const raw of found.urls) {
    const url = absoluteHttpsUrl(raw);
    if (url) urlsByRef.set(linkRef(url), url);
  }
  const pages: { ref: string; url: string; title: string }[] = [];
  for (const line of found.lines) {
    try {
      const parsed = JSON.parse(line) as { ref?: unknown; name?: unknown };
      const ref = typeof parsed.ref === 'string' ? parsed.ref : null;
      const url = ref ? urlsByRef.get(ref) : undefined;
      if (!ref || !url) continue;
      const title =
        typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'class';
      pages.push({ ref, url, title });
    } catch {
      // A line that is not fields has no page of its own.
    }
  }
  return pages;
}

function findHasNoPrice(lines: readonly string[]): boolean {
  if (lines.length === 0) return false;
  return lines.every((line) => {
    try {
      const parsed = JSON.parse(line) as { price?: unknown };
      return typeof parsed.price !== 'string' || parsed.price.trim().length === 0;
    } catch {
      return true;
    }
  });
}

function placeFindPages(
  voiced: string,
  pages: readonly { ref: string; url: string; title: string }[],
  lines: readonly string[],
  previouslySent: readonly string[] = [],
): string {
  const placed = attachFindPages(voiced, pages, findTitles(lines), lines);
  // A question mark in their text is not a price ask. The class page rides only
  // when this reply is about that find.
  if (!findHasNoPrice(lines) || !replyNamesFind(placed, findTitles(lines), pages)) return placed;
  return attachUnpricedFindPage(placed, pages, findTitles(lines), previouslySent, lines);
}

function priorOutboundBodies(transcript: readonly { direction: string; body: string }[]): string[] {
  return transcript.filter((entry) => entry.direction === 'out').map((entry) => entry.body);
}

function findTitles(lines: readonly string[]): string[] {
  return lines.flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as { name?: unknown };
      return typeof parsed.name === 'string' && parsed.name.trim() ? [parsed.name.trim()] : [];
    } catch {
      return [];
    }
  });
}

/** The inbound just heard, on the session transcript. Post-family recordInbound
 * writes channel_messages and leaves the session transcript as it was. */
function transcriptWithInbound(
  transcript: TranscriptEntry[],
  inbound: Inbound,
  ctx: SendContext,
): TranscriptEntry[] {
  if (
    transcript.some((entry) => entry.direction === 'in' && entry.providerId === inbound.providerId)
  ) {
    return transcript;
  }
  return [
    ...transcript,
    {
      direction: 'in',
      body: inbound.body,
      providerId: inbound.providerId,
      at: inbound.receivedAt.toISOString(),
      channel: ctx.pipe.channel,
      chatId: ctx.pipe.chatId,
      ...(inbound.isGroup === undefined ? {} : { inGroup: inbound.isGroup }),
    },
  ];
}

/**
 * A cold-start turn that sent nothing. The inbound stays owed, lastProviderId is
 * cleared so the same text can retry, and the sweep can re-run the model turn.
 */
async function leaveColdStartUnsent(
  database: Database,
  args: { session: IntakeSession; inbound: Inbound; now: Date },
  ctx: SendContext,
  reason: FriendFallback,
  patch: {
    collected?: IntakeSession['collected'];
    firstTouch?: IntakeSession['firstTouch'];
  } = {},
): Promise<IntakeOutcome> {
  await recordInbound(database, ctx, args.inbound, args.session.transcript);
  await saveSession(
    database,
    args.session,
    {
      ...patch,
      transcript: markedLastInbound(
        transcriptWithInbound(args.session.transcript, args.inbound, ctx),
        'unsent',
      ),
      lastProviderId: args.inbound.providerId,
    },
    args.now,
  );
  await forgetUnsentProvider(database, args.session.id, args.now);
  return { status: 'first_touch_unsent', reason };
}

/**
 * VIL-392 / VIL-417. The turn after the activity map. The model reads the
 * message, stores what it extracted, and writes the reply for the first item
 * still missing: the parent's name, Gmail, calendar, the schedule, then the
 * co-parent. A yes to Gmail or calendar sends that card and nothing else in
 * the same turn; the next ask waits for the receipt or the parent's next text.
 */
async function friendColdTurn(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  const { session, inbound, now } = args;
  let progress = session.firstTouch?.coldStart;
  const familyId = session.familyId;
  const userId = session.userId;
  if (!progress || !familyId || !userId) {
    await saveSession(
      database,
      session,
      { state: 'complete', closedAt: now, lastProviderId: inbound.providerId, ladderNext: null },
      now,
    );
    return { status: 'ignored', reason: 'no_open_conversation' };
  }
  // A hand-off gave its claim back, so its redelivery arrives here. The router has it.
  const handedOff = async () =>
    threadOnboardingV2Enabled() && (await walkTurnHandedOff(database, inbound.providerId));
  if (await handedOff()) return { status: 'duplicate' };
  if (threadOnboardingV2Enabled()) {
    session.collected.children = await reconcileSessionChildrenWithFamily(
      database,
      familyId,
      session.collected.children,
      now,
    );
  }
  const linkIsOut = progress.googleOffered === true;
  const language = session.ladderLanguage ?? session.firstTouch?.language ?? null;
  const ctx = sendContext(args);
  const safety = await crisisReply(database, session, inbound, language, deps);
  if (safety) {
    const recorded = await recordInbound(database, ctx, inbound, session.transcript);
    await sendCrisisBody(database, ctx, deps, inbound, recorded.transcript, safety.body);
    await saveSession(database, session, { lastProviderId: inbound.providerId }, now);
    return { status: 'first_touch', step: 'find_sent' };
  }
  // Intake recorded the signup offer earlier and never checks it on later texts.
  // A text that answers that pending offer goes to the same signup path the
  // router uses, before the onboarding model. Only a claimed signup turn stops
  // here. Private thread only. The consent model reads yes; this path does not.
  let alreadyRecorded: {
    transcript: TranscriptEntry[];
    channelMessageId: string | null;
  } | null = null;
  if (ctx.pipe.isGroup !== true && authorizedSignupEnabled(familyId)) {
    const openQuestions = await deps.openQuestions(database, {
      familyId,
      parentUserId: userId,
      now,
    });
    const signupOpen = await intakeSignupAskOpen(database, {
      familyId,
      parentUserId: userId,
      now,
      openQuestions,
    });
    if (signupOpen) {
      const recordedSignup = await recordInbound(database, ctx, inbound, session.transcript);
      let signupTranscript = recordedSignup.transcript;
      const signup = await answerIntakeSignupTurn(
        database,
        {
          familyId,
          parentUserId: userId,
          body: inbound.body,
          inboundChannelMessageId: recordedSignup.channelMessageId,
          now,
          privateThread: true,
          transcript: session.transcript,
          openQuestions,
        },
        {
          ...deps.authorizedSignup,
          loginSaveReader: deps.authorizedSignup?.loginSaveReader ?? deps.loginSaveReader,
          loginSaveWriter: deps.authorizedSignup?.loginSaveWriter ?? deps.loginSaveWriter,
          quiet: deps.authorizedSignup?.quiet ?? deps.stopTyping,
          announce:
            deps.authorizedSignup?.announce ??
            (async (bubbles) => {
              for (const bubble of bubbles) {
                ({ transcript: signupTranscript } = await sendAndRecord(
                  database,
                  ctx,
                  bubble,
                  deps,
                  signupTranscript,
                ));
              }
            }),
        },
      );
      if (signup?.claimed) {
        if (signup.unsent) {
          return leaveColdStartUnsent(database, { session, inbound, now }, ctx, 'model_failed');
        }
        const bubbles =
          signup.replies && signup.replies.length > 0
            ? signup.replies
            : signup.reply
              ? [signup.reply]
              : [];
        if (signup.deliverOnThread && bubbles.length > 0) {
          let keep: ((channelMessageId: string) => Promise<unknown>) | null = null;
          if (signup.stamp) {
            try {
              keep = await signup.stamp();
            } catch (err) {
              console.warn(
                { detail: err instanceof Error ? err.constructor.name : 'unknown' },
                'intake signup: reply was not stamped',
              );
              return leaveColdStartUnsent(database, { session, inbound, now }, ctx, 'unusable');
            }
          }
          let firstId: string | null = null;
          const sendBubbles = async () => {
            for (const bubble of bubbles) {
              const sent = await sendAndRecord(database, ctx, bubble, deps, signupTranscript);
              signupTranscript = sent.transcript;
              firstId ??= sent.channelMessageId;
            }
          };
          const approvedOfferId =
            signup.outcome === 'plan_approved' ? signup.offerId?.trim() : undefined;
          if (approvedOfferId) await withApprovedSignupStartSend(approvedOfferId, sendBubbles);
          else await sendBubbles();
          if (keep && firstId) await keep(firstId);
        }
        await saveSession(database, session, { lastProviderId: inbound.providerId }, now);
        return {
          status: 'first_touch',
          step: signup.outcome === 'login_save' ? 'login_save' : 'authorized_signup',
        };
      }
      alreadyRecorded = recordedSignup;
    }
  }
  // A text signup already took is handled even when that turn sent nothing and
  // the field ask is no longer open. Onboarding must not read it again.
  if (
    familyId &&
    (await inboundSignupConsumed(database, {
      familyId,
      providerMessageId: inbound.providerId,
      inboundChannelMessageId: alreadyRecorded?.channelMessageId ?? null,
    }))
  ) {
    await saveSession(database, session, { lastProviderId: inbound.providerId }, now);
    return { status: 'first_touch', step: 'authorized_signup' };
  }
  // A save-or-update login ask on a pending offer gets the login link here, before
  // the onboarding model, which has no login-link tool. Private thread only.
  const loginSave = await answerPendingLoginSave(
    database,
    {
      familyId,
      parentUserId: userId,
      body: inbound.body,
      now,
      privateThread: ctx.pipe.isGroup !== true,
    },
    { reader: deps.loginSaveReader, writer: deps.loginSaveWriter },
  );
  if (loginSave.handled) {
    if ('unsent' in loginSave) {
      // Nothing reached the parent. Leave the inbound owed so the same text can retry.
      return leaveColdStartUnsent(
        database,
        { session, inbound, now },
        ctx,
        loginSave.unsent === 'reply_unwritten' ? 'model_failed' : 'unusable',
      );
    }
    const recorded =
      alreadyRecorded ?? (await recordInbound(database, ctx, inbound, session.transcript));
    let transcript = recorded.transcript;
    for (const bubble of loginSave.replies) {
      ({ transcript } = await sendAndRecord(database, ctx, bubble, deps, transcript));
    }
    await saveSession(database, session, { lastProviderId: inbound.providerId }, now);
    return { status: 'first_touch', step: 'login_save' };
  }
  // Their Saturday, on their clock: the zone signup wrote from their postal code.
  const timeZone = await householdTimezone(database, familyId);
  const photo = await intakePhotoExtra(deps, inbound, knownTimezone(timeZone));
  const coparentLink = await coparentLinkAtStep(database, {
    familyId,
    linkCanGo: ctx.pipe.channel === 'imessage',
  });
  const coparentFact = coparentLink === null ? {} : { coparentLink };
  // The map never reached them. Retry it before any later ask. A miss sends
  // nothing and leaves the debt; the bubbles go out ahead of this turn's reply.
  const registrationOpening = await intakeRegistrationOpening(deps, {
    parentWords: inbound.body,
    postalCode: session.collected.postalCode,
    city: session.firstTouch?.place?.city ?? null,
    language,
    now,
    familyId,
    parentUserId: userId,
    alreadySent: registrationAlreadySent(session.transcript),
  });
  if (registrationOpening) {
    const recordedReg = await recordInbound(database, ctx, inbound, session.transcript);
    const sent = await sendIntakeRegistration(
      database,
      ctx,
      registrationOpening.body,
      deps,
      recordedReg.transcript,
    );
    alreadyRecorded = { transcript: sent.transcript, channelMessageId: sent.channelMessageId };
  }
  const heardTranscript = alreadyRecorded?.transcript ?? session.transcript;
  // A link on this turn may replace the owed map. The debt stays until that
  // offer is actually sent.
  const linkOnThisTurn = httpsUrlsIn(inbound.body).length > 0;
  if (progress.findDelivered === false && !linkOnThisTurn) {
    const owed = await friendSpeak(
      deps,
      { transcript: heardTranscript, door: ctx.pipe, session, database },
      friendFields('find_show', language, friendAddress(ctx), {
        parentWords: inbound.body,
        placeLabel:
          session.firstTouch?.place?.city || session.firstTouch?.place?.areaCoarse || null,
        ...(await placeCurrency(session.firstTouch?.place)),
        ...photo,
        agesLabel: summarizeChildren(session.collected.children),
        ageMonths: session.collected.children.flatMap((child) =>
          child.ageMonths == null ? [] : [child.ageMonths],
        ),
        children: friendChildren(session.collected.children),
        findLines: linesOfFind(progress.findBody),
        findGroups: groupsFromFindBody(progress.findBody),
        listKind: 'none',
        parentName: session.firstTouch?.given?.parentName ?? null,
        now,
        timeZone,
        ...coparentFact,
        ...registrationVoice(registrationOpening),
      }),
      {
        pageScope: familyId,
        pageTrace: pageTraceFrom(ctx, inbound),
        replyDiscardedWhen: (capture) => walkHandOffFrom(capture, linkIsOut) !== null,
      },
    );
    const owedHandOff = walkHandOffFrom(owed.capture, linkIsOut);
    if (owedHandOff) {
      return { status: 'ignored', reason: 'no_open_conversation', walkHandOff: owedHandOff };
    }
    if (await handedOff()) return { status: 'duplicate' };
    if (owed.source === 'unsent') {
      return leaveColdStartUnsent(database, { session, inbound, now }, ctx, unsentReason(owed));
    }
    const bubbles = owed.bubbles.filter((bubble) => bubble.trim().length > 0);
    if (bubbles.length === 0) {
      return leaveColdStartUnsent(database, { session, inbound, now }, ctx, 'unusable');
    }
    // Deliver the map before any reply-dependent write. A send that does not
    // land leaves the debt and creates no reminders.
    const recordedMap =
      alreadyRecorded ?? (await recordInbound(database, ctx, inbound, session.transcript));
    const delivered = await sendMapBubbles(database, ctx, bubbles, deps, recordedMap.transcript);
    if (delivered !== 'delivered') {
      return leaveColdStartUnsent(database, { session, inbound, now }, ctx, 'unusable');
    }
    alreadyRecorded = recordedMap;
    progress = { ...progress, findDelivered: true };
  }
  let lines = linesOfFind(progress.findBody);
  const needsName = await parentNeedsName(database, userId);
  const given = session.firstTouch?.given ?? null;
  const coparentMoot = await coparentStepMoot(database, familyId, coparentLink);
  const checklist: OnboardingChecklist = {
    ...coldTurnChecklist(session, {
      needsName,
      lineCount: lines.length,
      inGroup: ctx.pipe.isGroup,
    }),
    coparent: coparentAnswered(given) || coparentMoot,
  };
  const gap = onboardingMissing(checklist)[0];
  const step = friendStepForGap(gap, false);
  const join =
    coparentLink === null && (gap === 'schedule' || gap === 'coparent')
      ? coparentJoinFor(ctx, language)
      : null;
  const householdGroup = await householdGroupForTurn(database, familyId, {
    wanted: given?.coparentGroupMode === 'link' ? null : (given?.coparentGroup ?? null),
    asking: gap === 'coparent',
  });
  let owedSubject: string | null = null;
  let catalogPages: { ref: string; url: string; title: string }[] = [...(progress.findPages ?? [])];
  let latestFindBody = progress.findBody;
  let findSearched = progress.findSearched === true;
  const coldFields = {
    parentWords: inbound.body,
    placeLabel: session.firstTouch?.place?.city || session.firstTouch?.place?.areaCoarse || null,
    ...(await placeCurrency(session.firstTouch?.place)),
    ...photo,
    agesLabel: summarizeChildren(session.collected.children),
    ageMonths: session.collected.children.flatMap((child) =>
      child.ageMonths == null ? [] : [child.ageMonths],
    ),
    children: friendChildren(session.collected.children),
    findLines: lines,
    ...(given?.findArea ? { findArea: given.findArea } : {}),
    findGroups: groupsFromFindBody(progress.findBody),
    listKind: 'none' as const,
    activity: progress.activity,
    day: progress.day,
    parentName: given?.parentName ?? null,
    parentRole: given?.parentRole ?? null,
    now,
    timeZone,
    scheduled: scheduledForModel(given, language),
    coparentJoin: join,
    ...coparentFact,
    ...(coparentLink ? { coparentPage: 'on_pick' as const } : {}),
    checklist,
    householdGroup,
    ...kidActivitiesFor(given, ctx.pipe.isGroup),
    ...expectingFor(given),
    ...registrationVoice(registrationOpening),
    ...walkAskFields(given, progress),
    ...(progress.holdOffers === true ? { holdOffers: true } : {}),
    ...statedFindFacts(given),
  };
  const retryStoredFind = storedNamedFindUnfinished(given, findSearched);
  const findTown = session.firstTouch?.place?.city || session.firstTouch?.place?.areaCoarse || null;
  const findAges = session.collected.children.flatMap((child) =>
    child.ageMonths == null ? [] : [child.ageMonths],
  );
  const storedFind = latestFindBody.trim().length > 0 || progress.findSearched === true;
  const findTurn = { retryStoredFind, findTown, findAges, storedFind };
  const speakOptions = {
    // A card rides only the ask for its own connector, and only the first time.
    linkFollows: (judged: FriendStep) =>
      progress.holdOffers !== true &&
      ((judged === 'email' && !progress.emailOffered) ||
        (judged === 'calendar' && !progress.calendarOffered) ||
        (judged === 'google' && !progress.googleOffered)),
    linkAbove:
      (gap === 'gmail' && progress.emailOffered === true) ||
      (gap === 'calendar' && progress.calendarOffered === true) ||
      (gap === 'google' && progress.googleOffered === true),
    pageScope: familyId,
    pageTrace: pageTraceFrom(ctx, inbound),
    // Once this turn's map went, the inbound row is the walk's: the router cannot take it.
    ...(alreadyRecorded
      ? {}
      : {
          replyDiscardedWhen: (capture: OnboardingCapture) =>
            walkHandOffFrom(capture, linkIsOut) !== null,
        }),
  };
  const drafted = await friendSpeak(
    deps,
    { transcript: heardTranscript, door: ctx.pipe, session, database },
    friendFields(step, language, friendAddress(ctx), coldFields),
    {
      ...speakOptions,
      // First speak only. The second speak is judged in full.
      proseHeldWhen: (capture) =>
        findReplacesFirstSpeak({ ...findTurn, capture, activityOffer: false }),
    },
  );
  let spoken = await withLinkedActivity(database, drafted, {
    parentWords: inbound.body,
    earlier: [],
    offeredPages: officialPages(progress.findBody),
    familyId,
    parentUserId: userId,
    language: drafted.capture.language ?? language,
    now,
    timeZone: timeZone ?? null,
    childName:
      drafted.capture.children.find((child) => child.name)?.name ??
      session.collected.children.find((child) => child.name)?.name ??
      null,
  });
  const handOff = alreadyRecorded ? null : walkHandOffFrom(spoken.capture, linkIsOut);
  if (handOff) {
    const pending = offerStops.get(inbound);
    if (pending) {
      offerStops.delete(inbound);
      if (optOutHoldUntilStopCommitsEnabled()) {
        await releaseUncommittedStop(database, {
          phoneHash: phoneBlindIndex(args.phoneE164),
          providerMessageId: inbound.providerId,
        });
      }
    }
    return { status: 'ignored', reason: 'no_open_conversation', walkHandOff: handOff };
  }
  const offerStop = offerStops.get(inbound);
  if (offerStop) {
    offerStops.delete(inbound);
    const declinedOffer =
      spoken.capture.stopAsking !== true &&
      (spoken.capture.connectGoogle === false || spoken.capture.googleLater === true);
    if (!declinedOffer) {
      return stopThenReleaseHold(
        database,
        {
          phoneE164: args.phoneE164,
          inbound,
          session,
          now,
          providerAnswered: inbound.providerAnsweredKeyword === 'stop',
          confirmation: stopConfirmationOf(offerStop),
        },
        deps,
        optOutHoldUntilStopCommitsEnabled() ? 'kept_for_stop' : 'ok',
      );
    }
    if (optOutHoldUntilStopCommitsEnabled()) {
      await releaseUncommittedStop(database, {
        phoneHash: phoneBlindIndex(args.phoneE164),
        providerMessageId: inbound.providerId,
      });
    }
  }
  if (!alreadyRecorded && (await handedOff())) return { status: 'duplicate' };
  // A yes to the one Google link is that card. The activity is kept, and the
  // find waits, so this turn still sends the card instead of a second draft.
  let runsFind = findReplacesFirstSpeak({
    ...findTurn,
    capture: spoken.capture,
    activityOffer: spoken.activityOffer === true,
  });
  // Hold asked with activityOffer false, before withLinkedActivity. If an offer
  // did not take the turn and the find will not replace this draft, judge it
  // before anything can send it.
  if (
    !runsFind &&
    spoken.activityOffer !== true &&
    findReplacesFirstSpeak({
      ...findTurn,
      capture: drafted.capture,
      activityOffer: false,
    })
  ) {
    const judged = await friendSpeak(
      deps,
      { transcript: heardTranscript, door: ctx.pipe, session, database },
      friendFields(step, language, friendAddress(ctx), coldFields),
      speakOptions,
    );
    spoken = await withLinkedActivity(database, judged, {
      parentWords: inbound.body,
      earlier: [],
      offeredPages: officialPages(progress.findBody),
      familyId,
      parentUserId: userId,
      language: judged.capture.language ?? language,
      now,
      timeZone: timeZone ?? null,
      childName:
        judged.capture.children.find((child) => child.name)?.name ??
        session.collected.children.find((child) => child.name)?.name ??
        null,
    });
    runsFind = findReplacesFirstSpeak({
      ...findTurn,
      capture: spoken.capture,
      activityOffer: spoken.activityOffer === true,
    });
  }
  if (runsFind) spoken = withoutHeldProse(spoken);
  const firstNamed = acceptCatalogKeywords([
    ...(spoken.capture.findAsk ? [spoken.capture.findAsk] : []),
    ...(spoken.capture.findKeywords ?? []),
  ]);
  let findKeywords = keywordsForFind(spoken.capture, given, retryStoredFind);
  let findAsk = findKeywords[0] ?? null;
  const findWindow = findWindowFor(spoken.capture, given, retryStoredFind);
  // Clear only when the first speak of a new search left the interest empty.
  // An off-topic turn, a pending retry, and the second speak keep what is stored.
  const clearFindInterest =
    runsFind &&
    !retryStoredFind &&
    firstNamed.length === 0 &&
    Boolean(given?.findAsk || (given?.findKeywords?.length ?? 0) > 0);
  if (clearFindInterest) {
    findKeywords = [];
    findAsk = null;
  }
  const findGiven: FirstTouchGiven | null | undefined =
    clearFindInterest && given ? { ...given, findAsk: undefined, findKeywords: undefined } : given;
  // Age and a city are enough. A named activity narrows the live search; it is
  // not required before the first class. A stored find is searched again only
  // when this turn named an activity, a window, a neighbourhood, or a constraint,
  // or when the last named search did not finish.
  if (runsFind) {
    const findInput = {
      finder: deps.weekFinder ?? null,
      town: findTown,
      near: findAreaFor(spoken.capture, given, findTown),
      keyword: findAsk,
      keywords: findKeywords,
      window: findWindow,
      exclude: findExcludeFor(spoken.capture, given),
      preferCheap: spoken.capture.findPreferCheap === true || given?.findPreferCheap === true,
      shortCommitment:
        spoken.capture.findShortCommitment === true || given?.findShortCommitment === true,
      preferTransit: spoken.capture.findPreferTransit === true || given?.findPreferTransit === true,
      timeOfDay: findTimeOfDayFor(spoken.capture, given),
      day: findDayFor(spoken.capture, given, findWindow),
      maxPrice: findMaxPriceFor(spoken.capture, given),
      avoidMidday: spoken.capture.findAvoidMidday === true || given?.findAvoidMidday === true,
      offered: progress.offeredFinds ?? [],
      tooFar: spoken.capture.findTooFar === true,
      priorFindLines: linesOfFind(progress.findBody),
      priorReply: session.transcript
        .filter((entry) => entry.direction === 'out')
        .map((entry) => entry.body),
      ageMonths: findAges,
      now,
      timeZone,
      householdNames: session.collected.children.flatMap((child) =>
        child.name ? [child.name] : [],
      ),
    };
    let found = await runNamedFind(findInput);
    // The lane already retries once. A not_grounded miss can still land on the
    // next look, which is how a later turn found the same July camps.
    if (found.lines.length === 0 && found.status === 'unavailable') {
      found = await runNamedFind(findInput);
    }
    const second = await friendSpeak(
      deps,
      { transcript: heardTranscript, door: ctx.pipe, session, database },
      friendFields(step, language, friendAddress(ctx), {
        ...coldFields,
        ...statedFindFacts(findGiven, spoken.capture, clearFindInterest),
        checklist: checklistAfter(checklist, spoken.capture),
        findLines: found.lines,
        findGroups: [],
        ...(findAreaFor(spoken.capture, given, findTown)
          ? { findArea: findAreaFor(spoken.capture, given, findTown) }
          : {}),
        ...(found.search ? { search: found.search } : {}),
        ...(found.pending ? { findPending: true } : {}),
        ...(found.catalogOutside ? { catalogOutside: found.catalogOutside } : {}),
      }),
      speakOptions,
    );
    spoken = { ...second, capture: mergeCaptures(spoken.capture, second.capture) };
    if (clearFindInterest) {
      spoken = {
        ...spoken,
        capture: { ...spoken.capture, findAsk: undefined, findKeywords: [] },
      };
    }
    if (found.pending && found.subject) owedSubject = found.subject;
    const nextPages = findPagesFrom(found);
    catalogPages = nextPages;
    if (found.lines.length > 0) {
      latestFindBody = found.lines.join('\n');
      lines = found.lines;
    } else {
      // A new search that brought no lines is not the earlier find. Leaving those
      // lines would answer a later price question from a class they did not ask for.
      latestFindBody = '';
      lines = [];
    }
    // A pending named search is unfinished even when an earlier area find had
    // already set findSearched. The next text retries that named search.
    findSearched = !found.pending;
    const searchedHandOff = alreadyRecorded ? null : walkHandOffFrom(spoken.capture, linkIsOut);
    if (searchedHandOff) {
      return { status: 'ignored', reason: 'no_open_conversation', walkHandOff: searchedHandOff };
    }
  }
  const tookTheLink =
    coparentLink === true &&
    spoken.capture.coparentGroup === true &&
    spoken.capture.coparentGroupMode === 'link';
  if (spoken.capture.stopAsking) {
    const recorded =
      alreadyRecorded ?? (await recordInbound(database, ctx, inbound, session.transcript));
    const voiced = friendOutbound(spoken);
    if (voiced) {
      const resolved = placeFindPages(
        voiced,
        catalogPages,
        lines,
        priorOutboundBodies(session.transcript),
      );
      const body = tookTheLink ? `${resolved}\n${familyPageUrl()}` : resolved;
      const key = tookTheLink ? COPARENT_STEP_TEMPLATE_KEY : undefined;
      await sendAndRecord(database, ctx, body, deps, recorded.transcript, key);
    }
    const taken =
      tookTheLink && session.firstTouch && given
        ? {
            firstTouch: {
              ...session.firstTouch,
              given: { ...given, coparentGroup: true, coparentGroupMode: 'link' as const },
            },
          }
        : {};
    await saveSession(
      database,
      session,
      {
        ...taken,
        state: 'complete',
        closedAt: now,
        lastProviderId: inbound.providerId,
        ladderNext: null,
      },
      now,
    );
    return { status: 'first_touch', step: 'place_waiting' };
  }
  const stored = storedFromCapture(
    {
      children: session.collected.children,
      postalCode: session.collected.postalCode,
      place: null,
      parentName: given?.parentName ?? null,
      parentRole: given?.parentRole ?? null,
      connectCalendar: given?.connectCalendar ?? null,
      connectGmail: given?.connectGmail ?? null,
    },
    spoken.capture,
  );
  stored.collectedChildren = addAgesTheTextStated(
    stored.collectedChildren,
    readColdStartAges(inbound.body).children,
  );
  const mergedChildren = fillAgesFromDates(stored.collectedChildren, now);
  const agesChanged = childAgesChanged(
    session.collected.children,
    mergedChildren,
    spoken.capture.children,
  );
  const correctionThisTurn =
    threadOnboardingV2Enabled() &&
    spoken.capture.children.some(
      (child) => Boolean(child.corrects?.trim()) && Boolean(child.name?.trim()),
    );
  if (
    agesChanged ||
    childNamesChanged(session.collected.children, mergedChildren, spoken.capture.children) ||
    mergedChildren.length !== session.collected.children.length ||
    correctionThisTurn
  ) {
    await syncOnboardingChildren(
      database,
      familyId,
      session.collected.children,
      mergedChildren,
      now,
      spoken.capture.children,
    );
    // VIL-721. What the model just read about these kids, kept with where it came from.
    if (threadOnboardingV2Enabled()) {
      const keptBefore = pairPriorChildren(
        mergedChildren,
        session.collected.children,
        spoken.capture.children,
      );
      await keepKidProfiles(database, {
        familyId,
        parentUserId: userId,
        sessionId: session.id,
        children: mergedChildren.filter((child, index) => {
          const before = keptBefore[index];
          return child.name !== before?.name || child.ageMonths !== before?.ageMonths;
        }),
        heardIn: ctx.pipe.isGroup ? 'family' : 'one_to_one',
        now,
      });
    }
  }
  if (agesChanged) {
    const ageBefore = pairPriorChildren(
      mergedChildren,
      session.collected.children,
      spoken.capture.children,
    );
    const corrected = threadOnboardingV2Enabled()
      ? mergedChildren.find(
          (child, index) =>
            child.ageMonths != null && child.ageMonths !== ageBefore[index]?.ageMonths,
        )
      : mergedChildren.find(
          (child, index) =>
            child.ageMonths != null &&
            child.ageMonths !== session.collected.children[index]?.ageMonths,
        );
    if (corrected?.ageMonths != null) {
      await writeFact(
        database,
        ageCorrectionFact({
          familyId,
          parentUserId: userId,
          childId: null,
          ageMonths: corrected.ageMonths,
          now,
        }),
      );
    }
  }
  // stored.parentName has already dropped a kid's name read as the parent's.
  if (stored.parentName && stored.parentName !== given?.parentName) {
    await storeModelParentName(database, {
      familyId,
      parentUserId: userId,
      name: stored.parentName,
    });
  }
  await keepParentRole(database, { familyId, userId, guess: stored.parentRole });
  // VIL-721. What the kids do is a fact the parent stated: kept whether or not this
  // reply goes out, like their names. Only what this message added is written.
  const freshActivities = threadOnboardingV2Enabled()
    ? newActivities(given?.activities ?? [], spoken.capture.activities ?? [])
    : [];
  if (freshActivities.length > 0) {
    await keepKidActivities(database, {
      familyId,
      parentUserId: userId,
      sessionId: session.id,
      activities: freshActivities,
      heardIn: ctx.pipe.isGroup ? 'family' : 'one_to_one',
      now,
    });
  }
  // A reminder is written only when the reply that confirms it goes out.
  const written =
    lines.length > 0 && spoken.capture.scheduleAdds.length > 0 && friendOutbound(spoken)
      ? await writeScheduleAdds(database, {
          familyId,
          userId,
          sessionId: session.id,
          timeZone,
          adds: spoken.capture.scheduleAdds,
          lines,
          already: given?.scheduled ?? [],
        })
      : { scheduled: [], eventIds: [] };
  const nextGiven = givenFromStored(given, stored, spoken.capture, {
    scheduled: written.scheduled,
    kidsNameAsked: spoken.asksKidsName === true,
    clearFindInterest,
  });
  await recordOnboardingChoices(database, {
    familyId,
    userId,
    sessionId: session.id,
    prior: given,
    capture: spoken.capture,
    now,
    ...(timeZone ? { timeZone } : {}),
  });
  const parentIsKnown = nameKnown(nextGiven, needsName);
  const everyLineScheduled =
    lines.length > 0 &&
    lines.every((_line, index) =>
      (nextGiven?.scheduled ?? []).some((row) => row.line === index + 1),
    );
  const after: OnboardingChecklist = {
    postal: checklist.postal,
    kids: kidsKnown(mergedChildren, nextGiven),
    ages: agesKnown(mergedChildren, nextGiven),
    name: parentIsKnown,
    gmail: gmailAnswered(nextGiven),
    calendar: calendarAnswered(nextGiven),
    schedule: scheduleKnown(nextGiven, lines.length) || everyLineScheduled,
    coparent: coparentAnswered(nextGiven) || coparentMoot,
    ...threadV2Known(nextGiven, ctx.pipe.isGroup),
  };
  const next = onboardingMissing(after)[0];
  await rememberIntakeFindPages(database, familyId, catalogPages, now);
  const nextProgress: ColdStartProgress = {
    ...progress,
    findBody: latestFindBody,
    findSearched,
    findPages: catalogPages,
    ...(() => {
      const named = linesNamedInReply(friendOutbound(spoken) ?? '', lines);
      const offeredFinds = mergeOfferedKeys(progress.offeredFinds, named);
      return offeredFinds.length > 0 ? { offeredFinds } : {};
    })(),
    step: next === 'name' || next === 'kids' ? 'names' : 'follow',
    nameLineSent: parentIsKnown || next === 'name' || next === 'kids' || next == null,
    calendarAsked: after.calendar,
    emailAsked: after.gmail,
    lastAsk: lastAskAfterTurn(spoken.step, after, progress),
    // Lit. After any no, this reply and the next make no new connect or setup offer.
    holdOffers: heldAfterNo(spoken.capture),
  };
  // The number door recognises its answer by this key (coparent-invite.ts): a number may
  // answer the ask, or follow the reply that took their pick and closed the walk.
  const replyKey =
    coparentLink !== null && (spoken.step === 'coparent' || spoken.capture.coparentGroup === true)
      ? COPARENT_STEP_TEMPLATE_KEY
      : undefined;
  const recorded =
    alreadyRecorded ?? (await recordInbound(database, ctx, inbound, session.transcript));
  let voiced = friendOutbound(spoken);
  if (voiced) {
    voiced = placeFindPages(voiced, catalogPages, lines, priorOutboundBodies(session.transcript));
  }
  const noteAskOwed = (cardPending: boolean) => {
    const owes =
      spoken.asks ||
      owedSubject !== null ||
      cardPending ||
      spoken.capture.stopAsking === true ||
      next == null;
    if (owes) nextProgress.askOwed = undefined;
    else nextProgress.askOwed = true;
  };
  await pursueNewHouseholdGroup(
    database,
    {
      mode: spoken.capture.coparentGroupMode,
      familyId,
      parentUserId: userId,
      parentPhoneE164: dialableOrUnaddressed(inbound.from),
      now,
      inboundBody: inbound.body,
      ask: deps.consentAsk,
    },
    async (body) => {
      await sendAndRecord(database, ctx, body, deps, recorded.transcript);
    },
  );
  if (!voiced) {
    noteAskOwed(false);
    const coldPatch = {
      collected: { ...session.collected, children: mergedChildren },
      firstTouch: { ...withColdStart(session, language, nextProgress), given: nextGiven },
    };
    // A household-group line may already have gone. That send is a reply; a turn
    // that sent nothing is owed, and must not be recorded as a finished step.
    if (ctx.bubble > 0) {
      await saveSession(
        database,
        session,
        {
          lastProviderId: inbound.providerId,
          ...coldPatch,
        },
        now,
      );
      return { status: 'first_touch', step: 'find_sent' };
    }
    return leaveColdStartUnsent(
      database,
      { session, inbound, now },
      ctx,
      unsentReason(spoken),
      coldPatch,
    );
  }
  // Flag off: the number and phrase go under a yes. Flag on: the number alone, and
  // only when the model read an existing iMessage group. Never under the ask.
  const trailer = coparentTrailer(join, spoken.capture.coparentGroupMode);
  if (trailer && spoken.capture.coparentGroup === true) {
    voiced = `${voiced}\n${trailer}`;
  }
  const heldNow =
    intakeKatWalkEnabled() && (progress.holdOffers === true || connectorJustClosed(spoken.capture));
  // A card rides this reply only when the reply is about that connector: a
  // yes whose card has not gone out yet, or the ask itself. A reply written
  // for another step (the name, the schedule) carries no link.
  const askCard = heldNow
    ? null
    : spoken.step === 'email' && next === 'gmail' && !progress.emailOffered
      ? 'gmail'
      : spoken.step === 'calendar' && next === 'calendar' && !progress.calendarOffered
        ? 'gcal'
        : spoken.step === 'google' && next === 'google' && !progress.googleOffered
          ? 'google'
          : null;
  const wantedCard = pendingConnector(nextGiven, progress) ?? askCard;
  // The one link never goes into a group. The reply still does, and the card waits for
  // this parent's own thread. A card also waits for a reply with no page under it: it
  // carries the words alone.
  const cardWaits = (ctx.pipe.isGroup && wantedCard === 'google') || tookTheLink;
  const pending = cardWaits ? null : wantedCard;
  const googleOwedInOwnThread =
    ctx.pipe.isGroup &&
    threadOnboardingV2Enabled() &&
    (wantedCard === 'google' || !googleAnswered(nextGiven));
  let voicedOut = true;
  let sentMessageId: string | null = null;
  const deliverSpokenNow = async () => {
    const sent = await sendSpokenBubbles(
      database,
      ctx,
      voiced ?? '',
      deps,
      recorded.transcript,
      replyKey,
    );
    sentMessageId = sent.channelMessageId;
  };
  const deliverSpoken = async () => {
    if (spoken.signupAsk === true && !spoken.activityOffer)
      await withSignupAskSend(deliverSpokenNow);
    else await deliverSpokenNow();
  };
  if (pending === 'google') {
    // VIL-721. The one card: this reply, then one link for Gmail and the calendar. The
    // ledger's send class is CHECK-constrained (migration 0145), so the ask rides the
    // existing connector class; its own key keeps its declines and repeats apart.
    const gate = await gateOptionalAsk(database, {
      familyId,
      now,
      sendClass: 'calendar',
      askKey: 'google',
    });
    if (gate.allow) {
      const label = await sendGoogleConnectorCard(
        database,
        {
          familyId,
          parentUserId: userId,
          phoneE164: dialableOrUnaddressed(inbound.from),
          now,
          ridesReply: true,
          inGroup: ctx.pipe.isGroup,
          voice: voiced,
        },
        { transport: deps.transport, threadMessage: deps.threadMessage },
      );
      if (label === 'sent' || label === 'link_unconfirmed') {
        await recordOptionalAsk(database, {
          familyId,
          now,
          sendClass: 'calendar',
          askKey: 'google',
        });
        nextProgress.googleOffered = true;
      } else {
        console.info({ google: label }, 'onboarding-friend: google card not sent');
        if (label === 'already_sent') nextProgress.googleOffered = true;
      }
      // The ask rides its card or does not go: prose pointing at a link that never went is
      // a promise nothing backs, and the card's own key is what makes its retry safe.
      voicedOut = label === 'sent' || label === 'link_unconfirmed' || label === 'link_unsent';
    } else {
      console.info({ reason: gate.reason, ask: 'google' }, 'onboarding-friend: connector held');
      await deliverSpoken();
    }
  } else if (pending) {
    const provider = pending;
    const ask = provider === 'gmail' ? 'email' : 'calendar';
    const gate = await gateOptionalAsk(database, {
      familyId,
      now,
      sendClass: ask,
      askKey: ask,
    });
    let carried = false;
    if (gate.allow) {
      const cards = await sendYearConnectorCards(
        database,
        {
          familyId,
          parentUserId: userId,
          phoneE164: dialableOrUnaddressed(inbound.from),
          language,
          now,
          ridesReply: true,
          only: provider,
          voice: { [provider]: voiced },
        },
        { transport: deps.transport, threadMessage: deps.threadMessage },
      );
      const label = provider === 'gcal' ? cards.calendar : cards.gmail;
      if (label === 'sent') {
        await recordOptionalAsk(database, { familyId, now, sendClass: ask, askKey: ask });
        if (provider === 'gcal') nextProgress.calendarOffered = true;
        else nextProgress.emailOffered = true;
        carried = true;
      }
    } else {
      console.info({ reason: gate.reason, ask }, 'onboarding-friend: connector held');
    }
    if (!carried) await deliverSpoken();
  } else {
    await deliverSpoken();
  }
  if (spoken.capture.watchRef && voicedOut) {
    const page = catalogPages.find((item) => item.ref === spoken.capture.watchRef);
    if (!page) {
      console.error({ familyId }, 'intake: watch ref was not a find from this turn, nothing armed');
    } else if (!deps.armFindWatch) {
      console.error({ familyId }, 'intake: watch arm absent, nothing armed');
    } else {
      try {
        await deps.armFindWatch({
          familyId,
          parentUserId: userId,
          url: page.url,
          label: page.title,
          parentWords: inbound.body,
          pages: catalogPages.map((item) => ({ title: item.title, url: item.url })),
          channelMessageId: sentMessageId,
          now,
        });
      } catch (err) {
        console.error(
          { familyId, err: err instanceof Error ? err.name : 'unknown' },
          'intake: watch was not armed',
        );
      }
    }
  }
  if (owedSubject && voicedOut) {
    try {
      await recordActivityPromise(
        database,
        {
          familyId,
          promise: { subject: owedSubject, childId: null },
          channelMessageId: sentMessageId,
          askLanguage: language,
          now,
        },
        defaultActivityPromisePorts(),
      );
    } catch (err) {
      console.error(
        { err: err instanceof Error ? err.name : 'unknown' },
        'cold-start find: follow-up not recorded',
      );
    }
  }
  noteAskOwed(pending != null);
  if (voicedOut && spoken.step === 'schedule' && !spoken.capture.scheduleDone) {
    await recordOptionalAsk(database, {
      familyId,
      now,
      sendClass: 'logistics',
      askKey: 'schedule',
      ...(timeZone ? { timeZone } : {}),
    });
  }
  // A connector card is its own turn. The next ask rides the receipt or the next text.
  const cardOwed = tookTheLink && wantedCard !== null;
  const complete = next == null && !pending && !googleOwedInOwnThread && !cardOwed;
  const linkPages = voicedOut
    ? await sendAskedLinks(
        database,
        ctx,
        deps,
        recorded.transcript,
        spoken,
        progress.findBody,
        language,
      )
    : [];
  const heard = threadForNext(
    session.transcript,
    inbound.body,
    inbound.receivedAt.toISOString(),
    voicedOut ? voiced : null,
    now,
    spoken.asks,
    threadOnboardingV2Enabled() ? ctx.pipe : undefined,
    spoken.asksActivities === true || spoken.asksKidsName === true
      ? {
          ...(spoken.asksActivities === true ? { asksActivities: true } : {}),
          ...(spoken.asksKidsName === true ? { asksKidsName: true } : {}),
        }
      : undefined,
  );
  const door = threadOnboardingV2Enabled() ? ctx.pipe : undefined;
  const withLinks =
    door === undefined
      ? linkPages.map((page) => ({
          direction: 'out' as const,
          body: page,
          providerId: null,
          at: now.toISOString(),
        }))
      : linkPages.map((page) => ({
          direction: 'out' as const,
          body: page,
          providerId: null,
          at: now.toISOString(),
          inGroup: door.isGroup,
          chatId: door.chatId,
        }));
  if (spoken.activityOffer && voicedOut && sentMessageId != null) {
    nextProgress.findDelivered = true;
    if (spoken.offerId) {
      await stampIntakeOfferSend(database, {
        familyId,
        parentUserId: userId,
        offerId: spoken.offerId,
        channelMessageId: sentMessageId,
      });
    }
  }
  await saveSession(
    database,
    session,
    {
      lastProviderId: inbound.providerId,
      collected: { ...session.collected, children: mergedChildren },
      transcript: [...heard, ...withLinks],
      firstTouch: { ...withColdStart(session, language, nextProgress), given: nextGiven },
      ...(complete ? { state: 'complete' as const, closedAt: now, ladderNext: null } : {}),
    },
    now,
  );
  return { status: 'first_touch', step: 'find_sent' };
}

/**
 * A yes to Gmail or the calendar whose card has not gone out yet. Gmail first:
 * the calendar card follows the Gmail receipt (connected-notice.ts).
 */
function pendingConnector(
  given: FirstTouchGiven | null,
  progress: Pick<ColdStartProgress, 'emailOffered' | 'calendarOffered' | 'googleOffered'> | null,
): 'gmail' | 'gcal' | 'google' | null {
  // VIL-721. Lit, the walk has ONE link: no per-provider card goes from here, even if
  // a capture carried a per-provider yes.
  if (threadOnboardingV2Enabled()) {
    return given?.connectGoogle === true && !progress?.googleOffered ? 'google' : null;
  }
  if (given?.connectGmail === true && !progress?.emailOffered) return 'gmail';
  if (given?.connectCalendar === true && !progress?.calendarOffered) return 'gcal';
  return null;
}

async function continueColdStart(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  const outcome = await runColdStartTurn(database, args, deps);
  const familyId = args.session.familyId;
  const userId = args.session.userId;
  if (familyId && userId && args.session.firstTouch?.coldStart) {
    await finishCardWithinReplyBudget(
      retryFailedLinqContactCard(database, {
        familyId,
        parentUserId: userId,
        now: args.now,
        inbound: args.inbound,
      }),
    );
  }
  return outcome;
}

async function runColdStartTurn(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  const { session, inbound, now } = args;
  const progress = session.firstTouch?.coldStart;
  const familyId = session.familyId;
  const userId = session.userId;
  if (!progress || !familyId || !userId) {
    await saveSession(
      database,
      session,
      { state: 'complete', closedAt: now, lastProviderId: inbound.providerId, ladderNext: null },
      now,
    );
    return { status: 'ignored', reason: 'no_open_conversation' };
  }
  if (inbound.body.trim()) {
    try {
      await rememberVolunteeredBirthDates(database, {
        familyId,
        parentUserId: userId,
        text: inbound.body,
        now,
      });
    } catch (err) {
      console.warn(
        { reason: err instanceof Error ? err.name : 'unknown' },
        'intake: birth date not stored',
      );
    }
  }
  // An owed map is not a legacy pick question. The six-hour pick expiry must
  // not close the session before the map is retried.
  if (
    progress.findDelivered !== false &&
    coldStartQuestionIsStale(progress.step, lastTranscriptAt(session.transcript), now)
  ) {
    console.info(
      { stale: 'cold_start' },
      'cold-start: question is stale, handing the text to the coach',
    );
    await closeColdStartForCoach(database, session, inbound, now);
    return { status: 'ignored', reason: 'no_open_conversation' };
  }
  return friendColdTurn(database, args, deps);
}

function persistPlace(place: FirstTouchPlace): NonNullable<FirstTouchPersisted['place']> {
  return {
    kind: place.kind,
    areaCoarse: place.areaCoarse,
    postalCode: place.postalCode,
    municipality: place.municipality,
    city: place.city,
    ...(place.country ? { country: place.country } : {}),
    ...(place.countryCode ? { countryCode: place.countryCode } : {}),
    ...(place.province ? { province: place.province } : {}),
    ...(place.timezone ? { timezone: place.timezone } : {}),
    ...(place.currency ? { currency: place.currency } : {}),
  };
}

function samePlaceName(left: string, right: string): boolean {
  const fold = (value: string) =>
    value
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase();
  return fold(left) === fold(right);
}

/**
 * A large place already read from the text (Toronto) is not replaced by a
 * smaller town the model put in the city field (Leo, Indiana), unless the
 * parent named the province or state.
 */
async function keepLargePlace(
  place: FirstTouchPlace | null,
  incoming: FirstTouchPlace,
  region: string | null | undefined,
): Promise<FirstTouchPlace> {
  if (
    place?.kind === 'city' &&
    place.city &&
    place.countryCode &&
    incoming.city &&
    !samePlaceName(incoming.city, place.city) &&
    !region?.trim()
  ) {
    const prior = await soleLargeCensusPlace(place.city);
    const next = await soleLargeCensusPlace(incoming.city);
    if (prior && prior.country === place.countryCode && !next) return place;
  }
  return incoming;
}

async function withStatedPlace(
  capture: OnboardingCapture,
  place: FirstTouchPlace | null,
  children: readonly { name: string | null }[],
  parentText: string,
): Promise<FirstTouchPlace | null> {
  const cityAges = firstTextCityAgesForInbound();
  // A city field that is one of the children's names is the kid, not the town.
  // A cross street the model copied into city is not the town either.
  const named = capture.city && namesAChild(capture.city, children) ? null : capture.city;
  const city = named && cityOnlyAsCrossStreet(named, parentText) ? null : named;
  const stated = {
    postalCode: capture.postalCode,
    city,
    country: capture.country ?? null,
    region: capture.region ?? null,
  };
  if (intakeStatedPlaceEnabled()) {
    const resolved = await resolveStatedPlace(stated);
    if (resolved) return keepLargePlace(place, resolved, capture.region);
    if (!cityAges) return place;
  }
  if (!cityAges) return place;
  const cold = await resolveColdStartPlace(stated);
  if (!cold) return place;
  // A code in the same text is precision. It does not replace a city already read.
  if (cold.kind === 'postal' && !cold.city && place?.kind === 'city' && place.city) {
    return { ...place, postalCode: cold.postalCode ?? place.postalCode };
  }
  return keepLargePlace(place, cold, capture.region);
}

function intakeLocationFor(
  place: NonNullable<FirstTouchPersisted['place']> | FirstTouchPlace,
): IntakeLocation | null {
  return intakeLocationFromPlace(place);
}

/**
 * Where provisioning puts the family once the place item is settled: the stored
 * place's location, or none when the parent declined to give one. Null while the
 * place is still open. Both provision calls read only this, so a declined place
 * never holds a family back; whatever needs a place asks for one when it does.
 */
function settledLocation(
  place: FirstTouchPersisted['place'],
  given: Pick<FirstTouchGiven, 'placeDeclined'> | null,
): { location: IntakeLocation | null } | null {
  if (!placeSettled({ place, given })) return null;
  return { location: place ? intakeLocationFor(place) : null };
}

async function handleDetails(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  // With the friend voice and the first-touch walk both on, a pre-family session
  // is one conversation whatever state it was left in: the model reads the text
  // and writes the next ask. No unreadable door, no fixed region line.
  return friendOnboardingTurn(
    database,
    args,
    deps,
    !transcriptHasOutbound(args.session.transcript),
  );
}

/**
 * The children, every one of whose age we were actually told — or null when any was
 * left out. Null is the whole point: {@link ProvisionChild} has a non-null age, so a
 * child we know only the name of cannot reach provisioning at all, and no branch
 * downstream has to decide what date to invent for them.
 */
function withKnownAges(children: readonly ExtractedChild[], now: Date): ProvisionChild[] | null {
  const known: ProvisionChild[] = [];
  for (const child of children) {
    const provisioned = provisionChildFromExtracted(child, now);
    if (!provisioned) return null;
    known.push(provisioned);
  }
  return known;
}

/** Children whose age was actually told. Siblings still missing an age are left out. */
function knownAgeChildren(children: readonly ExtractedChild[], now: Date): ProvisionChild[] {
  const known: ProvisionChild[] = [];
  for (const child of children) {
    const provisioned = provisionChildFromExtracted(child, now);
    if (provisioned) known.push(provisioned);
  }
  return known;
}

function provisionChildFromExtracted(child: ExtractedChild, now: Date): ProvisionChild | null {
  const dateOfBirth = child.dateOfBirth ? acceptCalendarDate(child.dateOfBirth) : null;
  const ageMonths = child.ageMonths ?? (dateOfBirth ? ageInMonths(dateOfBirth, now) : null);
  const agePrecision = child.agePrecision ?? (dateOfBirth ? 'months' : null);
  if (ageMonths === null || agePrecision === null) return null;
  return {
    name: child.name,
    ageMonths,
    agePrecision,
    ...(dateOfBirth ? { dateOfBirth } : {}),
  };
}

/**
 * After an outbound on a 1:1 iMessage chat, share Hale's Name and Photo card
 * once per Toronto day for that chat. Linq will not show the card before that
 * outbound. A second bubble in this turn, SMS, and groups do not share. A
 * failure here is logged and does not fail the send that already landed.
 *
 * Before a family exists the claim is the session marker provisioning copies
 * onto parent_channels. After that, the channel row plus the audit chat id
 * are the day's claim.
 */
async function shareLinqCardAfterFirstOutbound(
  database: Database,
  ctx: SendContext,
  sent: { channel: string; chatId: string | null },
): Promise<void> {
  try {
    const chatId = sent.chatId;
    const claim = ctx.session.linqContactCardClaim;
    if (!chatId || sent.channel !== 'imessage' || ctx.pipe.isGroup) return;
    if (linqCardStarted.has(ctx.session)) return;
    if (linqContactCardShareBlocked(claim, chatId, ctx.now)) return;
    linqCardStarted.add(ctx.session);
    const sameDay =
      claim?.at != null && haleContactCardDay(new Date(claim.at)) === haleContactCardDay(ctx.now);

    if (ctx.session.familyId && ctx.session.userId) {
      const shared = await shareHaleContactCardOnce(database, {
        familyId: ctx.session.familyId,
        parentUserId: ctx.session.userId,
        chatId,
        channel: 'imessage',
        isGroup: false,
        now: ctx.now,
      });
      if (
        shared.status === 'shared' ||
        (shared.status === 'not_sent' && shared.reason === 'already_shared')
      ) {
        ctx.session.linqContactCardClaim = {
          at: ctx.now.toISOString(),
          outcome: 'shared',
          chatId,
        };
      } else if (shared.status === 'not_sent' && shared.reason === 'share_refused') {
        ctx.session.linqContactCardClaim = {
          at: ctx.now.toISOString(),
          outcome: 'share_refused',
          chatId,
          code: shared.code,
        };
      } else if (shared.status === 'not_sent' && shared.reason === 'unreachable') {
        const attempts =
          (sameDay && claim?.outcome === 'unreachable' ? (claim.attempts ?? 1) : 0) + 1;
        ctx.session.linqContactCardClaim = {
          at: ctx.now.toISOString(),
          outcome: 'unreachable',
          chatId,
          code: 'unreachable',
          attempts,
        };
      }
      return;
    }

    const delivered = await deliverHaleLinqContactCard({
      chatId,
      familyId: null,
    });
    if (delivered.outcome.status === 'shared') {
      ctx.session.linqContactCardClaim = {
        at: ctx.now.toISOString(),
        outcome: 'shared',
        chatId,
      };
      return;
    }
    if (delivered.outcome.status === 'not_sent' && delivered.outcome.reason === 'share_refused') {
      ctx.session.linqContactCardClaim = {
        at: ctx.now.toISOString(),
        outcome: 'share_refused',
        chatId,
        code: delivered.outcome.code,
      };
      return;
    }
    if (delivered.outcome.status === 'not_sent' && delivered.outcome.reason === 'unreachable') {
      const attempts =
        (sameDay && claim?.outcome === 'unreachable' ? (claim.attempts ?? 1) : 0) + 1;
      ctx.session.linqContactCardClaim = {
        at: ctx.now.toISOString(),
        outcome: 'unreachable',
        chatId,
        code: 'unreachable',
        attempts,
      };
    }
  } catch (err) {
    console.warn(
      { err: err instanceof Error ? err.name : 'unknown' },
      'linq contact card: outbound share did not finish',
    );
  }
}

/**
 * Retry the Linq Name and Photo share when today's claim is open. Silent
 * either way: a share already recorded for this chat today returns without a
 * second POST and without a chat line. SMS and groups are not this moment.
 * The next Toronto day's first outbound shares again.
 */
async function shareFreshLinqContactCard(
  database: Database,
  args: {
    familyId: string;
    parentUserId: string;
    now: Date;
    inbound: Inbound;
  },
): Promise<'shown' | 'silent'> {
  const pipe = messagingPipe(args.inbound);
  if (pipe.channel === 'imessage' && pipe.chatId && args.inbound.isGroup !== true) {
    const shared = await shareHaleContactCardOnce(database, {
      familyId: args.familyId,
      parentUserId: args.parentUserId,
      chatId: pipe.chatId,
      channel: 'imessage',
      isGroup: false,
      now: args.now,
    });
    return shared.status === 'shared' ? 'shown' : 'silent';
  }
  return 'silent';
}

/**
 * The beats that used to wait for "cool". Same turn, in order: the year find
 * (already sent, its own bubble), then the name ask. French skips the English
 * name and sends the calendar card instead.
 *
 * The Linq card is not a bubble. It shares after an outbound, once per
 * Toronto day per chat. This ladder calls the share again only so a released
 * claim can still land today. A card already shared today is skipped.
 * Nothing here apologises or adds a line.
 */
async function sendPostYearFindLadder(
  database: Database,
  args: {
    familyId: string;
    parentUserId: string;
    phoneE164: string;
    language: ReplyLanguage | null;
    now: Date;
    inbound: Inbound;
    send: (body: string, templateKey: string) => Promise<unknown>;
  },
  deps: IntakeDeps,
): Promise<IntakeLadderStep> {
  await shareFreshLinqContactCard(database, {
    familyId: args.familyId,
    parentUserId: args.parentUserId,
    now: args.now,
    inbound: args.inbound,
  });
  const pipe = messagingPipe(args.inbound);
  const session = await loadOpenSessionByFamily(database, args.familyId);
  const asked = await askParentCallName(database, {
    familyId: args.familyId,
    parentUserId: args.parentUserId,
    language: args.language,
    send: args.send,
    friend: {
      deps,
      transcript: [],
      parentWords: args.inbound.body,
      address: pipe.isGroup ? 'vous' : 'tu',
      door: pipe,
      session,
      pageTrace: {
        familyId: args.familyId,
        phoneE164: args.phoneE164,
        providerMessageId: args.inbound.providerId,
      },
    },
  });
  // No voice, no fixed line: the ask is skipped and the ladder moves on.
  return asked ? 'name_reply' : 'gmail';
}

async function provision(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
  gathered: {
    collected: IntakeCollected;
    children: ProvisionChild[];
    /** Null when the parent declined to give a place: no find runs, nothing is nearby. */
    location: IntakeLocation | null;
    transcript: TranscriptEntry[];
    /**
     * VIL-943. Undefined when this turn has not asked the page yet (no postal
     * until the reply was read). Null when it asked and there was nothing to
     * send. A hand was already sent; the map and the next ask must not say
     * the date is unposted.
     */
    registrationOpening?: RegistrationHand | null;
  },
): Promise<IntakeOutcome> {
  const { session, phoneE164, inbound, now } = args;
  const { location } = gathered;
  const firstInbound = gathered.transcript.find((e) => e.direction === 'in');

  const language = session.ladderLanguage ?? null;
  const cityAges = firstTextCityAgesForInbound();
  const discoveryOn = coldStartLadderEnabled() && session.firstTouch != null;
  const children = discoveryOn
    ? gathered.children.map((child) => ({ ...child, name: kidFirstName(child.name) }))
    : gathered.children;
  let familyId: string;
  let userId: string;
  if (session.familyId && session.userId) {
    familyId = session.familyId;
    userId = session.userId;
  } else {
    const provisioned = await provisionFromIntake(database, {
      phoneE164,
      phoneHash: session.phoneHash,
      children,
      location,
      sourceCode: session.sourceCode,
      firstMessage: firstInbound?.body ?? inbound.body,
      transcript: gathered.transcript,
      now,
      language,
      linqContactCardClaim: session.linqContactCardClaim,
    });
    familyId = provisioned.familyId;
    userId = provisioned.userId;
    // VIL-532: the channel row commits inside provisionFromIntake. Link the
    // session before radar / voice, which can throw, so a retry does not insert
    // a second SMS channel and does not leave the family unlinked.
    await saveSession(
      database,
      session,
      {
        collected: gathered.collected,
        familyId,
        userId,
      },
      now,
    );
  }

  const locationRequest = session.firstTouch?.locationRequest;
  if (locationRequest) {
    await database.insert(schema.auditLog).values({
      familyId,
      actor: userId,
      actionTaken: 'first_touch_location_requested',
      targetTable: 'sms_intake_sessions',
      targetId: session.id,
      after: {
        outcome: locationRequest.outcome,
        ...(locationRequest.code ? { code: locationRequest.code } : {}),
      },
    });
  }

  // From here the session HAS a family, so messages go straight to channel_messages —
  // the transcript it carried has just been replayed there.
  const provisioned: IntakeSession = { ...session, familyId, userId };
  const ctx = sendContext({ session: provisioned, phoneE164, inbound, now });

  deps.keepTyping?.();
  // No place, no find: nothing is searched and nothing nearby is said.
  // The city-ages path does not use the radar. Its civic fill is a catalog, and the first
  // text has to be one live pick.
  const radar =
    cityAges || !location?.timezone
      ? null
      : await deps.radar.compose({
          familyId,
          children: gathered.collected.children,
          areaCoarse: location.areaCoarse,
          place: await activityPlaceOfPostal(location.postalCode ?? location.areaCoarse),
          timeZone: location.timezone,
          language,
          ...(discoveryOn ? { activityMap: true } : {}),
        });
  if (!cityAges && !radar) {
    console.info(
      { outcome: location ? 'zone_unknown' : 'no_place' },
      location ? 'intake: provisioned without a zone' : 'intake: provisioned without a place',
    );
  }
  let weekLine: string | null = null;
  let weekUrl: string | null = null;
  let weekOutcome: 'found' | 'empty' | 'not_configured' | 'failed' | 'refused' | 'budget' | null =
    null;
  let weekPick: Awaited<ReturnType<typeof findOneThisWeek>>['pick'] = null;
  let resultsSent = false;
  const sentBodies = new Set<string>();
  for (const entry of gathered.transcript) {
    if (entry.direction !== 'out') continue;
    const body = entry.body.trim();
    if (!body) continue;
    sentBodies.add(body);
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) sentBodies.add(trimmed);
    }
  }
  const placeLabel =
    session.firstTouch?.place?.city ||
    session.firstTouch?.place?.areaCoarse ||
    location?.areaCoarse ||
    null;
  if (cityAges) {
    // One week find. Lit stores the line for a later turn and does not send it
    // on the reply that first knows the kids. The other walk delivers it.
    const stored = session.firstTouch?.place;
    if (stored && location && threadOnboardingV2Enabled()) {
      // The week line is not spoken on its own. The live find below runs once
      // the city and an age are known, including when no activity was named.
      weekOutcome = null;
    } else if (stored && location && session.firstTouch?.coldStart?.findSearched === true) {
      // The ages-wait turn already showed this week's pick. Keep that shown
      // line. A new search can return a different class, and its link or offer
      // would then disagree with the text they already have.
      const shownBody = session.firstTouch.coldStart.findBody.trim();
      weekLine = shownBody || null;
      weekUrl = null;
      weekOutcome = shownBody ? 'found' : 'empty';
      weekPick = null;
      resultsSent = true;
    } else if (stored && location) {
      deps.keepTyping?.();
      const given = session.firstTouch?.given ?? null;
      const lead = await runFindLead({
        find: findOneThisWeek({
          finder: deps.weekFinder ?? null,
          place: stored as FirstTouchPlace,
          ageMonths: gathered.children.map((child) => child.ageMonths),
        }),
        budgetMs: FIND_LEAD_BUDGET_MS,
        ...(deps.findLeadClock ? { clock: deps.findLeadClock } : {}),
        keepTyping: () => deps.keepTyping?.(),
        deferFastPath: true,
        hasLine: (week) => week.outcome === 'found' && Boolean(week.line),
        isEmpty: (week) => week.outcome === 'empty',
        known: async () => {
          const nameKnown = Boolean(given?.parentName) || given?.nameDeclined === true;
          const checklist: OnboardingChecklist = {
            postal: true,
            kids: kidsKnown(gathered.collected.children, given),
            ages: true,
            name: nameKnown,
            gmail: gmailAnswered(given),
            calendar: calendarAnswered(given),
            schedule: false,
            coparent: false,
            ...threadV2Known(given, ctx.pipe.isGroup),
          };
          const step = friendStepForGap(onboardingMissing(checklist)[0], false);
          const shown = await friendSpeak(
            deps,
            { transcript: gathered.transcript, door: ctx.pipe, session: ctx.session, database },
            friendFields(step, language, friendAddress(ctx), {
              placeLabel,
              agesLabel: summarizeChildren(gathered.collected.children),
              ageMonths: children.map((child) => child.ageMonths),
              children: friendChildren(children),
              parentName: given?.parentName ?? null,
              parentRole: given?.parentRole ?? null,
              checklist,
              ...expectingFor(given),
              parentWords: inbound.body,
              findLines: [],
              listKind: 'none',
            }),
            { pageScope: familyId, pageTrace: pageTraceFrom(ctx, inbound) },
          );
          const text = friendOutbound(shown);
          return text ? [text] : [];
        },
        composeResults: async (week) => {
          if (!week.line) return [];
          const shown = await friendSpeak(
            deps,
            { transcript: gathered.transcript, door: ctx.pipe, session: ctx.session, database },
            friendFields('find_show', language, friendAddress(ctx), {
              placeLabel,
              agesLabel: summarizeChildren(gathered.collected.children),
              ageMonths: children.map((child) => child.ageMonths),
              children: friendChildren(children),
              parentWords: inbound.body,
              findLines: [week.line],
              findGroups: [{ category: 'learning_sports_arts', lines: [week.line] }],
            }),
            { pageScope: familyId, pageTrace: pageTraceFrom(ctx, inbound) },
          );
          if (shown.source === 'unsent') return [];
          const bubbles = shown.bubbles.map((bubble) => bubble.trim()).filter(Boolean);
          if (week.url) bubbles.push(week.url);
          return bubbles;
        },
        composeEmpty: async () => {
          const shown = await friendSpeak(
            deps,
            { transcript: gathered.transcript, door: ctx.pipe, session: ctx.session, database },
            friendFields('find_empty', language, friendAddress(ctx), {
              placeLabel,
              agesLabel: summarizeChildren(gathered.collected.children),
              ageMonths: children.map((child) => child.ageMonths),
              children: friendChildren(children),
              parentWords: inbound.body,
              findLines: [],
              listKind: 'none',
            }),
            { pageScope: familyId, pageTrace: pageTraceFrom(ctx, inbound) },
          );
          const text = friendOutbound(shown);
          return text ? [text] : [];
        },
        deliver: async (bubbles) => {
          for (const bubble of bubbles) {
            const text = unseenBubble(sentBodies, bubble);
            if (!text) continue;
            await sendAndRecord(database, ctx, text, deps, []);
          }
        },
      });
      const week = lead.value;
      if (week) {
        weekLine = week.line;
        weekUrl = week.url;
        weekOutcome = week.outcome;
        weekPick = week.pick;
      }
      resultsSent = lead.resultsSent;
    } else {
      console.info(
        { outcome: location ? 'no_stored_place' : 'no_place' },
        'intake: city-ages week find skipped',
      );
    }
  }
  const findTown =
    session.firstTouch?.place?.city ||
    session.firstTouch?.place?.areaCoarse ||
    location?.areaCoarse ||
    null;
  const findAges = gathered.children.flatMap((child) =>
    child.ageMonths == null ? [] : [child.ageMonths],
  );
  const askedFind =
    threadOnboardingV2Enabled() &&
    Boolean(
      session.firstTouch?.given?.findAsk ||
        (session.firstTouch?.given?.findKeywords?.length ?? 0) > 0 ||
        acceptCatalogWindow(session.firstTouch?.given?.findWindow),
    );
  // City and an age are enough for the live search. A named activity is not.
  const areaFind =
    threadOnboardingV2Enabled() && !askedFind && Boolean(findTown) && findAges.length > 0;
  const namedFind =
    askedFind || areaFind
      ? await runNamedFind({
          finder: deps.weekFinder ?? null,
          town: findTown,
          near:
            session.firstTouch?.given?.findArea ||
            session.firstTouch?.place?.city ||
            session.firstTouch?.place?.areaCoarse ||
            null,
          keyword: askedFind ? (session.firstTouch?.given?.findAsk ?? null) : null,
          keywords: askedFind ? (session.firstTouch?.given?.findKeywords ?? []) : [],
          window: acceptCatalogWindow(session.firstTouch?.given?.findWindow),
          exclude: session.firstTouch?.given?.findExclude ?? [],
          preferCheap: session.firstTouch?.given?.findPreferCheap === true,
          shortCommitment: session.firstTouch?.given?.findShortCommitment === true,
          preferTransit: session.firstTouch?.given?.findPreferTransit === true,
          timeOfDay: session.firstTouch?.given?.findTimeOfDay ?? null,
          day:
            session.firstTouch?.given?.findDay ??
            acceptFindDay(
              windowWeekdayName(acceptCatalogWindow(session.firstTouch?.given?.findWindow)),
            ),
          maxPrice: session.firstTouch?.given?.findMaxPrice ?? null,
          avoidMidday: session.firstTouch?.given?.findAvoidMidday === true,
          offered: session.firstTouch?.coldStart?.offeredFinds ?? [],
          priorFindLines: linesOfFind(session.firstTouch?.coldStart?.findBody ?? ''),
          priorReply: session.transcript
            .filter((entry) => entry.direction === 'out')
            .map((entry) => entry.body),
          ageMonths: findAges,
          now,
          timeZone: location?.timezone ?? null,
          householdNames: gathered.collected.children.flatMap((child) =>
            child.name ? [child.name] : [],
          ),
        })
      : null;
  const namedLines = namedFind?.lines ?? [];
  const findBody =
    namedLines.length > 0
      ? namedLines.join('\n')
      : cityAges
        ? (weekLine ?? '')
        : (radar?.message ?? '');
  const findLines =
    namedLines.length > 0
      ? namedLines
      : cityAges
        ? weekLine
          ? [weekLine]
          : []
        : linesOfFind(findBody);
  let outboundBody = findBody;
  let outboundAsked = false;
  let outboundAsksActivities = false;
  let outboundAsksKidsName = false;
  let outboundKey: string | undefined = radar?.weekendPickOffered
    ? INTAKE_RADAR_WEEKEND_PICK_TEMPLATE_KEY
    : undefined;
  let askUnsent: FriendFallback | null = null;
  let registrationSent = false;
  /** The transcript after the opening went out, with those bubbles marked. */
  let registrationTranscript: TranscriptEntry[] | null = null;
  let friendCold: ColdStartProgress | null = null;
  let connectorSent = false;
  // VIL-721. The one Google card reached the parent with its link (or already had).
  let googleCardOut = false;
  let mapOwed: 'unsent' | 'send_failed' | null = null;
  let mapDelivered = false;
  {
    const given = session.firstTouch?.given ?? null;
    if (given?.parentName) {
      await storeModelParentName(database, {
        familyId,
        parentUserId: userId,
        name: given.parentName,
      });
    }
    await keepParentRole(database, { familyId, userId, guess: given?.parentRole });
    // VIL-721. The kids' names and ages the model read, and anything they do that the
    // parent said before the family existed, kept now that there is a family to keep
    // them on. A miss is named and logged there.
    if (threadOnboardingV2Enabled()) {
      await keepKidProfiles(database, {
        familyId,
        parentUserId: userId,
        sessionId: session.id,
        children,
        heardIn: ctx.pipe.isGroup ? 'family' : 'one_to_one',
        now,
      });
    }
    if (threadOnboardingV2Enabled() && (given?.activities?.length ?? 0) > 0) {
      await keepKidActivities(database, {
        familyId,
        parentUserId: userId,
        sessionId: session.id,
        activities: given?.activities ?? [],
        heardIn: ctx.pipe.isGroup ? 'family' : 'one_to_one',
        now,
      });
    }
    const empty = findLines.length === 0;
    const nameKnown = Boolean(given?.parentName) || given?.nameDeclined === true;
    const coparentLink = await coparentLinkAtStep(database, {
      familyId,
      linkCanGo: ctx.pipe.channel === 'imessage',
    });
    const checklist: OnboardingChecklist = {
      postal: true,
      kids: kidsKnown(gathered.collected.children, given),
      ages: true,
      name: nameKnown,
      gmail: gmailAnswered(given),
      calendar: calendarAnswered(given),
      schedule: empty,
      coparent: false,
      ...threadV2Known(given, ctx.pipe.isGroup),
    };
    const gap = onboardingMissing(checklist)[0];
    let registrationOpening = gathered.registrationOpening;
    if (registrationOpening === undefined) {
      registrationOpening = await intakeRegistrationOpening(deps, {
        parentWords: inbound.body,
        postalCode: gathered.collected.postalCode,
        city: session.firstTouch?.place?.city ?? null,
        language,
        now,
        familyId,
        parentUserId: userId,
        alreadySent: registrationAlreadySent(gathered.transcript),
      });
      if (registrationOpening) {
        const sent = await sendIntakeRegistration(
          database,
          ctx,
          registrationOpening.body,
          deps,
          gathered.transcript,
        );
        registrationTranscript = sent.transcript;
        registrationSent = true;
      }
    }
    const common = {
      placeLabel,
      ...(given?.findArea ? { findArea: given.findArea } : {}),
      agesLabel: summarizeChildren(gathered.collected.children),
      ageMonths: children.map((child) => child.ageMonths),
      children: friendChildren(children),
      parentName: given?.parentName ?? null,
      parentRole: given?.parentRole ?? null,
      checklist,
      // Dated facts need the family's own clock. No zone: none is read, and none is guessed.
      ...(location?.timezone ? { now, timeZone: location.timezone } : {}),
      ...(coparentLink === null ? {} : { coparentLink }),
      ...kidActivitiesFor(given, ctx.pipe.isGroup),
      ...expectingFor(given),
      ...registrationVoice(registrationOpening),
      ...statedFindFacts(given),
    };
    // Flag off: the map, as two or three bubbles with no question, then the next
    // ask as its own message. Both are written at once so this turn costs one
    // model round-trip, not two; the sends stay in order.
    // Lit (VIL-957): no program list on this reply. The lines stay on the session
    // for a later turn, and this reply is not marked owed, so the next text does
    // not dump the wall.
    const thread = gathered.transcript;
    const step: FriendStep =
      cityAges && weekOutcome === 'empty'
        ? 'find_empty'
        : gap === 'name' && empty && discoveryOn && radar
          ? 'find_empty'
          : friendStepForGap(gap, false);
    const groups = (
      radar?.groups && radar.groups.length > 0
        ? radar.groups
        : [{ category: 'learning_sports_arts' as const, lines: findLines }]
    ).map((group) => ({
      category: group.category,
      lines: [...group.lines],
      ...('pages' in group && group.pages ? { pages: [...group.pages] } : {}),
    }));
    const holdListings = threadOnboardingV2Enabled();
    const [map, spoken] = await Promise.all([
      !holdListings && (discoveryOn || (cityAges && weekOutcome === 'found')) && !empty
        ? friendSpeak(
            deps,
            { transcript: thread, door: ctx.pipe, session: ctx.session, database },
            friendFields('find_show', language, friendAddress(ctx), {
              ...common,
              parentWords: inbound.body,
              findLines,
              findGroups: groups,
            }),
            { pageScope: familyId, pageTrace: pageTraceFrom(ctx, inbound) },
          )
        : Promise.resolve(null),
      friendSpeak(
        deps,
        { transcript: thread, door: ctx.pipe, session: ctx.session, database },
        friendFields(step, language, friendAddress(ctx), {
          ...common,
          introduce: !discoveryOn && !cityAges && step === 'names',
          parentWords: inbound.body,
          findLines,
          listKind: 'none',
          ...(namedFind?.search ? { search: namedFind.search } : {}),
          ...(namedFind?.pending ? { findPending: true } : {}),
          ...(namedFind?.catalogOutside ? { catalogOutside: namedFind.catalogOutside } : {}),
        }),
        {
          linkFollows: (judged: FriendStep) =>
            judged === 'email' || judged === 'calendar' || judged === 'google',
          pageScope: familyId,
          pageTrace: pageTraceFrom(ctx, inbound),
        },
      ),
    ]);
    // A map that did not all land is owed, exactly as one the model could not write.
    // A find already shown on the ages-wait turn, or sent by the lead, is not
    // sent again. Record the offer.
    const offered = (radar?.groups?.flatMap((group) => group.picks ?? []) ?? []).map(withSourceUrl);
    if (resultsSent) {
      if (offered.length) await recordActivityOffers(database, familyId, offered, now);
      else if (cityAges && weekPick) {
        await recordActivityOffers(database, familyId, [withSourceUrl(weekPick)], now);
      }
    } else if (map?.source === 'unsent') mapOwed = 'unsent';
    else if (map) {
      const delivered = await sendMapBubbles(database, ctx, map.bubbles, deps, []);
      if (delivered !== 'delivered') mapOwed = 'send_failed';
      else {
        mapDelivered = true;
        if (offered.length) await recordActivityOffers(database, familyId, offered, now);
        else if (cityAges && weekPick) {
          await recordActivityOffers(database, familyId, [withSourceUrl(weekPick)], now);
        }
      }
    }
    const mapUnsent = mapOwed != null;
    if (!resultsSent && cityAges && weekUrl && map && !mapUnsent) {
      await sendAndRecord(database, ctx, weekUrl, deps, []);
    }
    outboundBody = mapUnsent ? '' : (friendOutbound(spoken) ?? '');
    if (outboundBody && namedFind) {
      outboundBody = placeFindPages(
        outboundBody,
        findPagesFrom(namedFind),
        namedFind.lines,
        priorOutboundBodies(session.transcript),
      );
    }
    outboundBody = unseenBubble(sentBodies, outboundBody) ?? '';
    if (!connectorSent && outboundBody.trim().length === 0) askUnsent = unsentReason(spoken);
    outboundAsked = !mapUnsent && spoken.asks;
    outboundAsksActivities = !mapUnsent && spoken.asksActivities === true;
    outboundAsksKidsName = !mapUnsent && spoken.asksKidsName === true;
    if (discoveryOn && (step === 'find_empty' || step === 'names')) {
      outboundKey = PARENT_NAME_ASK_TEMPLATE_KEY;
    }
    if (!discoveryOn && !cityAges) outboundKey = PARENT_NAME_ASK_TEMPLATE_KEY;
    const cardStep = spoken.step;
    if (cardStep === 'google' && outboundBody) {
      // VIL-721. The one card: the ask, then one link for Gmail and the calendar.
      const google = await sendGoogleConnectorCard(
        database,
        {
          familyId,
          parentUserId: userId,
          phoneE164: dialableOrUnaddressed(inbound.from),
          now,
          ridesReply: true,
          inGroup: ctx.pipe.isGroup,
          voice: outboundBody,
        },
        { transport: deps.transport, threadMessage: deps.threadMessage },
      );
      console.info({ google }, 'onboarding-friend: google card after the map');
      // The ask rides its card or does not go: prose pointing at a link that never
      // went is a promise nothing backs. A card that did not go leaves the ask open,
      // so the next turn writes it again with its link.
      connectorSent = true;
      googleCardOut =
        google === 'sent' || google === 'already_sent' || google === 'link_unconfirmed';
    } else if ((cardStep === 'calendar' || cardStep === 'email') && outboundBody) {
      const provider = cardStep === 'calendar' ? 'gcal' : 'gmail';
      await sendYearConnectorCards(
        database,
        {
          familyId,
          parentUserId: userId,
          phoneE164: dialableOrUnaddressed(inbound.from),
          language,
          now,
          ridesReply: true,
          only: provider,
          voice: { [provider]: outboundBody },
        },
        { transport: deps.transport, threadMessage: deps.threadMessage },
      );
      connectorSent = true;
    }
    if (discoveryOn || cityAges) {
      if (namedFind) {
        await rememberIntakeFindPages(database, familyId, findPagesFrom(namedFind), now);
      }
      friendCold = {
        step:
          step === 'names' ||
          step === 'find_empty' ||
          mapUnsent ||
          (cityAges && step === 'kids_names')
            ? 'names'
            : 'follow',
        group: ctx.pipe.isGroup,
        findBody,
        ...(namedFind && !namedFind.pending ? { findSearched: true } : {}),
        ...(namedFind ? { findPages: findPagesFrom(namedFind) } : {}),
        ...(() => {
          const named = linesNamedInReply(outboundBody, findLines);
          const offeredFinds = mergeOfferedKeys(session.firstTouch?.coldStart?.offeredFinds, named);
          return offeredFinds.length > 0 ? { offeredFinds } : {};
        })(),
        activity: null,
        day: null,
        nameLineSent: cityAges ? false : !mapUnsent,
        ...(mapUnsent ? { findDelivered: false } : {}),
        signupDateKnown: false,
        signupAsked: false,
        calendarAsked: calendarAnswered(given),
        emailAsked: gmailAnswered(given),
        ...(connectorSent && cardStep === 'calendar' ? { calendarOffered: true } : {}),
        ...(connectorSent && cardStep === 'email' ? { emailOffered: true } : {}),
        ...(googleCardOut ? { googleOffered: true } : {}),
        schoolMentioned: false,
      };
    }
  }
  // The year-find walk (discovery / city ages) saves an owed map and lets the next
  // text retry it. The plain ladder does not: an empty body used to be stored as an
  // outbound, lastProviderId was kept, and the turn returned provisioned. The parent
  // heard nothing, the retry read as a duplicate, and the thread stayed silent
  // (Preview f53056 and the 19:12 cluster, 2026-12-03).
  if (
    !discoveryOn &&
    !cityAges &&
    !connectorSent &&
    !registrationSent &&
    outboundBody.trim().length === 0
  ) {
    await forgetUnsentProvider(database, session.id, now);
    return { status: 'first_touch_unsent', reason: askUnsent ?? 'unusable' };
  }
  // Discovery used to keep going when the model wrote nothing: the family was saved
  // as awaiting_cold_start, an empty outbound was stored, and the turn returned
  // provisioned. The parent heard nothing, the retry read as a duplicate, and a later
  // "Hello?" took the same silent path. A map that is still owed is left for the next
  // text. Any other turn that sent nothing is unsent, so the retry and the sweep re-run it.
  const parentHeardProvision =
    connectorSent ||
    registrationSent ||
    resultsSent ||
    mapDelivered ||
    outboundBody.trim().length > 0;
  if ((discoveryOn || cityAges) && !parentHeardProvision && mapOwed == null) {
    const coldStart =
      friendCold ??
      ({
        step: 'pick',
        group: ctx.pipe.isGroup,
        findBody,
        activity: null,
        day: null,
        nameLineSent: false,
        signupDateKnown: false,
        signupAsked: false,
        calendarAsked: false,
        emailAsked: false,
        schoolMentioned: false,
      } satisfies ColdStartProgress);
    await saveSession(
      database,
      session,
      {
        collected: gathered.collected,
        transcript: markedLastInbound(registrationTranscript ?? gathered.transcript, 'unsent'),
        state: 'awaiting_cold_start',
        familyId,
        userId,
        lastProviderId: inbound.providerId,
        findWon: radar?.findWon ?? (cityAges && weekOutcome === 'found'),
        ladderNext: null,
        ladderLanguage: language,
        ...(session.firstTouch ? { firstTouch: { ...session.firstTouch, coldStart } } : {}),
      },
      now,
    );
    await forgetUnsentProvider(database, session.id, now);
    await reportIntakeStep(deps, 'intake_completed', session.id, {
      source_code: session.sourceCode,
      ...intakeShape(gathered.transcript, now),
    });
    return { status: 'first_touch_unsent', reason: askUnsent ?? 'unusable' };
  }
  const sent =
    connectorSent || outboundBody.trim().length === 0
      ? { transcript: [] as TranscriptEntry[], channelMessageId: null }
      : await sendSpokenBubbles(database, ctx, outboundBody, deps, [], outboundKey);

  // The find is its own bubble. A year-find with two or more titles, on the
  // Linq thread that just carried it, may ask which to look at first. That
  // poll is the one ask of this turn: the name (English) or the calendar card
  // (French) waits for the next inbound. Fewer than two titles, a flag that
  // is not exactly on, SMS, or a send that never asked — the ladder ask goes
  // out now, as before. The Linq card is not an ask.
  //
  // VIL-392 discovery session one stops here: receipt plus the find, then
  // silence. No name, calendar, gmail, co-parent, poll, or contact card.
  let ladderNext: IntakeLadderStep | null = null;
  // Friend voice makes the year bubble the name ask. A second ladder bubble
  // would be a second question in the same turn.
  if (!discoveryOn && !cityAges) {
    await shareFreshLinqContactCard(database, {
      familyId,
      parentUserId: userId,
      now,
      inbound,
    });
    ladderNext = 'name_reply';
  }

  // The find is the watch. There is no separate yes. The parent's own kids-and-postal
  // text is the verbatim. Consent is written before the stage flip (watch-consent.ts).
  // No place means no find, so nothing implies a watch and the stage stays put.
  if (radar || (cityAges && weekOutcome === 'found')) {
    await recordWatchConsent(
      database,
      {
        familyId,
        userId,
        granted: true,
        verbatimReply: inbound.body,
        interpretation: 'implied by the live find',
        channelMessageId: null,
        question: IMPLIED_WATCH_BASIS,
      },
      now,
    );
  }

  // The radar can be the first surface ever to tell this family about a health
  // checkpoint (VIL-238's third rung), and the 48h nudge is two days behind it. Marked
  // AFTER the send, against the row that carried it, so a compose that never left the
  // building suppresses nothing.
  //
  // The outcome is not branched on because there is nothing this turn can do with it —
  // the message is already with the parent — but it is never silent: a marker that did
  // not land is logged as "this checkpoint may be raised again", which is exactly what
  // a lost one costs (lib/health/told.ts).
  if (radar?.checkpointTold) {
    await recordCheckpointTold(database, {
      familyId,
      ref: radar.checkpointTold,
      channelMessageId: sent.channelMessageId,
    });
  }

  // MEM-10 · the forward beat is a promise with a clock on it, and until now the only
  // thing holding it was the hope that the 48h sweep would pick this family up. Written
  // against the row that carried it, for the same reason the told-marker is: a message
  // that never reached a transport put nobody in Hale's debt.
  //
  // Not branched on, for the same reason either: the parent already has the text. A
  // write that did not land is logged as "this debt is invisible", which is exactly what
  // a lost row costs (lib/commitments/ledger.ts).
  if (radar?.firstFindPromised) {
    await recordCommitment(database, {
      familyId,
      kind: 'first_find',
      summary: FIRST_FIND_BEAT,
      dueAt: new Date(now.getTime() + FIRST_FIND_DUE_HOURS * 3_600_000),
      channelMessageId: sent.channelMessageId,
    });
  }

  // A family that walked in from one of the founder's own posters, and the one message in
  // this product a person writes rather than Hale. The ping goes to HIS thread and carries
  // the poster and nothing else (rule #1); the offer it makes is registered on the
  // open-loops ledger in the same flow, so his YES resolves through the same reply-standing
  // primitives every other answer does (lib/channel/founder/ping.ts).
  //
  // Not branched on, for the reason the two writes above are not: this parent already has
  // their radar, and nothing this turn can do about a ping is worth losing them over. Every
  // way it can decline is a named outcome with the cost in the log (rule #11).
  await offerFounderWelcome(
    database,
    { newFamilyId: familyId, sourceCode: session.sourceCode, now },
    defaultFounderPingPorts(deps.transport, deps.consentAsk),
  );

  await saveSession(
    database,
    session,
    {
      collected: gathered.collected,
      transcript: [
        ...(registrationTranscript ?? gathered.transcript),
        ...(outboundBody.trim().length > 0
          ? [
              {
                direction: 'out' as const,
                body: outboundBody,
                providerId: null,
                at: now.toISOString(),
                ...(outboundAsked ? { asked: true } : {}),
                ...(outboundAsksActivities ? { asksActivities: true } : {}),
                ...(outboundAsksKidsName ? { asksKidsName: true } : {}),
              },
            ]
          : []),
      ],
      state: discoveryOn || cityAges ? 'awaiting_cold_start' : 'awaiting_ladder',
      familyId,
      userId,
      lastProviderId: inbound.providerId,
      findWon: radar?.findWon ?? (cityAges && weekOutcome === 'found'),
      ladderNext: discoveryOn || cityAges ? null : ladderNext,
      ladderLanguage: language,
      ...((discoveryOn || cityAges) && session.firstTouch
        ? {
            firstTouch: {
              ...session.firstTouch,
              ...(outboundAsksKidsName
                ? {
                    given: {
                      parentName: session.firstTouch.given?.parentName ?? null,
                      activityPick: session.firstTouch.given?.activityPick ?? null,
                      connectCalendar: session.firstTouch.given?.connectCalendar ?? null,
                      connectGmail: session.firstTouch.given?.connectGmail ?? null,
                      ...session.firstTouch.given,
                      kidsNameAsked: true,
                    },
                  }
                : {}),
              coldStart: friendCold ?? {
                step: 'pick',
                group: ctx.pipe.isGroup,
                findBody,
                activity: null,
                day: null,
                nameLineSent: false,
                signupDateKnown: false,
                signupAsked: false,
                calendarAsked: false,
                emailAsked: false,
                schoolMentioned: false,
              },
            },
          }
        : {}),
    },
    now,
  );
  // `source_code` is null when nobody handed out a card, and it stays ABSENT rather than
  // becoming a string like 'direct': buildEvent drops a null, and a bucket meaning "no
  // card" must not be able to look like a card that exists.
  await reportIntakeStep(deps, 'intake_completed', session.id, {
    source_code: session.sourceCode,
    ...intakeShape(gathered.transcript, now),
  });
  // The web funnel's other end of signup_started (the "Text Hale to start" click).
  // Distinct id is the hashed family — the same person IdentifyUser will use —
  // never the phone, never the intake session. Dark until WEB_ENABLED. Not
  // through deps.capture: tests stub that seam for intake_started/completed.
  // FUNNEL_ATTRIBUTION_ENABLED adds the card code and the signup date.
  const signup = signupFunnelExtras({ sourceCode: session.sourceCode, now });
  const props = { surface: 'sms', ...signup.properties };
  void captureWebEvent('signup_completed', hashFamilyId(familyId), props, signup.options).then(
    () => undefined,
    (err: unknown) => {
      console.warn('analytics: signup_completed not recorded', {
        err: err instanceof Error ? err.name : 'unknown',
      });
    },
  );
  return { status: 'provisioned', familyId, ...(mapOwed ? { mapOwed } : {}) };
}

/**
 * Give the first reply something true to say, and the 48h nudge something to find.
 *
 * A family that has existed for four milliseconds has no village candidates and no
 * civic placements, so the radar could only ever answer "still learning your area" —
 * the emptiest possible first impression, on the one message a stranger is guaranteed
 * to read. The web onboarding path already solved half of this (complete-onboarding
 * fires the same discovery trigger); intake never did either half.
 *
 * The split is by COST. The civic projection is pure DB work over rows the sweep wrote
 * days ago, so it runs INLINE and its output is visible to the radar composed one line
 * later. Discovery is a model call plus geocodes, far past a Linq webhook's budget,
 * so it runs in the background and pays off at the 48h nudge instead.
 *
 * VIL-260 · WS5 adds ONE coarse-area geocode to the inline half, and it does not move
 * that line: `radar.compose` on the very next statement already resolves the same FSA
 * through its weather port, so this is the same lookup on the same input rather than a
 * new class of cost. What it buys is that the FIRST radar a stranger ever reads is
 * distance-filtered like every later one — without it, a Scarborough family's opening
 * message could offer an Etobicoke storytime.
 *
 * Neither may fail the intake: a parent has already been provisioned by this point, and
 * a missing weekend suggestion is not worth losing them over (rule #8 boundary catch).
 */
async function handleWatchReply(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  const { session, inbound, now } = args;
  const ctx = sendContext(args);
  const recorded = await recordInbound(database, ctx, inbound, session.transcript);
  const language = session.ladderLanguage ?? session.firstTouch?.language ?? null;

  // The watch offer is retired under the friend voice: the find is the watch.
  // A session left waiting on it still gets an answer, written by the model,
  // and is closed so the next text reaches the family's own thread.
  const safety = await crisisReply(database, session, inbound, language, deps);
  if (safety) {
    await sendCrisisBody(database, ctx, deps, inbound, recorded.transcript, safety.body);
  } else {
    const body = await helpBody(
      database,
      deps,
      session,
      language,
      inbound.body,
      ctx.pipe,
      pageTraceFrom(ctx, inbound),
    );
    if (body) await sendAndRecord(database, ctx, body, deps, recorded.transcript);
  }
  await saveSession(
    database,
    session,
    { state: 'complete', closedAt: now, lastProviderId: inbound.providerId },
    now,
  );
  return { status: 'question_answered', source: safety ? 'safety' : 'composed' };
}

/**
 * One inbound, one ladder job. The year find already ended its own turn.
 * A physical emergency or a mental-health crisis is answered and does not
 * spend the beat.
 */
async function handleLadder(
  database: Database,
  args: { session: IntakeSession; phoneE164: string; inbound: Inbound; now: Date },
  deps: IntakeDeps,
): Promise<IntakeOutcome> {
  const { session, phoneE164, inbound, now } = args;
  const step = session.ladderNext;
  const familyId = session.familyId;
  const userId = session.userId;
  if (!step || !familyId || !userId) {
    console.error(
      { sessionId: session.id, state: session.state, step, hasFamily: Boolean(familyId) },
      'intake ladder: open session has no next step',
    );
    await saveSession(
      database,
      session,
      { state: 'complete', closedAt: now, lastProviderId: inbound.providerId, ladderNext: null },
      now,
    );
    return { status: 'ignored', reason: 'no_open_conversation' };
  }

  const language = session.ladderLanguage ?? null;
  const ctx = sendContext(args);
  const recorded = await recordInbound(database, ctx, inbound, session.transcript);

  const crisis = await crisisReply(database, session, inbound, language, deps);
  if (crisis) {
    await sendCrisisBody(database, ctx, deps, inbound, recorded.transcript, crisis.body);
    await saveSession(database, session, { lastProviderId: inbound.providerId }, now);
    return { status: 'question_answered', source: 'safety' };
  }

  let next: IntakeLadderStep | null = step;
  let closed = false;
  let heldForQuestion = false;
  let held: HealthHeld | undefined;

  // A question right after the find is answered first; the model decides whether
  // the parent's words are a question (offScriptReply returns null when not).
  const openOffScript = step === 'turtle' || step === 'name_reply';
  if (openOffScript) {
    const offScript = await offScriptReply(
      {
        parentWords: inbound.body,
        pendingAsk: '',
        children: session.collected.children,
        postalCode: session.collected.postalCode,
        city: session.firstTouch?.place?.city ?? null,
        placeTokens: sessionPlaceTokens(session),
        numberOrigin: { kind: 'texted_first', viaQr: sourceCodeIsQr(session.sourceCode) },
        language,
        alreadySent: registrationAlreadySent(recorded.transcript),
      },
      deps,
      inbound,
      { database, familyId, parentUserId: userId },
    );
    if (offScript) {
      if (offScript.body) {
        // A crisis reply is answered once the transport accepted it, never before (VIL-602):
        // the recovery pass then releases a held copy of this text with no second reply.
        if (offScript.crisis) await noteCrisisReplyLeaving(database, inbound.providerId, now);
        try {
          if (offScript.registration) {
            const sent = await sendIntakeRegistration(
              database,
              ctx,
              offScript.body,
              deps,
              recorded.transcript,
            );
            recorded.transcript = sent.transcript;
          } else if (offScript.crisis) {
            const parts = splitBlankLineBubbles(offScript.body);
            const bubbles = parts.length > 0 ? parts : [offScript.body];
            let transcript = recorded.transcript;
            for (const piece of bubbles) {
              const sent = await sendAndRecord(database, ctx, piece, deps, transcript);
              transcript = sent.transcript;
            }
            recorded.transcript = transcript;
          } else {
            await sendAndRecord(database, ctx, offScript.body, deps, recorded.transcript);
          }
          if (offScript.crisis) await noteCrisisReplySent(database, inbound.providerId, now);
        } catch (err) {
          if (offScript.crisis) {
            await releaseCrisisReply(database, inbound.providerId).catch((releaseErr: unknown) => {
              console.error(
                { err: releaseErr instanceof Error ? releaseErr.name : 'unknown' },
                'intake: crisis reply mark not released',
              );
            });
          }
          throw err;
        }
      }
      held = offScript.held;
      heldForQuestion = true;
    }
  }

  let registrationOpening: RegistrationHand | null = null;
  if (!heldForQuestion) {
    registrationOpening = await intakeRegistrationOpening(deps, {
      parentWords: inbound.body,
      postalCode: session.collected.postalCode,
      city: session.firstTouch?.place?.city ?? null,
      language,
      now,
      familyId,
      parentUserId: userId,
      alreadySent: registrationAlreadySent(recorded.transcript),
    });
    if (registrationOpening) {
      const sent = await sendIntakeRegistration(
        database,
        ctx,
        registrationOpening.body,
        deps,
        recorded.transcript,
      );
      recorded.transcript = sent.transcript;
    }
  }

  if (heldForQuestion) {
    next = step;
  } else if (step === 'turtle') {
    // A session parked here before the year-find turn sent the asks itself.
    next = await sendPostYearFindLadder(
      database,
      {
        familyId,
        parentUserId: userId,
        phoneE164,
        language,
        now,
        inbound,
        send: (body, templateKey) =>
          sendAndRecord(database, ctx, body, deps, recorded.transcript, templateKey),
      },
      deps,
    );
  } else if (step === 'name') {
    const asked = await askParentCallName(database, {
      familyId,
      parentUserId: userId,
      language,
      send: (body, templateKey) =>
        sendAndRecord(database, ctx, body, deps, recorded.transcript, templateKey),
      friend: {
        deps,
        transcript: recorded.transcript,
        parentWords: inbound.body,
        address: friendAddress(ctx),
        door: ctx.pipe,
        session: ctx.session,
        pageTrace: pageTraceFrom(ctx, inbound),
        ...(registrationOpening ? { registrationOpening } : {}),
      },
    });
    next = asked ? 'name_reply' : 'gmail';
  } else if (step === 'name_reply') {
    // The model reads the name (or a yes to the Google name) and writes the
    // Gmail ask in the same turn. Gmail first: the calendar card rides its receipt.
    const card = await sendLadderFriendCard(database, ctx, deps, {
      familyId,
      parentUserId: userId,
      phoneE164,
      language,
      now,
      inbound,
      transcript: recorded.transcript,
      provider: 'gmail',
      nameReply: true,
      ...(registrationOpening ? { registrationOpening } : {}),
    });
    if (!card.sent && !heldForQuestion && !registrationOpening) {
      return { status: 'first_touch_unsent', reason: card.reason ?? 'unusable' };
    }
    next = card.next;
  } else if (step === 'calendar' || step === 'gmail') {
    const card = await sendLadderFriendCard(database, ctx, deps, {
      familyId,
      parentUserId: userId,
      phoneE164,
      language,
      now,
      inbound,
      transcript: recorded.transcript,
      provider: step === 'calendar' ? 'gcal' : 'gmail',
      ...(registrationOpening ? { registrationOpening } : {}),
    });
    if (!card.sent && !heldForQuestion && !registrationOpening) {
      return { status: 'first_touch_unsent', reason: card.reason ?? 'unusable' };
    }
    next = card.next;
  } else {
    // This ask closes the walk, so the link's line goes under it: no later turn places it.
    const link = await coparentLinkAtStep(database, {
      familyId,
      linkCanGo: ctx.pipe.channel === 'imessage',
    });
    const moot = await coparentStepMoot(database, familyId, link);
    const join = link === null ? coparentJoinFor(ctx, language) : null;
    const spoken = await friendSpeak(
      deps,
      { transcript: recorded.transcript, door: ctx.pipe, session: ctx.session, database },
      friendFields(moot ? 'ack' : 'coparent', language, friendAddress(ctx), {
        parentWords: inbound.body,
        coparentJoin: join,
        ...(link === null ? {} : { coparentLink: link }),
        ...(link ? { coparentPage: moot ? ('on_pick' as const) : ('follows' as const) } : {}),
        ...registrationVoice(registrationOpening),
      }),
      {
        trailer: link ? null : coparentTrailer(join, null),
        pageTrace: pageTraceFrom(ctx, inbound),
      },
    );
    const reply = friendOutbound(spoken);
    const pageBelow = link && (!moot || spoken.capture.coparentGroupMode === 'link');
    const voiced = reply && pageBelow ? `${reply}\n${familyPageUrl()}` : reply;
    if (!voiced && !heldForQuestion && !registrationOpening) {
      return { status: 'first_touch_unsent', reason: unsentReason(spoken) };
    }
    if (voiced) {
      await sendAndRecord(
        database,
        ctx,
        voiced,
        deps,
        recorded.transcript,
        moot ? undefined : INTAKE_COPARENT_ASK_TEMPLATE_KEY,
      );
    }
    next = null;
    closed = true;
  }

  await saveSession(
    database,
    session,
    {
      state: closed ? 'complete' : 'awaiting_ladder',
      ...(closed ? { closedAt: now } : {}),
      lastProviderId: inbound.providerId,
      transcript: recorded.transcript,
      ladderNext: next,
      ladderLanguage: language,
    },
    now,
  );
  return { status: 'ladder_advanced', step, closed, ...(held ? { held } : {}) };
}

/**
 * The locked call-name line, its own bubble, in the same turn as the year find
 * and after the turtle card when that card shared.
 *
 * "What should I call you?" when there is no safe Google given name, and
 * "Can I call you {first}?" when there is. The composer is not called. A French
 * reply skips the English line. A parent who already has a name, or who was
 * already asked, is not asked again. A lookup that throws is logged and does
 * not hold the inbox or co-parent asks (rule #11).
 */
async function sendLadderFriendCard(
  database: Database,
  ctx: SendContext,
  deps: IntakeDeps,
  args: {
    familyId: string;
    parentUserId: string;
    phoneE164: string;
    language: ReplyLanguage | null;
    now: Date;
    inbound: Inbound;
    transcript: TranscriptEntry[];
    provider: 'gcal' | 'gmail';
    /** The text being answered is the reply to the name ask. Store what the model read. */
    nameReply?: boolean;
    /** Already sent this turn, when the page was read. */
    registrationOpening?: RegistrationHand;
  },
): Promise<{ next: IntakeLadderStep; sent: boolean; reason: FriendFallback | null }> {
  const step: FriendStep = args.provider === 'gcal' ? 'calendar' : 'email';
  const held = args.nameReply
    ? await loadParentCallName(database, {
        familyId: args.familyId,
        parentUserId: args.parentUserId,
      })
    : null;
  const spoken = await friendSpeak(
    deps,
    { transcript: args.transcript, door: ctx.pipe, session: ctx.session, database },
    friendFields(step, args.language, friendAddress(ctx), {
      parentWords: args.inbound.body,
      parentName: held ? safeGivenName(held.googleGivenName) : null,
      ...registrationVoice(args.registrationOpening),
    }),
    { linkFollows: true, pageTrace: pageTraceFrom(ctx, args.inbound) },
  );
  if (args.nameReply) {
    await keepLadderName(database, {
      familyId: args.familyId,
      parentUserId: args.parentUserId,
      capture: spoken.capture,
      heldGivenName: held ? safeGivenName(held.googleGivenName) : null,
    });
  }
  if (!friendOutbound(spoken)) {
    return {
      next: args.provider === 'gcal' ? 'calendar' : 'gmail',
      sent: false,
      reason: unsentReason(spoken),
    };
  }
  const cards = await sendYearConnectorCards(
    database,
    {
      familyId: args.familyId,
      parentUserId: args.parentUserId,
      phoneE164: dialableOrUnaddressed(args.inbound.from),
      language: args.language,
      now: args.now,
      ridesReply: true,
      only: args.provider,
      voice: { [args.provider]: friendOutbound(spoken) ?? spoken.prose },
    },
    { transport: deps.transport, threadMessage: deps.threadMessage },
  );
  const label = args.provider === 'gcal' ? cards.calendar : cards.gmail;
  if (label === 'sent' || label === 'already_sent') {
    return { next: args.provider === 'gmail' ? 'calendar' : 'coparent', sent: true, reason: null };
  }
  const retry = await friendSpeak(
    deps,
    { transcript: args.transcript, door: ctx.pipe, session: ctx.session, database },
    friendFields('link_retry', args.language, friendAddress(ctx), {
      parentWords: args.inbound.body,
      ...registrationVoice(args.registrationOpening),
    }),
    { pageTrace: pageTraceFrom(ctx, args.inbound) },
  );
  const retried = friendOutbound(retry);
  if (retried) {
    await sendAndRecord(database, ctx, retried, deps, args.transcript);
    return { next: args.provider === 'gcal' ? 'calendar' : 'gmail', sent: true, reason: null };
  }
  return {
    next: args.provider === 'gcal' ? 'calendar' : 'gmail',
    sent: false,
    reason: unsentReason(retry),
  };
}

async function askParentCallName(
  database: Database,
  args: {
    familyId: string;
    parentUserId: string;
    language: ReplyLanguage | null;
    send: (body: string, templateKey: string) => Promise<unknown>;
    friend?: {
      deps: IntakeDeps;
      transcript: TranscriptEntry[];
      parentWords: string;
      address: 'tu' | 'vous';
      door: TurnDoor;
      session?: IntakeSession | null;
      registrationOpening?: RegistrationHand;
      pageTrace?: UnsentPageTrace;
    };
  },
): Promise<boolean> {
  try {
    return await maybeSendParentCallName(
      database,
      {
        familyId: args.familyId,
        parentUserId: args.parentUserId,
        // Year-open (and a later earned watch reply) already chose this moment.
        // An empty first radar still asks here. A later find asks only if this did not.
        isWin: true,
        language: args.language,
      },
      async (decision) => {
        const friend = args.friend;
        if (!friend) {
          console.info({ ask: decision.kind }, 'intake: name ask has no voice; not sent');
          return false;
        }
        const spoken = await friendSpeak(
          friend.deps,
          {
            transcript: friend.transcript,
            door: friend.door,
            session: friend.session,
            database,
          },
          friendFields(
            decision.kind === 'confirm' ? 'name_confirm' : 'names',
            args.language,
            friend.address,
            {
              parentWords: friend.parentWords,
              parentName: decision.kind === 'confirm' ? decision.first : null,
              ...registrationVoice(friend.registrationOpening),
            },
          ),
          friend.pageTrace ? { pageTrace: friend.pageTrace } : undefined,
        );
        const voiced = friendOutbound(spoken);
        if (!voiced) return false;
        await args.send(voiced, decision.templateKey);
        return true;
      },
    );
  } catch (err) {
    console.error(
      { familyId: args.familyId, err: err instanceof Error ? err.constructor.name : 'unknown' },
      'intake: parent name ask failed (inbox and co-parent still go out)',
    );
    return false;
  }
}

/** HELP is model-written when friend voice is on. STOP and the safety lines stay locked. */
async function helpBody(
  database: Database,
  deps: IntakeDeps,
  session: IntakeSession | null,
  language: ReplyLanguage | null,
  parentWords: string,
  door: TurnDoor,
  pageTrace?: UnsentPageTrace,
): Promise<string | null> {
  const inGroup = door.isGroup;
  const given = session?.firstTouch?.given ?? null;
  const children = session?.collected.children ?? [];
  const checklist: OnboardingChecklist = {
    postal: placeSettled(session?.firstTouch),
    kids: kidsKnown(children, given),
    ages: agesKnown(children, given),
    name: Boolean(given?.parentName) || given?.nameDeclined === true,
    gmail: gmailAnswered(given),
    calendar: calendarAnswered(given),
    schedule: scheduleKnown(
      given,
      linesOfFind(session?.firstTouch?.coldStart?.findBody ?? '').length,
    ),
    coparent: coparentAnswered(given),
    ...threadV2Known(given, inGroup),
  };
  const spoken = await friendSpeak(
    deps,
    { transcript: session?.transcript ?? [], door, session, database },
    friendFields('help', language, 'tu', {
      parentWords,
      placeLabel:
        session?.firstTouch?.place?.city || session?.firstTouch?.place?.areaCoarse || null,
      ...(await placeCurrency(session?.firstTouch?.place)),
      agesLabel: summarizeChildren(children),
      parentName: given?.parentName ?? null,
      checklist,
      ...kidActivitiesFor(given, inGroup),
      ...expectingFor(given),
    }),
    pageTrace ? { pageTrace } : undefined,
  );
  return friendOutbound(spoken);
}

/** #868 · where a failed read's hold is written (tests pass a recorder). */
export interface OptOutHoldPort {
  hold(phoneHash: string, providerMessageId: string, now: Date): Promise<void>;
  /** This exact message was read. Releases only its own hold row. */
  settled(providerMessageId: string): Promise<void>;
}

/**
 * #868 · after the turn's read. VIL-931: a failed read (null after the reader's retry)
 * queues this text for a later real read. It does not hold the sender and it does not
 * end the turn: the parent still gets a reply. A successful read settles only the
 * message it read. A stop that is not recorded yet stays `stop_pending`.
 */
type HoldSettle = 'ok' | 'kept_for_stop' | 'unstored';

async function settleOptOutHold(
  database: Database,
  phoneHash: string,
  inbound: Pick<Inbound, 'body' | 'providerId'>,
  reading: OptOutReading | null,
  now: Date,
  hold?: OptOutHoldPort,
): Promise<HoldSettle> {
  if (inbound.body.trim().length === 0) return 'ok';
  if (reading?.intent === 'stop' && optOutHoldUntilStopCommitsEnabled()) {
    try {
      await markStopPending(database, { phoneHash, providerMessageId: inbound.providerId });
    } catch (err) {
      // Never in the stop's way. The hold stands, and unmarked a later read decides the text.
      const name = err instanceof Error ? err.name : 'unknown';
      console.warn({ err: name }, 'opt-out hold: stop not marked pending - the row is read again');
    }
    return 'kept_for_stop';
  }
  // A redelivery of a text already read as a stop: that stop is the instruction that
  // arrived, so this read, a start or anything else, neither releases nor replaces it. A
  // crisis read still gets its crisis reply; the sweep runs the stop that stays pending.
  if (
    optOutHoldUntilStopCommitsEnabled() &&
    !isCrisisReading(reading) &&
    (await isHeldStop(database, { phoneHash, providerMessageId: inbound.providerId }))
  ) {
    return 'kept_for_stop';
  }
  const port: OptOutHoldPort = hold ?? {
    hold: async (hash, providerMessageId, at) => {
      await placeHold(database, {
        phoneHash: hash,
        providerMessageId,
        heldAt: at,
        nextReadAt: at,
      });
    },
    settled: async (providerMessageId) => {
      await releaseHeldMessage(database, providerMessageId);
    },
  };
  try {
    if (reading === null) await port.hold(phoneHash, inbound.providerId, now);
    else await port.settled(inbound.providerId);
    return 'ok';
  } catch (err) {
    // The queue write missed. Named, and not a page: a model outage is one health
    // signal, not one page per family. A null reading stored no hold. The caller
    // answers 503 only when this number has no session and no channel; a known
    // parent still gets the turn. A release that missed still lets this turn
    // reply; the row is read again.
    const name = err instanceof Error ? err.name : 'unknown';
    if (reading === null) {
      console.error({ err: name, outcome: 'opt_out_reread_unqueued' }, 'opt-out reread unqueued');
      return 'unstored';
    }
    console.warn({ err: name }, 'opt-out hold: release failed - the row is read again');
    return 'ok';
  }
}

/**
 * A hold kept for a stop goes only once {@link handleStop} has returned: until then it may
 * be all that keeps a proactive send from a parent who said stop. A throw leaves the row,
 * marked as a pending stop, for the provider's redelivery or the recovery sweep. handleStop
 * is safe to run again, so a retry after only its ack failed gets here too.
 */
async function stopThenReleaseHold(
  database: Database,
  args: Parameters<typeof handleStop>[1],
  deps: IntakeDeps,
  settled: HoldSettle,
): Promise<IntakeOutcome> {
  const stopped = await handleStop(database, args, deps);
  if (settled !== 'kept_for_stop') return stopped;
  const held = {
    phoneHash: phoneBlindIndex(args.phoneE164),
    providerMessageId: args.inbound.providerId,
  };
  try {
    await recordStopRan(database, held);
  } catch (err) {
    const name = err instanceof Error ? err.name : 'unknown';
    console.warn({ err: name }, 'opt-out hold: stop ran but not recorded on its hold');
  }
  try {
    await releaseStoppedMessage(database, held);
  } catch (err) {
    // Never rethrown: the stop is recorded, and a failed turn would send its ack again.
    const name = err instanceof Error ? err.name : 'unknown';
    console.warn(
      { err: name },
      'opt-out hold: release failed after a recorded stop - the row is read again',
    );
  }
  return stopped;
}

/** A stop's confirmation is the stop reading's own model-written one. A stop run for a
 * text read differently this time has none, so nothing is sent. */
function stopConfirmationOf(reading: OptOutReading | null): string {
  return reading?.intent === 'stop' ? reading.confirmation : '';
}

/** What the provider says it already answered (always null on today's transports). */
export type ProviderKeyword = 'stop' | 'start' | 'help';

/**
 * Re-enrolment from the reader's start reading. Null: nothing to re-enrol, and the text is
 * one like any other.
 *
 * One text re-enrols once and is confirmed once, however often Linq delivers it. Its claim
 * lands with the re-enrolment or not at all, and stays open until the confirmation's
 * outcome is on record; a delivery that finds it open finishes it under the same Linq key.
 * A stop since then revoked the channel this text wrote, so there is nothing to finish.
 */
async function restartFromReader(
  database: Database,
  args: {
    phoneE164: string;
    inbound: Inbound;
    now: Date;
    confirmation: string;
    providerAnswered?: boolean;
  },
  deps: IntakeDeps,
): Promise<IntakeOutcome | null> {
  const { phoneE164, inbound, now } = args;
  const { providerId } = inbound;
  // A start with no time of its own cannot be shown to be newer than the stop.
  if (inbound.sentAt === null) return null;
  if (!(await readIntakeTurnClaim(database, providerId))) {
    await reenrolOnStart(
      database,
      {
        phoneE164,
        verbatimReply: inbound.body,
        providerMessageId: providerId,
        sentAt: inbound.receivedAt,
      },
      now,
    );
  }
  const claim = await readIntakeTurnClaim(database, providerId);
  if (!claim) return null;
  if (claim.completedAt) return { status: 'duplicate' };
  const owner = await findRestartedChannel(database, phoneE164, claim.claimedAt);
  if (!owner) return null;
  if (owner.revokedAt) return { status: 'duplicate' };

  const finished = async (ack: KeywordAck): Promise<IntakeOutcome> => {
    await completeIntakeTurn(database, providerId, now);
    return { status: 'restarted', ack };
  };
  if (args.providerAnswered) return finished('provider_answered');
  const body = args.confirmation.trim();
  if (body.length === 0) {
    // Empty, or withheld for a number or link (the reader logged which): re-enrolled,
    // and the outcome says nothing went out (rule #11), as the stop path does.
    console.error('opt-out reader: start read with no confirmation - re-enrolled, nothing sent');
    return finished('voice_unsent');
  }
  let sent: Awaited<ReturnType<typeof sendResolvingNewChat>>;
  try {
    sent = await sendResolvingNewChat(deps.transport, {
      to: dialableOrUnaddressed(inbound.from),
      body,
      sendKey: `start:${providerId}`,
      keyAlways: true,
    });
  } catch (error) {
    // VIL-683 · the send seam refused a garbled confirmation: no provider refused anything,
    // the words never went. Re-enrolled, nothing sent, as for a withheld one.
    if (isGarbledRefusal(error)) return finished('voice_unsent');
    // VIL-348: an opt-out list that still holds this number refuses the confirmation
    // permanently (21610) although Hale has re-enrolled them. Named, never a 500 that
    // would only retry identically after the consent write. A transient failure throws,
    // and so does an answer that may follow a text Linq took: the next delivery asks again
    // under the same key.
    const refusal = readSendRefusal(error);
    const unclear = error instanceof LinqSendError && !linqRefusedForCertain(error);
    if (!refusal?.permanent || unclear) throw error;
    return finished('provider_refused');
  }
  const pipe = messagingPipe(inbound);
  const channel = sent.transport === 'imessage' ? 'imessage' : pipe.channel;
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    if (!(await completeIntakeTurn(tx, providerId, now))) return;
    await writeChannelMessage(
      tx,
      { familyId: owner.familyId, parentUserId: owner.userId },
      {
        direction: 'out',
        body,
        providerId: sent.providerMessageId,
        at: now.toISOString(),
        channel,
        chatId: channel === 'imessage' ? (sent.chatId ?? pipe.chatId) : pipe.chatId,
      },
      now,
    );
  });
  return { status: 'restarted', ack: 'sent' };
}

export async function handleStop(
  database: Database,
  args: {
    phoneE164: string;
    inbound: Inbound;
    session: IntakeSession | null;
    now: Date;
    /** VIL-348 — the provider matched this STOP and already confirmed it to the sender.
     * Suppresses HALE'S ack and nothing else: every revocation below still runs. */
    providerAnswered: boolean;
    /** Model-written confirmation (opt-out reader). Empty sends nothing; the
     * revocation above it has already run. */
    confirmation?: string;
  },
  deps: Pick<IntakeDeps, 'transport'>,
): Promise<IntakeOutcome> {
  const { phoneE164, inbound, session, now, providerAnswered } = args;

  // A group STOP the roster answered (roster-stop.ts) never reaches here. One it could
  // not answer — no roster yet, a roster that is not open, an unclaimed chat — takes this
  // path, so a STOP never does less than it did before the roster existed.

  // VIL-241 · the invite tells a stranger they can opt out, so a STOP has to reach the
  // invite: a STOP from someone we asked but who never accepted closes the invitation
  // itself. Otherwise the only promise we made them would cover nothing. (VIL-706: lit,
  // the invite says it in plain words and names no keyword; any wording still counts.)
  await declineOpenInviteOnStop(database, phoneE164, now);

  // VIL-245 · the same promise, printed on every party-guest text. A guest is not a
  // parent and has no channel to revoke — their consent lives on the RSVP row — so a
  // STOP has to reach that row directly, and it erases the stored number along with the
  // opt-in: the consent was the only basis for holding a non-user's number at all.
  await optOutGuestRemindersOnStop(database, phoneE164, now);

  // VIL-686 · the same for a Secret Santa draw still waiting on this number: a guest has no
  // channel to revoke, so the STOP reaches the draw row directly.
  await optOutSecretSantaOnStop(database, phoneE164);

  // A STOP after provisioning must revoke the real channel + append the consent
  // withdrawal + audit — the enrolment engine already owns that transaction, so this
  // reuses it rather than writing a second revocation path that could drift from it.
  // Per-USER by construction: a caregiver's STOP revokes the caregiver's channel and
  // leaves every parent in the household subscribed.
  let owner: RevokedChannelOwner | null =
    session?.familyId && session.userId
      ? { userId: session.userId, familyId: session.familyId }
      : await resolveVerifiedChannelByHash(
          database,
          phoneBlindIndex(normalizePhoneE164(phoneE164) ?? phoneE164),
        );
  const revoked = owner
    ? await revokeSmsChannel(database, { userId: owner.userId, familyId: owner.familyId }, { now })
    : null;
  if (revoked?.status !== 'revoked') {
    const restarted = await recordStopAgain(
      database,
      { phoneE164, sentAt: inbound.receivedAt },
      now,
    );
    owner = restarted ?? owner;
  }

  // Closed BEFORE the ack, never after: the unsubscribe is the instruction, the ack is
  // a courtesy, and a courtesy that fails must not roll the instruction back.
  if (session) {
    await saveSession(
      database,
      session,
      { state: 'stopped', closedAt: now, lastProviderId: inbound.providerId },
      now,
    );
  }

  // The one final confirmation carriers expect, and then silence. ONE — so where the
  // provider has already sent it, Hale sends nothing and writes no outbound row: a
  // parent who asked to be left alone should not be told twice that they will be.
  if (providerAnswered) return { status: 'stopped', ack: 'provider_answered' };
  const body = args.confirmation ?? '';
  if (body.trim().length === 0) return { status: 'stopped', ack: 'voice_unsent' };

  try {
    const sent = await sendResolvingNewChat(deps.transport, {
      to: dialableOrUnaddressed(inbound.from),
      body,
      ...(oneLinqKeyPerMessage() ? { sendKey: `intake-stop:${inbound.providerId}` } : {}),
    });
    // The ack is the last outbound this family will get, and it must be on the record
    // like every other (rule #6). Only when an OWNER exists: a guest's or invitee's
    // STOP has no family row to ledger against (channel_messages.family_id NOT NULL),
    // and their consent lives on the RSVP/invite rows handled above.
    if (owner) {
      const pipe = messagingPipe(inbound);
      const channel = sent.transport === 'imessage' ? 'imessage' : pipe.channel;
      await writeChannelMessage(
        database,
        { familyId: owner.familyId, parentUserId: owner.userId },
        {
          direction: 'out',
          body,
          providerId: sent.providerMessageId,
          at: now.toISOString(),
          channel,
          chatId: channel === 'imessage' ? (sent.chatId ?? pipe.chatId) : pipe.chatId,
        },
        now,
      );
    }
  } catch (error) {
    // A PERMANENT refusal means there is no ack to retry. 21610 above all: the provider
    // refusing to text a number that has opted out AT THE CARRIER — the exact number a
    // STOP creates — and it has already sent its own advisory there, so the confirmation
    // IS delivered, by them. The rest (21211, 21614, 21408) mean the handset cannot be
    // reached at all. Either way, 500ing the webhook over an undeliverable courtesy
    // would fail the one message we are legally required to get right. A TRANSIENT
    // failure is still a failure: it throws, and the retry finds the session closed and
    // sends the ack again.
    // VIL-683 · a garbled confirmation the send seam refused reached nobody, not even by
    // the carrier: the stop is recorded and the outcome says nothing went.
    if (isGarbledRefusal(error)) return { status: 'stopped', ack: 'voice_unsent' };
    const refusal = readSendRefusal(error);
    if (!refusal?.permanent) throw error;
  }
  return { status: 'stopped', ack: 'sent' };
}

export type { IntakeState };
