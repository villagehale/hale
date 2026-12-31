import { type Database, type UnmetIntentLane, schema, withQueryAbort } from '@hale/db';
import type { DeepResearchPayload } from '@hale/tools-contracts';
import { waitUntil } from '@vercel/functions';
import { and, eq, inArray } from 'drizzle-orm';
import { noteMessage, noteSendFailed, noteTurnFailed } from '~/lib/analytics/product-hooks';
import { captureAgentError } from '~/lib/analytics/server-capture';
import type { SchoolBreakWrite } from '~/lib/care/school-break/facts';
import { schoolBreakEnabled } from '~/lib/care/school-break/flag';
import type { SchoolBreakReplyReader } from '~/lib/care/school-break/reply';
import type { WeekdayCare, WeekdayCareWriteOutcome } from '~/lib/care/weekday';
import type {
  ActivityPromise,
  ActivityPromiseRecordOutcome,
} from '~/lib/channel/activity/commitment';
import {
  type DeepDispatchOutcome,
  dispatchDepthForPromise,
} from '~/lib/channel/activity/deep-queue';
import { foldHeldVenuePages } from '~/lib/channel/activity/venue-pages';
import {
  approvalForCalendarYes,
  pairedDraftsForCalendarNo,
  questionsForCalendarReader,
} from '~/lib/channel/calendar-ask';
import { recordCanaryCoachReply } from '~/lib/channel/canary/coach-reply';
import { isCanaryTurn } from '~/lib/channel/canary/config';
import { canaryProbeHoldsSend } from '~/lib/channel/canary/probe';
import type { CapabilityNotes, CapabilityNotesOutcome } from '~/lib/channel/capabilities/ledger';
import { dropUnresolvedLinkMarkers } from '~/lib/channel/coach/activity-links';
import { coachBubblesEnabled } from '~/lib/channel/coach/bubbles';
import type { FindTurnReading } from '~/lib/channel/coach/find-private';
import { isGmailDraftNoticeUnsent } from '~/lib/channel/coach/gmail-draft-notice';
import { REPLY_BUBBLE_BREAK, splitReplyBubbles } from '~/lib/channel/coach/reply';
import {
  CALL_TIMEOUT_MS,
  GATE_TIMEOUT,
  OFF_DOMAIN_BUDGET_MS,
  OFF_DOMAIN_TIMEOUT,
  TURN_CUTOVER_MS,
  TURN_DEADLINE_MS,
  TURN_TIMEOUT,
  TURN_UNREACHABLE,
} from '~/lib/channel/config';
import { writeConsentAsk } from '~/lib/channel/consent-ask';
import type { ConsentAskWriter } from '~/lib/channel/consent-ask';
import { readConsent } from '~/lib/channel/consent-reply';
import type { ConsentReader } from '~/lib/channel/consent-reply';
import { coparentDutyMemoryEnabled } from '~/lib/channel/coparent/duty/flag';
import { settleDutyMemory } from '~/lib/channel/coparent/duty/settle';
import { type DoorLineHold, composeDoorLine, lineHeld } from '~/lib/channel/door-line';
import type { InboundMediaPart } from '~/lib/channel/inbound-media';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { coparentStepOffersLink } from '~/lib/channel/intake/coparent-step-flag';
import {
  IDENTITY_CHALLENGE_TEMPLATE_KEY,
  identityChallengeReply,
} from '~/lib/channel/intake/identity-challenge';
import { readNumberOrigin } from '~/lib/channel/intake/number-origin';
import { type OptOutReader, readTextOnce } from '~/lib/channel/intake/opt-out-reader';
import { acceptReplyLanguage } from '~/lib/channel/language';
import { acceptedStatus } from '~/lib/channel/ledger';
import { queueActivityDecisionFromReply } from '~/lib/channel/linq/activity-decision';
import { sendLinqAppCard } from '~/lib/channel/linq/app-card';
import { bubbleGaps, sentUnlessThrown } from '~/lib/channel/linq/bubble-gap';
import { linqFromE164, linqGroupKatVoiceEnabled } from '~/lib/channel/linq/config';
import { parseCoParentNumberReply } from '~/lib/channel/linq/coparent-invite';
import {
  linqMessageEditEnabled,
  listEditableLinqSends,
  sharedLinqEditDecider,
} from '~/lib/channel/linq/edit';
import {
  LINQ_EFFECT_DELIVERY_UNKNOWN,
  LINQ_EFFECT_TEMPLATE_KEY,
  type LinqMomentWithheld,
  type LinqUnclearEffect,
  sharedLinqEffectDecider,
} from '~/lib/channel/linq/effect';
import { familySpeechLanguage } from '~/lib/channel/linq/family-outbound';
import {
  type GroupActivityDecision,
  noteGroupSyncConversation,
  queueGroupActivityDecision,
} from '~/lib/channel/linq/family-outbound';
import {
  formatLinqLineForParent,
  linqCoParentAsk,
  linqGroupLineMissing,
} from '~/lib/channel/linq/group';
import {
  ChatLeftError,
  leaveGroupOnFamilyAsk,
  leftChatSince,
  releaseGroupOnLeave,
} from '~/lib/channel/linq/group-leave';
import { captureLogisticsText } from '~/lib/channel/linq/household-calendar';
import {
  type LinqMoment,
  ParentReactionUnrecorded,
  ParentReactionUnsent,
  considerLinqReply,
} from '~/lib/channel/linq/moments';
import {
  LINQ_TYPING_REFRESH_MS,
  LINQ_TYPING_SHOW_DELAY_MS,
  signalImessageTyping,
} from '~/lib/channel/linq/presence';
import { sharedLinqStickerDecider } from '~/lib/channel/linq/sticker';
import type { ParentReaction, ParentReactionSend } from '~/lib/channel/linq/tapback';
import { GARBLED_TEXT, LinqSendError, refuseGarbledText } from '~/lib/channel/linq/transport';
import {
  type VoiceReplyOutcome,
  productionVoiceReplyDeps,
  sendReplyAsVoiceMemo,
  voiceMemoTextOnly,
} from '~/lib/channel/linq/voice-reply';
import { resolveMessagingDoor } from '~/lib/channel/messaging-door';
import type { PendingAsk } from '~/lib/channel/off-domain/answer-request';
import {
  type OffDomainLane,
  type ReplySource,
  keepPendingAsk,
  settlePendingAsks,
} from '~/lib/channel/off-domain/lane';
import type { MedicalReplySource } from '~/lib/channel/off-domain/medical';
import {
  HELD_CONSENT_UNENDED,
  linqRefusedForCertain,
  linqSendMayHaveLanded,
  sendTexts,
  textDedupeKey,
} from '~/lib/channel/outbound-transport';
import { observeParentLanguage } from '~/lib/channel/parent-language';
import {
  currentParentTextTurn,
  isParentTextUnsent,
  withApprovedSignupStartSend,
  withFamilyParentTextTurn,
} from '~/lib/channel/parent-text-send-gate';
import type { PlanOffer } from '~/lib/channel/plan/offer';
import type {
  ClaimEnforceFailure,
  ClaimEnforceInput,
  ClaimEnforcer,
} from '~/lib/channel/reconcile/claim-enforce';
import {
  CLAIM_READ_FRESH_BUDGET_MS,
  CLAIM_READ_MAX_BUDGET_MS,
  CLAIM_READ_MIN_BUDGET_MS,
  CLAIM_READ_SEND_RESERVE_MS,
} from '~/lib/channel/reconcile/claim-reader';
import type { ClaimShadow, CoachShadowAttempt } from '~/lib/channel/reconcile/claim-shadow';
import {
  CLEAN_RECONCILE_VERDICT,
  type CoachJudgement,
  citedOnSurvivors,
  coachClaimLayout,
  cutSegmentSpans,
  inviteOnlyCut,
  judgeCoachRead,
  survivingMints,
  verdictFromCoachRead,
} from '~/lib/channel/reconcile/coach-enforce';
import { FINDS_IN_HAND } from '~/lib/channel/reconcile/finds-in-hand';
import { LISTINGS_IN_HAND, deniesFoundListings } from '~/lib/channel/reconcile/listings-in-hand';
import {
  type ReconcileVerdict,
  type ReconcileView,
  type RegistrationWatchMint,
  reconcileViolations,
  violationsFor,
} from '~/lib/channel/reconcile/reconcile';
import { liftHttpUrls, subtractSpans } from '~/lib/channel/reconcile/sentences';
import { type FamilyRole, isCaregiverRole } from '~/lib/channel/role-scope';
import { notAnAnswer } from '~/lib/channel/router/not-an-answer';
import type { SpotWatchIntent, WatchedSpotArmOutcome } from '~/lib/channel/spots/store';
import type { StatedStateOutcome } from '~/lib/channel/stated-state';
import { inboundAttemptIsLast, turnResumeEnabled } from '~/lib/channel/turn-resume';
import { splitUrlBubbles, urlOwnBubbleEnabled, urlOwnBubbles } from '~/lib/channel/url-own-bubble';
import type { CrisisPager, SaidLineWriter } from '~/lib/channel/voice/said-line';
import type { WeekdayCareReader } from '~/lib/channel/weekday-care/reply';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { appendMessage, resolveOrCreateNoteConversation } from '~/lib/coach/conversation';
import { channelThreadNoteKey } from '~/lib/coach/note-key';
import { DEFAULT_TIMEZONE, dayKeyOf } from '~/lib/format/datetime';
import type { CalendarOfferPorts } from '~/lib/integrations/calendar-offer-read';
import {
  expireEmailAlertOffer,
  parentTimeZoneForOffer,
  recordCoachCalendarOffer,
} from '~/lib/integrations/email-alert-offer';
import { recordPhotoDateOffer } from '~/lib/integrations/photo-date-offer';
import { noteCrisisReplySent, pageOps, reportTurnFailures } from '~/lib/monitoring/failure-page';
import {
  type IncidentFailure,
  classifyChainedProviderFailure,
} from '~/lib/monitoring/provider-health';
import { interestPassportEnabled } from '~/lib/passport/flag';
import { foldPassportIntoOutbound } from '~/lib/passport/fold';
import type { RateLimiter } from '~/lib/rate-limit/limiter';
import {
  offerAskTextSurvived,
  presentCoachSignupOffer,
  replyWithRecordedOffers,
  signupAskBubbleAnchors,
  signupOfferReplyFixed,
  withoutRecordedOfferTexts,
} from '~/lib/signup/ask-anchors';
import {
  SIGNUP_ASK_UNMOVED_REJECTION,
  claimsSignupStarted,
  withoutSignupStartClaims,
} from '~/lib/signup/ask-unmoved';
import type { RecordedSignupOffer } from '~/lib/signup/offer-tool';
import { unreadOptOutBodiesForTurn } from '~/lib/signup/opt-out-reread';
import { AskOrderUnmarked, type SendStamp, askStamp } from '~/lib/signup/store';
import { registrationPreflightEnabled } from '~/lib/signup/terms/flag';
import { rememberVolunteeredBirthDates } from '~/lib/signup/terms/remember-exact-dob';
import { termsAskStamp } from '~/lib/signup/terms/store';
import type { ApologyFallback, TurnApology } from './apology';
import { type InboundBurst, mergeBurstContext } from './burst';
import {
  type ChannelCoachRuntime,
  type ChannelTurn,
  ChannelTurnFailed,
  type ChannelTurnResult,
  CutoverUnanswered,
  draftsFromFailure,
} from './coach-runtime';
import {
  assertTurnLive,
  currentTurnSignal,
  holdTurnForTail,
  isCallTimeout,
  isTurnTimeout,
  runTurnThen,
  turnDeadlineSignal,
  turnQuerySignal,
  turnRemainingMs,
  turnSignalAborted,
  withTimeout,
} from './deadline';
import type { DisambiguationOption, DisambiguationStore } from './disambiguation';
import { AGENT_TURN_LIMIT, AGENT_TURN_ROUTE } from './flood';
import { FLOOD_LINE_TEMPLATE_KEY, type FloodLineComposer } from './flood-line';
import {
  type Asked,
  type OpenQuestion,
  type OpenQuestionKind,
  type OpenQuestionReader,
  latestAsked,
  offListOutranks,
} from './open-questions';
import {
  REACTED_ALONE,
  type ReactionPlan,
  planParentReaction,
  reactionsLitFor,
} from './reaction-plan';
import type { ReplyRoute, ReplySent, ReplyTransport } from './reply-route';
import {
  type ReplyConfidence,
  type ReplyReading,
  type ReplyResolver,
  warrantsClarifying,
} from './resolve';
import {
  SIDE_TURN_LAPSED,
  type SideTurnPorts,
  type SideTurnWatch,
  watchSideTurns,
} from './side-turn';
import { type SmokeAlarmClaim, classifyTurnFailure, considerSmokeAlarm } from './smoke-alarm';
import type { InboundTurnLedger, TurnFailureReason } from './turn-ledger';
import { pageUnwrittenCrisis } from './unwritten-moment';

/**
 * VIL-220 · C1 — the inbound router: the consumer of A3's `channel.message.received`.
 *
 * A3 answers "may this number talk to us at all" and writes the ledger row. This module
 * answers the next three questions, and the ORDER it answers them in is the whole
 * design:
 *
 *   1. WHO IS TALKING?   A caregiver is answered with M6's one scoped line and stops
 *      here. The webhook already refuses to enqueue a non-parent, so this is the second
 *      of two gates — deliberately, because the cost of the pair being wrong is a
 *      household agent answering a babysitter's question about a child (rule #1), and
 *      one gate is one edit away from none.
 *
 *   2. IS THIS A TURN, OR A COMMAND?   The deterministic handlers run FIRST, in order,
 *      and the first one to claim the message ends the turn. This is not an
 *      optimization. "done" is a family fact being filed, "YES 2" is consent to execute
 *      (rule #4), "waitlisted #3" starts a 36-hour clock — none of them may be
 *      paraphrased by a model, and the only way to guarantee that is for the model
 *      never to see them.
 *
 *   3. CAN WE AFFORD TO THINK?   Flood control sits BELOW the handlers, so a parent
 *      whose hour is spent can still approve, decline, and file a "done". Only the
 *      expensive half is held.
 *
 *   4. IS THIS THE FAMILY'S WEEK, OR THE WORLD?   (VIL-273, re-aimed by boundary v3.)
 *      The last question before the expensive one, and the cheapest of the four that
 *      costs a model at all. "How's the weather" has a right answer that no coach turn
 *      improves, and on live-gate day 1 it cost ~42 seconds of one to say nothing. The
 *      off-domain lane answers it in two sentences with no context assembled and no
 *      tools — and answers a symptom with the fixed 811 line instead. It sits HERE
 *      rather than among the handlers because it is not deterministic — it costs a Haiku
 *      call, and a Haiku call must never be what stands between a parent and the word
 *      "yes".
 *
 * Everything the router does after that is bookkeeping it owes the parent: the turn is
 * threaded into their one long-lived conversation (visible in the app's Ask history),
 * every message either way is a `messages` row, every outbound is a ledger row plus an
 * immutable audit row (rule #6), and nothing that fails does so silently.
 *
 * ONE THREAD, WHICHEVER DOOR. This router consumes inbound TEXTS and inbound EMAIL, and
 * the only thing it knows about the difference is the route it answers on
 * (reply-route.ts). Everything above is shared on purpose, and the thread is the reason:
 * a parent's messages resolve to ONE conversation whatever channel carried them, so the
 * coach reads a single history and the answer to an email can refer to this morning's
 * text. Channel-specific behaviour lives entirely below the route — in the transport
 * that knows about subjects and threading headers — and there is no branch on channel
 * anywhere in the ordering above, which is what stops the two doors drifting into two
 * products.
 *
 * PRIVACY. Bodies are never logged, in any branch — not the parent's message, not
 * Hale's reply, not the number. The log line carries ids and an outcome enum, which is
 * everything X1 needs to count and nothing a log aggregator should not hold (rule #1).
 */

/** The roles a household agent may speak to. A POSITIVE list, mirroring A3's: the
 * legacy `extended`/`service` buckets carry an empty content scope precisely so they
 * fail closed, and a negative check would route them. */
const PARENT_ROLES: ReadonlySet<string> = new Set(['primary_parent', 'co_parent']);

/**
 * The audit action each outbound reply is recorded under (rule #6). DATA values, per
 * channel: `sms_reply_sent` is what a PIPEDA access request already renders for every
 * text Hale has ever sent, so it is never widened to cover email — a second channel gets
 * a second name, and the trail stays readable about which door an answer went out of.
 * WhatsApp stays under the phone verb it has always audited as (WhatsApp v1): both
 * pipes answer the same verified number, and the ledger row beside the audit row is
 * what records which pipe carried it.
 */
const REPLY_SENT_ACTION: Record<ReplySent['channel'], string> = {
  sms: 'sms_reply_sent',
  // The ledger row beside the audit row records which pipe carried it.
  imessage: 'sms_reply_sent',
};

/**
 * Who wrote in, what they said, and where a reply can go — resolved in ONE read so the
 * router has no queries of its own. `reply` is null unless there is a live address on
 * the channel the message arrived on: an ACTIVE, verified, non-revoked SMS channel, or
 * an email address the parent has not asked us to stop using. That is what makes
 * answering a stopped parent structurally impossible rather than merely unlikely (CASL,
 * rule #1) — and it is one question with one answer, rather than a phone number the
 * email half would have had to leave empty.
 */
export interface InboundContext {
  body: string;
  role: FamilyRole | null;
  /** Who a caregiver is pointed at (M6's copy), null when it cannot be resolved. */
  primaryParentName: string | null;
  reply: ReplyRoute | null;
  /**
   * The message arrived in this family's claimed Linq group, with group onboarding v2
   * lit (wiring.ts). The coach is told its audience, the group gets its own thread, and
   * a flood line goes 1:1 rather than into the group.
   */
  inGroup: boolean;
  /** Linq parts stored on the inbound row. Empty when the turn was text only. */
  media?: readonly InboundMediaPart[];
}

/**
 * One turn as a deterministic handler sees it — the same shape the coach gets, plus the
 * one thing a handler needs and the agent does not.
 *
 * `send` is here because a handler is allowed to answer for itself (`reply: null`), and
 * the full-plan handler is the first one that does: a plan is two or three ordered
 * messages, which the router's one-body `reply` contract cannot express. It is a BOUND
 * SENDER rather than an address, which is what stops a handler resolving a destination
 * of its own and reaching a different answer than the gate the router already passed one
 * function up — and, since the binding carries the channel, what stops a handler
 * answering an email by text. Non-null by construction: the router does not reach the
 * handlers without a route.
 */
export interface HandlerContext extends Omit<ChannelTurn, 'standingQuestions' | 'audience'> {
  send(body: string): Promise<ReplySent>;
  /**
   * A decision the natural-reply stage already made about this message (resolve.ts), or
   * null on the ordinary first pass.
   *
   * Non-optional so every handler has to see it exists. When it is set, the router is on
   * its SECOND pass and is calling exactly one handler — the one that declared this kind
   * in {@link DeterministicHandler.resolves} — so a handler reading a kind that is not
   * its own is a wiring bug rather than a case to handle.
   */
  resolved: ResolvedAnswer | null;
  /**
   * What Hale is still waiting to hear back about — read at most ONCE per turn, and only
   * if something asks.
   *
   * A thunk rather than a value because the overwhelming majority of inbound texts never
   * need it: a handler consults it only when it is about to claim a BARE affirmative,
   * which is the one case where the word alone does not say which question it answers
   * (see `soleOpenKind`). The resolver stage below shares the same memo, so a turn that
   * both checks and resolves still costs one read.
   */
  openQuestions(): Promise<readonly OpenQuestion[]>;
  /**
   * The `channel_messages` row that carried THIS message, so a handler that writes a
   * fact the parent stated can point its audit row at the words that stated it.
   *
   * Rule #6's trail could name the family and the moment but nothing joined a parent's
   * verbatim reply to what it authorised — the inbound row holds the body (it is the
   * one direction that does), and every other ledger in the product already targets it.
   *
   * NULL ON A SPOKEN TURN, and that is a fact rather than a default: a call produces a
   * transcription and no `channel_messages` row at all, so a handler whose write needs
   * the parent's own words has nothing to attribute them to and must say so rather than
   * write a receipt with no provenance. The call door that produced those turns is retired.
   */
  inboundChannelMessageId: string | null;
  /**
   * The unread texts this turn must re-read before a sign-up yes can move an ask.
   * A burst lists each unread member. A lone turn lists this message. Absent when
   * the door read every text.
   */
  optOutUnreadBodies?: readonly string[];
}

/** What the resolver decided, in the form the owning handler needs: which question, and
 * which way. The `questionId` is the row's own id (open-questions.ts), never a position. */
export interface ResolvedAnswer {
  kind: OpenQuestionKind;
  questionId: string;
  polarity: 'yes' | 'no';
  /** How sure the stage said it was. Carried down to the CONSENT LEDGER, not just used
   * for the grade check: rule #6's trail has to be able to answer "did a person type a
   * token, or did a model read a sentence, and how sure was it" months later. */
  confidence: ReplyConfidence;
}

export type { ChannelCoachRuntime, ChannelTurn };

export type HandlerVerdict =
  /** Not mine — the router tries the next handler. */
  | { claimed: false; signupAskStopped?: true }
  /** Mine, and finished. `reply` is null when the handler already answered for itself. */
  | {
      claimed: true;
      outcome: string;
      reply: string | null;
      /** Separate Linq sends. When present and non-empty, each body is sent in order. */
      replies?: string[];
      /**
       * The ledger name for the message this reply goes out as — written onto its
       * `channel_messages` row exactly as a proactive send's is.
       *
       * Most receipts need none: nothing ever reads them back. A lane needs one when its
       * own reader has to recognise its own voice later. The evening check-in still
       * names `checkin:ask` on the send, so a later text is an answer only while that
       * ask is Hale's last word. Pace is not a keyword on the reply.
       */
      templateKey?: string;
      /** What the thread row this reply lands in is marked with (messages.source). */
      threadSource?: schema.MessageSource;
      /**
       * A kid-logistics decision made in this 1:1 turn. After the reply lands
       * in the thread the parent opened, one short sync bubble goes to the
       * claimed group. Absent means the turn stays in the thread it started.
       */
      groupSync?: GroupActivityDecision;
      /**
       * Work that may only happen once the receipt has actually reached the parent,
       * handed the `channel_messages` id of the message that carried it.
       *
       * The MEM-10 send-time discipline, which the router already keeps for the coach's
       * plan offer (see `runAgentTurn`), made available to the deterministic chain: a
       * ledger row is minted or closed against the message that made it true, so a turn
       * that acted and then failed to reply leaves the question standing and the re-drive
       * finds it. Only called when a reply was sent — a handler that answers for itself
       * owns its own ledger writes. With several `replies`, it is called once, with the
       * first bubble's message, as soon as that one is sent.
       */
      afterSend?: (channelMessageId: string) => Promise<unknown>;
      /**
       * The reply is a text about a sign-up ask (signup/store.ts askStamp). It brackets the
       * transport call of the first bubble: run right before it (a send it could not mark
       * is not made), and what it returns once the transport accepted it. Such a reply goes
       * as plain text, never replaced by a voice memo, tapback, edit, sticker or effect, so
       * the bracket holds the one call that carries its words.
       */
      stamp?: SendStamp;
      /**
       * The planned offer this approved-yes reply is about. The send of that reply
       * is marked so a start claim can go out before the sweep writes `submitting`.
       */
      approvedStartOfferId?: string;
      /**
       * The receipt is for the parent who asked, never the group: on a group turn it goes
       * to their phone, outside the group and its thread, as the over-limit line does.
       * 1:1, it is the ordinary answer.
       */
      onlyToAsker?: true;
      /**
       * VIL-706 · a door line this turn owed and did not send, and why. Set only when
       * one was held, so a claim that sent nothing is never reported as a plain answer.
       */
      lineHeld?: DoorLineHold;
    };

/**
 * A pre-agent answer that does not involve a model.
 *
 * Each one wraps a module that already owns its own certainty — M8's health replies,
 * M7's registration check-ins, C1's own approval grammar — and adapts it to this
 * contract. They are ordered by the caller (see `defaultHandlers`), and the order is a
 * product decision, not an implementation detail.
 */
export interface DeterministicHandler {
  readonly name: string;
  /**
   * The open-question kinds this handler OWNS — the ones it can act on when the resolver
   * has read a parent's own words as an answer (resolve.ts). Absent for the handlers that
   * answer only exact shapes and have no question behind them (the address and name
   * captures, the registration check-in).
   *
   * Declared here rather than in a lookup table so the mapping cannot drift from the
   * chain: a kind nobody claims is visible as an unhandled resolution in the log, and a
   * handler that starts owning a kind says so in its own definition.
   */
  readonly resolves?: ReadonlySet<OpenQuestionKind>;
  /**
   * For a handler whose asks are not on the open-question list (the sign-up lane): Hale's
   * last text about any of this parent's asks, as one {@link Asked} (null `askedAt`: one
   * may have gone at a time not known). Empty when no text about one is known to have
   * reached them. The router ranks it with the open questions by the one newest-ask rule
   * (VIL-302, `latestAsked`): when it is the newest, nothing is narrowed and the answer
   * reaches this handler unplaced. The handler takes a bare answer only by the same rule.
   * Reads only, like {@link detects}.
   */
  offListAsks?(database: Database, ctx: HandlerDetectContext): Promise<readonly Asked[]>;
  handle(database: Database, ctx: HandlerContext): Promise<HandlerVerdict>;
  /**
   * Would {@link handle} take this text? Its own matcher, run with no claim and no side
   * effect: it reads, and writes, sends and acts on nothing. A side turn (side-turn.ts)
   * asks every handler before its own read and hands back a text any one would take, so a
   * text a handler acts on (a revocation, a disconnect, a "forget") is never answered in
   * words alone. Where a model read settles the claim, the matcher in front of it answers.
   */
  detects(database: Database, ctx: HandlerDetectContext): Promise<boolean>;
}

/** What {@link DeterministicHandler.detects} is shown: the text and who sent it. No send,
 * and no resolver reading, so a handler that claims only what the resolver read takes
 * nothing here. */
export type HandlerDetectContext = Pick<
  HandlerContext,
  'familyId' | 'parentUserId' | 'body' | 'now' | 'openQuestions' | 'inboundChannelMessageId'
>;

export interface ChannelRouterDeps {
  database: Database;
  /** VIL-497 — the experience-card sender. Absent: the real `sendLinqAppCard`. A seam so
   * the router's card delivery is testable without Linq. */
  sendExperienceCard?: typeof sendLinqAppCard;
  /** VIL-495 — the voice-memo send for one family's reply. Absent: the real
   * `sendReplyAsVoiceMemo` over the Gateway TTS and a Linq pre-upload. */
  sendVoiceReply?: (
    input: Parameters<typeof sendReplyAsVoiceMemo>[0],
    familyId: string,
  ) => Promise<VoiceReplyOutcome>;
  /** VIL-477 — the guarded group leave. Absent: the real `leaveGroupOnFamilyAsk`. */
  leaveGroup?: typeof leaveGroupOnFamilyAsk;
  /** VIL-477 — claim release + audit after an accepted leave. Absent: the real one. */
  releaseGroupOnLeave?: typeof releaseGroupOnLeave;
  /** VIL-477 — the send gate: did Hale leave this chat since the inbound arrived. */
  leftChatSince?: typeof leftChatSince;
  loadContext(database: Database, job: ChannelMessageReceivedJob): Promise<InboundContext | null>;
  /** The one way out. Channel-agnostic by construction (reply-route.ts): the router
   * hands it a resolved route and a body, and never learns which provider took it. */
  transport: ReplyTransport;
  handlers: readonly DeterministicHandler[];
  /**
   * What Hale is still waiting to hear back about, and the stage that reads a parent's own
   * words against it (open-questions.ts, resolve.ts). Both non-nullable (rule #11): a
   * router with no question reader would silently stop understanding every reply that is
   * not a keyword, which is the failure this arc exists to remove — and it would do it
   * invisibly, because the turn would simply go to the coach and look fine.
   */
  questions: OpenQuestionReader;
  /**
   * VIL-443: the actions a turn in this family group chat drafted (`group_plan.drafted`),
   * so a yes in that group can approve them. Optional: absent, a group turn answers no
   * open question at all (VIL-463).
   */
  groupPlanActionIds?: (
    database: Database,
    input: { familyId: string; chatId: string },
  ) => Promise<ReadonlySet<string>>;
  replyResolver: ReplyResolver;
  /**
   * Reads a parent's reply to a calendar offer, and a coach sentence that might be one.
   * Non-nullable (rule #11): without it a calendar reply falls through to a keyword, which
   * is the reading this path does not have. An idle reader returns unresolved and calls
   * no model.
   */
  calendarOffers: CalendarOfferPorts;
  /** #868: writes the lines that used to be fixed (identity disclosure). Absent → nothing sent. */
  saidLine?: SaidLineWriter;
  /** Pages #ops when a crisis moment gets no reply. Absent: the real pager
   * (failure-page.ts) on this turn's database, never a way to withhold the page. */
  crisisPager?: CrisisPager;
  /** #868: the turn reader; decides an identity challenge in any language. */
  turnReader?: OptOutReader;
  /**
   * The menu Hale last put in front of this parent, and its memory (disambiguation.ts).
   * Non-nullable (rule #11) for the reason the two readers above it are: a router with no
   * store would go on asking "which one?" and go on failing to hear the answer — invisibly,
   * because every one of those turns looks like a perfectly ordinary coach turn.
   */
  disambiguation: DisambiguationStore;
  /** The cheap screen that answers what Hale does not do, before the coach is woken.
   * Non-nullable (rule #11): "no lane wired" is not a state this router has — a lane
   * that cannot run says so by returning `in_domain` with a named fallback. */
  offDomain: OffDomainLane;
  coach: ChannelCoachRuntime;
  /** The outage smoke alarm's memory (smoke-alarm.ts). Non-nullable (rule #11): "no
   * alarm wired" is not a state this router has — the alarm's own outcome enum is where
   * a quiet alarm says why it stayed quiet. */
  smokeAlarm: SmokeAlarmClaim;
  /** How far this inbound already got (turn-ledger.ts). Non-nullable (rule #11): a
   * router that could not tell a re-drive from a first attempt would answer some texts
   * twice and thread others nine times, and "we didn't wire the ledger" is not a state
   * this router may be in. */
  turns: InboundTurnLedger;
  /** Which back-to-back texts this turn reads together (burst.ts). Non-nullable (rule
   * #11): dark is the plan's own `flag_off`, never an absent planner. */
  burst: InboundBurst;
  /** A text that lands while this turn runs (side-turn.ts). Non-nullable (rule #11): dark
   * is the port's own `enabled`, never an absent watcher. */
  sideTurn: SideTurnPorts;
  /** The words a broken turn gets, composed (apology.ts). Non-nullable (rule #11) and
   * for the same reason the off-domain composer is: a composer that cannot run says so
   * by name, and this router has no preset sentence to fall back on. */
  apology: TurnApology;
  /** Pages #ops after a failed turn is recorded. Absent: reportTurnFailures.
   * Tests pass a spy. Production leaves it unset. */
  reportFailures?: (database: Database) => Promise<void>;
  /** The one sender of a parent-message tapback. Non-nullable (rule #11): every way it
   * did not land is named, never a silent skip. */
  sendParentReaction(input: {
    route: Extract<ReplyRoute, { channel: 'imessage' }>;
    reaction: ParentReaction;
  }): Promise<ParentReactionSend>;
  /** The private line a group sender gets when their own turn budget is spent
   * (flood-line.ts, VIL-463). Non-nullable (rule #11): no preset line underneath it;
   * a line that cannot be written means nothing is sent. */
  floodLine: FloodLineComposer;
  /**
   * Write down a full-plan offer the coach just made, against the message that carried
   * it. Non-nullable (rule #11): an offer sentence a parent can read with no ledger row
   * behind it is a question Hale cannot answer, so "no writer wired" is not a state
   * this router has.
   */
  recordPlanOffer(
    database: Database,
    input: {
      familyId: string;
      offer: PlanOffer;
      channelMessageId: string | null;
      now: Date;
    },
  ): Promise<unknown>;
  /**
   * Write down the "I'll come back to you" the coach just said, against the message that
   * carried it. Non-nullable for the sharper version of the reason above: a promise a
   * parent reads with no ledger row behind it is a debt no sweep can keep and no digest
   * can count — the 2026-08-20 defect exactly — so "no writer wired" is not a state this
   * router has (rule #11).
   */
  recordActivityPromise(
    database: Database,
    input: {
      familyId: string;
      promise: ActivityPromise;
      channelMessageId: string | null;
      /** The language the parent asked for in this text, else the screen's tag of it, or
       * null: the follow-up that keeps the promise may be written in it (activity/sweep.ts). */
      askLanguage: string | null;
      now: Date;
    },
  ): Promise<ActivityPromiseRecordOutcome>;
  /**
   * SEND THE DEEP PASS AFTER IT — the question-time half of the promise.
   *
   * The row above says Hale owes this family a find; this puts the research on a queue
   * the drain runs within the minute, so the parent gets the dated answer
   * in about four minutes rather than in a day (activity/deep-queue.ts).
   *
   * Non-nullable (rule #11), and its absence is IN the outcome: `not_enqueued` with a
   * reason is what a router that could not dispatch says out loud. It has to be, because
   * every failure here is INVISIBLE from the parent's side — the promise is still a row,
   * the hourly sweep still keeps it, and the only thing lost is the speed this whole lane
   * exists for. A silent no-op would look exactly like a subject nobody thought worth
   * researching.
   */
  dispatchDeepResearch(payload: DeepResearchPayload, askedBy: string): Promise<DeepDispatchOutcome>;
  /**
   * What the parent's own message settled, written down before anything reads state
   * (VIL-294 — lib/channel/stated-state.ts).
   *
   * Non-nullable (rule #11), and the absence case is IN the outcome rather than in the
   * wiring: a router that could not write down "we booked already" would go on
   * acknowledging a booking nobody recorded and then raise the same checkpoint a week
   * later, which is precisely the 2026-08-13 → 08-20 chain this dep closes.
   */
  recordStatedState(
    database: Database,
    input: { familyId: string; parentUserId: string; body: string; now: Date },
  ): Promise<StatedStateOutcome>;
  /**
   * IS THIS MESSAGE AN ANSWER TO THE WEEKDAY-CARE ASK, AND ABOUT WHICH CHILD? (VIL-360)
   *
   * One dep rather than two, because the two questions behind it are one question: an
   * ask that is open and an answer that came through a DIFFERENT door are both "not an
   * answer to this", and the router has nothing useful to do with either half alone.
   * Every refusal is named rather than folded into a null (rule #11) — `wrong_channel`
   * is a forwarded email landing inside the window, and it is a different thing to know
   * than a question nobody asked, which is a different thing again from `child_gone`.
   *
   * `open` MEANS THE CHILD IS STILL THERE. The answer is filed against the child the
   * ask named, so the one reader that supplies that id is the one place a removed child
   * can be caught before the fact's foreign key catches it instead.
   *
   * Non-nullable, and paired with the writer below: a router that could be assembled
   * without either would hear "she's home with me" in answer to a question Hale asked
   * yesterday and write nothing, while looking exactly like an ordinary coach turn.
   */
  /**
   * Read a parent's reply to a legacy care ask. Non-nullable (rule #11): a router
   * with no reader would hear the answer and write nothing while looking like an
   * ordinary coach turn. No client is `nothing_stated`, named in the reader's log.
   */
  weekdayCareReader: WeekdayCareReader;
  /**
   * Reads a yes or a no the resolver does not own (a weekday search). Absence
   * is named and the turn is unreadable. Carrier STOP never reaches this reader.
   */
  consent?: ConsentReader;
  /**
   * Writes the drafts receipt when a turn breaks after drafting. Absence is
   * named and the parent is not handed a keyword sentence. The drafts remain.
   */
  consentAsk?: ConsentAskWriter;
  weekdayCareAnswerTarget(
    database: Database,
    input: {
      familyId: string;
      parentUserId: string;
      inboundChannelMessageId: string;
      now: Date;
    },
  ): Promise<
    | { status: 'open'; childId: string }
    | {
        status: 'open';
        scope: 'search';
        prompt: 'after_school' | 'weekend_fallback' | 'break';
        eventKey: string | null;
      }
    | { status: 'open'; scope: 'break_dates'; schoolYear: string; question: string | null }
    | { status: 'no_open_ask' }
    | { status: 'wrong_channel' }
    | { status: 'child_gone' }
  >;
  /**
   * VIL-685 · reads the days of a winter break from a parent's answer to Hale's one
   * question about it. REQUIRED (rule #11): a router without it would hear the answer
   * and write nothing. No client is `nothing_stated`, named in the reader's log.
   */
  schoolBreakReplyReader: SchoolBreakReplyReader;
  /** Write down this family's winter break (lib/care/school-break/facts.ts). */
  recordSchoolBreak(database: Database, write: SchoolBreakWrite): Promise<void>;
  /**
   * A yes to a weekday-finder ask. Runs the existing activity search for this
   * family and returns either a grounded sentence or a named abstain. It does
   * not write a care fact.
   */
  searchWeekdays(input: {
    familyId: string;
    parentUserId: string;
    now: Date;
    prompt: 'after_school' | 'weekend_fallback' | 'break';
    eventKey: string | null;
  }): Promise<{ status: 'deliver'; body: string } | { status: 'abstain'; reason: string }>;
  /** Write down how this household covers its weekdays (lib/care/weekday.ts). */
  recordWeekdayCare(
    database: Database,
    input: {
      familyId: string;
      parentUserId: string;
      childId: string;
      care: WeekdayCare;
      provider: string | null;
      now: Date;
    },
  ): Promise<WeekdayCareWriteOutcome>;
  /**
   * What this family's ledger says, read beside the model call — the reconciliation
   * primitive's view (VIL-293). Non-nullable (rule #11): a router that could not read
   * the ledger would send every claim the model invented, which is the exact defect
   * this dep exists to close, and it would do it invisibly.
   */
  reconcileView(database: Database, input: { familyId: string; now: Date }): Promise<ReconcileView>;
  /**
   * VIL-581 · the claim reader in SHADOW, started after the reply is sent. It is handed
   * each attempt's reply and the verdict the gate already decided on, starts detached
   * and never throws, so nothing the parent receives waits on it or depends on it.
   * Required (rule #11): `off` is the flag's job, never an absent dep.
   */
  claimShadow: ClaimShadow;
  /**
   * VIL-581 PR 3 · the claim reader as part of the decision, for a family the flag
   * enforces. Required (rule #11): `off` is the flag's job, never an absent dep.
   */
  claimEnforcer: ClaimEnforcer;
  /**
   * Write down the registration watch the coach just promised, against the message that
   * carried it. Non-nullable for the same reason `recordActivityPromise` is: the whole
   * point of MINTING rather than refusing is that the promise gets kept, and a mint that
   * silently did not happen leaves the parent with the sentence and nothing behind it.
   */
  recordRegistrationWatch(
    database: Database,
    input: {
      familyId: string;
      mint: RegistrationWatchMint;
      channelMessageId: string | null;
      now: Date;
    },
  ): Promise<unknown>;
  /**
   * Arm the course-page watch the coach just started, against the message that carried
   * the arming sentence. Non-nullable (rule #11) for the same reason its two neighbours
   * are, plus one of its own: the parent has been told a third party is being polled on
   * their behalf, and a router with no writer wired would say so every time and watch
   * nothing. Its own failures are audit rows rather than throws — see armWatchedSpot.
   */
  armWatchedSpot(
    database: Database,
    input: {
      familyId: string;
      parentUserId: string;
      intent: SpotWatchIntent;
      channelMessageId: string | null;
      now: Date;
    },
  ): Promise<WatchedSpotArmOutcome>;
  /**
   * VIL-303 · write down the no this reply gave about a deferred capability, or the
   * earlier no it corrected, against the message that carried it. Non-nullable (rule
   * #11): a no nobody recorded is one nobody can correct once the capability is real.
   */
  recordCapabilityNotes(
    database: Database,
    input: {
      familyId: string;
      parentUserId: string;
      notes: CapabilityNotes;
      channelMessageId: string | null;
      now: Date;
    },
  ): Promise<CapabilityNotesOutcome>;
  limiter: RateLimiter;
  now(): Date;
  log: Pick<Console, 'info' | 'warn' | 'error'>;
  /** Test seam. Production uses {@link TURN_DEADLINE_MS}. */
  turnDeadlineMs?: number;
  /** Test seam. Production uses {@link TURN_CUTOVER_MS}. */
  turnCutoverMs?: number;
  /** Test seam for GATE 2c / 2c-bis. Production uses {@link CALL_TIMEOUT_MS}. */
  callTimeoutMs?: number;
  /** Test seam. Production uses BUBBLE_GAP_MS (linq/bubble-gap.ts). */
  bubbleGapMs?: number;
  /**
   * After the reply is on its way, ask the model whether this turn opened,
   * moved, or closed a workstream (VIL-419). Optional so a router assembled
   * for a test that never reaches the coach does not grow a dependency.
   * Production always sets it. The router starts it and does not await it
   * inside the turn deadline: a slow extract must not log "nothing sent"
   * or defer a turn whose reply already went out. A miss is logged inside
   * the implementation and never fails the turn.
   */
  rememberWorkstream?(input: {
    familyId: string;
    parentText: string;
    haleText: string;
    provenance: string;
    now: Date;
  }): Promise<void>;
  /**
   * After the reply is on its way, extract durable family facts from this turn
   * (post-reply memory). Optional so a router assembled for a test that never
   * reaches the coach does not grow a dependency. Production always sets it.
   * Same detach contract as {@link rememberWorkstream}: the parent is not waiting.
   */
  rememberFamilyFacts?(input: {
    familyId: string;
    parentUserId: string;
    parentText: string;
    haleText: string;
    audience: 'direct' | 'group';
    now: Date;
  }): Promise<void>;
}

/** Why a turn went back to the queue instead of answering. `model_unreachable` is the
 * arc's own reason; the rest are the composer's, and they mean Hale had nothing
 * sendable to say rather than nobody to say it. */
export type TurnDeferralReason =
  | 'model_unreachable'
  | 'turn_timeout'
  | 'model_unanswered'
  | 'moment_unwritten'
  /** A side reply's claim holds the text, inside its lease (turn-ledger.ts `held`). */
  | 'side_claim_held'
  /** Both claim reads failed after the coach wrote a reply and no drafts. The
   * job goes back so a later attempt can still send that reply (VIL-936). */
  | 'claim_read_failed'
  | ApologyFallback;

/**
 * The turn is not finished, and the parent gets NOTHING right now.
 *
 * Thrown so the drain FAILS rather than completes the job (lib/cron/drain.ts), which is
 * what puts it back on `channel.message.received` for pg-boss to re-drive with backoff.
 * The pipeline runs again on the next attempt — including the off-domain screen,
 * so the deterministic safety lane it fails open past during an outage gets its chance
 * the moment the provider returns. While `TURN_RESUME_ENABLED` is on, finished tool
 * and context results from the earlier attempt are reused.
 *
 * The founder's trade, stated plainly: a real answer two hours late beats a canned one
 * on time. At the retry ceiling, with `TURN_RESUME_ENABLED` off, the job dead-letters
 * and the parent is never answered at all — see the ceiling in lib/cron/drain.ts.
 * With the flag on, the last attempt asks the model once more before that dead letter.
 */
export class TurnDeferred extends Error {
  readonly reason: TurnDeferralReason;

  constructor(reason: TurnDeferralReason, cause: unknown) {
    super(`channel router: turn deferred (${reason})`, { cause });
    this.name = 'TurnDeferred';
    this.reason = reason;
  }
}

export type RouterStatus =
  /** The ledger row named by the job is gone — nothing to route. */
  | 'unknown_message'
  /** Not a parent: answered with M6's line, never threaded, never modelled. */
  | 'not_a_parent'
  /** No active verified channel to answer on. Nothing sent (CASL). */
  | 'unreachable'
  /** A group turn that cannot name its group thread. Refused: nothing sent, no thread. */
  | 'group_unscoped'
  /** A deterministic handler owned it. */
  | 'handled'
  /** A parent answered an open question in their own words, and the handler that owns
   * that question acted on it — either read against everything outstanding (resolve.ts)
   * or picked off the menu Hale had just offered them (disambiguation.ts). Distinct from
   * `handled` on purpose: it is the number that says whether this arc is working. */
  | 'resolved'
  /** More than one question was open and the reply named none of them, so Hale asked
   * which — in one sentence, never a menu. */
  | 'clarified'
  | 'flood_held'
  /** The off-domain lane answered it with a fixed line; no coach turn was spent. */
  | 'deflected'
  | 'agent_replied'
  /** #973 · the coach wrote nothing; the turn is claimed answered and nothing was sent. */
  | 'agent_silent'
  /** VIL-680 · the coach's tapback was the whole answer, and no words went. */
  | typeof REACTED_ALONE
  /** VIL-680 · the coach chose a tapback as the whole answer and Linq did not take it. The
   * turn is claimed answered and nothing was sent in its place. */
  | 'agent_reaction_unsent'
  | 'agent_failed'
  /** This text already has Hale's answer, and the queue handed it back anyway. The turn
   * stops before anything is threaded, spent or sent (turn-ledger.ts). */
  | 'already_answered'
  /** An earlier text's turn read this one with it (burst.ts) and answers both. Nothing
   * threaded, counted or sent here. */
  | 'folded'
  /** The turn broke because the provider was unreachable AND the text named an
   * emergency: the fixed safety line went out with no model in the loop (smoke-alarm.ts).
   * A distinct status from `agent_failed` because it is the one outcome where a failed
   * turn still answered the question the parent actually asked. */
  | 'smoke_alarm_fired'
  /** VIL-477: Hale left this group chat while the turn was in flight. Nothing sent. */
  | 'group_left'
  /** A handler's receipt was for its asker alone (onlyToAsker) on a group turn, and the
   * asker has no enrolled SMS channel at a phone number to take it 1:1. The handler did
   * its work; nothing was sent, to them or to the group. */
  | 'asker_unreachable';

export interface RouterResult {
  status: RouterStatus;
  /** Which handler claimed it, when one did. */
  handler: string | null;
  conversationId: string | null;
  /** Which lane deflected it, when one did. Null for every other status — including an
   * in-domain turn, which is not an unmet intent and is counted as nothing. */
  lane: UnmetIntentLane | null;
  /**
   * VIL-706 · on `not_a_parent` for a caregiver Hale may answer: null when the scoped
   * line went out, or why it did not (`flag_off`, or `unwritten` after #ops was paged).
   * On a `handled` turn, set only when the handler held a door line. Absent otherwise.
   */
  lineHeld?: DoorLineHold | null;
}

/**
 * The extract starts when the reply is already out. It is not part of the
 * turn, and the job does not wait for it: waiting would hold this parent's
 * queue on a model call that cannot change the text they already have.
 *
 * The drain runs inside `after()` on Vercel. When that callback returns, the
 * invocation can be suspended and a detached promise is lost. `waitUntil`
 * from `@vercel/functions` registers the same task on the request context, so
 * the platform keeps the function alive until the extract settles. Outside a
 * request the context has no `waitUntil` and the call is a no-op; the promise
 * still runs. A failure is logged on the task itself and does not re-drive
 * the turn.
 */
function detachWorkstream(deps: ChannelRouterDeps, trailed: Promise<unknown>[]): ChannelRouterDeps {
  if (!deps.rememberWorkstream && !deps.rememberFamilyFacts) return deps;
  const remember = deps.rememberWorkstream;
  const rememberFacts = deps.rememberFamilyFacts;
  return {
    ...deps,
    ...(remember
      ? {
          rememberWorkstream: (input) => {
            const task = remember(input).catch((err: unknown) => {
              deps.log.error(
                { err: err instanceof Error ? err.name : 'unknown' },
                'channel router: workstream extract failed',
              );
            });
            trailed.push(task);
            waitUntil(task);
            return Promise.resolve();
          },
        }
      : {}),
    ...(rememberFacts
      ? {
          rememberFamilyFacts: (input) => {
            const task = rememberFacts(input).catch((err: unknown) => {
              deps.log.error(
                { err: err instanceof Error ? err.name : 'unknown' },
                'channel router: family fact extract failed',
              );
            });
            trailed.push(task);
            waitUntil(task);
            return Promise.resolve();
          },
        }
      : {}),
  };
}

export async function routeChannelMessage(
  deps: ChannelRouterDeps,
  job: ChannelMessageReceivedJob,
): Promise<RouterResult> {
  const deadlineMs = deps.turnDeadlineMs ?? TURN_DEADLINE_MS;
  const cutoverMs = deps.turnCutoverMs ?? TURN_CUTOVER_MS;
  const signal = turnDeadlineSignal(deadlineMs, cutoverMs);
  const queries = turnQuerySignal(signal);
  const trailed: Promise<unknown>[] = [];
  const turnDeps = detachWorkstream(deps, trailed);
  const wait: TurnWait = { end: async () => undefined, side: null };
  // Flipped at the transport call, not when the reply is composed. A failure before
  // that call has not texted anyone. A failure after it must not run the coach again.
  const handoff: TurnHandoff = { happened: false, settle: null };
  try {
    const result = await runTurnThen(
      signal,
      () => withQueryAbort(queries, () => routeChannelMessageInner(turnDeps, job, wait, handoff)),
      [],
    );
    // The extract keeps running after the job returns. Holding the reference
    // is what keeps the rejection handler attached for the life of the call.
    void trailed;
    return result;
  } catch (err) {
    if (err instanceof ChatLeftError) {
      await noteUnanswered(deps, job, 'group_chat_left');
      return done(deps, job, {
        status: 'group_left',
        handler: null,
        conversationId: null,
        lane: null,
      });
    }
    // The transport was already called. Claiming closes the turn: the send key is this
    // inbound's, so a re-drive would be the same text again, and the coach must not
    // compose a different one. A deadline after the handoff is the same fact.
    if (handoff.happened && handoff.settle) return await handoff.settle(err);
    const timedOut =
      (err instanceof TurnDeferred && err.reason === 'turn_timeout') ||
      isTurnTimeout(err) ||
      signal.aborted;
    if (!timedOut) throw err;
    // Last retry still unfinished: one more model reply before the job can
    // dead-letter. Gemini first, Bedrock Sonnet 4.6 only if that misses.
    if (turnResumeEnabled(job.family_id) && inboundAttemptIsLast(job)) {
      try {
        const answered = await answerLastResort(deps, job);
        if (answered) return answered;
      } catch (lastErr) {
        deps.log.error(
          {
            channelMessageId: job.channel_message_id,
            familyId: job.family_id,
            fault: lastErr instanceof Error ? lastErr.name : typeof lastErr,
          },
          'channel router: last-resort reply did not send',
        );
      }
    }
    // The fast reply already failed and this attempt was deferred. Doing it again
    // here would page the miss twice and write the ledger twice.
    if (err instanceof TurnDeferred && err.reason === 'turn_timeout') throw err;
    // Nothing goes out. The job fails so the per-parent key is free for the
    // next text; the ledger is what makes a re-drive answer at most once.
    deps.log.error(
      {
        channelMessageId: job.channel_message_id,
        familyId: job.family_id,
        outcome: TURN_TIMEOUT,
      },
      'channel router: turn deadline fired — nothing sent',
    );
    try {
      await deps.turns.recordDeferred({
        familyId: job.family_id,
        parentUserId: job.parent_user_id,
        channelMessageId: job.channel_message_id,
        reason: TURN_TIMEOUT,
      });
    } catch (ledgerErr) {
      deps.log.error(
        { code: ledgerErr instanceof Error ? ledgerErr.name : 'unknown', outcome: TURN_TIMEOUT },
        'channel router: could not record the turn timeout',
      );
    }
    await captureAgentError({
      lane: 'coach',
      reason: TURN_TIMEOUT,
      familyId: job.family_id,
      incidentId: job.channel_message_id,
      paged: true,
    });
    // The re-drive is how the parent gets an answer once the connections this
    // attempt was holding are free. Nothing is texted. #ops still hears it:
    // a turn that ran to the deadline is the failure, not a quiet retry.
    await pageOps(deps.database, {
      site: 'coach_turn_deadline',
      facts: { reason: 'turn_timeout' },
      ref: job.channel_message_id,
    });
    throw new TurnDeferred('turn_timeout', err);
  } finally {
    // Every exit, the deadline's included: no typing bubble left up after the turn is over.
    await wait.end();
    // A side turn still in flight ends before this job frees the parent's key, so its text
    // cannot start its own turn meanwhile.
    await wait.side?.stop();
    // done() already logged and deleted. A timeout or a defer never reaches it,
    // and that was the turn whose stages were missing.
    logUnfinishedStages(deps, job);
  }
}

function logUnfinishedStages(deps: ChannelRouterDeps, job: ChannelMessageReceivedJob): void {
  const stages = routeStageMs.get(job.channel_message_id);
  if (!stages) return;
  routeStageMs.delete(job.channel_message_id);
  deps.log.info(stageFields(deps, job, stages), 'channel router: stages');
}

function stageFields(
  deps: ChannelRouterDeps,
  job: ChannelMessageReceivedJob,
  stages: RouteStageMs,
): Record<string, unknown> {
  return {
    channelMessageId: job.channel_message_id,
    familyId: job.family_id,
    elapsedMs: deps.now().getTime() - stages.t0,
    burstMs: stages.burstMs,
    resolverMs: stages.resolverMs,
    handlerMs: stages.handlerMs,
    screenMs: stages.screenMs,
    screenCallMs: stages.screenCallMs,
    coachMs: stages.coachMs,
    coachCallMs: stages.coachCallMs,
  };
}

/** What covers a parent's wait for one turn, ended however the turn ends. */
interface TurnWait {
  end: () => Promise<void>;
  side: SideTurnWatch | null;
}

/** A reply this attempt has handed to the transport, and how the outer catch closes it. */
interface TurnHandoff {
  happened: boolean;
  settle: ((err: unknown) => Promise<RouterResult>) | null;
}

type RouteStageMs = {
  t0: number;
  burstMs?: number;
  resolverMs?: number;
  handlerMs?: number;
  screenMs?: number;
  /** The screen call itself, not the offset from the start of the turn. */
  screenCallMs?: number;
  coachMs?: number;
  /** The coach call itself, including a call that then defers. */
  coachCallMs?: number;
};
const routeStageMs = new Map<string, RouteStageMs>();

async function routeChannelMessageInner(
  deps: ChannelRouterDeps,
  job: ChannelMessageReceivedJob,
  wait: TurnWait,
  handoff: TurnHandoff,
): Promise<RouterResult> {
  const now = deps.now();
  const stages: RouteStageMs = { t0: now.getTime() };
  routeStageMs.set(job.channel_message_id, stages);
  const mark = (key: Exclude<keyof RouteStageMs, 't0'>) => {
    stages[key] = deps.now().getTime() - stages.t0;
  };

  // GATE 0 — have we been here before? The drain is at-least-once and the defer arc
  // makes re-drives routine, so this is the first question, before a row is written or a
  // token spent. `answered` ends the turn on the spot; `deferred` says the two
  // CONSUMING steps below (the thread write and the hourly budget) are already paid for
  // and must not be paid again. See turn-ledger.ts for why those two and not the rest.
  const stage = await deps.turns.stageOf({
    familyId: job.family_id,
    channelMessageId: job.channel_message_id,
  });
  if (stage === 'answered') {
    return done(deps, job, {
      status: 'already_answered',
      handler: null,
      conversationId: null,
      lane: null,
    });
  }
  if (stage === 'folded') {
    return done(deps, job, { status: 'folded', handler: null, conversationId: null, lane: null });
  }
  if (stage === 'held') {
    // The side turn that claimed it may still be sending. The re-drive reads it again.
    throw new TurnDeferred('side_claim_held', new Error('side_claim_held'));
  }
  if (stage === 'lapsed') {
    // That side reply never went: the claim is given back, and its thread row and budget
    // are already paid, so this is a re-drive.
    await deps.turns.releaseAhead({
      familyId: job.family_id,
      parentUserId: job.parent_user_id,
      channelMessageId: job.channel_message_id,
      reason: SIDE_TURN_LAPSED,
    });
  }
  const redriven = stage === 'deferred' || stage === 'lapsed';

  // BACK-TO-BACK TEXTS (burst.ts). Before any gate reads a word, so every gate below reads
  // the whole burst: a STOP or a crisis in the second text cannot slip past one.
  const burst = await deps.burst.plan(job, redriven ? 'deferred' : 'fresh');
  mark('burstMs');
  deps.log.info(
    {
      channelMessageId: job.channel_message_id,
      burstSize: burst.kind === 'anchor' ? burst.members.length : 1,
      settleWaitMs: burst.waitedMs,
      pickupMs: now.getTime() - Date.parse(job.received_at),
      ...(burst.kind === 'anchor' ? { readOutcome: burst.read } : { why: burst.why }),
    },
    'channel router: burst',
  );
  // From here a text that lands behind this turn may be answered beside it (side-turn.ts).
  // A side reply closes no open question, and keeps the one its own answer leaves.
  wait.side = watchSideTurns(deps, job, burst, ({ pendingAsk, ...reply }) =>
    sendReply(deps, {
      ...reply,
      openAsks: pendingAsk === null ? 'untouched' : { keeps: pendingAsk },
    }).then((sent) => sent.channelMessageId),
  );

  const loaded = await deps.loadContext(deps.database, job);
  if (!loaded) {
    return done(deps, job, {
      status: 'unknown_message',
      handler: null,
      conversationId: null,
      lane: null,
    });
  }
  const context = burst.kind === 'anchor' ? mergeBurstContext(loaded, burst) : loaded;

  if (context.reply) {
    const originChatId = context.reply.channel === 'imessage' ? context.reply.chatId : null;
    try {
      await noteGroupSyncConversation(deps.database, {
        familyId: job.family_id,
        originChatId,
        now,
      });
    } catch (err) {
      deps.log.warn(
        { code: err instanceof Error ? err.name : 'unknown' },
        'group sync: could not extend the settle window',
      );
    }
  }

  // Flipped in the same breath as the durable claim (see sendReply), so a failure
  // AFTER the transport accepted the answer cannot make this turn answer a second time
  // on its way out. The durable claim stops the next ATTEMPT; this stops this one.
  let answered = false;
  // The claim key is the inbound turn, not the bubble. Later bubbles of this same
  // attempt, and a resend that finds those bubbles already on record, re-enter
  // claimAnswer; a second insert would read as a concurrent duplicate and page.
  // Null until this attempt's insert settles. A throw leaves it null so a later
  // bubble can retry the write.
  let claimSettled: 'claimed' | 'already_answered' | null = null;
  // Set at the transport call itself (noteHandoff), not when the reply is chosen.
  // A crash after the handoff claims the turn: the send key is this inbound's, so
  // the re-drive cannot become a second text. A crash before the call leaves this
  // false, and the turn is closed without a send.
  let outboundAttempted = false;
  let failureConversationId: string | null = null;
  let replyIndex = 0;
  const nextReplyKey = () => turnReplySendKey(job.channel_message_id, replyIndex++);
  // A bubble that never left (consent still held) gives its handoff back. A later
  // bubble in the same turn keeps the flag if an earlier one already went.
  let handoffs = 0;
  const noteHandoff = () => {
    handoffs += 1;
    outboundAttempted = true;
    handoff.happened = true;
  };
  const abandonHandoff = () => {
    handoffs -= 1;
    if (handoffs > 0) return;
    handoffs = 0;
    outboundAttempted = false;
    handoff.happened = false;
  };
  const claimAnswer = async (reached: 'parent_reached' | 'nothing_sent' = 'parent_reached') => {
    answered = true;
    if (claimSettled !== null) return;
    const claim = await deps.turns.recordAnswered({
      familyId: job.family_id,
      parentUserId: job.parent_user_id,
      channelMessageId: job.channel_message_id,
      // The parent was not texted. The claim still closes the turn; the marker says so.
      ...(reached === 'nothing_sent' ? { nothingSent: true } : {}),
      folded:
        burst.kind === 'anchor'
          ? burst.members
              .map((member) => member.channelMessageId)
              .filter((id) => id !== job.channel_message_id)
          : [],
    });
    claimSettled = claim;
    if (claim === 'already_answered') {
      // The DB refused the claim: another attempt at this same turn answered first, so
      // the send THIS attempt just made was a duplicate reply. Send-then-claim makes
      // that structurally unpreventable at this seam (turn-ledger.ts); what the claim
      // buys is that it is a NAMED fact (rule #11) instead of a second clean 'answered'
      // row — and the queue-side cure (expiry above max turn wall-time, drain.ts) is
      // what makes this line rare.
      deps.log.warn(
        { channelMessageId: job.channel_message_id, familyId: job.family_id },
        'channel router: answer already claimed by a concurrent attempt — this send was a duplicate reply',
      );
      await captureAgentError({
        lane: 'coach',
        reason: 'double_send',
        familyId: job.family_id,
        incidentId: job.channel_message_id,
      });
    }
  };
  // A handler or a deflected send throws out of this function. The coach's own catch
  // claims before it returns. Either way a handed-off turn is not given back to the queue.
  handoff.settle = async (err: unknown) => {
    const neverAccepted = linqHttpNeverAccepted(err);
    const reason = linqSendMayHaveLanded(err)
      ? 'send_unconfirmed'
      : neverAccepted
        ? 'model_unanswered'
        : 'broke_after_answering';
    await claimAnswer(
      neverAccepted || reason === 'send_unconfirmed' ? 'nothing_sent' : 'parent_reached',
    );
    await deps.turns.recordFailed({
      familyId: job.family_id,
      parentUserId: job.parent_user_id,
      channelMessageId: job.channel_message_id,
      reason,
    });
    deps.log.error(
      {
        channelMessageId: job.channel_message_id,
        err: err instanceof Error ? err.name : 'unknown',
        reason,
      },
      'channel router: the reply was handed to the transport and the turn failed',
    );
    await captureAgentError({
      lane: 'coach',
      reason,
      familyId: job.family_id,
      incidentId: job.channel_message_id,
      paged: true,
    });
    await (deps.reportFailures ?? reportTurnFailures)(deps.database);
    return done(deps, job, {
      status: 'agent_failed',
      handler: null,
      conversationId: failureConversationId,
      lane: null,
    });
  };

  // GATE 1 — who is talking. Before the thread is opened, so a non-parent's message can
  // never appear in the parents' Ask history.
  if (context.role === null || !PARENT_ROLES.has(context.role)) {
    let scopedHeld: DoorLineHold | null | undefined;
    if (context.reply && isOutsiderWeMayAnswer(context.role)) {
      // Ledgered and audited like every other outbound (rule #6) — but with NO
      // conversation, because a caregiver's exchange must never appear in the parents'
      // Ask history. That is the one difference between this send and a parent's.
      // The model writes it from the parent's name alone (VIL-706): what the caregiver
      // asked is never in the facts, so it cannot be repeated back.
      const line = await composeDoorLine({
        purpose: 'caregiver_scoped_reply',
        language: await familySpeechLanguage(deps.database, job.family_id),
        facts: { parentName: context.primaryParentName ?? '' },
      });
      if (line.sent) {
        await sendReply(deps, {
          route: context.reply,
          body: line.body,
          job,
          conversationId: null,
          claim: claimAnswer,
          openAsks: { leaves: null },
          sendKey: nextReplyKey(),
          onHandoff: noteHandoff,
          onAbandon: abandonHandoff,
        });
      } else {
        // Nothing goes out, and the composer logged why. The answer is still claimed,
        // so a re-driven turn does not try again and text the caregiver twice.
        await claimAnswer();
      }
      scopedHeld = lineHeld(line);
    }
    return done(deps, job, {
      status: 'not_a_parent',
      handler: null,
      conversationId: null,
      lane: null,
      ...(scopedHeld === undefined ? {} : { lineHeld: scopedHeld }),
    });
  }

  if (!context.reply) {
    await noteUnanswered(deps, job, TURN_UNREACHABLE);
    return done(deps, job, {
      status: 'unreachable',
      handler: null,
      conversationId: null,
      lane: null,
    });
  }
  const route = context.reply;
  // VIL-439: a group turn is scoped as a group whatever the flags say. `context.inGroup`
  // is false while group onboarding v2 is dark, but the door still marks every group
  // message (`job.in_group`), and that message must never run as the sender's 1:1 turn:
  // it gets the group thread, the group audience, and the group-scoped tools and context.
  const inGroup = context.inGroup || job.in_group === true;

  // VIL-463: a job that does not say whether it came from a group (the reconciler's
  // re-drive, or a job queued before the bit existed) is NOT a 1:1 turn when it arrived
  // in an iMessage chat, which may be a group. It is refused before any thread is
  // opened, so it can never get the sender's 1:1 thread.
  if (!inGroup && job.in_group === undefined && route.channel === 'imessage' && route.chatId) {
    await noteUnanswered(deps, job, 'group_thread_unscoped');
    return done(deps, job, {
      status: 'group_unscoped',
      handler: null,
      conversationId: null,
      lane: null,
    });
  }

  // THREAD. One long-lived conversation per parent, resolved through the note anchor's
  // partial unique index so two texts arriving together cannot fork it.
  const noteKey = channelThreadNoteKey({
    inGroup,
    channel: route.channel,
    chatId: route.channel === 'imessage' ? route.chatId : null,
    parentUserId: job.parent_user_id,
  });
  // A group turn with no group to scope it to is refused, never run on the sender's
  // 1:1 thread (whose private history would reach the group).
  if (noteKey === null) {
    await noteUnanswered(deps, job, 'group_thread_unscoped');
    return done(deps, job, {
      status: 'group_unscoped',
      handler: null,
      conversationId: null,
      lane: null,
    });
  }
  const conversationId = await resolveOrCreateNoteConversation(
    job.family_id,
    noteKey,
    deps.database,
  );
  failureConversationId = conversationId;
  // Once per TEXT, not once per attempt. A deferred turn already put these words in the
  // thread, and the coach re-reads that thread on the attempt that finally works.
  if (!redriven) {
    // VIL-479 (Devin BUG_0001): the parent's Linq id rides on their turn, so a later
    // `message.edited` from them rewrites what the coach re-reads, not only the ledger.
    // A burst threads each text as its own row with its own id, never the joined body.
    const texts =
      burst.kind === 'anchor'
        ? burst.members.map((member) => ({
            body: member.body,
            providerMessageId: member.providerMessageId,
          }))
        : [{ body: context.body, providerMessageId: job.provider_message_id }];
    const editable = linqMessageEditEnabled() && route.channel === 'imessage';
    for (const text of texts) {
      const inboundProviderId = editable ? text.providerMessageId : null;
      await appendMessage(conversationId, 'user', text.body, deps.database, {
        childId: null,
        topic: null,
        authorUserId: job.parent_user_id,
        ...(inboundProviderId ? { providerMessageId: inboundProviderId } : {}),
      });
    }
  }

  // Read at most once per turn, by whoever needs it first — a handler about to claim a
  // bare affirmative, the resolver, or nobody at all.
  let openQuestions: Promise<readonly OpenQuestion[]> | null = null;
  const readOpenQuestions = () => {
    // VIL-463: every open question is a 1:1 ask (an approval, an intro, a readiness
    // check...), and no source records the thread it was asked in. A group turn may
    // only answer questions asked in that group, so it answers none of them: a "yes"
    // in the group can never resolve, or show the coach, a 1:1 ask.
    //
    // VIL-443: the one exception is a plan drafted IN THIS GROUP. Its draft carries a
    // `group_plan.drafted` row naming this chat, so it was asked here, and a seated
    // parent's yes here may approve it. Only those approvals are kept; every other
    // question stays 1:1-only.
    if (inGroup) {
      const groupChatId = route.channel === 'imessage' ? route.chatId : null;
      const groupDrafted = deps.groupPlanActionIds;
      if (!groupChatId || !groupDrafted) {
        openQuestions ??= Promise.resolve([]);
        return openQuestions;
      }
      openQuestions ??= (async () => {
        const ids = await groupDrafted(deps.database, {
          familyId: job.family_id,
          chatId: groupChatId,
        });
        if (ids.size === 0) return [];
        const all = await deps.questions.open(deps.database, {
          familyId: job.family_id,
          parentUserId: job.parent_user_id,
          now,
          channelMessageId: job.channel_message_id,
          surface: 'group',
        });
        return all.filter((question) => question.kind === 'approval' && ids.has(question.id));
      })();
      return openQuestions;
    }
    openQuestions ??= deps.questions.open(deps.database, {
      familyId: job.family_id,
      parentUserId: job.parent_user_id,
      now,
      channelMessageId: job.channel_message_id,
    });
    return openQuestions;
  };

  // THE WAIT, covered for as long as the parent waits. The bubble goes up once the turn
  // outlives LINQ_TYPING_SHOW_DELAY_MS, so a deterministic reply that leaves in a breath
  // never flashes it, while a slow one (the plan a "yes" composes) shows it; the think
  // section raises it at once. Cleared before every send so a tick cannot put it back up
  // between "stop" and the message, and when the turn ends however it ends (`wait.end`).
  let typingLive = false;
  let typingTimer: ReturnType<typeof setInterval> | null = null;
  let typingDelay: ReturnType<typeof setTimeout> | null = null;
  let typingStarting: Promise<void> | null = null;
  const startTyping = async () => {
    if (typingDelay) {
      clearTimeout(typingDelay);
      typingDelay = null;
    }
    if (route.channel !== 'imessage' || typingLive) return;
    typingLive = true;
    typingStarting = signalImessageTyping(route, 'start', deps.log);
    typingTimer = setInterval(() => {
      if (!typingLive) return;
      void signalImessageTyping(route, 'start', deps.log);
    }, LINQ_TYPING_REFRESH_MS);
    await typingStarting;
  };
  const stopTyping = async () => {
    if (typingDelay) {
      clearTimeout(typingDelay);
      typingDelay = null;
    }
    if (typingTimer) {
      clearInterval(typingTimer);
      typingTimer = null;
    }
    if (!typingLive) return;
    typingLive = false;
    if (typingStarting) await typingStarting;
    await signalImessageTyping(route, 'stop', deps.log);
  };
  wait.end = stopTyping;
  if (route.channel === 'imessage') {
    typingDelay = setTimeout(() => {
      void startTyping();
    }, LINQ_TYPING_SHOW_DELAY_MS);
    if (typeof typingDelay.unref === 'function') typingDelay.unref();
  }
  // A 1:1 iMessage turn lit for bubbles (COACH_BUBBLES), or a group iMessage turn
  // lit for Kat's voice. Its several messages arrive paced (linq/bubble-gap.ts).
  const groupKatVoice =
    inGroup &&
    route.channel === 'imessage' &&
    route.service === 'iMessage' &&
    linqGroupKatVoiceEnabled();
  const bubblesLit =
    (!inGroup && takesBubbles(route, job) && coachBubblesEnabled(job.family_id)) || groupKatVoice;
  const handlerGaps =
    bubblesLit && route.channel === 'imessage'
      ? bubbleGaps({
          chatId: route.chatId,
          service: route.service,
          log: deps.log,
          gapMs: deps.bubbleGapMs,
        })
      : null;
  let handlerSent = false;
  const turn: HandlerContext = {
    familyId: job.family_id,
    parentUserId: job.parent_user_id,
    conversationId,
    body: context.body,
    ...(context.media && context.media.length > 0 ? { inboundMedia: context.media } : {}),
    ...(burst.kind === 'anchor' ? { burstSize: burst.members.length } : {}),
    // The job says it for its own text; a folded text's row says it for that text.
    // The unread members' own words ride with the flag so signup re-reads each one.
    // `mergeBurstContext` joins every non-empty member into `body`; a joined read is
    // not the unread member's own text.
    ...(job.opt_out_unread === true ||
    (burst.kind === 'anchor' && burst.members.some((member) => member.optOutUnread))
      ? {
          optOutUnread: true as const,
          optOutUnreadBodies: unreadOptOutBodiesForTurn({
            jobUnread: job.opt_out_unread === true,
            loneBody: context.body,
            burstMembers: burst.kind === 'anchor' ? burst.members : null,
          }),
        }
      : {}),
    // A handler that answers for itself sends on the SAME route this turn resolved, and
    // has no way to reach any other one. stopTyping clears whatever the wait put up. On a
    // lit turn each message after the handler's first (the plan a "yes" composes) waits
    // the bubble gap.
    send: async (body: string) => {
      await stopTyping();
      const folded = await withPassport(body);
      const pieces = urlOwnBubbleEnabled() ? urlOwnBubbles(folded) : [folded];
      let sent: Awaited<ReturnType<typeof sendStamped>>['sent'] | null = null;
      for (const [pieceIndex, piece] of pieces.entries()) {
        const sendKey = nextReplyKey();
        const prior = await acceptedTurnReply(deps, sendKey, job.family_id);
        if (prior) {
          noteHandoff();
          sent = {
            providerMessageId: prior.providerMessageId ?? prior.id,
            channel: route.channel,
            ...(route.channel === 'imessage' ? { chatId: route.chatId } : {}),
          };
          continue;
        }
        // The same one retry as a coach reply: only a certain HTTP refusal, the same key.
        const go = () =>
          sendStamped(deps, {
            route,
            body: piece,
            sendKey,
            onHandoff: noteHandoff,
            onAbandon: abandonHandoff,
          }).then((stamped) => stamped.sent);
        const paced =
          handlerSent && handlerGaps ? await handlerGaps(go, sentUnlessThrown) : await go();
        handlerSent = true;
        // The caller records the first bubble. A later URL bubble is its own send.
        if (pieceIndex === 0 || sent === null) sent = paced;
      }
      if (!sent) throw new Error('channel router: handler send had no bubble');
      return sent;
    },
    now,
    resolved: null,
    openQuestions: readOpenQuestions,
    inboundChannelMessageId: job.channel_message_id,
  };

  /**
   * The turn's ANSWER: sent, then claimed, so a re-drive can never send a second one.
   *
   * `medicalSource` is the ONE fact about a reply that its ledger row carries beyond
   * delivery — see sendReply. Null for every answer that is not the medical lane's, which
   * is all of them but one.
   */
  const withPassport = async (body: string) => {
    // After the model's text, before anything else is folded in. A venue page named in
    // the reply is appended here so a later trim cannot cut it, and a read that fails
    // leaves the reply itself intact.
    const linked = await foldHeldVenuePages(deps.database, conversationId, body);
    if (!interestPassportEnabled()) return linked;
    return foldPassportIntoOutbound({
      database: deps.database,
      familyId: job.family_id,
      parentUserId: job.parent_user_id,
      inboundBody: context.body,
      outboundBody: linked,
      now,
    });
  };

  const answer = async (
    body: string,
    medicalSource: MedicalReplySource | null = null,
    replySource: ReplySource | null = null,
    templateKey: string | null = null,
    groupSync?: GroupActivityDecision,
    pendingAsk: PendingAsk | null = null,
    onSent?: () => Promise<unknown>,
    threadSource: schema.MessageSource | null = null,
    voiceMemo = false,
    safetyReply = false,
    stamp?: SendStamp,
    reaction?: ReactionPlan,
  ) => {
    const folded = await withPassport(body);
    const pieces = urlOwnBubbleEnabled() ? urlOwnBubbles(folded) : [folded];
    if (pieces.length > 1) {
      let first: SentAnswer | null = null;
      for (const [pieceIndex, piece] of pieces.entries()) {
        const sent = await sendReply(deps, {
          route,
          body: piece,
          sendKey: nextReplyKey(),
          onHandoff: noteHandoff,
          onAbandon: abandonHandoff,
          job,
          conversationId,
          // One claim for the answer. A second claim pages double_send (VIL-977 f).
          ...(pieceIndex === pieces.length - 1 ? { claim: claimAnswer } : {}),
          ...(pieceIndex === 0 && stamp ? { stamp } : {}),
          medicalSource: pieceIndex === 0 ? medicalSource : null,
          replySource: pieceIndex === 0 ? replySource : null,
          threadSource,
          // The URL bubble must not settle the ask the sentence just left.
          openAsks: pieceIndex === 0 ? { leaves: pendingAsk } : 'untouched',
          ...(pieceIndex === 0 && groupSync ? { groupSync } : {}),
          templateKey: pieceIndex === 0 ? templateKey : null,
          beforeSend: stopTyping,
          ...(pieceIndex === 0 && onSent ? { onSent } : {}),
          voiceMemo: pieceIndex === 0 ? voiceMemo : false,
          ...(pieceIndex === 0 && reaction ? { reaction } : {}),
          ...(pieceIndex === 0 ? {} : { laterBubble: true }),
          inboundBody: context.body,
          stickerRead: {
            audience: inGroup || job.in_group === undefined ? 'group' : 'direct',
            parentAttachments: (context.media ?? []).map((part) => part.kind),
          },
          withheld:
            medicalSource !== null ? 'medical_reply' : safetyReply ? 'safety_reply' : undefined,
          effectRead: { audience: inGroup || job.in_group === undefined ? 'group' : 'direct' },
        });
        if (pieceIndex === 0) first = sent;
      }
      if (!first) throw new Error('channel router: the answer had no bubble');
      return first;
    }
    return sendReply(deps, {
      route,
      body: pieces[0] ?? folded,
      sendKey: nextReplyKey(),
      onHandoff: noteHandoff,
      onAbandon: abandonHandoff,
      job,
      conversationId,
      claim: claimAnswer,
      stamp,
      medicalSource,
      replySource,
      threadSource,
      openAsks: { leaves: pendingAsk },
      groupSync,
      templateKey,
      beforeSend: stopTyping,
      onSent,
      voiceMemo,
      ...(reaction ? { reaction } : {}),
      inboundBody: context.body,
      stickerRead: {
        // A chat Linq did not say is 1:1 might be a group, so it is read as one.
        audience: inGroup || job.in_group === undefined ? 'group' : 'direct',
        parentAttachments: (context.media ?? []).map((part) => part.kind),
      },
      // A medical answer or a safety reply (a crisis among them) always goes as its own
      // words: the lane's own facts about the reply decide, not its words.
      withheld: medicalSource !== null ? 'medical_reply' : safetyReply ? 'safety_reply' : undefined,
      // A chat Linq did not say is 1:1 might be a group, so it is read as one.
      effectRead: { audience: inGroup || job.in_group === undefined ? 'group' : 'direct' },
    });
  };

  const answerAsker = async (
    body: string,
    _medicalSource?: MedicalReplySource | null,
    _replySource?: ReplySource | null,
    templateKey: string | null = null,
    stamp?: SendStamp,
  ) => {
    const pieces = urlOwnBubbleEnabled() ? urlOwnBubbles(body) : [body];
    let first: SentAnswer | null = null;
    for (const [pieceIndex, piece] of pieces.entries()) {
      const sent = await sendReply(deps, {
        route: { channel: 'sms', to: route.to },
        body: piece,
        job,
        conversationId: null,
        templateKey: pieceIndex === 0 ? templateKey : null,
        ...(pieceIndex === 0 && stamp ? { stamp } : {}),
        ...(pieceIndex === pieces.length - 1 ? { claim: claimAnswer } : {}),
        openAsks: pieceIndex === 0 ? { leaves: null } : 'untouched',
        beforeSend: stopTyping,
        ...(pieceIndex === 0 ? {} : { laterBubble: true }),
        sendKey: nextReplyKey(),
        onHandoff: noteHandoff,
        onAbandon: abandonHandoff,
      });
      if (pieceIndex === 0) first = sent;
    }
    if (!first) throw new Error('channel router: the asker answer had no bubble');
    return first;
  };

  /**
   * The coach's answer as several bubbles (a lit 1:1 iMessage turn). The outbound folds
   * read the whole answer once and only ever append, so whatever they add rides the last
   * bubble, where the skill puts the one question.
   */
  const answerBubbles = async (
    bubbles: readonly string[],
    threadSource: schema.MessageSource | null,
    voiceMemo: boolean,
    stamps: readonly (SendStamp | undefined)[] | undefined,
  ) => {
    const whole = bubbles.join(REPLY_BUBBLE_BREAK);
    const folded = await withPassport(whole);
    if (!folded.startsWith(whole)) {
      throw new Error('channel router: an outbound fold rewrote the answer instead of appending');
    }
    const foldedBodies = [
      ...bubbles.slice(0, -1),
      `${bubbles.at(-1)}${folded.slice(whole.length)}`,
    ];
    const expanded = urlOwnBubbleEnabled()
      ? foldedBodies.flatMap((piece, index) => {
          const parts = urlOwnBubbles(piece);
          // The stamp stays on the words of the bubble it was planned for. A lifted URL
          // is never an ask anchor.
          const stampAt = parts.findIndex((part) => liftHttpUrls(part).urls.length === 0);
          return parts.map((body, partIndex) => ({
            body,
            stamp: partIndex === stampAt ? stamps?.[index] : undefined,
          }));
        })
      : foldedBodies.map((body, index) => ({ body, stamp: stamps?.[index] }));
    const bodies = expanded.map((part) => part.body);
    const aligned = stamps ? expanded.map((part) => part.stamp) : stamps;
    return sendReplySet(deps, {
      route,
      bodies,
      setKey: `turn-reply:${job.channel_message_id}`,
      stamps: aligned,
      job,
      conversationId,
      claim: claimAnswer,
      threadSource,
      openAsks: { leaves: null },
      beforeSend: stopTyping,
      voiceMemo,
      inboundBody: context.body,
      stickerRead: {
        audience: inGroup || job.in_group === undefined ? 'group' : 'direct',
        parentAttachments: (context.media ?? []).map((part) => part.kind),
      },
      effectRead: { audience: inGroup || job.in_group === undefined ? 'group' : 'direct' },
      onHandoff: noteHandoff,
      onAbandon: abandonHandoff,
    });
  };

  // A receipt for its asker alone, on a group turn, goes 1:1 only to the asker's own
  // enrolled SMS number, and only when that is the handle this text came from: a Linq
  // group handle can be an Apple ID address or someone else's number, and an asker who
  // never enrolled has not agreed to texts (CASL). Otherwise nothing is sent, to them or
  // to the group, and the outcome is named.
  const deliverVerdict = async (
    verdict: Extract<HandlerVerdict, { claimed: true }>,
  ): Promise<'delivered' | 'asker_unreachable'> => {
    const send = async (): Promise<'delivered' | 'asker_unreachable'> => {
      if (!(verdict.onlyToAsker && inGroup)) {
        await deliver(verdict, (body, how) =>
          answer(
            body,
            null,
            null,
            how.templateKey,
            how.groupSync,
            null,
            undefined,
            how.threadSource ?? null,
            false,
            false,
            how.stamp,
          ),
        );
        return 'delivered';
      }
      if (verdict.reply !== null) {
        const atPhone = normalizePhoneE164(route.to) === route.to;
        const enrolled = atPhone
          ? await resolveSendablePhone(deps.database, turn.parentUserId)
          : null;
        if (enrolled === null || enrolled !== route.to) {
          deps.log.warn(
            { outcome: 'asker_unreachable', atPhone, enrolled: enrolled !== null },
            'channel router: receipt for the asker alone not sent',
          );
          return 'asker_unreachable';
        }
      }
      await deliver(verdict, (body, how) =>
        answerAsker(body, null, null, how.templateKey, how.stamp),
      );
      return 'delivered';
    };
    const offerId = verdict.approvedStartOfferId?.trim();
    if (offerId) return withApprovedSignupStartSend(offerId, send);
    return send();
  };

  // E7. The screen's read of this text starts now, beside GATES 2a-3, and GATE 4 is
  // handed it. Only the read: nothing is stamped and no lane runs before GATE 4, so a
  // turn a gate claims costs one unused screen call and nothing else. The read never
  // rejects (a failed read opens the gate), and GATE 4 reads the same `context.body`.
  const screenRead = deps.offDomain.preread?.(context.body);

  // GATE 2a — DID HALE JUST ASK THIS PARENT TO PICK? (VIL-304, disambiguation.ts.)
  //
  // FIRST, ahead of the deterministic chain, and that ordering is the point rather than a
  // preference. The only numbered list Hale prints any more is the choice sentence, so
  // while one is standing "2" belongs to IT and not to the approval grammar's ordinal —
  // which would otherwise read the same character as consent to execute the second
  // drafted action, an action that may not even have been on the menu (rule #4). The
  // whole gate costs one indexed select and, on the overwhelming majority of turns, ends
  // there: no menu, nothing to match, nothing read.
  //
  // A reply that picks nothing falls straight through to the chain below with the menu
  // SPENT — one shot, whatever the outcome.
  // VIL-463: the menu was printed in the parent's own 1:1 chat, so a group text is never
  // its answer and must not spend it — the same group-to-1:1 leak the open-question skip
  // above closes.
  const picked: Awaited<ReturnType<typeof consumePendingDisambiguation>> = inGroup
    ? { status: 'carry_on', ordinalSpent: false }
    : await consumePendingDisambiguation(deps, turn, answer);
  if (picked.status === 'handled') {
    return done(deps, job, {
      status: 'resolved',
      handler: picked.handler,
      conversationId,
      lane: null,
    });
  }

  // VIL-333 — identity / distrust. The locked disclosure, and nothing stacked on
  // it. Ahead of the handlers so "who are you" is not read as consent, and ahead
  // of the coach so a model cannot re-pitch. A menu pick above still wins: "2"
  // is an answer to a list Hale printed, not a challenge.
  const identity = await identityChallengeReply(
    turn.body,
    deps.saidLine,
    await readTextOnce(deps.turnReader, { text: turn.body, language: null }),
    () => readNumberOrigin(deps.database, { familyId: turn.familyId, userId: turn.parentUserId }),
  );
  if (identity.challenge) {
    // #868: the model writes the disclosure. A failed write sends nothing.
    if (identity.body) {
      await answer(identity.body, null, null, IDENTITY_CHALLENGE_TEMPLATE_KEY);
    }
    return done(deps, job, {
      status: 'handled',
      handler: 'identity_challenge',
      conversationId,
      lane: null,
    });
  }

  // GATE 2 — the parent's own words, read by the model before any keyword handler.
  // A turn Hale is not waiting on costs no model call. Carrier STOP, HELP, and START
  // never reach this router. A resolved answer is delivered by the handler that owns
  // the question. An unresolved turn falls through to the handlers that are not a
  // yes or a no.
  const natural = await resolveNaturalReply(deps, turn, deliverVerdict);
  mark('resolverMs');
  if (natural.status === 'handled') {
    return done(deps, job, { ...natural.result, conversationId, lane: null });
  }

  // GATE 2b — the deterministic handlers, in order. First claim ends the turn.
  //
  // SKIPPED ENTIRELY when the menu above spent a digit it could not place. Hale's other
  // numbered list is the approvals queue, and its ordering has nothing to do with the
  // sentence this parent just read: "yes 2" answering a menu whose second option has
  // since closed would otherwise be read by the approval grammar as consent to execute
  // the second DRAFTED action — one that may never have been on the menu at all (rule
  // #4). A digit typed while a menu was standing belongs to that menu; when the menu
  // cannot use it, nobody else may. The turn carries on to the coach, which can ask.
  let signupAskStopped = false;
  if (!picked.ordinalSpent) {
    for (const handler of deps.handlers) {
      const verdict = await handler.handle(deps.database, turn);
      if (!verdict.claimed) {
        if (verdict.signupAskStopped) signupAskStopped = true;
        continue;
      }
      const delivered = await deliverVerdict(verdict);
      return done(deps, job, {
        status: delivered === 'asker_unreachable' ? delivered : 'handled',
        handler: handler.name,
        conversationId,
        lane: null,
        ...(verdict.lineHeld ? { lineHeld: verdict.lineHeld } : {}),
      });
    }
  }
  mark('handlerMs');

  // GATE 2c — WHAT DID THE PARENT JUST SETTLE? The inbound half of the reconciliation
  // primitive (VIL-294). A message stating that something Hale raised is already handled
  // becomes a ROW here — before the coach composes, before the reconcile view is read,
  // and before flood control can decide this turn is too expensive to answer. The turn
  // that hears it is the turn that writes it, and every reader downstream sees the write.
  //
  // IT DOES NOT CLAIM THE TURN, and that is the difference between this and the handlers
  // above it. They own a closed vocabulary and answer it themselves; this reads ordinary
  // English, which is looser, so it writes the fact and lets the coach reply in its own
  // voice. A write with no reply attached is also what keeps a misread cheap: the cost is
  // a suppression, never a canned sentence the parent did not ask for.
  //
  // ABOVE FLOOD CONTROL because a parent whose hour is spent still told us something true,
  // and losing it would cost them a reminder they had already answered.
  const callTimeoutMs = deps.callTimeoutMs ?? CALL_TIMEOUT_MS;
  let stated: StatedStateOutcome;
  try {
    stated = await withTimeout(
      deps.recordStatedState(deps.database, {
        familyId: turn.familyId,
        parentUserId: turn.parentUserId,
        body: turn.body,
        now,
      }),
      callTimeoutMs,
      GATE_TIMEOUT,
    );
  } catch (err) {
    if (!isCallTimeout(err)) throw err;
    // not `not_recorded`: that status means the vocabulary drifted. A timeout
    // means we did not learn whether anything was stated.
    deps.log.warn(
      { familyId: turn.familyId, outcome: GATE_TIMEOUT },
      'channel router: stated-state gate timed out',
    );
    await noteUnanswered(deps, job, GATE_TIMEOUT);
    stated = { status: 'nothing_stated' };
  }
  if (stated.status === 'not_recorded') {
    // Named, never silent (rule #11). This reader believed the parent settled something
    // and found nothing open to settle — the signal that its vocabulary has drifted from
    // what Hale actually raises, which is invisible any other way.
    deps.log.error(
      { familyId: turn.familyId, state: stated.state, reason: stated.reason },
      'channel router: parent stated a settled state and nothing was open to settle',
    );
  }

  // GATE 2c-bis — HOW DOES THIS HOUSEHOLD COVER ITS WEEKDAYS? (VIL-360)
  //
  // GATE 2c's shape exactly, and for its reasons: it runs after every deterministic
  // handler and after the resolver, writes at most one fact, and DOES NOT CLAIM THE
  // TURN. The coach composes the reply, with the fact already in its context
  // (coach/context.ts reads live memory facts), so "reply like a friend" is satisfied by
  // subtraction rather than by a new template or a twelfth coach tool.
  //
  // IT IS HANDED THE OPEN-QUESTION ARRAY, not asked to load one. `readOpenQuestions` is
  // memoised per turn and GATE 2b has already awaited it on any turn where anything is
  // standing, so the common case — nothing open — costs zero selects here. Only a turn
  // where Hale is genuinely holding this question pays for the reader, and the reader is
  // what supplies the CHILD: the parent's words say "she's home with me" and name
  // nobody, so the subject comes from the ask's own dedupe key.
  let weekdaySearch: {
    prompt: 'after_school' | 'weekend_fallback' | 'break';
    eventKey: string | null;
  } | null = null;
  if ((await turn.openQuestions()).some((question) => question.kind === 'weekday_care')) {
    // EVERY OUTCOME IS OBSERVED, in one place, and none of them is the words themselves
    // — GATE 2c's own logger is the precedent (`{familyId, state, reason}`, never the
    // body), and a message about a child's care arrangement is the last thing that
    // belongs in a log line. `recorded` is the one that needs no line: it leaves an
    // immutable audit row carrying the state it wrote.
    let outcome: Awaited<ReturnType<typeof recordWeekdayCareAnswer>> | null;
    try {
      outcome = await withTimeout(recordWeekdayCareAnswer(deps, turn), callTimeoutMs, GATE_TIMEOUT);
    } catch (err) {
      if (!isCallTimeout(err)) throw err;
      // Do not return `unreadable`: that status means the grammar drifted.
      deps.log.warn(
        { familyId: turn.familyId, outcome: GATE_TIMEOUT },
        'channel router: weekday-care gate timed out',
      );
      await noteUnanswered(deps, job, GATE_TIMEOUT);
      outcome = null;
    }
    if (outcome?.status === 'search') {
      weekdaySearch = { prompt: outcome.prompt, eventKey: outcome.eventKey };
    } else if (outcome?.status === 'declined') {
      deps.log.info(
        { familyId: turn.familyId, status: outcome.status },
        'channel router: weekday search declined',
      );
    } else if (outcome?.status === 'unreadable') {
      // WARN, NOT ERROR. A reply that does not settle the question is ordinary, and
      // it is worth a line only because nothing else makes it visible. Logging it at
      // ERROR would make a routine turn indistinguishable from the ones that need
      // somebody.
      deps.log.warn(
        { familyId: turn.familyId, status: outcome.status },
        'channel router: the weekday-care ask is standing and the reply settles neither side',
      );
    } else if (outcome?.status === 'not_recorded') {
      // The open-question list said this was standing and the ask's own reader did not:
      // `wrong_channel` is a forwarded email inside the window, `no_open_ask` is the two
      // readers disagreeing across the same turn, and `child_gone` is a child removed
      // from the account while the question was still standing. All three are things to
      // know, and folding any of them into silence is the
      // bucket-that-means-something-else defect.
      deps.log.warn(
        { familyId: turn.familyId, reason: outcome.reason },
        'channel router: the weekday-care ask was standing and this message could not answer it',
      );
    }
  }

  // GATE 3 — can we afford to think. Counted only here, so a deterministic answer never
  // spends a parent's hourly budget — and counted once per TEXT, because `check` COUNTS
  // as it decides: a turn deferred through an outage would otherwise come back over a
  // limit it spent on itself, and be answered with the flood line.
  if (!redriven) {
    const decision = await deps.limiter.check(
      job.parent_user_id,
      AGENT_TURN_ROUTE,
      AGENT_TURN_LIMIT,
    );
    if (!decision.allowed && !decision.firstDenied) {
      // VIL-463: the parent already had (or was refused) this window's one flood line.
      // A later over-limit text in the same window makes no model call and no read.
      deps.log.info(
        { inGroup },
        'channel router: over limit, flood line already spent this window',
      );
      return done(deps, job, { status: 'flood_held', handler: null, conversationId, lane: null });
    }
    if (!decision.allowed) {
      // The line is written from facts (flood-line.ts), in a group or 1:1 alike, ONCE per
      // budget window (the first refused text). When it cannot be written, nothing is
      // sent: there is no fixed line underneath it.
      const composed = await deps.floodLine.compose({
        language: await familySpeechLanguage(deps.database, job.family_id),
        inGroup,
      });
      if (composed.status !== 'composed') {
        deps.log.warn(
          { reason: composed.reason, inGroup },
          'channel router: over-limit line not composed, nothing sent',
        );
      } else if (inGroup) {
        // The parent's own budget is spent, which is no one else's news: the line goes
        // to their phone, outside the group and outside the group's thread.
        await sendReply(deps, {
          route: { channel: 'sms', to: route.to },
          body: composed.line,
          job,
          conversationId: null,
          templateKey: FLOOD_LINE_TEMPLATE_KEY,
          claim: claimAnswer,
          openAsks: { leaves: null },
          sendKey: nextReplyKey(),
          onHandoff: noteHandoff,
          onAbandon: abandonHandoff,
        });
      } else {
        await answer(composed.line, null, null, FLOOD_LINE_TEMPLATE_KEY);
      }
      return done(deps, job, { status: 'flood_held', handler: null, conversationId, lane: null });
    }
  }

  // Search, the off-domain screen, and the coach are the waits a person would show: the
  // bubble goes up now rather than after the show delay.
  await startTyping();
  // The find read is a model call. Handlers have already run, so only a turn that
  // reached the screen starts it, and it runs beside whatever the screen still has
  // left. The coach awaits this promise.
  const findAbort = new AbortController();
  const parentSignal = currentTurnSignal();
  if (parentSignal) {
    parentSignal.addEventListener('abort', () => findAbort.abort(), { once: true });
  }
  let handedFind = false;
  try {
    const findTurnReading = deps.coach.prereadFindTurn?.({
      text: context.body,
      conversationId,
      signal: findAbort.signal,
      familyId: job.family_id,
      channelMessageId: job.channel_message_id,
    });
    // A turn that leaves before the coach does not await this. A rejection must
    // not surface as unhandled.
    findTurnReading?.catch(() => {});
    // A yes to the finder ask, after the flood check so the limiter is counted once.
    // A grounded pick claims the turn. No pick, or a pick that cannot be sent, is a
    // named abstain and the coach may still answer — Hale does not invent a venue.
    if (weekdaySearch) {
      const delivery = await deps.searchWeekdays({
        familyId: turn.familyId,
        parentUserId: turn.parentUserId,
        now: turn.now,
        prompt: weekdaySearch.prompt,
        eventKey: weekdaySearch.eventKey,
      });
      if (delivery.status === 'deliver') {
        await answer(delivery.body, null, null, 'weekday_search');
        return done(deps, job, {
          status: 'handled',
          handler: 'weekday_search',
          conversationId,
          lane: null,
        });
      }
      deps.log.warn(
        { familyId: turn.familyId, reason: delivery.reason },
        'channel router: weekday search abstained',
      );
    }

    // GATE 4 — the family's week, or the world. The screen reads the LEDGER body (the same
    // words the handlers just declined), stamps its verdict on that same row, and either
    // answers it briefly or hands over one of the two fixed doors — so an off-domain turn
    // costs the screen and the lane's own calls and no coach turn at all. An in-domain
    // verdict, including every fail-open one, falls through untouched.
    let verdict: Awaited<ReturnType<OffDomainLane['consider']>>;
    const screenStarted = deps.now().getTime();
    try {
      verdict = await withTimeout(
        deps.offDomain.consider({
          ...(screenRead ? { reading: screenRead } : {}),
          familyId: job.family_id,
          parentUserId: job.parent_user_id,
          channelMessageId: job.channel_message_id,
          text: context.body,
          now,
          // The route is this text's own ledger row (wiring.ts): its channel, and the chat
          // on the one channel that has chats. The group bit is the door's own, and absent
          // when the job does not say.
          thread: {
            channel: route.channel,
            providerChatId: route.channel === 'imessage' ? route.chatId : null,
            inGroup: job.in_group,
          },
        }),
        OFF_DOMAIN_BUDGET_MS,
        OFF_DOMAIN_TIMEOUT,
      );
      mark('screenMs');
    } catch (err) {
      if (!isCallTimeout(err)) throw err;
      deps.log.warn(
        { familyId: job.family_id, outcome: OFF_DOMAIN_TIMEOUT },
        'channel router: off-domain screen timed out',
      );
      await noteUnanswered(deps, job, OFF_DOMAIN_TIMEOUT);
      verdict = { status: 'in_domain', fallback: null };
    } finally {
      stages.screenCallMs = deps.now().getTime() - screenStarted;
    }
    // The screen already read the parent's words. This turn is answered in the language
    // it came in; the tags only feed the one language Hale writes to this parent in
    // unprompted, which moves on an explicit ask or a run of texts, never on one
    // (parent-language.ts). Both doors count. A timeout verdict has no tag.
    if (
      verdict.status !== 'unwritten' &&
      (typeof verdict.language === 'string' || typeof verdict.languageRequest === 'string')
    ) {
      const observed = await observeParentLanguage(deps.database, {
        familyId: turn.familyId,
        parentUserId: turn.parentUserId,
        seen: verdict.language ?? null,
        requested: verdict.languageRequest ?? null,
      });
      deps.log.info(
        {
          familyId: job.family_id,
          outcome: observed.status,
          ...(observed.status === 'not_written' ? { reason: observed.reason } : {}),
          ...(observed.status === 'switched' ? { why: observed.why } : {}),
        },
        'channel router: parent language',
      );
    }
    if (turn.body.trim()) {
      try {
        const stored = await rememberVolunteeredBirthDates(deps.database, {
          familyId: turn.familyId,
          parentUserId: turn.parentUserId,
          text: turn.body,
          now: deps.now(),
        });
        if (stored > 0) {
          deps.log.info({ count: stored }, 'channel router: exact birth date stored');
        }
      } catch (err) {
        deps.log.warn(
          { reason: err instanceof Error ? err.name : 'unknown' },
          'channel router: birth date not stored',
        );
      }
    }
    if (verdict.status === 'unwritten') {
      deps.log.error(
        { familyId: job.family_id, moment: verdict.moment, reason: verdict.reason },
        'channel router: moment reply unwritten',
      );
      // A crisis nobody could answer reaches a human now, not on the re-drive.
      await pageUnwrittenCrisis(deps, job, verdict, 'router moment');
      try {
        await deps.turns.recordDeferred({
          familyId: job.family_id,
          parentUserId: job.parent_user_id,
          channelMessageId: job.channel_message_id,
          reason: 'moment_unwritten',
        });
      } catch (ledgerErr) {
        deps.log.error(
          { code: ledgerErr instanceof Error ? ledgerErr.name : 'unknown' },
          'channel router: could not record the unwritten moment',
        );
      }
      throw new TurnDeferred('moment_unwritten', new Error(`moment_unwritten:${verdict.moment}`));
    }
    if (verdict.status === 'deflected') {
      await answer(
        verdict.reply,
        verdict.medicalSource,
        verdict.replySource,
        null,
        undefined,
        verdict.pendingAsk,
        // A crisis counts as answered once the transport accepted its reply, never before,
        // so a held copy whose reply never left is still answered late (VIL-602).
        verdict.crisisReply
          ? () => noteCrisisReplySent(deps.database, job.provider_message_id, deps.now())
          : undefined,
        null,
        false,
        verdict.safetyReply === true,
      );
      return done(deps, job, {
        status: 'deflected',
        handler: null,
        conversationId,
        lane: verdict.lane,
      });
    }

    // await, not a bare return: a returned promise would run this finally before
    // the coach finished, and the bubble would drop at the start of the think.
    const coachResult = await runAgentTurn(deps, {
      job,
      turn,
      answer: (bubbles, threadSource, how) =>
        bubbles.length > 1
          ? answerBubbles(bubbles, threadSource, how?.voiceMemo === true, how?.stamps)
          : answer(
              bubbles[0] as string,
              null,
              null,
              null,
              undefined,
              null,
              undefined,
              threadSource,
              how?.voiceMemo === true,
              false,
              how?.stamps?.[0],
              how?.reaction,
            ),
      hasAnswered: () => answered,
      sendAttempted: () => outboundAttempted,
      claimSilent: claimAnswer,
      conversationId,
      // Every coach turn is told what Hale is waiting on; an UNPLACED answer additionally
      // gets the canned choice sentence as its fallback, because that turn is the one where
      // silence-plus-an-apology would read as Hale ignoring a decision the parent made.
      questions: natural.questions,
      unplacedAnswer: natural.status === 'unplaced' ? natural.answer : null,
      audience: inGroup ? 'group' : 'direct',
      ...(signupAskStopped ? { signupAskStopped: true as const } : {}),
      replyBubbles: bubblesLit,
      ...(groupKatVoice ? { groupKatVoice: true } : {}),
      reactions: !inGroup && reactionsLitFor(route, job),
      cardRoute: inGroup ? null : route,
      groupChatId: inGroup && route.channel === 'imessage' ? route.chatId : null,
      askLanguage:
        acceptReplyLanguage(verdict.languageRequest) ?? acceptReplyLanguage(verdict.language),
      markCoach: () => mark('coachMs'),
      ...(findTurnReading ? { findTurnReading } : {}),
    });
    handedFind = true;
    return coachResult;
  } finally {
    if (!handedFind) findAbort.abort();
    await stopTyping();
  }
}

/**
 * GATE 2a — the answer to Hale's own "which one?".
 *
 * THE MENU IS SPENT ON THE WAY PAST, whatever the reply turns out to be. That is M7's
 * `reasked_at` discipline and it is what makes this one-shot: a list that could be
 * answered twice is a list that answers a later, unrelated text. A parent who ignored the
 * question and asked something else clears it and gets an ordinary turn — which is the
 * common case and costs them nothing.
 *
 * WHAT IT DISPATCHES IS AN ORDINARY RESOLUTION. The chosen option goes to the handler that
 * DECLARES its kind, in the same shape and through the same contract the resolver stage
 * uses (`ResolvedAnswer`), so nothing downstream — the consent ledger included — can tell
 * whether the parent's words were read by a model or matched against a list Hale printed.
 * `high` is the honest confidence: they did not describe the thing, they picked it off a
 * menu Hale wrote itself, which is stronger evidence than any reading.
 *
 * Every way it declines is NAMED and logged (rule #11). A menu that quietly matched
 * nothing, over and over, would look exactly like a feature nobody uses.
 */
async function consumePendingDisambiguation(
  deps: ChannelRouterDeps,
  turn: HandlerContext,
  _answer: (body: string) => Promise<SentAnswer>,
): Promise<
  | { status: 'handled'; handler: string }
  /** Carried on — and whether a digit went with the menu rather than on down the chain. */
  | { status: 'carry_on'; ordinalSpent: boolean }
> {
  const pending = await deps.disambiguation.pending(deps.database, {
    familyId: turn.familyId,
    parentUserId: turn.parentUserId,
    now: turn.now,
  });
  if (!pending) return { status: 'carry_on', ordinalSpent: false };
  // The menu is spent so a later text is not still "the answer". The model places
  // which question the words mean. A digit is not a choice.
  const spent = await deps.disambiguation.consume(deps.database, {
    id: pending.id,
    now: turn.now,
  });
  if (spent === 'already_spent') {
    deps.log.info(
      { offered: pending.options.length },
      'channel router: the menu was already spent by another turn',
    );
  }
  return { status: 'carry_on', ordinalSpent: false };
}

/**
 * The clarifier's other half: the options, written down against the message that carried
 * them (disambiguation.ts).
 *
 * SEND-TIME ONLY, like every other writer in this router — a question that never reached a
 * transport was asked of nobody, so it may not bind the next reply. Never throws, and its
 * failure is counted rather than swallowed: the parent has the question either way, and
 * what is lost is only that their answer takes the long route.
 */
async function mintDisambiguation(
  deps: ChannelRouterDeps,
  turn: HandlerContext,
  input: {
    channelMessageId: string;
    polarity: 'yes' | 'no';
    numbered: boolean;
    options: readonly OpenQuestion[];
  },
): Promise<void> {
  const options: DisambiguationOption[] = input.options.map((question) => ({
    questionId: question.id,
    kind: question.kind,
    subject: question.subject,
  }));
  const outcome = await deps.disambiguation.mint(deps.database, {
    familyId: turn.familyId,
    parentUserId: turn.parentUserId,
    channelMessageId: input.channelMessageId,
    polarity: input.polarity,
    numbered: input.numbered,
    options,
    now: turn.now,
  });
  deps.log.info(
    { mint: outcome.status, numbered: input.numbered, offered: options.length },
    'channel router: asked which one',
  );
}

/**
 * What GATE 2b decided, and what the rest of the turn is owed because of it.
 *
 * `questions` rides on EVERY outcome, including the ordinary one: whatever happens next,
 * the coach is entitled to know what Hale is holding an answer for, and this stage is
 * where that list was read.
 */
type NaturalReplyOutcome =
  | { status: 'handled'; result: Pick<RouterResult, 'status' | 'handler'> }
  /** They plainly ANSWERED something and Hale could not place which. */
  | { status: 'unplaced'; questions: readonly OpenQuestion[]; answer: UnplacedAnswer }
  /** An ordinary message, or a degraded read. Carry on to the coach. */
  | { status: 'carry_on'; questions: readonly OpenQuestion[] };

/**
 * The answer Hale could not place — and, when it can be had for free, WHICH answer it was.
 *
 * The yes or no was already given. A later reply that only names a target is not
 * read again as yes or no: "no thanks" followed by "the calendar one" must not
 * become a calendar write nobody consented to (rule #4).
 *
 * Polarity comes from the model that read the reply. When that reading does not
 * place it, polarity is null and nothing is minted. A guess is not a consent.
 */
interface UnplacedAnswer {
  polarity: 'yes' | 'no' | null;
}

/**
 * GATE 2b — the parent's own words, read against what Hale is actually waiting on.
 *
 *   RESOLVED. The owning handler acts, exactly as it would have for the keyword, and the
 *   parent gets that handler's own receipt. The handler is found by asking which one
 *   DECLARES the kind, so the mapping lives in the chain rather than in a table beside it
 *   — and only that one handler runs on this pass, which is what keeps M7's `reasked_at`
 *   stamp (a side effect on the way past) from being spent a second time.
 *
 *   UNPLACED. They plainly answered something and Hale cannot tell what, with more than
 *   one thing open. This USED TO BE a fixed sentence sent from right here ("Which one -
 *   add to your calendar, or meeting the family nearby?"), and on 2026-08-20 a parent got
 *   exactly that in answer to an offer Hale had made them four hours earlier and had
 *   never written down. The list was wrong, and the shape was wrong too: it is a machine
 *   reading its own option labels back at someone. So the turn goes to the COACH, which
 *   has the thread, the family, and now the candidates, and can ask like a person. The
 *   canned sentence survives only as the fallback for a coach that cannot run at all.
 *
 *   CARRY ON. Everything else, including a handler that declined the resolution because
 *   the row moved underneath it. Logged, named, never silent (rule #11).
 */
/**
 * What GATE 2c-bis did. Every outcome is NAMED (rule #11), and `unreadable` is the one
 * that earns its place: it means Hale asked an either/or and the words that came back
 * settle neither side, which is the signal the grammar has drifted from how parents
 * actually answer. It is invisible any other way — the turn looks like every other
 * coach turn.
 */
type WeekdayCareReplyOutcome =
  | { status: 'recorded' }
  | { status: 'unreadable' }
  | {
      status: 'search';
      prompt: 'after_school' | 'weekend_fallback' | 'break';
      eventKey: string | null;
    }
  | { status: 'declined' }
  | {
      status: 'not_recorded';
      reason: 'no_open_ask' | 'wrong_channel' | 'child_gone' | 'school_break_off';
    };

/**
 * Read the answer, write the fact, say nothing — and REPORT which of those happened.
 *
 * The child comes from the ASK, never from the words: "she's home with me" names
 * nobody, and a reader that let the message choose its own subject would be a reader any
 * sentence could aim at any child.
 *
 * Every refusal is a named variant rather than a silent return, and the caller is what
 * turns each one into a log line: three of them are invisible any other way, and a
 * reason nothing observes is decoration (rule #11).
 */
async function recordWeekdayCareAnswer(
  deps: ChannelRouterDeps,
  turn: HandlerContext,
): Promise<WeekdayCareReplyOutcome> {
  // NO INBOUND ROW, NO ANSWER. The same-door rule is a comparison between two ledger
  // rows, and a turn with no row of its own is one the rule cannot be applied to.
  if (turn.inboundChannelMessageId === null) {
    return { status: 'not_recorded', reason: 'wrong_channel' };
  }
  const target = await deps.weekdayCareAnswerTarget(deps.database, {
    familyId: turn.familyId,
    parentUserId: turn.parentUserId,
    inboundChannelMessageId: turn.inboundChannelMessageId,
    now: turn.now,
  });
  if (target.status !== 'open') return { status: 'not_recorded', reason: target.status };

  if ('scope' in target && target.scope === 'break_dates') {
    // The lane's kill switch covers its reply reader too: off, nothing is read or filed.
    if (!schoolBreakEnabled()) return { status: 'not_recorded', reason: 'school_break_off' };
    const reading = await deps.schoolBreakReplyReader.read({
      question: target.question,
      text: turn.body,
      today: dayKeyOf(turn.now, DEFAULT_TIMEZONE),
      schoolYear: target.schoolYear,
    });
    if (reading.status === 'nothing_stated') return { status: 'unreadable' };
    await deps.recordSchoolBreak(deps.database, {
      source: 'parent',
      familyId: turn.familyId,
      parentUserId: turn.parentUserId,
      schoolYear: target.schoolYear,
      name: reading.name,
      firstDay: reading.firstDay,
      lastDay: reading.lastDay,
      quote: reading.quote,
      now: turn.now,
    });
    return { status: 'recorded' };
  }

  if ('scope' in target) {
    const read = await readConsent(deps.consent, { question: 'weekday_search', text: turn.body });
    if (read?.verdict === 'yes') {
      return { status: 'search', prompt: target.prompt, eventKey: target.eventKey };
    }
    if (read?.verdict === 'no') return { status: 'declined' };
    return { status: 'unreadable' };
  }

  const reading = await deps.weekdayCareReader.read(turn.body);
  if (reading.status === 'nothing_stated') return { status: 'unreadable' };

  await deps.recordWeekdayCare(deps.database, {
    familyId: turn.familyId,
    parentUserId: turn.parentUserId,
    childId: target.childId,
    care: reading.care,
    provider: reading.provider,
    now: turn.now,
  });
  return { status: 'recorded' };
}

async function resolveNaturalReply(
  deps: ChannelRouterDeps,
  turn: HandlerContext,
  deliverVerdict: (
    verdict: Extract<HandlerVerdict, { claimed: true }>,
  ) => Promise<'delivered' | 'asker_unreachable'>,
): Promise<NaturalReplyOutcome> {
  const questions = await turn.openQuestions();
  // NO OPEN QUESTION, NO MODEL CALL. The precondition that makes this stage affordable on
  // every inbound text.
  if (questions.length === 0) return { status: 'carry_on', questions };

  // VIL-302 · the words are read against everything open FIRST, so a reply that names an
  // older ask ("no thanks to the intro") is placed on it. Only when that read cannot tell
  // which ask a reply answers (`ambiguous`) are the words read again against the newest
  // ask: a bare "yes" after a search offer is the search. Narrowing first is unsafe: shown
  // only the newest ask, the real model put a decline of an older intro on the newest
  // offer (the `vil-302-declines-*` eval fixtures). If the newest ask is itself two
  // offers, the second read is still `ambiguous`, and Hale asks which. An ask ranked off
  // this list (the sign-up lane's) that Hale texted last means nothing is narrowed and the
  // answer reaches that lane unplaced. A narrowed read that cannot place the reply for
  // another reason says nothing the whole read did not, so the whole read stands.
  const offList = await offListAsks(deps, turn);
  const whole = await readOpenQuestions(deps, turn, questions);
  const latest =
    whole.status === 'unresolved' && whole.reason === 'ambiguous'
      ? latestAsked(questions, offList)
      : null;
  const narrowed = latest ? await readOpenQuestions(deps, turn, latest) : null;
  const read =
    narrowed && (narrowed.status === 'resolved' || warrantsClarifying(narrowed.reason))
      ? narrowed
      : whole;
  // A reply placed on an open question while an ask off this list is the newest, ties it,
  // or is of unknown time: the reader never saw that ask, so a bare yes it placed may have
  // been meant for it. It binds nothing here. The lane that owns the other ask takes it
  // only by the newest-ask rule or its own words naming it, and otherwise the coach asks
  // which; the menu it leaves (VIL-304) carries the reader's polarity, so naming an open
  // question next places the answer on it.
  if (read.status === 'resolved' && offListOutranks(questions, offList)) {
    return { status: 'unplaced', questions, answer: { polarity: read.polarity } };
  }
  const offerId =
    read.status === 'resolved' && read.kind === 'email_alert_add' ? read.questionId : null;
  const reading = approvalForCalendarYes(questions, read);
  if (reading.status === 'unresolved') {
    if (questions.length > 1 && warrantsClarifying(reading.reason)) {
      // The model did not place the reply. Do not classify the words here.
      return {
        status: 'unplaced',
        questions,
        answer: { polarity: null },
      };
    }
    return { status: 'carry_on', questions };
  }

  const owner = deps.handlers.find((handler) => handler.resolves?.has(reading.kind));
  if (!owner) {
    // A kind nobody owns. Impossible with the shipped chain and loud rather than silent,
    // because the failure it would otherwise cause is a parent's plain yes disappearing.
    deps.log.error(
      { kind: reading.kind },
      'channel router: no handler owns this resolved question kind',
    );
    return { status: 'carry_on', questions };
  }

  const verdict = await owner.handle(deps.database, {
    ...turn,
    resolved: {
      kind: reading.kind,
      questionId: reading.questionId,
      polarity: reading.polarity,
      confidence: reading.confidence,
    },
  });
  if (!verdict.claimed) {
    // The question closed between the two reads — the co-parent answered it in the app,
    // the offer expired. The coach takes the turn and can say something true about it.
    deps.log.info(
      { handler: owner.name, kind: reading.kind },
      'channel router: the owning handler declined a resolved answer',
    );
    return { status: 'carry_on', questions };
  }
  // The offer and the draft were one ask. The draft is approved; the offer must stop
  // standing or the next YES places the occasion a second time.
  if (offerId && reading.kind === 'approval' && verdict.outcome === 'approved') {
    try {
      const released = await expireEmailAlertOffer(deps.database, { offerId, now: turn.now });
      deps.log.info({ released }, 'channel router: calendar ask approved, offer released');
    } catch (err) {
      deps.log.error(
        { detail: err instanceof Error ? err.constructor.name : 'unknown' },
        'channel router: calendar ask approved, offer not released',
      );
    }
  }
  // A NO to that same ask declines the draft too. The offer handler owns the NO
  // and closes the offer from afterSend, once the receipt has actually gone out.
  // Expiring the offer here would drop it before that send, and a retry would
  // have nothing left to answer. The approval handler's reply is null.
  const pairedDrafts = pairedDraftsForCalendarNo(questions, reading);
  if (pairedDrafts.length > 0 && verdict.outcome === 'declined') {
    const approval = deps.handlers.find((handler) => handler.resolves?.has('approval'));
    if (!approval) {
      deps.log.error({}, 'channel router: calendar ask declined, approval handler absent');
    } else {
      for (const pairedDraft of pairedDrafts) {
        try {
          const declined = await approval.handle(deps.database, {
            ...turn,
            resolved: {
              kind: 'approval',
              questionId: pairedDraft,
              polarity: 'no',
              confidence: reading.confidence,
            },
          });
          deps.log.info(
            {
              claimed: declined.claimed,
              outcome: declined.claimed ? declined.outcome : 'unclaimed',
            },
            'channel router: calendar ask declined, draft declined',
          );
        } catch (err) {
          deps.log.error(
            { detail: err instanceof Error ? err.constructor.name : 'unknown' },
            'channel router: calendar ask declined, draft not declined',
          );
        }
      }
    }
  }
  const delivered = await deliverVerdict(verdict);
  return {
    status: 'handled',
    result: {
      status: delivered === 'asker_unreachable' ? delivered : 'resolved',
      handler: owner.name,
    },
  };
}

/** Hale's last text about each lane's asks that are off the open-question list
 * ({@link DeterministicHandler.offListAsks}). */
async function offListAsks(deps: ChannelRouterDeps, turn: HandlerContext): Promise<Asked[]> {
  const asks: Asked[] = [];
  for (const handler of deps.handlers) {
    if (handler.offListAsks) asks.push(...(await handler.offListAsks(deps.database, turn)));
  }
  return asks;
}

/**
 * One model read of the parent's words against these questions.
 *
 * Calendar offers are read by the calendar model, including when the reply is not
 * English. A draft the reviewer has not cleared does not count as a competing YES
 * (VIL-513): it used to force the general resolver, which returned not_answerable
 * and the coach drafted the same add again.
 */
async function readOpenQuestions(
  deps: ChannelRouterDeps,
  turn: HandlerContext,
  questions: readonly OpenQuestion[],
): Promise<ReplyReading> {
  const calendarQuestions = questionsForCalendarReader(questions);
  if (!calendarQuestions) return deps.replyResolver.read({ text: turn.body, questions });
  // A link or a question mark is not a yes to the calendar offer. Whether the words
  // are a new request is the reader's decision, in any language. The class is logged;
  // the words are not (rule #1). The offer stays open. Other questions are untouched.
  const blocked = notAnAnswer(turn.body);
  if (blocked) {
    deps.log.info(
      { notAnAnswer: blocked },
      'router: reply is not an answer to the open calendar offer',
    );
    return { status: 'unresolved', reason: 'no_target' };
  }
  return deps.calendarOffers.readParent({
    text: turn.body,
    questions: calendarQuestions,
    now: turn.now,
  });
}

/**
 * Send a handler's receipt, then let it finish what only a delivered message can finish.
 *
 * The two halves are ordered and not optional: {@link HandlerVerdict.afterSend} closes
 * ledger rows against the message that closed them, so it may only run once the transport
 * has accepted one. It runs once the first bubble is accepted, before the rest: from then
 * on the parent has the receipt, so a later bubble that fails cannot leave it undone. A
 * handler that answered for itself (`reply: null`) owns both halves.
 */
async function deliver(
  verdict: Extract<HandlerVerdict, { claimed: true }>,
  answer: (
    body: string,
    how: {
      templateKey: string | null;
      threadSource?: schema.MessageSource;
      groupSync?: GroupActivityDecision;
      stamp?: SendStamp;
    },
  ) => Promise<SentAnswer>,
): Promise<void> {
  const bodies =
    verdict.replies && verdict.replies.length > 0
      ? verdict.replies
      : verdict.reply !== null
        ? [verdict.reply]
        : [];
  for (const [index, body] of bodies.entries()) {
    const { channelMessageId } = await answer(body, {
      templateKey: verdict.templateKey ?? null,
      threadSource: verdict.threadSource,
      groupSync: verdict.groupSync,
      // A sign-up stamp brackets the first bubble's send, as afterSend follows it.
      ...(index === 0 && verdict.stamp ? { stamp: verdict.stamp } : {}),
    });
    if (index === 0) await verdict.afterSend?.(channelMessageId);
  }
}

/**
 * A message from a number that resolves to a household member who is not a parent.
 *
 * A caregiver gets M6's line. The legacy `extended`/`service` buckets get SILENCE: they
 * hold an empty content scope because we cannot say what they are entitled to, and
 * pointing them at a named parent ("that's one for Sam") is itself a small disclosure
 * to someone we cannot vouch for.
 */
function isOutsiderWeMayAnswer(role: FamilyRole | null): boolean {
  return role !== null && isCaregiverRole(role);
}

/**
 * The agent half. ONE answer goes out per turn, possibly as several short bubbles (Barton,
 * 2026-11-11): on a 1:1 iMessage chat with COACH_BUBBLES lit, the model writes the answer
 * the way a friend texts it and each bubble is its own message (sendReplySet). Still one
 * answer: one claim, one question, and every post-send write rides the last bubble.
 *
 * A slow turn keeps the typing indicator and sends the answer when it is ready. Nothing
 * else goes out first. A tapback is an answer the model chose, never a placeholder for
 * one that has not been written yet.
 */
/**
 * After the coach's sentence has gone out, ask the model whether it offered to add
 * one occasion, and write that row only when the calendar still allows it.
 *
 * Never throws: the parent already has the text, and an exception here would buy a
 * carrier retry and a duplicate reply. The outcome is named (rule #11).
 */
async function recordCoachOfferFromReply(
  deps: ChannelRouterDeps,
  input: {
    familyId: string;
    parentUserId: string;
    /** What the parent got (runAgentTurn): nothing said, nothing offered. */
    said: string;
    channelMessageId: string;
    /** VIL-792: a lit photo turn. Only the page's own occasion may become an offer. */
    photoDate: ChannelTurnResult['photoDate'];
    now: Date;
  },
): Promise<void> {
  if (input.said.trim() === '') return;
  try {
    if (input.photoDate) {
      const { offer } = input.photoDate;
      const outcome = offer
        ? await recordPhotoDateOffer(deps.database, {
            familyId: input.familyId,
            parentUserId: input.parentUserId,
            channelMessageId: input.channelMessageId,
            offer,
            said: input.said,
            sentence: await deps.calendarOffers.readCoach({
              text: input.said,
              now: input.now,
              timeZone: offer.timeZone,
            }),
            now: input.now,
          })
        : 'no_date_asked';
      deps.log.info({ outcome }, 'channel router: photo date offer');
      return;
    }
    const timeZone = await parentTimeZoneForOffer(deps.database, input.parentUserId);
    const extracted = await deps.calendarOffers.readCoach({
      text: input.said,
      now: input.now,
      timeZone,
    });
    if (extracted.status !== 'offer') return;
    const outcome = await recordCoachCalendarOffer(deps.database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channelMessageId: input.channelMessageId,
      title: extracted.title,
      startsAt: extracted.startsAt,
      location: extracted.location,
      now: input.now,
    });
    deps.log.info({ outcome }, 'channel router: coach calendar offer');
  } catch (err) {
    deps.log.error(
      { detail: err instanceof Error ? err.constructor.name : 'unknown' },
      'channel router: coach calendar offer failed',
    );
  }
}

/**
 * Each bubble's sign-up stamp. The bubble that first delivers the recorded offer
 * text replaces that offer's anchors, by offer id. Every later bubble that is not
 * only a link appends, so a tapback on any line of the ask counts. A set that
 * stops before the completing bubble leaves the offer unstamped. The creating
 * turn sends that recorded text, so the stamp follows the words the parent saw.
 */
function signupStamps(
  deps: ChannelRouterDeps,
  turn: { familyId: string; parentUserId: string },
  offers: readonly RecordedSignupOffer[],
  bubbles: readonly string[],
): (SendStamp | undefined)[] {
  const anchors = signupAskBubbleAnchors(
    bubbles,
    offers.map((offer) => ({ offerId: offer.offerId, text: offer.text })),
    REPLY_BUBBLE_BREAK,
  );
  return anchors.map((anchor) => {
    if (!anchor) return undefined;
    const asked = {
      familyId: turn.familyId,
      parentUserId: turn.parentUserId,
      offerIds: [...anchor.offerIds],
    };
    // VIL-715: the bubble that completes the offer's own text records the terms as
    // received. Later bubbles stay anchors and do not move that receipt. Flag off, the
    // terms table is never touched from a turn.
    if (anchor.mode === 'replace' && registrationPreflightEnabled(turn.familyId)) {
      return termsAskStamp(deps.database, asked, { mode: 'replace' });
    }
    return askStamp(deps.database, asked, { mode: anchor.mode });
  });
}

async function runAgentTurn(
  deps: ChannelRouterDeps,
  args: {
    job: ChannelMessageReceivedJob;
    turn: HandlerContext;
    /**
     * The turn's answer: sent, then claimed. Hands back the `channel_messages` id,
     * because a promise is minted against the message that CARRIED it (the MEM-10
     * send-time discipline) and this is the only place that knows which row that was.
     * `threadSource` marks the thread row the answer lands in (VIL-616).
     * `voiceMemo` (VIL-495): the model chose to say it; the send gates decide whether it
     * goes as a memo or as this same text. Several `bubbles` are one answer sent as
     * several messages, and the id handed back is the LAST bubble's. `stamps` are each
     * bubble's sign-up stamp, by index (see {@link HandlerVerdict.stamp}). `reaction`
     * (VIL-680): the tapback the coach chose, planned (reaction-plan.ts).
     */
    answer: (
      bubbles: readonly string[],
      threadSource: schema.MessageSource | null,
      how?: {
        voiceMemo?: true;
        stamps?: readonly (SendStamp | undefined)[];
        reaction?: ReactionPlan;
      },
    ) => Promise<SentAnswer>;
    /** Whether the transport has already accepted this turn's answer. */
    hasAnswered: () => boolean;
    /** A send was handed to the transport. A crash after that is not claimed. */
    sendAttempted: () => boolean;
    /**
     * #973 · the durable terminal claim for a turn the coach chose to answer with
     * nothing. Without it the re-drive gate reads the turn as fresh and the coach runs
     * again, repeating its tool writes. Nothing is sent. The caller says whether the
     * parent got anything: a tapback that landed is an answer, an empty turn is not.
     */
    claimSilent?: (reached: 'parent_reached' | 'nothing_sent') => Promise<void>;
    conversationId: string;
    /** What Hale is holding an answer for — the coach gets their subjects (see
     * ChannelTurn), and a coach that cannot run gets the choice sentence built from them. */
    questions: readonly OpenQuestion[];
    /**
     * The parent plainly answered something and the resolver could not place which, or
     * null when this is an ordinary turn.
     *
     * The coach owns this turn (see resolveNaturalReply), so its PRESENCE changes only
     * what happens if the coach cannot run: a turn that broke here is the one turn where
     * an apology alone reads as Hale ignoring a decision, so the choice sentence is sent
     * instead. It is the fallback and never the first answer.
     *
     * Its POLARITY is what the menu is minted with, on whichever of those two sentences
     * actually goes out — see {@link UnplacedAnswer}.
     */
    unplacedAnswer: UnplacedAnswer | null;
    audience: ChannelTurn['audience'];
    /** A sign-up ask stopped on this turn without moving. */
    signupAskStopped?: true;
    /** The answer may go out as several bubbles (see ChannelTurn.replyBubbles). */
    replyBubbles?: boolean;
    /** Group Kat voice (see ChannelTurn.groupKatVoice). Set only with replyBubbles. */
    groupKatVoice?: boolean;
    /** VIL-680 — the coach may choose a tapback (see ChannelTurn.reactions). */
    reactions?: boolean;
    /** VIL-497 — the 1:1 route a card may go to; null on a group turn. */
    cardRoute?: ReplyRoute | null;
    /** VIL-477 — the Linq group this turn is in, or null on a 1:1 / SMS turn. */
    groupChatId?: string | null;
    /** The language the parent explicitly asked for in this text, else the tag the screen
     * read off it, else null. An activity promise this turn makes is recorded with it. */
    askLanguage: string | null;
    /** Stamp coachMs on this turn's latency log before `done` writes it. */
    markCoach: () => void;
    /** The find-turn read, started beside the screen. The coach awaits it. */
    findTurnReading?: Promise<FindTurnReading>;
  },
): Promise<RouterResult> {
  const finish = (result: RouterResult) => {
    args.markCoach();
    return done(deps, args.job, result);
  };
  try {
    // THE LEDGER, READ BESIDE THE MODEL AND NOT AFTER IT. The reconciliation view depends
    // only on WHICH family is talking, never on what the coach ends up saying, so the
    // whole batch resolves inside the seconds the turn is already thinking. That is what
    // keeps a gate on Hale's honesty off the critical path of a parent holding a phone —
    // the added wall-clock on an ordinary turn is the regex pass and nothing else.
    const view = deps.reconcileView(deps.database, {
      familyId: args.turn.familyId,
      now: args.turn.now,
    });
    const coachTurn: HandlerContext = args.signupAskStopped
      ? { ...args.turn, signupAskUnmoved: true }
      : args.turn;
    const coachStarted = deps.now().getTime();
    const {
      reply,
      planOffer,
      activityPromise,
      spotWatch,
      mints,
      experienceCard,
      groupLeave,
      voiceMemo,
      attempts,
      enforced,
      emailRead,
      capabilityNotes,
      signupOffers,
      photoDate,
      singleBubble,
      reaction: chosenReaction,
    } = await composeReconciledReply(deps, { ...args, turn: coachTurn }, view).finally(() => {
      const coachStages = routeStageMs.get(args.job.channel_message_id);
      if (!coachStages) return;
      coachStages.coachCallMs = deps.now().getTime() - coachStarted;
      if (coachStages.coachMs === undefined) {
        coachStages.coachMs = deps.now().getTime() - coachStages.t0;
      }
    });
    // VIL-616: a reply written after reading an email may repeat the sender's words, so
    // its thread row says so and the nightly memory writer leaves it out.
    // VIL-792: so may a reply about a page, or one written while the ask about it stands,
    // and nothing on it is remembered without a yes.
    const aboutPage =
      photoDate !== undefined || args.questions.some((question) => question.readFromPage);
    const threadSource: schema.MessageSource | null = emailRead
      ? { kind: 'read_email' }
      : aboutPage
        ? { kind: 'inbound_photo' }
        : null;
    // VIL-504 · a model that wrote nothing is answered with nothing. No fixed line
    // stands in for an empty reply (absolute-zero fixed parent copy). A card the model
    // chose does not go either: it rides beside the words (VIL-495 Design lock), and
    // there are none, so the empty reply is named with the card it withheld.
    if (reply.trim() === '') {
      deps.log.info(
        { outcome: experienceCard ? 'empty_reply_card_withheld' : 'empty_reply' },
        'channel router: coach wrote nothing - nothing sent',
      );
      // Claim the turn so a redelivery reads `answered` and never reruns the coach
      // (its tool writes already landed). No text goes out.
      await args.claimSilent?.('nothing_sent');
      return finish({
        status: 'agent_silent',
        handler: null,
        conversationId: args.conversationId,
        lane: null,
      });
    }
    const card = experienceCardDelivery(reply, experienceCard ?? null, args.cardRoute ?? null);
    const text = card ? card.text : reply;
    // A line break is a bubble boundary only on a turn lit for bubbles. Anywhere else it
    // is part of the one text (a venue page, a passport line), and is never split.
    const split = args.replyBubbles && !singleBubble ? splitReplyBubbles(text) : [text];
    const bubbles = splitUrlBubbles(split);
    if (bubbles.length > 1) {
      deps.log.info({ bubbles: bubbles.length }, 'channel router: the answer goes as bubbles');
    }
    // VIL-680: what the tapback the coach chose does, after the claim gate, on facts code
    // can see. Planned only on a turn lit for reactions.
    const reaction = args.reactions
      ? planParentReaction({
          choice: chosenReaction ?? null,
          voiceMemo: voiceMemo === true,
          attempts: attempts.length,
          mints: mints.length,
          unplacedAnswer: args.unplacedAnswer !== null,
          bubbles,
        })
      : null;
    if (reaction) {
      deps.log.info(
        {
          reaction: reaction.kind,
          ...(reaction.kind === 'none' ? { reason: reaction.reason } : {}),
          ...(reaction.kind === 'beside' ? { why: reaction.why } : {}),
        },
        'channel router: parent reaction planned',
      );
    }
    // WHAT THE ANSWER OWES: the follow-up it promised, the registration morning and the
    // page it said it was watching. Written AFTER the send, against a message that went
    // (the MEM-10 send-time discipline, lib/commitments/ledger.ts). A set that stopped
    // partway keeps them too, against its last bubble that went: any bubble may have
    // carried the promise, and a promise the parent has with no row behind it is the
    // one Hale breaks. One the parent never read only means a follow-up they asked for.
    const keepWhatTheAnswerOwes = async (channelMessageId: string) => {
      // The same send-time discipline for the same reason, and the writer never throws for
      // the same reason too: the parent already has the message, so an exception here would
      // buy a carrier retry and a duplicate reply. A turn that composed "I'll come back to
      // you" and then failed to deliver it promised nobody anything.
      if (activityPromise) {
        const recorded = await deps.recordActivityPromise(deps.database, {
          familyId: args.turn.familyId,
          promise: activityPromise,
          channelMessageId,
          askLanguage: args.askLanguage,
          now: args.turn.now,
        });
        // AND THE RESEARCH, NOW. The promise used to wait for the hourly sweep whatever it
        // was about; a parent who names a gym and asks when the fall term starts is asking
        // about pages that exist right now, and the answer is worth four minutes rather
        // than a day. Never throws and never blocks the reply — the reply has already been
        // sent — and every way it can decline is a counted outcome, because the promise is
        // kept either way and the only thing at stake is how fast (deep-queue.ts).
        const dispatched = await dispatchDepthForPromise(deps.dispatchDeepResearch, {
          familyId: args.turn.familyId,
          parentUserId: args.turn.parentUserId,
          recorded,
        });
        deps.log.info(
          {
            dispatch: dispatched.status,
            ...('reason' in dispatched ? { reason: dispatched.reason } : {}),
          },
          'channel router: activity promise recorded',
        );
      }
      // THE PROMISE THE RECONCILE KEPT (VIL-293). The coach said it was watching a
      // registration morning; the ledger had no row for that, and a matched municipal
      // window with the ladder armed is the fact that lets one be written rather than the
      // sentence deleted. Same send-time discipline and same never-throws contract as the
      // writer above it: the parent already has the text.
      for (const mint of mints) {
        await deps.recordRegistrationWatch(deps.database, {
          familyId: args.turn.familyId,
          mint,
          channelMessageId,
          now: args.turn.now,
        });
      }
      // THE COURSE PAGE THIS TURN STARTED WATCHING (VIL-337). Same send-time discipline
      // and same never-throws contract: the row is armed against the outbound message
      // that carried "I'm watching that", and a turn that composed the sentence without
      // reaching a transport promised nobody anything. What it CAN report is a failed
      // arm, which it writes to the trail rather than raising — the parent already has
      // the text, and an exception here would buy a carrier retry and a second copy of it.
      if (spotWatch) {
        const armed = await deps.armWatchedSpot(deps.database, {
          familyId: args.turn.familyId,
          parentUserId: args.turn.parentUserId,
          intent: spotWatch,
          channelMessageId,
          now: args.turn.now,
        });
        deps.log.info(
          { arm: armed.status, host: spotWatch.host },
          'channel router: watched spot armed after the send',
        );
      }
    };
    // A card turn stays text: the card rides beside the words (VIL-495 Design lock).
    const stamps = signupStamps(deps, args.turn, signupOffers ?? [], bubbles);
    const sent = await args
      .answer(bubbles, threadSource, {
        ...(voiceMemo === true && !card ? { voiceMemo: true as const } : {}),
        ...(stamps.some((stamp) => stamp !== undefined) ? { stamps } : {}),
        ...(reaction && reaction.kind !== 'none' ? { reaction } : {}),
      })
      .catch(async (err: unknown) => {
        if (err instanceof ReplySetIncomplete) {
          if (err.lastSentId !== null) await keepWhatTheAnswerOwes(err.lastSentId);
          else if (activityPromise || spotWatch || mints.length > 0) {
            deps.log.error(
              { outcome: 'owed_rows_unwritten', reason: 'no_ledger_row' },
              'channel router: the answer stopped partway with no bubble on record - what it owes is not written',
            );
          }
        }
        throw err;
      });
    const { channelMessageId } = sent;
    // WHAT THE PARENT GOT: the reply, or nothing when a tapback or another moment stood in
    // for its words. The offer read and the workstream below read this, never the reply.
    const said = sent.carried === 'words' ? reply : '';
    // AFTER the send: the shadow read adds no latency and cannot change what was sent.
    // An enforced turn was already read before the send, so it starts no shadow.
    if (!enforced) {
      deps.claimShadow.coachTurn(deps.database, {
        familyId: args.turn.familyId,
        parentUserId: args.turn.parentUserId,
        now: args.turn.now,
        inbound: args.turn.body,
        view: await view,
        attempts,
      });
    }
    if (card) {
      // AFTER the text, like every other send-time writer here, and never throws: the
      // parent already has the message. Any reason the card cannot go out (flag dark,
      // capability no, refused) falls back to the link preview inside sendLinqAppCard,
      // so the page the text no longer carries still reaches them.
      try {
        const outcome = await (deps.sendExperienceCard ?? sendLinqAppCard)({
          channel: 'imessage',
          chatId: card.chatId,
          card: { url: card.url, fallbackText: card.title },
          recipientAddress: card.to,
          isGroup: false,
          database: deps.database,
          familyId: args.turn.familyId,
          parentUserId: args.turn.parentUserId,
          now: args.turn.now,
        });
        deps.log.info(
          {
            card: outcome.status,
            ...(outcome.status === 'fallback'
              ? { why: outcome.why, link: outcome.link.status }
              : {}),
          },
          'channel router: experience card after the send',
        );
      } catch (err) {
        deps.log.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'channel router: experience card failed',
        );
      }
    }
    // VIL-477: the model read a member asking Hale to leave (grounded in this turn's
    // words) and wrote its goodbye. Hale cannot speak after leaving, so the goodbye goes
    // first and the leave right after. Accepted → release the household claim + audit
    // row. Refused after the goodbye → send the model's OWN pre-written "couldn't leave"
    // line once, so the goodbye is never left standing as a false claim. Never throws.
    if (groupLeave && args.groupChatId && reply.trim() !== '') {
      let left: Awaited<ReturnType<typeof leaveGroupOnFamilyAsk>> | null = null;
      try {
        left = await (deps.leaveGroup ?? leaveGroupOnFamilyAsk)({
          chatId: args.groupChatId,
          explicitAsk: true,
        });
        deps.log.info(
          { leave: left.status, ...('reason' in left ? { reason: left.reason } : {}) },
          'channel router: group leave after the send',
        );
      } catch (err) {
        deps.log.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'channel router: group leave failed',
        );
      }
      if (left?.status === 'left') {
        try {
          await (deps.releaseGroupOnLeave ?? releaseGroupOnLeave)(deps.database, {
            familyId: args.turn.familyId,
            chatId: args.groupChatId,
            askedBy: args.turn.parentUserId ?? null,
            now: args.turn.now,
          });
        } catch (err) {
          deps.log.error(
            { err: err instanceof Error ? err.name : 'unknown' },
            'channel router: group leave release failed',
          );
        }
      } else if (groupLeave.ifLeaveFails.trim() !== '') {
        try {
          await args.answer([groupLeave.ifLeaveFails], threadSource);
          deps.log.info({ leave: 'stayed_said' }, 'channel router: leave refused, told the group');
        } catch (err) {
          deps.log.error(
            { err: err instanceof Error ? err.name : 'unknown' },
            'channel router: leave-refused line failed',
          );
        }
      }
    }
    await recordCoachOfferFromReply(deps, {
      familyId: args.turn.familyId,
      parentUserId: args.turn.parentUserId,
      said,
      channelMessageId,
      photoDate,
      now: args.turn.now,
    });
    // THE MENU THE COACH JUST OFFERED (VIL-304). This turn was an answer Hale could not
    // place, so the coach was handed the candidates and asked which — in its own words,
    // which is why nothing here claims a number was printed. Written down against the
    // message that carried the question, so the reply to it lands on the option the parent
    // names rather than on a fresh reading of the whole open set.
    if (args.unplacedAnswer?.polarity) {
      await mintDisambiguation(deps, args.turn, {
        channelMessageId,
        polarity: args.unplacedAnswer.polarity,
        numbered: false,
        options: args.questions,
      });
    }
    // AFTER the send, against the row that carried it — the MEM-10 send-time discipline
    // (lib/commitments/ledger.ts). A turn that composed an offer and then failed to
    // deliver it promised nobody anything, and must not leave a debt behind. The writer
    // never throws: the parent already has the message, so an exception here would buy a
    // carrier retry and a duplicate reply.
    if (planOffer) {
      await deps.recordPlanOffer(deps.database, {
        familyId: args.turn.familyId,
        offer: planOffer,
        channelMessageId,
        now: args.turn.now,
      });
    }
    await keepWhatTheAnswerOwes(channelMessageId);
    // VIL-303 · the no this reply gave, or the earlier no it corrected. Same send-time
    // discipline and never-throws contract as the writers around it.
    if (capabilityNotes) {
      const noted = await deps.recordCapabilityNotes(deps.database, {
        familyId: args.turn.familyId,
        parentUserId: args.turn.parentUserId,
        notes: capabilityNotes,
        channelMessageId,
        now: args.turn.now,
      });
      deps.log.info(
        {
          status: noted.status,
          ...(noted.status === 'recorded'
            ? { declined: noted.declined, corrected: noted.corrected }
            : { reason: noted.reason }),
        },
        'channel router: capability notes',
      );
    }
    if (deps.rememberWorkstream) {
      try {
        await deps.rememberWorkstream({
          familyId: args.turn.familyId,
          parentText: args.turn.body,
          haleText: aboutPage ? '' : said,
          provenance: args.job.channel_message_id,
          now: args.turn.now,
        });
      } catch (err) {
        deps.log.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'channel router: workstream extract failed',
        );
      }
    }
    if (deps.rememberFamilyFacts) {
      try {
        await deps.rememberFamilyFacts({
          familyId: args.turn.familyId,
          parentUserId: args.turn.parentUserId,
          parentText: args.turn.body,
          haleText: aboutPage ? '' : said,
          audience: args.audience,
          now: args.turn.now,
        });
      } catch (err) {
        deps.log.error(
          { err: err instanceof Error ? err.name : 'unknown' },
          'channel router: family fact extract failed',
        );
      }
    }
    return finish({
      status: sent.carried === 'reaction' ? REACTED_ALONE : 'agent_replied',
      handler: null,
      conversationId: args.conversationId,
      lane: null,
    });
  } catch (err) {
    // VIL-680: the tapback was the whole answer and landed, and its ledger row did not.
    // It answered, so nothing more is sent; the turn is claimed so a redelivery never
    // asks the coach again.
    if (err instanceof ParentReactionUnrecorded) {
      deps.log.error(
        {
          outcome: 'reaction_unrecorded',
          err: err.cause instanceof Error ? err.cause.name : 'unknown',
        },
        'channel router: the reaction was the answer and landed; its ledger row did not - nothing more sent',
      );
      await args.claimSilent?.('parent_reached');
      return finish({
        status: REACTED_ALONE,
        handler: null,
        conversationId: args.conversationId,
        lane: null,
      });
    }
    // VIL-680: the tapback was the whole answer and did not land. Nothing goes in its
    // place, and the turn is claimed so a redelivery never asks the coach again.
    if (err instanceof ParentReactionUnsent) {
      deps.log.warn(
        { outcome: 'reaction_unsent', reason: err.reason },
        'channel router: the reaction was the answer and did not land - nothing sent',
      );
      await args.claimSilent?.('nothing_sent');
      return finish({
        status: 'agent_reaction_unsent',
        handler: null,
        conversationId: args.conversationId,
        lane: null,
      });
    }
    // The turn deadline already decided this attempt is over. An apology here
    // would be a text the parent did not ask for, sent after the drain moved on.
    if (isTurnTimeout(err) || turnSignalAborted()) throw err;
    // VIL-477: Hale left this chat mid-turn. No apology: there is no one to tell.
    if (err instanceof ChatLeftError) throw err;
    // Consent is still held: the fetch never ran. The queue must run this turn
    // again once the hold ends. Claiming it would leave the reply unsent.
    if (consentStillHeld(err)) throw err;
    // A turn can break AFTER its drafts landed, and those are real rows the parent can
    // approve. Saying "nothing was changed" would be false AND would orphan them — see
    // coach-runtime.ts (VIL-260).
    const drafted = err instanceof ClaimReadFailed ? err.draftedActionIds : draftsFromFailure(err);
    const disposition = await disposeOfFailedTurn(deps, args, err, drafted);
    // The error object may carry a provider payload, so only its class and message are
    // kept — never the turn body (rule #1). The disposition rides along so a turn that
    // said nothing is legible as a decision rather than as nothing (rule #11).
    deps.log.error(
      {
        channelMessageId: args.job.channel_message_id,
        err: err instanceof Error ? err.message : 'unknown',
        draftedThisTurn: drafted.length,
        ...disposition.log,
      },
      'channel router: agent turn failed',
    );

    if (disposition.outcome === 'deferred') {
      // A 400 credit-balance failure is a defect to the turn classifier (it is
      // not a 5xx and not a dropped connection), so the turn is deferred as
      // model_failed and the existing sms_turn_failed page never sees it. The
      // class is the preflight's, read through the coach's wrapper. A canary
      // turn is not an incident.
      const providerFailure =
        classifyChainedProviderFailure(err) ?? disposition.providerFailure ?? null;
      let pageThisFailure = providerFailure;
      if (providerFailure) {
        try {
          if (await isCanaryTurn(deps.database, args.turn.body, args.job.family_id)) {
            pageThisFailure = null;
          }
        } catch (canaryErr) {
          deps.log.error(
            { code: canaryErr instanceof Error ? canaryErr.name : 'unknown' },
            'channel router: canary check threw — paging the provider failure',
          );
        }
      }
      await deps.turns.recordDeferred({
        familyId: args.job.family_id,
        parentUserId: args.job.parent_user_id,
        channelMessageId: args.job.channel_message_id,
        reason: disposition.reason,
        ...(pageThisFailure ? { providerFailure: pageThisFailure } : {}),
      });
      if (disposition.page) {
        await pageOps(deps.database, {
          site: 'agent_no_answer',
          facts: { lane: 'coach', reason: 'model_unanswered' },
          ref: args.job.channel_message_id,
        });
      }
      if (disposition.reason === 'turn_timeout') {
        await pageOps(deps.database, {
          site: 'coach_turn_deadline',
          facts: { reason: 'turn_timeout' },
          ref: args.job.channel_message_id,
        });
      }
      // A deferral is the quietest failure Hale has: the parent is told nothing and the
      // job goes back on the queue, so past the retry ceiling a question is simply never
      // answered. The log line above says it happened; this makes it a RATE, per reason
      // and per household. Only the enum and a hashed family id travel — the reporter
      // cannot express anything else (lib/analytics/server-capture.ts).
      await captureAgentError({
        lane: 'coach',
        reason: disposition.reason,
        familyId: args.job.family_id,
        incidentId: args.job.channel_message_id,
        ...(disposition.page || disposition.reason === 'turn_timeout' ? { paged: true } : {}),
      });
      noteTurnFailed({
        familyId: args.job.family_id,
        reason: disposition.reason,
        chatId: args.turn.groupChatId,
      });
      if (err instanceof LinqSendError) {
        noteSendFailed({
          familyId: args.job.family_id,
          channel: args.turn.groupChatId ? 'imessage' : 'sms',
          isGroup: args.job.in_group,
          chatId: args.turn.groupChatId,
          reason: err.code,
        });
      }
      if (pageThisFailure) {
        // The deferral row carries the class. Page #ops in this request; the
        // five-minute sweep posts it if this call never lands. Never throws,
        // and never sends the parent anything.
        await (deps.reportFailures ?? reportTurnFailures)(deps.database);
      }
      throw new TurnDeferred(disposition.reason, err);
    }
    if (disposition.reply !== null && !args.sendAttempted()) {
      const { channelMessageId } = await args.answer([disposition.reply], null);
      // Only the choice sentence has one: it is the only reply on this path that asks the
      // parent a question, and a question that is not written down is the defect VIL-304
      // exists to close.
      await disposition.afterSend?.(channelMessageId);
    } else if (
      // reply_set_incomplete and broke_after_answering already wrote the claim
      // before they threw. A second one would say the parent was reached twice.
      disposition.reason !== 'reply_set_incomplete' &&
      disposition.reason !== 'broke_after_answering' &&
      (args.sendAttempted() ||
        err instanceof ClaimReadFailed ||
        err instanceof AskOrderUnmarked ||
        disposition.reason === GARBLED_TEXT ||
        disposition.reason === 'send_unconfirmed' ||
        disposition.reason === 'model_unanswered')
    ) {
      // A handed-off send is claimed even when the disposition wanted a follow-up
      // sentence: that sentence is a second text. A certain HTTP refusal was retried
      // once and never accepted. Anything else that reached the transport may be the
      // text they have. Claiming either way stops the queue from composing again.
      const reached =
        args.sendAttempted() &&
        disposition.reason === 'model_unanswered' &&
        !linqHttpNeverAccepted(err)
          ? 'parent_reached'
          : 'nothing_sent';
      await args.claimSilent?.(reached);
    }
    // AN APOLOGY IS NOT AN ANSWER. The reply above claims the turn (turn-ledger.ts), so
    // `sms_turn_answered` is written and the re-drive stays quiet — correctly: the parent
    // has their text. What that row must never do is stand alone. On 2026-08-22 it did,
    // and a turn whose entire output was "I couldn't get that done for you, and nothing
    // changed on your end" left an audit trail of three success-shaped rows and no
    // failure anywhere. This is the failure, typed, beside it (rule #11).
    await deps.turns.recordFailed({
      familyId: args.job.family_id,
      parentUserId: args.job.parent_user_id,
      channelMessageId: args.job.channel_message_id,
      reason: disposition.reason,
    });
    // The ledger row is the failure. Page #ops in this request; the five-minute
    // sweep posts it if this call never lands (failure-page.ts). Never throws.
    await (deps.reportFailures ?? reportTurnFailures)(deps.database);
    // And a RATE, per household and per class, the same way a deferral is one. A log
    // line on a serverless function is something you read after a parent complains; the
    // whole point of the arc that added this reporter is that Hale's quiet failures get
    // counted. Only the enum and a hashed family id travel (lib/analytics/server-capture.ts).
    await captureAgentError({
      lane: 'coach',
      reason: disposition.reason,
      familyId: args.job.family_id,
      incidentId: args.job.channel_message_id,
      paged: true,
    });
    if (disposition.reply === null) {
      noteTurnFailed({
        familyId: args.job.family_id,
        reason: disposition.reason,
        chatId: args.turn.groupChatId,
      });
    }
    // A set that stopped partway carries the send's own failure.
    const sendFailure = err instanceof ReplySetIncomplete ? err.cause : err;
    if (sendFailure instanceof LinqSendError) {
      noteSendFailed({
        familyId: args.job.family_id,
        channel: args.turn.groupChatId ? 'imessage' : 'sms',
        isGroup: args.job.in_group,
        chatId: args.turn.groupChatId,
        reason: sendFailure.code,
      });
    }
    return finish({
      status: disposition.outcome,
      handler: null,
      conversationId: args.conversationId,
      lane: null,
    });
  }
}

/**
 * ONE RE-ASK, AND THEN THE KNIFE. Two attempts, deliberately (VIL-293).
 *
 * A coach turn cannot be refused the way a sweep's can. The activity follow-up sweep
 * meets an unbacked sentence by sending nothing and leaving the promise open for the
 * next tick (#529, `refusedAtSend`) — there is no parent waiting on that message. Here
 * there is: refusing outright means a text that never gets answered, which is a worse
 * failure than the one being prevented. So the turn is composed again, once, with the
 * violation named in the second person — the #529 composer's shape, reused rather than
 * re-invented — and the parent has still heard nothing at that point, so it is a rewrite
 * rather than a correction.
 *
 * IF IT SAYS IT AGAIN, the offending SENTENCES are cut and the rest goes out verbatim
 * (`subtractSpans`). That is a subtraction, never a paraphrase: what the parent
 * reads is what the model wrote minus the parts nothing backs. A reply that was ENTIRELY
 * an unbacked claim leaves nothing to send, and that is a failed turn — the router's
 * apology path, which is the honest end of the road for a turn whose every sentence was
 * about a row that does not exist. So is a cut that would leave a FRAGMENT (VIL-575):
 * "…at St." with the rest of the sentence gone, or a clause pointing at what was cut.
 *
 * Every refusal is a LOG LINE and a RATE, per attempt and per reason (rule #11). A gate
 * that quietly rewrites the model's answer and reports nothing is a gate nobody can tell
 * is firing — and how often the coach invents a watch is exactly the number that says
 * whether the skill needs work.
 */
const MAX_RECONCILE_ATTEMPTS = 2;
/** A rewrite that cannot finish inside this is skipped so the drafted reply can still go. */
const REWRITE_MIN_BUDGET_MS = 15_000;

function rewriteCannotFinish(): boolean {
  // Production rewrite ran after the 180s turn signal had already fired, even
  // though the claim-read tail was still holding the turn open.
  if (currentTurnSignal()?.aborted === true) return true;
  const remaining = turnRemainingMs();
  return remaining !== undefined && remaining < REWRITE_MIN_BUDGET_MS;
}

function draftedReplyReady(result: ChannelTurnResult | null): result is ChannelTurnResult {
  return result !== null && result.reply.trim() !== '';
}

/**
 * VIL-581 PR 3 · the claim reader could not read a composed reply. It is thrown AFTER
 * the coach ran. When the coach already drafted, the turn is claimed so those writes
 * are not repeated. When it drafted nothing, the turn is deferred so a later attempt
 * can still send the reply (VIL-936). The message is constant, because the failed-
 * turn log prints it.
 */
export class ClaimReadFailed extends Error {
  readonly reason: ClaimEnforceFailure;
  readonly draftedActionIds: readonly string[];

  constructor(reason: ClaimEnforceFailure, draftedActionIds: readonly string[]) {
    super('channel router: the claim reader could not read the reply');
    this.name = 'ClaimReadFailed';
    this.reason = reason;
    this.draftedActionIds = draftedActionIds;
  }
}

type EnforcedAttempt = {
  read: Extract<Awaited<ReturnType<ClaimEnforcer['read']>>, { status: 'read' }>;
  judged: CoachJudgement;
};

/** Read every model-written string this attempt can send, inside what is left of the
 * turn. A turn that cannot fund the read runs it once more on a fresh short budget
 * with thinking off (VIL-936). A second failure with no drafts defers the turn:
 * nothing is sent on this attempt, no fixed text is used, and a later attempt can
 * still send the coach's reply. */
async function readCoachAttempt(
  deps: ChannelRouterDeps,
  turn: HandlerContext,
  view: ReconcileView,
  result: ChannelTurnResult,
): Promise<EnforcedAttempt | null> {
  const layout = coachClaimLayout(
    result.reply,
    result.experienceCard?.title ?? null,
    result.groupLeave?.ifLeaveFails ?? null,
  );
  if (layout.body.trim() === '') return null;
  const remaining = turnRemainingMs();
  const turnSignal = currentTurnSignal();
  const funded =
    remaining === undefined
      ? CLAIM_READ_MAX_BUDGET_MS
      : Math.min(CLAIM_READ_MAX_BUDGET_MS, remaining - CLAIM_READ_SEND_RESERVE_MS);
  const fundable = funded >= CLAIM_READ_MIN_BUDGET_MS && turnSignal?.aborted !== true;
  const request = {
    familyId: turn.familyId,
    parentUserId: turn.parentUserId,
    now: turn.now,
    body: layout.body,
    inbound: turn.body,
    view,
    pending: {
      activityFollowup: result.activityPromise?.subject ?? null,
      spotWatch: result.spotWatch?.label ?? null,
    },
  };
  const read = fundable
    ? await deps.claimEnforcer.read(deps.database, {
        ...request,
        signal: turnSignal ?? new AbortController().signal,
        budgetMs: funded,
      })
    : await readClaimOnFreshBudget(deps, request);
  const settled =
    read.status === 'failed' && read.reason === 'no_budget' && fundable
      ? await readClaimOnFreshBudget(deps, request)
      : read;
  if (settled.status === 'failed') {
    throw new ClaimReadFailed(settled.reason, result.draftedActionIds ?? []);
  }
  return { read: settled, judged: judgeCoachRead(settled, layout) };
}

/** One fresh read, on its own signal, so the turn deadline cannot starve it. Holding
 * the tail is synchronous and comes first: the deadline may fire during the await,
 * and a hold taken after that abort cannot un-reject the turn. A deadline that has
 * already won is left won. */
async function readClaimOnFreshBudget(
  deps: ChannelRouterDeps,
  input: Omit<ClaimEnforceInput, 'signal' | 'budgetMs' | 'pace'>,
): Promise<Awaited<ReturnType<ClaimEnforcer['read']>>> {
  if (turnSignalAborted()) return { status: 'failed', reason: 'no_budget' };
  holdTurnForTail();
  deps.log.info(
    { claimRead: 'fresh_budget', budgetMs: CLAIM_READ_FRESH_BUDGET_MS, pace: 'fast' },
    'channel router: claim read on a fresh budget',
  );
  return deps.claimEnforcer.read(deps.database, {
    ...input,
    signal: AbortSignal.timeout(CLAIM_READ_FRESH_BUDGET_MS),
    budgetMs: CLAIM_READ_FRESH_BUDGET_MS,
    pace: 'fast',
  });
}

/** A refused card title sends no card; a refused leave line is never sent. Named and
 * counted, never a quiet nothing. */
async function withoutRefusedExtras(
  deps: ChannelRouterDeps,
  familyId: string,
  result: ChannelTurnResult,
  enforced: EnforcedAttempt | null,
): Promise<ChannelTurnResult> {
  if (!enforced) return result;
  let out = result;
  if (enforced.judged.cardRefused && result.experienceCard) {
    deps.log.error(
      { reason: 'card_cut' },
      'channel router: the card title claimed a row - no card',
    );
    await captureAgentError({ lane: 'reconcile', reason: 'card_cut', familyId });
    out = { ...out, experienceCard: null };
  }
  if (enforced.judged.leaveRefused && result.groupLeave) {
    deps.log.error(
      { reason: 'leave_line_cut' },
      'channel router: the leave-refused line claimed a row - it will not be sent',
    );
    await captureAgentError({ lane: 'reconcile', reason: 'leave_line_cut', familyId });
    out = { ...out, groupLeave: { ifLeaveFails: '' } };
  }
  return out;
}

async function composeReconciledReply(
  deps: ChannelRouterDeps,
  args: {
    turn: HandlerContext;
    questions: readonly OpenQuestion[];
    audience: ChannelTurn['audience'];
    groupChatId?: string | null;
    replyBubbles?: boolean;
    groupKatVoice?: boolean;
    reactions?: boolean;
    findTurnReading?: Promise<FindTurnReading>;
    signupAskStopped?: true;
  },
  view: Promise<ReconcileView>,
): Promise<
  ChannelTurnResult & {
    mints: readonly RegistrationWatchMint[];
    attempts: readonly CoachShadowAttempt[];
    /** VIL-581: the reader decided this turn, so no shadow read is started for it. */
    enforced: boolean;
    /** The reply is a locked line that goes as one bubble whatever it contains. */
    singleBubble?: true;
  }
> {
  const standingQuestions = args.questions.map((question) => question.subject);
  let rejected: readonly string[] = [];
  let result: ChannelTurnResult | null = null;
  let verdict: ReconcileVerdict | null = null;
  let enforced: EnforcedAttempt | null = null;
  const enforcing = deps.claimEnforcer.enforces(args.turn.familyId);
  // What each attempt wrote and what the gate decided about it, for the claim shadow.
  const attempts: CoachShadowAttempt[] = [];
  let drafted: {
    result: ChannelTurnResult;
    verdict: ReconcileVerdict;
    enforced: EnforcedAttempt | null;
  } | null = null;

  const sendDraftedReply = async (
    kept: {
      result: ChannelTurnResult;
      verdict: ReconcileVerdict;
      enforced: EnforcedAttempt | null;
    },
    reason: string,
  ) => {
    holdTurnForTail();
    deps.log.warn(
      {
        reason,
        remainingMs: turnRemainingMs() ?? null,
        aborted: currentTurnSignal()?.aborted === true,
      },
      'channel router: claim-read rewrite stopped; sending the coach reply already drafted',
    );
    return {
      ...(await withoutRefusedExtras(deps, args.turn.familyId, kept.result, kept.enforced)),
      mints: kept.enforced
        ? survivingMints(
            kept.enforced.read,
            kept.enforced.judged,
            kept.result.reply.replace(/\s+/g, ' '),
          )
        : kept.verdict.mints,
      attempts,
      enforced: enforcing,
    };
  };

  for (let attempt = 1; attempt <= MAX_RECONCILE_ATTEMPTS; attempt += 1) {
    if (attempt > 1 && drafted && rewriteCannotFinish()) {
      return await sendDraftedReply(drafted, 'rewrite_budget');
    }
    try {
      result = await deps.coach.respond(
        {
          ...args.turn,
          standingQuestions,
          audience: args.audience,
          ...(args.groupChatId ? { groupChatId: args.groupChatId } : {}),
          ...(args.replyBubbles ? { replyBubbles: true } : {}),
          ...(args.groupKatVoice ? { groupKatVoice: true } : {}),
          ...(args.reactions ? { reactions: true } : {}),
          ...(args.findTurnReading ? { findTurnReading: args.findTurnReading } : {}),
          ...(args.turn.signupAskUnmoved ? { signupAskUnmoved: true as const } : {}),
        },
        rejected,
      );
    } catch (err) {
      if (attempt > 1 && drafted) {
        return await sendDraftedReply(
          drafted,
          err instanceof Error ? err.name || err.message : 'rewrite_failed',
        );
      }
      throw err;
    }
    // Intake sends the writer's offer as the reply. The coach path does the same
    // once this turn recorded an offer, so a rewrite is not sent beside it.
    result = presentCoachSignupOffer(result, (drop) => {
      deps.log.info(drop, 'channel router: coach signup offer');
    });
    const offerReplyFixed = signupOfferReplyFixed(result);
    // The recorded offer is the writer's ask for a newly recorded offer. Its own
    // sentence can say Hale will fill the form and stop at payment. That check
    // applies only to coach-written words, such as a kept prefix.
    const coachWords = withoutRecordedOfferTexts(result.reply, result.signupOffers ?? []);
    if (args.signupAskStopped && claimsSignupStarted(coachWords)) {
      deps.log.error(
        { outcome: 'signup_start_unbacked' },
        'channel router: the reply said a sign-up started after the ask did not move',
      );
      if (attempt < MAX_RECONCILE_ATTEMPTS) {
        rejected = [...rejected, SIGNUP_ASK_UNMOVED_REJECTION];
        continue;
      }
      result = {
        ...result,
        reply:
          (result.signupOffers ?? []).length === 0
            ? withoutSignupStartClaims(result.reply)
            : replyWithRecordedOffers(
                withoutSignupStartClaims(coachWords),
                result.signupOffers ?? [],
              ),
      };
    }
    // VIL-977: the claim reader decides the kind. Enforce reuses the read this turn
    // already makes. Off, or a family the flag does not enforce, invents no claim.
    enforced = enforcing ? await readCoachAttempt(deps, args.turn, await view, result) : null;
    verdict = enforced ? verdictFromCoachRead(enforced.read) : CLEAN_RECONCILE_VERDICT;
    attempts.push({
      reply: result.reply,
      experienceCard: result.experienceCard ?? null,
      groupLeave: result.groupLeave ?? null,
      activityPromise: result.activityPromise,
      spotWatch: result.spotWatch,
      verdict,
    });
    const readerReasons = enforced?.judged.replyReasons ?? [];
    const listingsDenied = (result.findsHanded ?? 0) > 0 && deniesFoundListings(result.reply);
    const promiseOnly = result.promiseOnlyWithFinds === true;
    if (attempt === 1 && draftedReplyReady(result) && verdict) {
      drafted = { result, verdict, enforced };
    }
    if (
      verdict.refused.length === 0 &&
      readerReasons.length === 0 &&
      !listingsDenied &&
      !promiseOnly
    ) {
      return {
        ...(await withoutRefusedExtras(deps, args.turn.familyId, result, enforced)),
        mints: enforced
          ? survivingMints(enforced.read, enforced.judged, result.reply.replace(/\s+/g, ' '))
          : verdict.mints,
        attempts,
        enforced: enforcing,
      };
    }
    rejected = [
      ...new Set([
        ...reconcileViolations(verdict),
        ...violationsFor(readerReasons),
        ...(listingsDenied ? [LISTINGS_IN_HAND] : []),
        ...(promiseOnly ? [FINDS_IN_HAND] : []),
      ]),
    ];
    if (listingsDenied) {
      deps.log.error(
        { attempt, reason: 'listings_in_hand' },
        'channel router: finds were in hand and the reply said the listings could not be pulled',
      );
    }
    if (promiseOnly) {
      deps.log.error(
        { attempt, reason: 'finds_in_hand' },
        'channel router: finds were in hand and the reply only promised to keep looking',
      );
    }
    for (const reason of [...verdict.refused.map((r) => r.reason), ...readerReasons]) {
      deps.log.error(
        { attempt, reason },
        'channel router: the reply claimed a row that does not exist - not sent as written',
      );
      await captureAgentError({
        lane: 'reconcile',
        reason,
        familyId: args.turn.familyId,
      });
    }
    // The recorded offer text is fixed once this turn presented it. Asking the
    // coach again cannot change that text, so the existing cut path runs instead.
    if (offerReplyFixed) {
      deps.log.error(
        { attempt, reason: 'signup_offer_fixed' },
        'channel router: the recorded offer text was refused - not asking the coach again',
      );
      break;
    }
  }

  // Asked twice, claimed it twice. `result` and `verdict` are both set — the loop runs at
  // least once and only leaves early on the clean path. A listings denial is not a
  // sentence the cut can remove, so it does not go out.
  if (result !== null && (result.findsHanded ?? 0) > 0 && deniesFoundListings(result.reply)) {
    throw new Error(
      'channel router: finds were in hand and the reply said the listings could not be pulled',
    );
  }
  const composed = await withoutRefusedExtras(
    deps,
    args.turn.familyId,
    result as ChannelTurnResult,
    enforced,
  );
  const refusedVerdict = verdict as ReconcileVerdict;
  // One subtraction over the reply as written, so every seam is judged against the text
  // the model wrote rather than against a half-cut copy.
  const subtracted = subtractSpans(
    composed.reply,
    enforced ? cutSegmentSpans(composed.reply, enforced.read, enforced.judged.replyCut) : [],
  );
  if (subtracted.status === 'fragment') {
    deps.log.error(
      { reason: 'cut_fragment' },
      'channel router: cutting the unbacked sentences would leave a fragment - not sent',
    );
    await captureAgentError({
      lane: 'reconcile',
      reason: 'cut_fragment',
      familyId: args.turn.familyId,
    });
    throw new Error('channel router: cutting the unbacked sentences would leave a fragment');
  }
  const reply = subtracted.text;
  if (reply === '') {
    // The whole reply was an unbacked invite. On Linq a number is not an
    // invite. The backstop is the locked co-parent ask, one bubble, so the
    // cut does not 500 and does not say an invite left. SMS still fails the
    // turn rather than promising a text that did not leave, and so does every door
    // while a group is not how the other parent gets in.
    const inviteOnly = enforced ? inviteOnlyCut(enforced.judged) : false;
    if (inviteOnly && !coparentStepOffersLink() && parseCoParentNumberReply(args.turn.body)) {
      const door = await resolveMessagingDoor(deps.database, args.turn.parentUserId);
      if (door.channel === 'imessage') {
        const language = await familySpeechLanguage(deps.database, args.turn.familyId);
        const from = linqFromE164();
        const instruction = from
          ? await linqCoParentAsk(formatLinqLineForParent(from), language)
          : await linqGroupLineMissing(language);
        // Enforce: nothing the cut reply no longer says is written after the send.
        const unsaid = {
          spotWatch: null,
          capabilityNotes: null,
          signupOffers: [],
          ...(enforced ? { activityPromise: null, planOffer: null } : {}),
          mints: [],
          attempts,
          enforced: enforcing,
        };
        if (!instruction) {
          deps.log.error(
            { reason: 'model_unreachable' },
            'channel router: co-parent ask unreachable - nothing sent',
          );
          return { ...composed, reply: '', ...unsaid };
        }
        deps.log.error(
          { reason: 'no_coparent_invite' },
          'channel router: an invite claim was replaced with the Linq co-parent ask',
        );
        return { ...composed, reply: instruction, ...unsaid, singleBubble: true };
      }
    }
    throw new Error(
      'channel router: every sentence of the reply claimed a row that does not exist',
    );
  }
  deps.log.error(
    { cut: refusedVerdict.refused.length + (enforced?.judged.replyCut.size ?? 0) },
    'channel router: sending the reply with the unbacked sentences cut out',
  );
  // THE WATCH GOES OUT WITH ITS SENTENCE, OR NOT AT ALL. `armWatchedSpot` writes a row
  // that re-reads a page every ten minutes for sixty days, and what makes that a promise
  // rather than something done behind a parent is their having been TOLD. The cut is a
  // subtraction, so an arming ack that was refused twice is simply gone from what they
  // read — and arming against a sentence nobody received is the 2026-08-20 defect with
  // the halves swapped: a poll running with no promise, instead of a promise with no
  // poll. So the intent is dropped here, and the drop is named and counted rather than
  // being a quiet nothing (rule #11).
  //
  // VIL-581 enforce: the same rule for every write that rides on a sentence. A pending
  // watch or follow-up is kept if a surviving sentence cites it; a mint only from a
  // surviving sentence; a plan offer only while its sentence is still in the reply.
  const cited = enforced ? citedOnSurvivors(enforced.read, enforced.judged, reply) : null;
  const armingAck = composed.spotWatch;
  // Off invents no claim, so an arming ack that went out still arms. Enforce keeps
  // the watch only when a surviving sentence cites it.
  const ackSurvived = !enforced || armingAck === null || cited?.has('p2') === true;
  const promiseSurvived =
    !enforced || composed.activityPromise === null || cited?.has('p1') === true;
  const offerSurvived =
    !enforced || composed.planOffer === null || reply.includes(composed.planOffer.sentence.trim());
  // A sign-up offer is stamped as asked only while the text it was sent with survived the cut.
  const signupOffers = (composed.signupOffers ?? []).filter((offer) =>
    offerAskTextSurvived(reply, offer.text),
  );
  // VIL-303: a cut reply may have lost the sentence a note rides on, and nothing names
  // which sentence that was, so neither note is written. A no left unrecorded owes no
  // correction; a correction left unrecorded is offered again on a later text.
  const drops = [
    ackSurvived ? null : ('ack_cut' as const),
    promiseSurvived ? null : ('promise_cut' as const),
    offerSurvived ? null : ('offer_cut' as const),
    signupOffers.length === (composed.signupOffers ?? []).length
      ? null
      : ('signup_offer_cut' as const),
    composed.capabilityNotes ? ('capability_notes_cut' as const) : null,
  ].filter((drop) => drop !== null);
  for (const reason of drops) {
    deps.log.error(
      { reason, ...(reason === 'ack_cut' ? { host: armingAck?.host } : {}) },
      'channel router: a sentence a write rides on did not survive the cut - not written',
    );
    await captureAgentError({ lane: 'reconcile', reason, familyId: args.turn.familyId });
  }
  return {
    ...composed,
    reply,
    spotWatch: ackSurvived ? armingAck : null,
    activityPromise: promiseSurvived ? composed.activityPromise : null,
    planOffer: offerSurvived ? composed.planOffer : null,
    signupOffers,
    capabilityNotes: null,
    mints: enforced ? survivingMints(enforced.read, enforced.judged, reply) : refusedVerdict.mints,
    attempts,
    enforced: enforcing,
  };
}

/**
 * What a broken turn does next. Three answers, and which one it is turns entirely on
 * whether there was a model in the loop at all ({@link classifyTurnFailure}).
 *
 * MODEL UNREACHABLE. Nothing gets composed, because there is nothing to compose with.
 * The emergency branch is consulted first and unchanged (#427): a text naming an
 * unambiguous emergency gets the one fixed line, because a parent standing over a child
 * who is not breathing cannot wait on a provider. Everything else is DEFERRED — the
 * parent hears nothing now and gets the real reply when the model returns, which is the
 * founder's stated trade against a punctual canned sentence.
 *
 * DEFECT. The provider was reachable — our own request shape, a tool, a query, a bug.
 * The coach has already retried on its own lane, then once more on the cheaper lane.
 * Nothing is composed here: a fixed sentence is not an answer to what the parent
 * asked. When that retry wrote nothing, the job stays deferred and #ops is paged,
 * so a later run can still answer. A turn that wrote a tool or a draft is claimed,
 * because a re-drive would repeat the write. A billing or auth failure is the
 * account, not this request, so it defers and the answer lands when the account
 * can pay. A crash after a send was attempted is claimed, so the re-drive cannot
 * become a second text.
 *
 * The drafts receipt is written per send. It names the count. There is no keyword
 * sentence underneath it. A writer that cannot produce one sends nothing, and the
 * drafts stay in the queue.
 */
type FailedTurnDisposition =
  | {
      outcome: 'smoke_alarm_fired' | 'agent_failed';
      reply: string | null;
      /**
       * WHY the turn failed, as a closed enum — required on every non-deferred branch
       * (rule #11). It rides here rather than being inferred at the call site because
       * the call site cannot tell an apology from a drafts receipt, and "this turn
       * failed and here is the class" is exactly the fact that did not exist anywhere
       * in the 2026-08-22 audit trail.
       */
      reason: TurnFailureReason;
      /**
       * Work that may only happen once the reply has actually reached the parent, handed
       * the `channel_messages` id that carried it — the same contract
       * {@link HandlerVerdict.afterSend} keeps, and for the same reason: the choice
       * sentence's menu is minted against the message that ASKED, so a turn that composed
       * a question and failed to deliver it binds nothing.
       */
      afterSend?: (channelMessageId: string) => Promise<void>;
      log: object;
    }
  | {
      outcome: 'deferred';
      reason: TurnDeferralReason;
      /** The incident class (INCIDENT_FAILURES) of the provider call that deferred the turn. */
      providerFailure?: IncidentFailure;
      /** Page #ops for this deferral. The parent still gets nothing on this attempt. */
      page?: boolean;
      log: object;
    };

async function disposeOfFailedTurn(
  deps: ChannelRouterDeps,
  args: {
    job: ChannelMessageReceivedJob;
    turn: HandlerContext;
    hasAnswered: () => boolean;
    questions: readonly OpenQuestion[];
    unplacedAnswer: UnplacedAnswer | null;
  },
  err: unknown,
  drafted: readonly string[],
): Promise<FailedTurnDisposition> {
  // Part of the answer reached the parent and the set claimed the turn. Nothing more is
  // sent: the rest would be a re-run, and an apology would sit under words they have.
  if (err instanceof ReplySetIncomplete) {
    return {
      outcome: 'agent_failed',
      reply: null,
      reason: 'reply_set_incomplete',
      log: { bubblesSent: err.bubblesSent, bubbles: err.bubbles },
    };
  }
  // The turn already texted the parent and then broke on its own bookkeeping. They have
  // their answer; a second message about it would be Hale talking to itself. Nothing to
  // defer either — the durable claim is already written, so a re-drive stops at the
  // door.
  if (args.hasAnswered()) {
    return {
      outcome: 'agent_failed',
      reply: null,
      reason: 'broke_after_answering',
      log: { brokeAfterAnswering: true },
    };
  }

  // The slow path was stopped and the fast reply did not produce an answer. The
  // short deadline retry is the re-drive. #ops for this miss is paged by the
  // caller; the cutover itself was already paged when the slow path stopped.
  if (err instanceof CutoverUnanswered) {
    return {
      outcome: 'deferred',
      reason: 'turn_timeout',
      page: false,
      log: { deferred: 'turn_timeout', cutover: 'unanswered' },
    };
  }

  // The draft notice is the only sentence this turn was allowed to send. It could
  // not be composed, so the parent hears nothing — a stock apology would be the
  // canned line this path exists to avoid — and #ops is paged by the caller.
  if (isGmailDraftNoticeUnsent(err)) {
    return {
      outcome: 'agent_failed',
      reply: null,
      reason: 'notice_unsent',
      log: { gmailDraftNoticeUnsent: true },
    };
  }

  // A text about a sign-up ask could not be marked before its send, so it was not sent
  // (signup/store.ts askStamp). Nothing stands in for it: an apology would be a text the
  // parent did not ask for, and a deferral would rerun the coach and repeat its tool writes.
  // The turn is claimed (the caller) and #ops is paged.
  if (err instanceof AskOrderUnmarked) {
    return {
      outcome: 'agent_failed',
      reply: null,
      reason: 'ask_order_unmarked',
      log: { askOrderUnmarked: true },
    };
  }

  // VIL-683 · the send seam refused the reply as garbled (linq/transport.ts). The writer
  // was already asked once more (runAgent), so this is the second garbled draft: a model
  // failure. Nothing stands in for it — no apology, no drafts receipt — and nothing is
  // deferred, since a re-drive would rerun the coach and repeat its tool writes. The turn
  // is claimed (the caller) and the failure is recorded by name.
  if (err instanceof LinqSendError && err.code === GARBLED_TEXT) {
    return {
      outcome: 'agent_failed',
      reply: null,
      reason: GARBLED_TEXT,
      log: { garbledText: true },
    };
  }

  // A 408, 409, 425, timeout or 5xx may mean Linq already took the reply. An apology
  // or a drafts receipt would be a second text. The turn is claimed so the coach
  // does not run again.
  if (linqSendMayHaveLanded(err)) {
    return {
      outcome: 'agent_failed',
      reply: null,
      reason: 'send_unconfirmed',
      log: { send: 'unconfirmed' },
    };
  }

  // VIL-581 / VIL-936 · the claim reader failed AFTER the coach ran. Drafts the coach
  // already wrote must not be repeated, so a turn that drafted is claimed: the drafts
  // receipt, else nothing. A turn that drafted nothing is deferred instead of claimed
  // silent: claiming would leave the parent with no reply, and a re-drive can still
  // send the coach's own words. pg-boss bounds the retries (CHANNEL_MESSAGE_RECEIVED_RETRY);
  // a successful send claims the turn, so a later re-drive cannot double-send. No
  // apology and no fixed text. The smoke alarm is not consulted: it answers only a
  // coach that could not run, and this coach ran.
  if (err instanceof ClaimReadFailed) {
    const log = { claimRead: err.reason };
    if (drafted.length > 0) {
      const receipt = await writeConsentAsk(deps.consentAsk, {
        kind: 'partial_failure',
        draftCount: drafted.length,
      });
      return { outcome: 'agent_failed', reply: receipt, reason: 'drafts_receipt', log };
    }
    return {
      outcome: 'deferred',
      reason: 'claim_read_failed',
      log: { ...log, deferred: 'claim_read_failed', apology: 'not_sent' },
    };
  }

  if (classifyTurnFailure(err) === 'model_unreachable') {
    // THE SMOKE ALARM (smoke-alarm.ts), consulted first and only ever from here. During
    // a provider outage the off-domain screen fails open and no model can write a
    // crisis reply; since #868 there is no fixed one. The alarm never fires today (it
    // returns not_an_outage or unjudged), so it pages nobody.
    const smokeAlarm = await considerSmokeAlarm({
      claim: deps.smokeAlarm,
      err,
      body: args.turn.body,
      familyId: args.job.family_id,
      parentUserId: args.job.parent_user_id,
      channelMessageId: args.job.channel_message_id,
    });
    if (smokeAlarm === 'fired') {
      // No draft notice appended, deliberately. The alarm answers a parent who should be
      // dialling, and the drafts are still in the approvals queue for the next turn to
      // surface — a count of pending changes is not what that message is for.
      return {
        outcome: 'smoke_alarm_fired',
        reply: null,
        reason: 'smoke_alarm',
        log: { smokeAlarm },
      };
    }
    return {
      outcome: 'deferred',
      reason: 'model_unreachable',
      log: { smokeAlarm, deferred: 'model_unreachable' },
    };
  }

  if (drafted.length > 0) {
    const receipt = await writeConsentAsk(deps.consentAsk, {
      kind: 'partial_failure',
      draftCount: drafted.length,
    });
    return {
      outcome: 'agent_failed',
      reply: receipt,
      reason: 'drafts_receipt',
      log: { consentAsk: receipt ? 'written' : 'unwritten' },
    };
  }

  // Billing or auth is the account, not this turn's request. Nothing is texted.
  // The job goes back so the answer lands once the account can pay. A malformed
  // 400 is not this class.
  const providerFailure = classifyChainedProviderFailure(err);
  if (providerFailure) {
    return {
      outcome: 'deferred',
      reason: 'model_failed',
      providerFailure,
      log: { deferred: 'model_failed', providerFailure },
    };
  }

  // The coach already retried on its own lane and on the cheaper one. There is
  // no further model call here, and no fixed sentence: that would not be an
  // answer to what the parent asked. A turn that wrote nothing stays on the
  // queue, and #ops still hears it. A turn that wrote, or a send already handed
  // to Linq, is claimed: its key is this inbound's, so a re-drive would text
  // the parent again or repeat the write.
  if (err instanceof ChannelTurnFailed && err.untouched && drafted.length === 0) {
    return {
      outcome: 'deferred',
      reason: 'model_unanswered',
      page: true,
      log: { deferred: 'model_unanswered', apology: 'not_sent' },
    };
  }
  return {
    outcome: 'agent_failed',
    reply: null,
    reason: 'model_unanswered',
    log: { apology: 'not_sent' },
  };
}

/**
 * Send one reply and record it three ways: the transport, the delivery ledger, and the
 * thread.
 *
 * The ledger row carries NO body. The reply's text lives in `messages`, which is what
 * the app renders and what the next turn reads back; copying it into channel_messages
 * would put a second copy of household detail in a table that exists to track delivery
 * (the M6 / loop-ledger discipline, rule #1).
 *
 * `conversationId` is null for the one reply that belongs to no thread — the caregiver
 * line. It still gets its ledger and audit rows, because rule #6 is about the ACT of
 * texting someone, not about which thread it landed in; it simply gets no `messages`
 * row, which is what keeps it out of the parents' history.
 *
 * Ordering: send first, then record. A recorded message that never went out would make
 * the thread lie to the parent about what Hale said; a sent message whose ledger row
 * failed is visible as a provider row we can reconcile. The audit row (rule #6) is
 * written with the ledger row it describes.
 *
 * `claim` is the ANSWER claim (turn-ledger.ts) and runs FIRST of the four records, which
 * is the tightest the ordering rule allows. Send-then-claim, because a claim written
 * before the send would suppress a text the parent never got. The send key is this
 * inbound and this bubble, and it is also the ledger row's dedupe key, so a crash in
 * the window re-drives the same send: Linq drops it, and a row already accepted is not
 * sent again. The ack passes no claim at all, and passes its own key.
 * Returns the ledger row's id, because a promise is minted against the message that
 * CARRIED it (the MEM-10 send-time discipline) and this is the only place that knows
 * which row that was.
 */
type SendReplyArgs = {
  route: ReplyRoute;
  body: string;
  job: ChannelMessageReceivedJob;
  conversationId: string | null;
  claim?: () => Promise<void>;
  /** The medical lane's outcome (migration 0090), or null for every other reply. The
   * only thing this row carries about the CONTENT of what was said, and it is a
   * two-value enum: which of the lane's two answers went out, so the founder
   * scorecard's safety row can count the fixed-line fallbacks it could not see while
   * the outcome lived only in memory. `body` stays null as ever (rule #1). */
  medicalSource?: MedicalReplySource | null;
  /** Where a DEFLECTION reply's words came from (migration 0103) — composed, a fixed
   * door, or one of the four named reasons the composer could not run — and null on
   * every reply that is not the off-domain lane's. Persisting it is what lets the
   * papercut digest split real answers from ANSWER_UNAVAILABLE sends; it is a closed
   * vocabulary and never a word of what was said (rule #1). */
  replySource?: ReplySource | null;
  /** What the thread row this reply lands in is marked with (messages.source), or null.
   * VIL-616: `read_email` on a coach reply written after reading an email. */
  threadSource?: schema.MessageSource | null;
  /**
   * What this send does to the questions Hale has left open for this parent (migration
   * 0167). Every caller says, because it is a fact about WHICH send this is and not
   * about sending: only the turn's ANSWER settles them.
   *
   * `{ leaves }` is that answer. Every earlier question is closed, and the one this
   * reply left open itself, or null on every reply but a general answer's, is kept in a
   * table of its own beside this reply's row. De-identified by the lane before it gets
   * here: never the parent's words and never what Hale said, so `body` stays null as
   * ever (rule #1). The parent's next text is read beside it (off-domain/lane.ts
   * readPendingAsk).
   *
   * `'untouched'` is a side reply that left no question of its own (side-turn.ts). It
   * closes none.
   *
   * `{ keeps }` is an answer sent while another turn is still running (side-turn.ts):
   * the question it left open is kept beside its row, and it closes none.
   */
  openAsks: { leaves: PendingAsk | null } | { keeps: PendingAsk } | 'untouched';
  /** The lane's own name for this receipt, or null for a reply nothing reads back
   * (see {@link HandlerVerdict.templateKey}). */
  templateKey?: string | null;
  /** A 1:1 kid-logistics decision to mirror once into the claimed group. */
  groupSync?: GroupActivityDecision;
  /** Runs before the transport call. The iMessage think-section uses it to
   * stop the typing bubble before the reply goes out. */
  beforeSend?: () => Promise<void> | void;
  /** Runs once the transport accepted the text, before any receipt is written, so what
   * it records holds even when a receipt write then throws. */
  onSent?: () => Promise<unknown>;
  /** VIL-495 — the model chose to say this reply as a voice memo. Tried first on a
   * Linq 1:1 chat; every "no" sends the same body as the text below. */
  voiceMemo?: boolean;
  /** VIL-680 — the tapback the coach chose (reaction-plan.ts), on the coach's answer of a
   * turn lit for reactions. Absent on every other reply. */
  reaction?: ReactionPlan;
  /** The parent's words, when this reply is the turn's answer. A tapback or
   * a poll can stand in for the text. Absent on the caregiver line, which
   * keeps its sentence. */
  inboundBody?: string;
  /** What the VIL-472 sticker read sees beside the two bodies. Absent: no sticker. */
  stickerRead?: {
    audience: 'direct' | 'group';
    parentAttachments: readonly InboundMediaPart['kind'][];
  };
  /** What the VIL-473 effect read sees beside the two bodies. Absent: no effect. */
  effectRead?: { audience: 'direct' | 'group' };
  /** Why this reply goes as its own words, with no iMessage moment in their place or
   * beside them. Absent: it may have one. */
  withheld?: LinqMomentWithheld;
  /** The text is about sign-up asks ({@link HandlerVerdict.stamp}): it goes plain, and the
   * stamp brackets its transport call. */
  stamp?: SendStamp;
  /** Linq's idempotency key for this one send, when the caller owns its identity.
   * Absent: `turn-reply:<inbound id>:0`, the same key a re-run of this bubble uses. */
  sendKey?: string;
  /** A later bubble of the same answer. The parent's wait is the first bubble's. */
  laterBubble?: boolean;
  /** Called as the transport is invoked. A consent hold that never fetched gives it back. */
  onHandoff?: () => void;
  /** Undoes {@link onHandoff} when this call never left the process. */
  onAbandon?: () => void;
  /** See `sendLinqChatMessage`: an unclear answer to the threaded try is not resent plain. */
  plainResendOnlyIfRefused?: boolean;
};

/**
 * One answer's send: its ledger row, and what carried it. `words`: the reply's words went,
 * as text, a memo or an effect. `reaction`: the coach's tapback was the whole answer.
 * `moment`: another Linq moment stood in for the words (moments.ts). No words went on the
 * last two, so no writer after the send may read any.
 */
type SentAnswer = { channelMessageId: string; carried: 'words' | 'reaction' | 'moment' };

/** One bubble of this inbound's reply. Index 0 is the single text; a set uses 0..n-1. */
function turnReplySendKey(channelMessageId: string, index: number): string {
  return textDedupeKey(`turn-reply:${channelMessageId}`, index);
}

/**
 * Linq answered this HTTP status and did not take the text. Status 0 is a refusal
 * raised here (garbled, not configured) or a timeout, and is not this: a timeout may
 * have landed, and a local refusal is not worth a second parent-facing try.
 */
function linqHttpNeverAccepted(err: unknown): err is LinqSendError {
  return err instanceof LinqSendError && linqRefusedForCertain(err) && err.httpStatus !== 0;
}

/** The connect-link hold: the fetch never ran, so the same turn must be allowed to send later. */
function consentStillHeld(err: unknown): err is LinqSendError {
  return err instanceof LinqSendError && err.code === HELD_CONSENT_UNENDED;
}

/** A row that already records this bubble as accepted. A re-run must not send it again. */
async function acceptedTurnReply(
  deps: ChannelRouterDeps,
  sendKey: string,
  familyId: string,
): Promise<{ id: string; providerMessageId: string | null } | null> {
  // `:words` is the same bubble after Linq certainly refused its effect form.
  const keys = [sendKey, `${sendKey}:words`];
  const rows = await deps.database
    .select({
      id: schema.channelMessages.id,
      familyId: schema.channelMessages.familyId,
      dedupeKey: schema.channelMessages.dedupeKey,
      direction: schema.channelMessages.direction,
      status: schema.channelMessages.status,
      providerMessageId: schema.channelMessages.providerMessageId,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        inArray(schema.channelMessages.dedupeKey, keys),
      ),
    )
    .limit(4);
  const row = rows.find(
    (candidate) =>
      candidate.familyId === familyId &&
      (candidate.dedupeKey === sendKey || candidate.dedupeKey === `${sendKey}:words`) &&
      candidate.direction === 'out' &&
      (candidate.providerMessageId !== null ||
        candidate.status === 'queued' ||
        candidate.status === 'sent' ||
        candidate.status === 'delivered'),
  );
  return row ? { id: row.id, providerMessageId: row.providerMessageId } : null;
}

async function sendReply(deps: ChannelRouterDeps, args: SendReplyArgs): Promise<SentAnswer> {
  if (!currentParentTextTurn()) {
    return withFamilyParentTextTurn(deps.database, args.job.family_id, () => sendReply(deps, args));
  }
  assertTurnLive();
  const sendKey = args.sendKey ?? turnReplySendKey(args.job.channel_message_id, 0);
  // Every router reply, including a side turn, a flood line, and the last-resort
  // note. The first bubble keeps this send's key; a lifted URL uses that key plus `:url`.
  if (urlOwnBubbleEnabled()) {
    const pieces = urlOwnBubbles(args.body);
    if (pieces.length > 1) {
      let first: SentAnswer | null = null;
      for (const [index, piece] of pieces.entries()) {
        const sent = await sendReply(deps, {
          ...args,
          body: piece,
          sendKey: index === 0 ? sendKey : `${sendKey}:url${index === 1 ? '' : `:${index}`}`,
          claim: index === pieces.length - 1 ? args.claim : undefined,
          openAsks: index === 0 ? args.openAsks : 'untouched',
          stamp: index === 0 ? args.stamp : undefined,
          onSent: index === 0 ? args.onSent : undefined,
          voiceMemo: index === 0 ? args.voiceMemo : false,
          reaction: index === 0 ? args.reaction : undefined,
          templateKey: index === 0 ? args.templateKey : null,
          medicalSource: index === 0 ? args.medicalSource : null,
          replySource: index === 0 ? args.replySource : null,
          groupSync: index === 0 ? args.groupSync : undefined,
          beforeSend: index === 0 ? args.beforeSend : undefined,
          laterBubble: index === 0 ? args.laterBubble : true,
        });
        if (index === 0) first = sent;
      }
      if (!first) throw new Error('channel router: the reply had no bubble');
      return first;
    }
  }
  // A URL-only body can still lose leftover punctuation (`https://…` plus a period).
  // Keep `args` itself: the recipient-door check follows `args.route.to` to the send.
  let body = args.body;
  if (urlOwnBubbleEnabled()) {
    const only = urlOwnBubbles(args.body);
    if (only.length === 1) body = only[0] ?? args.body;
  }
  const prior = await acceptedTurnReply(deps, sendKey, args.job.family_id);
  if (prior) {
    await claimAnswerQuietly(deps, args);
    return { channelMessageId: prior.id, carried: 'words' };
  }
  const settleOpenAsks = (channelMessageId: string) =>
    settleAnswerAsks(deps, args, channelMessageId);
  if (args.beforeSend) await args.beforeSend();
  // VIL-477: never speak into a chat Hale already left. Checked at the last moment
  // before the transport, so an overlapping turn whose reply was composed before
  // another member's leave cannot land after chat_leave. Group (or unknown) chats only.
  // A failed read sends as before: it is a race guard beside the released claim, and a
  // DB hiccup must not silence every group reply.
  if (args.route.channel === 'imessage' && args.route.chatId && args.job.in_group !== false) {
    let left = false;
    try {
      left = await (deps.leftChatSince ?? leftChatSince)(deps.database, {
        chatId: args.route.chatId,
        since: new Date(args.job.received_at),
      });
    } catch (err) {
      deps.log.warn(
        { code: err instanceof Error ? err.name : 'unknown' },
        'channel router: left-chat gate read failed; sending',
      );
    }
    if (left) throw new ChatLeftError();
  }
  // A text about a sign-up ask goes as its own words, so its stamp brackets the one call.
  const plain = args.stamp !== undefined;
  const voiced = plain ? null : await voiceMemoFor(deps, { ...args, body });
  // VIL-473: the reply's own words, already sent with an iMessage effect. Like a voice
  // memo, it is this reply's send: the receipts below are written for it exactly as for
  // a text, and the text is never sent beside it.
  let effected: {
    providerMessageId: string | null;
    delivery: 'sent' | 'unknown';
    channel: 'imessage';
    chatId: string;
  } | null = null;
  let unclear: LinqUnclearEffect | undefined;
  let wordsOwnKey = false;
  if (!plain && !voiced && args.route.channel === 'imessage' && args.inboundBody !== undefined) {
    let edit:
      | {
          decider: ReturnType<typeof sharedLinqEditDecider>;
          candidates: Awaited<ReturnType<typeof listEditableLinqSends>>;
          audience: 'direct' | 'group';
          conversationId: string;
        }
      | undefined;
    if (linqMessageEditEnabled() && args.conversationId) {
      try {
        edit = {
          decider: sharedLinqEditDecider(),
          candidates: await listEditableLinqSends(deps.database, {
            familyId: args.job.family_id,
            conversationId: args.conversationId,
            chatId: args.route.chatId,
            now: deps.now(),
            inboundAt: new Date(args.job.received_at),
          }),
          audience: args.job.in_group === false ? 'direct' : 'group',
          conversationId: args.conversationId,
        };
      } catch (err) {
        deps.log.warn(
          { code: err instanceof Error ? err.name : 'unknown' },
          'linq edit: candidates unread; the follow-up still goes out',
        );
      }
    }
    let moment: LinqMoment = { handled: false };
    try {
      moment = await considerLinqReply(deps.database, {
        route: args.route,
        inboundBody: args.inboundBody,
        outboundBody: body,
        templateKey: args.templateKey ?? null,
        familyId: args.job.family_id,
        parentUserId: args.job.parent_user_id,
        now: deps.now(),
        ...(edit ? { edit } : {}),
        ...(args.reaction ? { reaction: args.reaction } : {}),
        ...(args.stickerRead
          ? { sticker: { decider: sharedLinqStickerDecider(), ...args.stickerRead } }
          : {}),
        ...(args.withheld ? { withheld: args.withheld } : {}),
        sendKey,
        ...(args.effectRead
          ? { effect: { decider: sharedLinqEffectDecider(), ...args.effectRead } }
          : {}),
      });
    } catch (err) {
      // VIL-479 (Devin BUG_0003): a turn that expired while the edit read ran is over.
      // It must not edit a bubble, and it must not send the follow-up either.
      // VIL-680: a tapback that was the whole answer sends no words, landed or not.
      if (
        isTurnTimeout(err) ||
        err instanceof ParentReactionUnsent ||
        err instanceof ParentReactionUnrecorded
      ) {
        throw err;
      }
      deps.log.warn(
        { code: err instanceof Error ? err.name : 'unknown' },
        'linq moment: fell through to the text',
      );
    }
    if (moment.handled === 'effect') {
      args.onHandoff?.();
      effected = {
        providerMessageId: moment.providerMessageId,
        delivery: moment.delivery,
        channel: 'imessage',
        chatId: args.route.chatId,
      };
    } else if (moment.handled) {
      // It landed in place of the words, so nothing from here falls through to them: a
      // write that fails now fails as one after a text does.
      args.onHandoff?.();
      await claimAnswerQuietly(deps, args);
      if (args.conversationId && moment.threadBody) {
        await appendMessage(args.conversationId, 'assistant', moment.threadBody, deps.database);
      }
      await mirrorActivityDecision(deps, args);
      // A tapback that stood in for the answer is the answer.
      await settleOpenAsks(moment.channelMessageId);
      return {
        channelMessageId: moment.channelMessageId,
        carried: moment.reactedAlone ? 'reaction' : 'moment',
      };
    }
    // An effect reply already went out: the deadline cannot unsend it, and it must not
    // throw away the claim either.
    if (!effected) assertTurnLive();
    if (moment.handled === false) {
      unclear = moment.unclear;
      wordsOwnKey = moment.ownKey === true;
    }
  }
  if (voiced) args.onHandoff?.();
  // A certain refusal of the effect is not this bubble. The words are the same reply
  // under a stable suffix, so a re-run is still one send and Linq does not repeat the refusal.
  const wordKey = wordsOwnKey ? `${sendKey}:words` : sendKey;
  const { sent, keep } = voiced
    ? { sent: voiced, keep: null }
    : effected
      ? { sent: effected, keep: null }
      : await sendStamped(deps, { ...args, body, sendKey: wordKey, unclear });
  await claimAnswerQuietly(deps, args);
  if (args.onSent) await args.onSent();
  await mirrorActivityDecision(deps, args);

  const channelMessageId = await writeReplyReceipts(deps, args, sent, {
    body,
    voiced: voiced !== null,
    effected,
    dedupeKey: wordKey,
    firstOfAnswer: args.laterBubble !== true,
  });
  if (keep) await keep(channelMessageId);

  await settleOpenAsks(channelMessageId);
  return { channelMessageId, carried: 'words' };
}

/** A plain send, and the keep its sign-up stamp owes once its ledger row is written. */
interface StampedSend {
  sent: ReplySent;
  keep: Awaited<ReturnType<SendStamp>> | null;
}

/**
 * The plain transport call, bracketed by the text's sign-up stamp when it has one: a stamp
 * that cannot mark the send throws before the call, so nothing goes. The caller runs `keep`
 * with the row that recorded the send, once it is written: that row's recorded send time is
 * the sign-up text's time on the one clock (VIL-302). Until then the mark holds every bare
 * answer, so a receipt write that fails leaves them held.
 */
async function sendStamped(
  deps: ChannelRouterDeps,
  args: {
    route: ReplyRoute;
    body: string;
    sendKey?: string;
    plainResendOnlyIfRefused?: boolean;
    stamp?: SendStamp;
    onHandoff?: () => void;
    onAbandon?: () => void;
    /** These words' effect form, which Linq may have. */
    unclear?: LinqUnclearEffect;
  },
): Promise<StampedSend> {
  const { unclear } = args;
  const sendKey = unclear?.sendKey ?? args.sendKey;
  const keep = args.stamp ? await args.stamp() : null;
  const body = dropUnresolvedLinkMarkers(args.body, 'coach');
  const once = () =>
    deps.transport.send({
      route: args.route,
      body,
      ...(sendKey ? { sendKey } : {}),
      ...(args.plainResendOnlyIfRefused ? { plainResendOnlyIfRefused: true } : {}),
      ...(unclear ? { keyMayBeTaken: true } : {}),
    });
  // The handoff is this call, not the reply having been chosen. A stamp that threw
  // above never reached Linq. A consent hold never fetched, so it is not a handoff.
  args.onHandoff?.();
  try {
    return { sent: await once(), keep };
  } catch (err) {
    if (isParentTextUnsent(err)) throw err;
    if (consentStillHeld(err)) {
      args.onAbandon?.();
      throw err;
    }
    if (isTurnTimeout(err)) throw err;
    // One more try, the same key, only when Linq's own answer says it did not take
    // the text. An effect that may already have landed is not asked again, and neither
    // is a timeout, a 5xx, or a 408/409/425.
    if (!unclear && linqHttpNeverAccepted(err)) {
      try {
        return { sent: await once(), keep };
      } catch (retryErr) {
        if (consentStillHeld(retryErr)) {
          args.onAbandon?.();
          throw retryErr;
        }
        if (isTurnTimeout(retryErr)) throw retryErr;
        throw retryErr;
      }
    }
    throw unclear ? unclear.error : err;
  }
}

/**
 * The receipts for one message that went: its `channel_messages` row (body null, rule #1),
 * its audit row (rule #6), the ops page for an effect nobody saw Linq take, the product
 * event, and its thread row. Returns the ledger row's id.
 */
async function writeReplyReceipts(
  deps: ChannelRouterDeps,
  args: SendReplyArgs,
  sent: { providerMessageId: string | null; channel: ReplySent['channel']; chatId?: string | null },
  how: {
    body: string;
    voiced: boolean;
    effected: { delivery: 'sent' | 'unknown' } | null;
    dedupeKey: string | null;
    firstOfAnswer: boolean;
  },
): Promise<string> {
  // A probe chat is not a Linq chat. The send above was answered locally, so the
  // composed words are recorded on the inbound for the next tick. A direction=out
  // row would say a parent was sent a message, and this probe has no parent.
  if (canaryProbeHoldsSend(args.route)) {
    const part = Number(how.dedupeKey?.match(/:(\d+)$/)?.[1]);
    await recordCanaryCoachReply(deps.database, {
      familyId: args.job.family_id,
      actor: args.job.parent_user_id,
      inboundChannelMessageId: args.job.channel_message_id,
      body: how.body,
      part: Number.isSafeInteger(part) ? part : 0,
      deploymentId: process.env.VERCEL_DEPLOYMENT_ID?.trim() || null,
    });
    if (args.conversationId) {
      await appendMessage(args.conversationId, 'assistant', how.body, deps.database, {
        childId: null,
        topic: null,
        source: args.threadSource ?? null,
      });
    }
    deps.log.info(
      { outcome: 'canary_probe_held' },
      'channel router: canary probe reply recorded without a Linq send',
    );
    return args.job.channel_message_id;
  }
  // The channel the send reported. The ledger records that door, which is what a
  // PIPEDA export renders.
  const carriedBy = sent.channel;
  const [row] = await deps.database
    .insert(schema.channelMessages)
    .values({
      familyId: args.job.family_id,
      parentUserId: args.job.parent_user_id,
      channel: carriedBy,
      direction: 'out',
      category: 'reply',
      // A reply with its own key is never sent with an effect (moments.ts).
      templateKey: how.effected ? LINQ_EFFECT_TEMPLATE_KEY : (args.templateKey ?? null),
      providerMessageId: sent.providerMessageId,
      // The chat the blue bubble landed in. Later async sends (a connect
      // receipt) read it back so they return to this thread rather than
      // opening a second one, or falling through to SMS.
      providerChatId: sent.chatId ?? (args.route.channel === 'imessage' ? args.route.chatId : null),
      // Accepted by the provider, not yet on a phone — the receipt advances it
      // (channel/ledger.ts acceptedStatus, delivery-status.ts). An effect POST nobody saw
      // Linq take is not "accepted": it stays queued and named, and ops is paged with it.
      ...(how.effected?.delivery === 'unknown'
        ? { status: 'queued' as const, errorCode: LINQ_EFFECT_DELIVERY_UNKNOWN }
        : { status: acceptedStatus(carriedBy) }),
      body: null,
      // One answer sent as several bubbles keys each bubble's row (sendReplySet).
      ...(how.dedupeKey ? { dedupeKey: how.dedupeKey } : {}),
      medicalReplySource: args.medicalSource ?? null,
      replySource: args.replySource ?? null,
      relatedConversationId: args.conversationId,
      sentAt: deps.now(),
    })
    .returning({ id: schema.channelMessages.id });
  const channelMessageId = row?.id;
  if (!channelMessageId) {
    throw new Error('channel router: channel_messages insert returned no row');
  }

  await deps.database.insert(schema.auditLog).values({
    familyId: args.job.family_id,
    actor: args.job.parent_user_id,
    actionTaken: REPLY_SENT_ACTION[carriedBy],
    targetTable: 'channel_messages',
    targetId: channelMessageId,
    // The form only, never the words (rule #1): this reply went as a voice memo, or
    // carried an iMessage effect.
    ...(how.voiced
      ? { after: { form: 'voice_memo' } }
      : how.effected
        ? {
            after:
              how.effected.delivery === 'unknown'
                ? { form: 'effect', delivery: 'unknown' }
                : { form: 'effect' },
          }
        : {}),
  });
  if (how.effected?.delivery === 'unknown') {
    // Nothing settles this row on its own: no receipt names a message id Hale never saw.
    const page = await pageOps(deps.database, {
      site: 'linq_effect_delivery_unknown',
      facts: {},
      ref: channelMessageId,
    });
    deps.log.warn({ page }, 'channel router: effect reply delivery unknown');
  }
  noteMessage({
    direction: 'out',
    familyId: args.job.family_id,
    channel: carriedBy,
    isGroup: args.job.in_group,
    chatId: sent.chatId ?? (args.route.channel === 'imessage' ? args.route.chatId : null),
    mediaKind: how.voiced ? 'audio' : 'none',
    // The parent's wait is the first bubble's, so later bubbles do not move the p95.
    ...(how.firstOfAnswer
      ? { latencyMs: Math.max(0, deps.now().getTime() - new Date(args.job.received_at).getTime()) }
      : {}),
    database: deps.database,
  });

  if (args.conversationId) {
    await appendMessage(args.conversationId, 'assistant', how.body, deps.database, {
      childId: null,
      topic: null,
      source: args.threadSource ?? null,
      ...(!how.voiced &&
      linqMessageEditEnabled() &&
      args.route.channel === 'imessage' &&
      sent.providerMessageId
        ? { providerMessageId: sent.providerMessageId }
        : {}),
    });
  }

  return channelMessageId;
}

/** Flag dark, it returns before any read or write. A failure here must not unsend the
 * reply the parent already has. */
async function settleAnswerAsks(
  deps: ChannelRouterDeps,
  args: Pick<SendReplyArgs, 'openAsks' | 'job'>,
  channelMessageId: string,
): Promise<void> {
  if (args.openAsks === 'untouched') return;
  try {
    if ('keeps' in args.openAsks) {
      await keepPendingAsk(deps.database, {
        familyId: args.job.family_id,
        channelMessageId,
        ask: args.openAsks.keeps,
      });
      return;
    }
    await settlePendingAsks(deps.database, {
      familyId: args.job.family_id,
      parentUserId: args.job.parent_user_id,
      channelMessageId,
      ask: args.openAsks.leaves,
    });
  } catch (err) {
    deps.log.warn(
      { code: err instanceof Error ? err.name : 'unknown' },
      'pending ask: the reply landed; the question it left open was not kept',
    );
  }
}

/**
 * The claim is a transaction (auditTurnLedger.recordAnswered). It can fail after the
 * carrier has already accepted the reply — UNSAFE_TRANSACTION did, on every turn, while
 * max_pipeline was 0. The outbound channel_messages row and the assistant thread row are
 * the receipt Hale reads back. They stay outside that transaction, so a ledger failure
 * leaves the reply on record and does not fail the turn.
 */
async function claimAnswerQuietly(
  deps: ChannelRouterDeps,
  args: Pick<SendReplyArgs, 'claim' | 'job'>,
): Promise<void> {
  if (!args.claim) return;
  try {
    await args.claim();
  } catch (err) {
    deps.log.warn(
      {
        channelMessageId: args.job.channel_message_id,
        familyId: args.job.family_id,
        err: err instanceof Error ? err.message : 'unknown',
      },
      'channel router: the reply landed; the answer ledger did not',
    );
  }
}

/**
 * Whether a route takes one answer as several bubbles: a 1:1 chat Linq said is iMessage.
 * A group keeps one text, because everyone in it reads every bubble. SMS keeps one text,
 * because a carrier can deliver separate texts out of order, and that includes the green-
 * bubble SMS and RCS chats Linq relays on the iMessage channel. A chat whose service Linq
 * did not name is not assumed to be iMessage.
 */
function takesBubbles(route: ReplyRoute, job: ChannelMessageReceivedJob): boolean {
  return route.channel === 'imessage' && route.service === 'iMessage' && job.in_group === false;
}

/**
 * An answer that stopped partway. The first `bubblesSent` of `bubbles` reached the parent
 * (sent this attempt or found on record from an earlier one). The rest is never re-sent: a
 * re-drive would re-run the coach and repeat its tool writes, and keeping the unsent words
 * would put a second copy of family text outside `messages` (rule #1). The cause is the
 * send that failed, or the receipt write or ledger read that did. The turn records it as
 * `reply_set_incomplete`.
 */
export class ReplySetIncomplete extends Error {
  constructor(
    readonly bubblesSent: number,
    readonly bubbles: number,
    /** The ledger row of the last bubble on record, which what the answer owes rides; null
     * when no bubble that went has a row (its receipt write is what failed). */
    readonly lastSentId: string | null,
    cause: unknown,
  ) {
    super(`channel router: the answer stopped after ${bubblesSent} of ${bubbles} bubbles`, {
      cause,
    });
    this.name = 'ReplySetIncomplete';
  }
}

/**
 * One answer as several bubbles, in order, on a 1:1 iMessage chat (coach/reply.ts
 * REPLY_BUBBLE_BREAK), over the shared send-set primitive (`sendTexts`).
 *
 * Once per ANSWER, as `sendReply` does for one text: the moment read, the claim, `onSent`,
 * the group mirror, and the open-ask settle (against the last bubble that went). Once per
 * BUBBLE, what a delivered message leaves behind: a ledger row keyed `<setKey>:<i>`, its
 * audit row and its thread row. The key is also Linq's idempotency key for that send, and
 * a bubble already on record under it is not sent again.
 *
 * The moment is read against the whole answer, and nothing stands in for a set: no
 * tapback, no edit, and a peeled sticker leaves the words to go plain. An effect rides the
 * FIRST bubble. It is decided before anything is sent, so it is the bubble that would have
 * gone first anyway, it lands on the bubble threaded under the parent's message, and a set
 * that stops partway never strands it.
 *
 * A voice memo the model chose says the whole answer once. Refused, the bubbles go as
 * texts.
 *
 * Each bubble after the first waits the bubble gap with typing up, out of what is left of
 * the turn (linq/bubble-gap.ts). Only a lit turn reaches here, so the gap is dark with it.
 *
 * A failure before any bubble was handed to the transport is rethrown and nothing is
 * claimed. Once a bubble has been handed off, the caller's handoff flag claims the turn
 * so the set is not composed again. A failure after one bubble is on record claims the
 * turn and throws {@link ReplySetIncomplete}. Returns the last bubble's ledger id, which
 * every post-send write rides.
 */
async function sendReplySet(
  deps: ChannelRouterDeps,
  args: Omit<SendReplyArgs, 'body' | 'stamp'> & {
    bodies: readonly string[];
    setKey: string;
    /** Each bubble's sign-up stamp, by index ({@link SendReplyArgs.stamp}). A set with any
     * goes as plain texts. */
    stamps?: readonly (SendStamp | undefined)[];
  },
): Promise<SentAnswer> {
  if (!currentParentTextTurn()) {
    return withFamilyParentTextTurn(deps.database, args.job.family_id, () =>
      sendReplySet(deps, args),
    );
  }
  assertTurnLive();
  // VIL-683 · every bubble is checked before any goes, a voice memo or an effect included,
  // so a garbled bubble refuses the whole answer as a failure before the first send.
  for (const body of args.bodies) refuseGarbledText(body);
  if (args.beforeSend) await args.beforeSend();
  const plain = args.stamps?.some((stamp) => stamp !== undefined) === true;
  const keys = args.bodies.map((_body, index) => textDedupeKey(args.setKey, index));
  const ids: Array<string | undefined> = keys.map(() => undefined);
  const onRecord = async (key: string): Promise<boolean> => {
    // Read back by key and checked in code as well, so a reader that ignores the
    // predicate cannot report a bubble that is not this one.
    const rows = await deps.database
      .select({ id: schema.channelMessages.id, dedupeKey: schema.channelMessages.dedupeKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.dedupeKey, key))
      .limit(1);
    const row = rows.find((candidate) => candidate.dedupeKey === key);
    if (row) ids[keys.indexOf(key)] = row.id;
    return row !== undefined;
  };

  const spoken = args.bodies.join(' ');
  const voiced = plain ? null : await voiceMemoFor(deps, { ...args, body: spoken });
  if (voiced) {
    args.onHandoff?.();
    await claimAnswerQuietly(deps, args);
    if (args.onSent) await args.onSent();
    await mirrorActivityDecision(deps, args);
    const id = await writeReplyReceipts(deps, { ...args, body: spoken }, voiced, {
      body: spoken,
      voiced: true,
      effected: null,
      dedupeKey: keys[0] as string,
      firstOfAnswer: true,
    });
    await settleAnswerAsks(deps, args, id);
    return { channelMessageId: id, carried: 'words' };
  }

  let effected: {
    providerMessageId: string | null;
    delivery: 'sent' | 'unknown';
    channel: 'imessage';
    chatId: string;
  } | null = null;
  let unclear: LinqUnclearEffect | undefined;
  const whole = args.bodies.join(REPLY_BUBBLE_BREAK);
  if (
    !plain &&
    args.route.channel === 'imessage' &&
    args.inboundBody !== undefined &&
    !(await onRecord(keys[0] as string))
  ) {
    try {
      const moment = await considerLinqReply(deps.database, {
        route: args.route,
        inboundBody: args.inboundBody,
        outboundBody: whole,
        // Under the first bubble's own key, so a plain resend of it is the same send.
        firstOfSeveral: { text: args.bodies[0] as string, sendKey: keys[0] as string },
        templateKey: args.templateKey ?? null,
        familyId: args.job.family_id,
        parentUserId: args.job.parent_user_id,
        now: deps.now(),
        ...(args.stickerRead
          ? { sticker: { decider: sharedLinqStickerDecider(), ...args.stickerRead } }
          : {}),
        ...(args.withheld ? { withheld: args.withheld } : {}),
        ...(args.effectRead
          ? { effect: { decider: sharedLinqEffectDecider(), ...args.effectRead } }
          : {}),
      });
      if (moment.handled === 'effect') {
        args.onHandoff?.();
        effected = {
          providerMessageId: moment.providerMessageId,
          delivery: moment.delivery,
          channel: 'imessage',
          chatId: args.route.chatId,
        };
      } else if (moment.handled === false) {
        unclear = moment.unclear;
      }
    } catch (err) {
      if (isTurnTimeout(err)) throw err;
      deps.log.warn(
        { code: err instanceof Error ? err.name : 'unknown' },
        'linq moment: fell through to the text',
      );
    }
  }
  // How many bubbles the parent has, in order: sent this attempt, or on record from an
  // earlier one. Whatever stops the set once this is past zero (a send, a receipt write,
  // a ledger read) stops it partway.
  let bubblesSent = 0;
  // An effect bubble already went out: the deadline cannot unsend it.
  if (effected) bubblesSent = 1;
  else assertTurnLive();

  const route = args.route;
  const gaps =
    route.channel === 'imessage'
      ? bubbleGaps({
          chatId: route.chatId,
          service: route.service,
          log: deps.log,
          gapMs: deps.bubbleGapMs,
        })
      : null;
  let claimed = false;
  const keeps: Array<StampedSend['keep']> = keys.map(() => null);
  const outcome = await sendTexts<{
    providerMessageId: string | null;
    channel: ReplySent['channel'];
    chatId?: string | null;
  }>({
    texts: args.bodies,
    setKey: args.setKey,
    ...(gaps ? { pace: (send) => gaps(send, sentUnlessThrown) } : {}),
    alreadySent: async (key) => {
      const found = await onRecord(key);
      if (found) bubblesSent = keys.indexOf(key) + 1;
      return found;
    },
    send: async (text, index) => {
      if (index === 0 && effected) return effected;
      // Only the first bubble quotes the parent's message; the rest follow it.
      const to: ReplyRoute =
        index === 0 || route.channel !== 'imessage' ? route : { ...route, replyToMessageId: null };
      const stamped = await sendStamped(deps, {
        route: to,
        body: text,
        sendKey: keys[index] as string,
        stamp: args.stamps?.[index],
        onHandoff: args.onHandoff,
        onAbandon: args.onAbandon,
        ...(index === 0 && unclear ? { unclear } : {}),
      });
      keeps[index] = stamped.keep;
      bubblesSent = index + 1;
      return stamped.sent;
    },
    record: async ({ index, key, text, result }) => {
      if (!claimed) {
        claimed = true;
        await claimAnswerQuietly(deps, args);
        if (args.onSent) await args.onSent();
        await mirrorActivityDecision(deps, args);
      }
      const id = await writeReplyReceipts(deps, { ...args, body: text }, result, {
        body: text,
        voiced: false,
        effected: index === 0 ? effected : null,
        dedupeKey: key,
        firstOfAnswer: index === 0,
      });
      ids[index] = id;
      const keep = keeps[index];
      if (keep) await keep(id);
    },
  }).catch((error: unknown) => ({ status: 'failed' as const, error }));

  const recorded = ids.filter((id): id is string => id !== undefined);
  if (outcome.status === 'failed') {
    if (bubblesSent === 0) throw outcome.error;
    // The parent has part of the answer, so the turn is answered whatever stopped it.
    if (!claimed) await claimAnswerQuietly(deps, args);
    deps.log.error(
      { outcome: 'reply_set_incomplete', bubblesSent, bubbles: keys.length },
      'channel router: the answer stopped partway - the rest is not sent again',
    );
    const lastSent = recorded.at(-1) ?? null;
    if (lastSent) await settleAnswerAsks(deps, args, lastSent);
    throw new ReplySetIncomplete(bubblesSent, keys.length, lastSent, outcome.error);
  }
  const last = recorded.at(-1);
  if (!last) throw new Error('channel router: the answer set left no ledger row');
  await settleAnswerAsks(deps, args, last);
  return { channelMessageId: last, carried: 'words' };
}

/**
 * VIL-495 · The model chose voice: try the SAME body as a native voice memo, on a Linq
 * chat the door marked 1:1. A memo that went out is this reply's send (its ledger,
 * audit and thread rows are written by sendReply exactly as for a text, and the thread
 * keeps the words). Every "no" is null and logged with its reason code; the text send
 * then runs, so the parent always gets the reply and never both.
 */
async function voiceMemoFor(
  deps: ChannelRouterDeps,
  args: {
    route: ReplyRoute;
    body: string;
    job: ChannelMessageReceivedJob;
    voiceMemo?: boolean;
    templateKey?: string | null;
  },
): Promise<ReplySent | null> {
  if (!args.voiceMemo) return null;
  const route = args.route;
  const input = {
    text: args.body,
    modelChoseVoice: true,
    isGroup: args.job.in_group !== false,
    textOnly: voiceMemoTextOnly({ templateKey: args.templateKey }),
    chatId: route.channel === 'imessage' ? route.chatId : null,
    address: route.to,
  };
  let outcome: VoiceReplyOutcome;
  try {
    outcome = await (
      deps.sendVoiceReply ??
      ((i, familyId) => sendReplyAsVoiceMemo(i, productionVoiceReplyDeps(deps.database, familyId)))
    )(input, args.job.family_id);
  } catch (err) {
    outcome = {
      sent: 'text',
      why: 'voice_failed',
      code: err instanceof Error ? err.name : 'unknown',
    };
  }
  if (outcome.sent === 'text') {
    deps.log.info(
      { voice: 'text', why: outcome.why, ...(outcome.code ? { code: outcome.code } : {}) },
      'channel router: voice memo not sent - the reply goes as text',
    );
    return null;
  }
  deps.log.info({ voice: 'voice_memo' }, 'channel router: reply sent as a voice memo');
  return {
    providerMessageId: outcome.providerMessageId ?? '',
    channel: 'imessage',
    ...(input.chatId ? { chatId: input.chatId } : {}),
  };
}

/**
 * Mirror a 1:1 kid-logistics decision into the claimed group. An explicit
 * `groupSync` wins. Otherwise the parent's own words are read, and only a
 * complete pick or pass whose kid is on this family is queued. A tapback
 * or a poll that already replaced the text still reaches this, so the
 * decision is not dropped with the sentence. Failure is a log line: the
 * 1:1 reply has already landed.
 */
async function mirrorActivityDecision(
  deps: ChannelRouterDeps,
  args: {
    route: ReplyRoute;
    job: ChannelMessageReceivedJob;
    groupSync?: GroupActivityDecision;
    inboundBody?: string;
  },
): Promise<void> {
  const originChatId = args.route.channel === 'imessage' ? args.route.chatId : null;
  try {
    if (args.groupSync) {
      await queueGroupActivityDecision(deps.database, {
        familyId: args.job.family_id,
        parentUserId: args.job.parent_user_id,
        originChatId,
        decision: args.groupSync,
        now: deps.now(),
      });
      return;
    }
    if (args.inboundBody === undefined || args.route.channel !== 'imessage') return;
    await captureLogisticsText(deps.database, {
      familyId: args.job.family_id,
      parentUserId: args.job.parent_user_id,
      body: args.inboundBody,
      now: deps.now(),
    });
    await queueActivityDecisionFromReply(deps.database, {
      familyId: args.job.family_id,
      parentUserId: args.job.parent_user_id,
      originChatId,
      body: args.inboundBody,
      now: deps.now(),
    });
    if (coparentDutyMemoryEnabled()) {
      const [family] = await deps.database
        .select({ linqGroupChatId: schema.families.linqGroupChatId })
        .from(schema.families)
        .where(eq(schema.families.id, args.job.family_id))
        .limit(1);
      if (!(family?.linqGroupChatId && family.linqGroupChatId === originChatId)) {
        await settleDutyMemory(deps.database, {
          familyId: args.job.family_id,
          actorUserId: args.job.parent_user_id,
          text: args.inboundBody,
          now: deps.now(),
          inboundChatId: originChatId,
          inboundMessageId: null,
          surface: 'reply',
        });
      }
    }
  } catch (err) {
    deps.log.warn(
      { code: err instanceof Error ? err.name : 'unknown' },
      'group sync: the 1:1 reply landed; the group bubble did not',
    );
  }
}

/** One structured line per routed message: ids and outcome enums, never a body. The
 * lane rides along because a deflection is the one outcome where Hale said no, and how
 * often it does that is the number X1 reports weekly. */
async function noteUnanswered(
  deps: ChannelRouterDeps,
  job: ChannelMessageReceivedJob,
  reason: string,
): Promise<void> {
  deps.log.warn(
    {
      channelMessageId: job.channel_message_id,
      familyId: job.family_id,
      outcome: reason,
    },
    'channel router: no reply for this step',
  );
  try {
    await deps.turns.recordUnanswered({
      familyId: job.family_id,
      parentUserId: job.parent_user_id,
      channelMessageId: job.channel_message_id,
      reason,
    });
  } catch (err) {
    deps.log.error(
      { code: err instanceof Error ? err.name : 'unknown', outcome: reason },
      'channel router: could not record the unanswered step',
    );
  }
}

/**
 * After the last retry still timed out, ask the model once more and send that
 * reply. Returns null when this path cannot answer, and the caller then
 * dead-letters as before. Never a canned line.
 */
async function answerLastResort(
  deps: ChannelRouterDeps,
  job: ChannelMessageReceivedJob,
): Promise<RouterResult | null> {
  const write = deps.coach.lastResortReply;
  if (!write) {
    deps.log.error(
      { reason: 'not_configured', channelMessageId: job.channel_message_id },
      'channel router: last-resort reply is not configured',
    );
    return null;
  }
  const stage = await deps.turns.stageOf({
    familyId: job.family_id,
    channelMessageId: job.channel_message_id,
  });
  if (stage === 'answered') {
    return done(deps, job, {
      status: 'already_answered',
      handler: null,
      conversationId: null,
      lane: null,
    });
  }
  const loaded = await deps.loadContext(deps.database, job);
  if (!loaded?.reply) return null;
  if (loaded.role === null || !PARENT_ROLES.has(loaded.role)) return null;
  const inGroup = loaded.inGroup || job.in_group === true;
  if (
    !inGroup &&
    job.in_group === undefined &&
    loaded.reply.channel === 'imessage' &&
    loaded.reply.chatId
  ) {
    return null;
  }
  const noteKey = channelThreadNoteKey({
    inGroup,
    channel: loaded.reply.channel,
    chatId: loaded.reply.channel === 'imessage' ? loaded.reply.chatId : null,
    parentUserId: job.parent_user_id,
  });
  if (noteKey === null) return null;
  const conversationId = await resolveOrCreateNoteConversation(
    job.family_id,
    noteKey,
    deps.database,
  );
  const result = await write({
    familyId: job.family_id,
    parentUserId: job.parent_user_id,
    conversationId,
    body: loaded.body,
    now: deps.now(),
    standingQuestions: [],
    audience: inGroup ? 'group' : 'direct',
    inboundChannelMessageId: job.channel_message_id,
  });
  if (result.reply.trim() === '') return null;
  await sendReply(deps, {
    route: loaded.reply,
    body: result.reply,
    sendKey: turnReplySendKey(job.channel_message_id, 0),
    job,
    conversationId,
    claim: async () => {
      await deps.turns.recordAnswered({
        familyId: job.family_id,
        parentUserId: job.parent_user_id,
        channelMessageId: job.channel_message_id,
        folded: [],
      });
    },
    inboundBody: loaded.body,
    openAsks: { leaves: null },
  });
  deps.log.info(
    { channelMessageId: job.channel_message_id, familyId: job.family_id },
    'channel router: last-resort model reply sent',
  );
  return done(deps, job, {
    status: 'agent_replied',
    handler: null,
    conversationId,
    lane: null,
  });
}

async function done(
  deps: ChannelRouterDeps,
  job: ChannelMessageReceivedJob,
  result: RouterResult,
): Promise<RouterResult> {
  // Never thrown: the turn has already done what it did, and a failed job would do it again.
  try {
    await deps.turns.recordRouted({ channelMessageId: job.channel_message_id });
  } catch (err) {
    deps.log.error(
      { code: err instanceof Error ? err.name : 'unknown', status: result.status },
      'channel router: could not claim the routed text, so a later burst may read it again',
    );
  }
  const stages = routeStageMs.get(job.channel_message_id);
  routeStageMs.delete(job.channel_message_id);
  deps.log.info(
    {
      ...(stages ? stageFields(deps, job, stages) : { channelMessageId: job.channel_message_id }),
      status: result.status,
      handler: result.handler,
      lane: result.lane,
    },
    'channel router: routed',
  );
  return result;
}

/**
 * VIL-497 — whether this reply's card goes out, and the text that goes with it.
 *
 * Only on an iMessage 1:1 route (a card has one recipient; SMS has no cards). The card
 * carries the page, so its URL is taken out of the text — the card replaces the link
 * preview, never doubles it. A reply that would be empty without the URL keeps it and
 * sends no card: the text is the answer and must not vanish. Pure.
 */
export function experienceCardDelivery(
  reply: string,
  card: { url: string; title: string } | null,
  route: ReplyRoute | null,
): { text: string; url: string; title: string; chatId: string; to: string } | null {
  if (!card || !route || route.channel !== 'imessage' || !route.chatId) return null;
  const text = reply
    .split(card.url)
    .join(' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .trim();
  if (text === '') return null;
  return { text, url: card.url, title: card.title, chatId: route.chatId, to: route.to };
}
