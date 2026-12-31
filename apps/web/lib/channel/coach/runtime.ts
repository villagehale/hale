import Anthropic from '@anthropic-ai/sdk';
import {
  type AgentClient,
  type GuardDeps,
  type RegisteredTool,
  type RunAgentArgs,
  type RunAgentResult,
  type Skill,
  pickLane,
  runAgent,
  withoutMark,
} from '@hale/agent';
import type { Database } from '@hale/db';
import { ConnectionAcquireTimeoutError, QueryTimeoutError, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { type FamilyCountry, type PlanTier, familyCountryOf } from '@hale/types';
import { type FactReader, factsForContext } from '@hale/worker/memory-context';
import { familyHasAutonomyGrant, revokeAutonomyForKind } from '@hale/worker/memory-writer';
import { eq } from 'drizzle-orm';
import { recordAgentRun } from '~/lib/agent-run';
import { llmFamilyContext, servedCallsThisTurn, withLlmContext } from '~/lib/analytics/llm-trace';
import type { ActivityPromise } from '~/lib/channel/activity/commitment';
import { createActivityFinder } from '~/lib/channel/activity/lane';
import { bindActivityReader, productionActivityFamilyReader } from '~/lib/channel/activity/reader';
import {
  type CapabilityNotes,
  type OwedCorrection,
  loadOwedCorrections,
} from '~/lib/channel/capabilities/ledger';
import { type DeferredCapability, darkCapabilities } from '~/lib/channel/capabilities/registry';
import {
  augmentCoachSkillForCapabilities,
  noteCapabilityCorrectionTool,
  noteCapabilityDeclinedTool,
} from '~/lib/channel/capabilities/tools';
import {
  coachReplyRouteEnv,
  coachRunCostUsd,
  servedParentReplyModel,
} from '~/lib/channel/coach/coach-reply-route';
import { TURN_LAST_RESORT_BUDGET_MS, TURN_TIMEOUT } from '~/lib/channel/config';
import {
  groupPlanDraftPort,
  productionRecordGroupPlanOrigin,
} from '~/lib/channel/group-plan/stamp';
import { type HealthPlace, healthLineFacts } from '~/lib/channel/health-line';
import {
  type InboundMediaPart,
  type ReadInboundMedia,
  readInboundMedia,
} from '~/lib/channel/inbound-media';
import {
  type PhotoDateOffer,
  inboundPhotoDatesEnabled,
  photoKeepFor,
  photoKeepForModel,
} from '~/lib/channel/inbound-photo-dates';
import {
  type PhotoFacts,
  type ReadPhotoFactsInput,
  type TurnPhotoFacts,
  augmentCoachSkillForPhotoFacts,
  extractInboundPhotoFacts,
  inboundPhotoFactsEnabled,
  photoFactSignupLinks,
  photoFactWatchLinks,
} from '~/lib/channel/inbound-photo-facts';
import {
  ageFitCorrectionEnabled,
  appendAgeFitCorrectionSkill,
} from '~/lib/channel/intake/age-fit-correction';
import { loadHouseholdGroupFact } from '~/lib/channel/intake/household-group';
import {
  linqExperiencesEnabled,
  linqGroupLeaveEnabled,
  linqVoiceMemosEnabled,
} from '~/lib/channel/linq/config';
import { coparentJoinForCoach } from '~/lib/channel/linq/coparent-invite';
import { type GroupLeaveEligibility, groupLeaveEligibility } from '~/lib/channel/linq/group-leave';
import { hearVoiceMemo } from '~/lib/channel/linq/voice-speech';
import { groupSharedListsEnabled } from '~/lib/channel/lists/flag';
import {
  appendGroupListsReply,
  augmentCoachSkillForGroupLists,
  createGroupListJournal,
  undoGroupListWrites,
} from '~/lib/channel/lists/tools';
import { midActivitySignupToolEnabled } from '~/lib/channel/mid-activity/said-tool';
import { noStopKeywordCopyEnabled } from '~/lib/channel/no-stop-keyword';
import { readHealthPlace } from '~/lib/channel/off-domain/place';
import { buildOutboundGatePorts } from '~/lib/channel/outbound-gate';
import type { PlanOffer } from '~/lib/channel/plan/offer';
import { resolveRecMorningWhere } from '~/lib/channel/rec-morning/match';
import { type ReferralShare, referralBlock } from '~/lib/channel/referral/share';
import {
  type ChannelCoachRuntime,
  type ChannelTurn,
  ChannelTurnFailed,
  type ChannelTurnResult,
  CutoverUnanswered,
} from '~/lib/channel/router/coach-runtime';
import {
  DeadlineError,
  currentCutover,
  currentTurnSignal,
  holdTurnForTail,
  turnQuerySignal,
  turnSignalAborted,
  whenAborted,
} from '~/lib/channel/router/deadline';
import { augmentCoachSkillForStopWatching } from '~/lib/channel/spots/stop-tool';
import {
  type SpotWatchIntent,
  loadParentLiveWatches,
  releaseWatchByParent,
} from '~/lib/channel/spots/store';
import { MINT_FETCH_TIMEOUT_MS } from '~/lib/channel/spots/tool';
import {
  foundFromCheckpoints,
  openTurnResume,
  postgresTurnCheckpoints,
  resumeThrough,
  wrapToolsForResume,
} from '~/lib/channel/turn-resume';
import { countFamilyLiveWatches, familyHasLiveSpotWatch } from '~/lib/channel/watches/live-count';
import {
  type AgentContext,
  type LoadAgentContextInput,
  agentContextUnread,
  loadAgentContext,
} from '~/lib/coach/context';
import { type TranscriptMessage, loadTranscript } from '~/lib/coach/conversation';
import { buildGuardDeps } from '~/lib/coach/guards';
import { type OfferedCandidate, searchVillageTool } from '~/lib/coach/tools';
import { POLICY_VERSION } from '~/lib/consent';
import { appBaseUrl } from '~/lib/cron/email-compliance';
import { loadCronSkill } from '~/lib/cron/skill';
import { DEFAULT_TIMEZONE } from '~/lib/format/datetime';
import { occasionAlreadyHeld } from '~/lib/integrations/email-alert-offer';
import { renderedFactIdsOf } from '~/lib/memory/brief';
import { unavailableMemoryBrief } from '~/lib/memory/brief';
import { recordCoachMemoryBriefLoad } from '~/lib/memory/brief-load-audit';
import { pageOps } from '~/lib/monitoring/failure-page';
import { HOT_SMS_CLIENT_OPTIONS, activityClient, budgetedAnthropic } from '~/lib/pipeline/client';
import { createLiveClassAvailabilityReader } from '~/lib/registration/class-availability';
import { createFetchBody } from '~/lib/registration/verify-sweep';
import {
  activityReviewsSurfaceEnabled,
  familyAreaKey,
  nearbyClauseTarget,
  offeredSubject,
  readSubjectVerdicts,
} from '~/lib/reviews/aggregate';
import { loadLiveAsks } from '~/lib/signup/asks';
import {
  type ProviderWatchContext,
  loadProviderWatchContext,
} from '~/lib/signup/browser-use/watch/context';
import { browserUseWatchEnabled } from '~/lib/signup/browser-use/watch/flag';
import { augmentCoachSkillForProviderWatch } from '~/lib/signup/browser-use/watch/tools';
import {
  type RecordedSignupOffer,
  augmentCoachSkillForSignupOffer,
  signupAtOpenEnabled,
  signupOfferToolEnabled,
} from '~/lib/signup/offer-tool';
import { registrationPreflightEnabled } from '~/lib/signup/terms/flag';
import { traceAgentRun } from '~/lib/telemetry/langfuse';
import { attachLinks, linkRef } from './activity-links';
import { augmentCoachSkillForAutonomySwitchOff } from './autonomy-switch-off-tool';
import { augmentCoachSkillForBubbles, katReplyEnabled } from './bubbles';
import {
  type CalendarYesFact,
  type CalendarYesRead,
  augmentCoachSkillForCalendarYes,
  loadCalendarYesGrounding,
} from './calendar-yes-grounding';
import { draftOriginForTurn, productionChannelDraftPort } from './draft';
import { dropEmailOnlyTokens } from './email-only-tokens';
import {
  type ExperienceCardIntent,
  augmentCoachSkillForExperienceCards,
  shareExperienceCardTool,
} from './experience-card-tool';
import { createFastReplyClient, foundThisTurn } from './fast-reply';
import {
  type FindTurnReading,
  augmentCoachSkillForFindPrivate,
  createFindTurnReader,
} from './find-private';
import { type FindReplyGate, judgeWholeFindReply } from './find-reasoning-judge';
import { FIND_REASONING_REJECTION, citeNamedFinds, draftNamesHandedFind } from './find-reply';
import {
  emptyFindHandoff,
  findActivitiesReturnedAgeFit,
  householdRadarChildren,
  wrapFindHandoffTools,
} from './finds-in-hand';
import { coachFindsInHandEnabled } from './finds-in-hand-flag';
import { GmailDraftNoticeUnsent } from './gmail-draft-notice';
import {
  type GmailDraftNoticeBox,
  augmentCoachSkillForGoogleDrafts,
  productionGmailDraftPorts,
} from './gmail-draft-tool';
import {
  type GroupLeaveIntent,
  augmentCoachSkillForGroupLeave,
  leaveGroupChatTool,
} from './group-leave-tool';
import { groupScopedContext, groupScopedTools } from './group-privacy-scope';
import { coachKnownFindSignupEnabled } from './known-find-signup-flag';
import {
  type KnownFind,
  knownFindLinks,
  knownFindsForModel,
  loadKnownFinds,
  rememberKnownFindPages,
} from './known-finds';
import {
  type ForecastDay,
  augmentCoachSkillForLocalDay,
  loadCoachForecast,
  loadCoachTimeZone,
  localDayContext,
} from './local-day';
import { familyLocalNow } from './local-now';
import { augmentCoachSkillForMemorySearch, coachMemorySearchEnabled } from './memory-search-tool';
import { appendNoGroupRelaySkill, group1to1NoGroupRelayEnabled } from './no-group-relay';
import { withinBudget } from './optional-read';
import {
  type PromiseOnlyGate,
  judgePromiseOnlyDraft,
  promiseOnlyNotJudged,
} from './promise-only-judge';
import {
  type ReactionChoice,
  augmentCoachSkillForReactions,
  isOtherToolCall,
  reactToParentMessageTool,
} from './reaction-tool';
import {
  type CoachEmailReader,
  READ_EMAIL_SKILL,
  augmentCoachSkillForReadEmail,
  productionCoachEmailReader,
  readEmailTool,
  taintTurnOnEmailRead,
} from './read-email-tool';
import {
  type RegistrationWindowContext,
  loadRegistrationWindows,
  productionRegistrationContextPorts,
} from './registration-context';
import { registrationDateHandedToTurn } from './registration-date-handed';
import {
  type ReplyChild,
  joinReplyBubbles,
  katReplyBreaks,
  redactTeenNames,
  settleKatReplyBubbles,
  toSmsBubbles,
  toSmsReply,
} from './reply';
import {
  type TurnOfferLedger,
  buildChannelCoachTools,
  channelScheduleReader,
  createTurnOfferLedger,
} from './tools';
import { type CoachRegistrationDistrict, loadCoachRegistrationDistrict } from './toronto-district';
import { augmentCoachSkillForVoiceMemos, replyAsVoiceMemoTool } from './voice-memo-tool';

/**
 * VIL-221 · C2 — the coach, over SMS.
 *
 * The harness, the guarded invoker, the family context assembly, and teen redaction
 * at the source. What a text can afford is the difference, and each one below is a
 * consequence of the surface:
 *
 *   NO STREAMING. A carrier takes one body, once. So the loop is `runAgent`, not
 *   `runAgentStreaming`, and the answer is assembled before anything is sent — which
 *   is also why the post-processor can hold a segment budget at all.
 *
 *   A TERSER VOICE. The `coach-channel-sms` skill. Same instructions about honesty
 *   and scope, a shorter answer shape, because markdown and a four-paragraph answer
 *   are a worse artifact on a phone than a short one.
 *
 *   SCHEDULE VERBS. The three propose_* tools plus lookup_week. Every one drafts
 *   (rule #4).
 *
 * WHAT THIS DOES NOT DO, deliberately: it never touches `messages`. C1 appends the
 * parent's turn before calling in, and appends the reply after the transport accepts
 * it, so the thread reflects what was actually SENT. A write here would put Hale's
 * answer in the parent's history before it existed. Nothing in {@link ChannelCoachPorts}
 * can write to that table, which is the structural half of the promise.
 *
 * A failed turn THROWS. The router owns what a parent hears next (route.ts
 * disposeOfFailedTurn): a model writes it from facts, or nothing is sent. That
 * path only runs when a failure looks like one.
 */

/** The whole turn's model budget. Six steps is enough for lookup_week → resolve → two
 * drafts → answer, and a hard stop short of a loop that would outrun the ack. */
const MAX_STEPS = 6;

/** A last answer on the cheap lane, after the coach lane has already failed twice.
 * Short on purpose: the parent is waiting, and a later redelivery still answers
 * if this call does not. */
const CHEAP_ANSWER_TIMEOUT_MS = 12_000;
/**
 * The whole COMPLETION budget for one step — thinking, tool calls, and text share it.
 *
 * 400 was a reply ceiling when this lane emitted text and nothing else. Then `converse`
 * became `{ thinking: 'adaptive', effort: 'high' }` and the 400 was spent thinking:
 * prod's failed `coach-channel-sms` run on 2026-08-22 returned 399 thinking tokens and
 * no text. The thinking-off re-ask at that same 400 still offered tools, so a broad
 * follow-up could spend the recovery on another call and never speak — VIL-536, Preview
 * 2026-11-01: "show me everything you found, grouped", `truncated before speaking
 * (1 re-ask)`, `draftedThisTurn` 0, parent got the failed-turn apology.
 *
 * 2000 is the ceiling thinking, tools, and a grouped reply can share on the first
 * attempt (PR #998). `runAgent` still re-asks a step that hits it before saying
 * anything, once, with thinking off and with tools dropped, so the leftover cannot be
 * spent on another call (`isTruncatedBeforeSpeaking`, `withoutThinking`). Changing this
 * number moves the coach prompt-cache keys.
 */
export const CHANNEL_COACH_MAX_TOKENS = 2000;
const MAX_TOKENS = CHANNEL_COACH_MAX_TOKENS;

/** The agent_runs name for a texted turn (migration 0075). The texted coach is the
 * live surface, with its own latency and cost shape. */
export const CHANNEL_AGENT_NAME = 'coach-channel-sms';

export interface ChannelRunRecord {
  familyId: string;
  agentName: typeof CHANNEL_AGENT_NAME;
  status: 'completed' | 'failed';
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  /** Any turn of the loop read from the prompt cache (MEM-9 telemetry). */
  promptCacheHit: boolean;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  langfuseTraceId: string | null;
  /** The model the route served. The converse lane id is not that model. */
  modelUsed: string;
}

/**
 * Everything the runtime needs from the outside world. All of it is injected so the
 * plumbing is testable without a database, a network, or a model — and, just as
 * importantly, so the set is READABLE as the complete list of what a texted turn can
 * touch. There is no write port here, and that is the point.
 */
export interface ChannelCoachPorts {
  loadSkill(parentUserId: string, familyId: string): Promise<Skill>;
  loadTranscript(conversationId: string): Promise<TranscriptMessage[]>;
  loadContext(input: LoadAgentContextInput): Promise<AgentContext>;
  /** Every child of the family, un-redacted — the redactor needs the real names to
   * find them in the answer, and it is the only consumer. */
  loadChildren(familyId: string): Promise<ReplyChild[]>;
  /** The municipal registration windows this family can still act on, and whether the
   * ladder is armed for them — Hale's flagship job, made visible to a turn that is
   * being asked about it (see registration-context.ts). */
  loadRegistrationWindows(
    familyId: string,
    parentUserId: string,
    now: Date,
  ): Promise<RegistrationWindowContext[]>;
  /**
   * The Toronto district the family's postal area names. Optional, and absent
   * from the prompt when the area is not a Toronto FSA, so other turns keep
   * their prompt bytes. A group turn never receives it.
   */
  loadRegistrationDistrict?(familyId: string): Promise<CoachRegistrationDistrict | null>;
  /** Where the family is for the health line (VIL-589): a 1:1 turn's `helpLines` are
   * `healthLineFacts` of it, so 811 reaches only a family placed where 811 is a health
   * line. Required: a coach that cannot place a family must say so with null. */
  loadHealthPlace(familyId: string): Promise<HealthPlace | null>;
  /**
   * VIL-715 — this group turn's sender has a registration ask waiting in their own thread.
   * Absent or false: the group prompt keeps the bytes it had.
   */
  privateSignupAskWaiting?(turn: ChannelTurn): Promise<boolean>;
  /** What Hale's Browser Use watch last read on this family's providers (schedules,
   * openings, waitlists), as data. Optional: absent or empty leaves the context key out,
   * so an ordinary turn's prompt bytes are unchanged (signup/browser-use/watch/context.ts). */
  loadProviderWatch?(familyId: string, now: Date): Promise<ProviderWatchContext[]>;
  /** VIL-628 · the values of the facts this parent told Hale (`memory_source =
   * parent_message`), read only on a turn that read an email: what its reply may repeat.
   * Optional: absent, the reply may repeat only the parent's words in this thread.
   * Goes through `factsForContext` so another adult's 1:1 never trusts a token (VIL-599). */
  loadParentStatedFacts?(familyId: string, parentUserId: string, now: Date): Promise<string[]>;
  /**
   * Classes Hale already found or offered for this family. Optional: absent, the
   * coach turn keeps today's empty known-find ledger.
   */
  loadKnownFinds?(familyId: string): Promise<readonly KnownFind[]>;
  /** The family's own IANA time zone, or null when Hale does not know it (VIL-435).
   * Optional: absent or null, the turn carries only the UTC instant, as before. */
  loadTimeZone?(familyId: string): Promise<string | null>;
  /** Their coarse area's outlook, today onward (VIL-435). Optional: absent or empty
   * leaves the key out. */
  loadForecast?(familyId: string): Promise<ForecastDay[]>;
  /** VIL-303 · this parent's earlier noes that are true now. Optional: absent or empty
   * leaves the key, the addendum and the correction verb out. */
  loadOwedCorrections?(familyId: string, parentUserId: string): Promise<OwedCorrection[]>;
  /** `onDraft` is called with every actionId the turn mints, so a failure can say what
   * it already committed rather than claiming nothing happened (VIL-260); `onOffer`
   * with the full plan the turn offered, which the router writes down after the send;
   * `onShare` with the referral line and link, which never leaves this runtime — it is
   * appended to the reply, and a link a parent forwards is not a thing to persist. */
  buildTools(
    turn: ChannelTurn,
    onDraft: (actionId: string) => void,
    onOffer: (offer: PlanOffer) => void,
    onShare: (share: ReferralShare) => void,
    onPromise: (promise: ActivityPromise) => void,
    onWatch: (watch: SpotWatchIntent) => void,
    /** The turn's offer ledger, owned by the runtime so the provenance match and the
     * nearby count read the same list. */
    offered: TurnOfferLedger,
    onGmailNotice: ((notice: GmailDraftNoticeBox) => void) | undefined,
    /** VIL-447: a tool registers how to undo a write it made; a failed turn runs them. */
    onUndo: ((undo: () => Promise<void>) => void) | undefined,
    /** The family row's country, read off the turn's own context (familyCountryOf). */
    familyCountry: FamilyCountry | null,
    /** Every sign-up offer the turn recorded, which the router stamps after the send. */
    onSignupOffer: (offer: RecordedSignupOffer) => void,
    /** The family row's plan. Absent treats the household as Plus (today's budgets). */
    planTier?: PlanTier,
    /** VIL-792: the page's own occasion the turn asked about; the router records it. */
    onPhotoDate?: (offer: PhotoDateOffer) => void,
  ): RegisteredTool[];
  /**
   * WHAT OTHER FAMILIES NEARBY SAID about one of the activities this turn offered, or
   * null — which is the answer for every turn until three REAL households have answered
   * about one subject, and while `ACTIVITY_REVIEWS_SURFACE` is off.
   *
   * A PORT rather than a read inside the loop: the decision is one indexed scan and a
   * pure gate, and putting it behind the same seam as everything else here keeps the
   * runtime testable without a database.
   */
  nearbySaid(
    familyId: string,
    offers: readonly OfferedCandidate[],
  ): Promise<{ clause: string; title: string; otherTitles: string[] } | null>;
  guardDeps: GuardDeps;
  /**
   * VIL-497 — whether Linq experience cards are lit (`LINQ_EXPERIENCES_ENABLED`). Absent
   * or false: the card verb is not registered and the skill is untouched, so a dark turn's
   * prompt bytes and cache prefix are exactly main's. Never offered on a group turn.
   */
  experienceCardsEnabled?(): boolean;
  /**
   * VIL-495 — whether Linq voice memos are lit (`LINQ_VOICE_MEMOS_ENABLED`). Absent or
   * false: the voice verb is not registered and the skill is untouched, so a dark turn's
   * prompt bytes and cache prefix are exactly main's. Never offered on a group turn.
   */
  voiceMemosEnabled?(): boolean;
  /**
   * VIL-477 — whether Hale may leave a group on a member's explicit ask
   * (`LINQ_GROUP_LEAVE_ENABLED`). Absent or false: the verb is not registered and the
   * skill is untouched. Only ever offered on a group turn.
   */
  groupLeaveEnabled?(): boolean;
  /** VIL-477 — the leave guard, run before the reply so a decline is told to the model. */
  groupLeaveCheck?(chatId: string): Promise<GroupLeaveEligibility>;
  /**
   * VIL-433 — the parent's own Gmail, read only for an email an alert in this thread named.
   * Offered on a 1:1 turn whose parent has it connected; never on a group turn. Absent, or
   * not connected: no verb and the skill is untouched.
   */
  emailReader?: CoachEmailReader;
  /**
   * The Anthropic client the loop drives, resolved LAZILY — a function, not a value.
   *
   * The router builds its deps for EVERY inbound text, including the ones a
   * deterministic handler answers without a model ("YES 2", "done", a waitlist report).
   * Constructing the client at wiring time would make a missing ANTHROPIC_API_KEY throw
   * before those handlers ever ran, turning a config gap into "Hale stopped accepting
   * approvals". Deferring it means the key is only required by the turn that needs one.
   */
  client(): AgentClient;
  /**
   * VIL-524 / VIL-567. Whether this inbound is a nearby-find, in any language.
   * Required: it decides both the find addenda and whether the find-reply judge
   * gates the send, so a coach built without it must say what it reads. Production
   * wires the model read, which answers not a find on a missing client or a failed
   * read (logged), so a calendar edit is never treated as a search.
   */
  readFindTurn(input: {
    text: string;
    transcript: readonly { role: string; content: string }[];
    /** The turn deadline, so the read aborts with the turn. */
    signal?: AbortSignal;
  }): Promise<FindTurnReading>;
  /**
   * VIL-524. On a nearby-find turn, after the model writes, this decides whether
   * the whole reply is internal reasoning. Required: production wires the model
   * judge, and a scripted coach passes `findReplyNotJudged`, which sends the draft
   * and logs `not_configured` (rule #11). A judge that withholds gets one
   * rewrite; a second withhold, or a judge that failed, sends nothing. The
   * judge itself does not rewrite parent text.
   */
  judgeFindReply(draft: string): Promise<FindReplyGate>;
  /**
   * Lit COACH_FINDS_IN_HAND_ENABLED: after the model writes, this decides whether
   * the draft only promises to keep looking and names no class. Absent, a lit
   * turn logs `not_configured` and sends the draft (rule #11). Production wires
   * the model judge. The judge does not rewrite parent text.
   */
  judgePromiseOnly?(draft: string): Promise<PromiseOnlyGate>;
  /**
   * Fetch this turn's images into content blocks, and a `.vcf` into contact fields.
   * Absent is a named gap: the parts are still told to the model as unwatched, and
   * nothing is fetched.
   */
  readInboundMedia?(
    parts: readonly InboundMediaPart[],
    audience: ChannelTurn['audience'],
  ): Promise<ReadInboundMedia>;
  /**
   * VIL-413 — whether a 1:1 turn may extract facts from an inbound photo or PDF
   * (`INBOUND_PHOTO_FACTS_ENABLED`). Absent or false: no extract call, no
   * photoFacts key, no addendum, and PDFs stay unwatched files. Dark turns keep
   * today's prompt bytes.
   */
  photoFactsEnabled?(): boolean;
  /**
   * VIL-413 — read this turn's image/PDF blocks into facts. Absent while the
   * flag is lit is a named gap: the image still reaches the coach, and no
   * canned line is sent.
   */
  readPhotoFacts?(input: ReadPhotoFactsInput): Promise<PhotoFacts | null>;
  /**
   * VIL-792 — whether a date read off that photo or PDF may be offered for the week
   * (`INBOUND_PHOTO_DATES_ENABLED`, inert without inbound photo facts). Absent or false:
   * no `photoFacts.keep`, no addendum, and propose_calendar_add is the one it was.
   */
  photoDatesEnabled?(): boolean;
  /**
   * VIL-889 · a calendar add that is still only drafted, and whether a Google
   * Calendar is connected. Read only on a 1:1 turn while inbound photo dates are
   * lit. Absent, or `{ status: 'none' }`, leaves the key and the addendum out.
   * `{ status: 'unavailable' }` is a failed read, named by fault class — not
   * "no draft is waiting".
   */
  loadCalendarYesGrounding?(familyId: string): Promise<CalendarYesRead>;
  runAgent(args: RunAgentArgs): Promise<RunAgentResult>;
  /**
   * The fast reply's client: Gemini Flash, failing over to Bedrock Sonnet 4.6. Absent uses
   * {@link createFastReplyClient}. A test injects one so the cutover never builds a
   * client that needs a key.
   */
  fastClient?: () => AgentClient;
  /**
   * Finished tool and context results for one inbound, so a timed-out retry
   * can reuse them. Absent: resume stays off even when the flag is lit, and
   * that absence is logged (rule #11).
   */
  checkpoints?: import('~/lib/channel/turn-resume').TurnCheckpointStore;
  /**
   * Page #ops the moment the slow path is stopped. Production wires {@link pageOps}.
   * Absent is logged by name and the fast reply still goes (rule #11): a missing page
   * is not a reason to leave the parent waiting in silence.
   */
  onCutover?(input: { familyId: string; channelMessageId: string }): Promise<void>;
  /**
   * Records which memory-fact rows the brief rendered for this turn. Best-effort:
   * a failure is logged and never changes the reply. Absent is logged by name
   * (rule #11).
   */
  recordMemoryBriefLoad?(input: {
    familyId: string;
    turnId: string;
    parentUserId: string;
    inGroup: boolean;
    now: Date;
    factIds?: readonly string[];
  }): Promise<void>;
  recordRun(run: ChannelRunRecord): Promise<void>;
  now(): Date;
}

async function auditCoachMemoryBriefLoad(
  ports: ChannelCoachPorts,
  turn: ChannelTurn,
  familyContext: AgentContext,
  now: Date,
): Promise<void> {
  // A routed turn always carries the inbound id. The runtime called on its own
  // does not, and that call is not a coach turn to audit.
  const turnId = turn.inboundChannelMessageId;
  if (!turnId) return;
  const write = ports.recordMemoryBriefLoad;
  if (!write) {
    console.error(
      { familyId: turn.familyId, turnId, reason: 'not_configured' },
      'coach: memory brief load not audited',
    );
    return;
  }
  const brief = familyContext.memoryBrief;
  const factIds = !brief || brief.status === 'unavailable' ? [] : renderedFactIdsOf(brief);
  try {
    await write({
      familyId: turn.familyId,
      turnId,
      parentUserId: turn.parentUserId,
      inGroup: turn.audience === 'group',
      now,
      ...(factIds ? { factIds } : {}),
    });
  } catch (err) {
    console.error(
      {
        familyId: turn.familyId,
        turnId,
        fault: err instanceof Error ? err.name : typeof err,
      },
      'coach: memory brief load audit failed',
    );
  }
}

/** A model that returned no spoken text did not answer, even when the string is empty. */
function unspokenAnswer(answer: string | null): boolean {
  return answer === null || answer.trim() === '';
}

/**
 * The drafted-add fact for this turn, or null when the turn should not carry one.
 *
 * Dark, a group, and a family with no private draft all return null without a
 * log: that is the ordinary turn. A reader that is not wired, or a read that
 * fails, is logged by name and is not folded into "no draft" (rule #11). The
 * claim gate still refuses a sentence about a row that was not written.
 */
async function calendarYesFactForTurn(
  ports: ChannelCoachPorts,
  turn: ChannelTurn,
): Promise<CalendarYesFact | null> {
  if (turn.audience !== 'direct' || !(ports.photoDatesEnabled?.() ?? false)) return null;
  const load = ports.loadCalendarYesGrounding;
  if (!load) {
    console.info({ reason: 'not_configured' }, 'coach: calendar yes state unread');
    return null;
  }
  let read: CalendarYesRead;
  try {
    read = await load(turn.familyId);
  } catch (err) {
    console.error(
      { fault: err instanceof Error ? err.name : typeof err, reason: 'unavailable' },
      'coach: calendar yes state unread',
    );
    return null;
  }
  if (read.status === 'unavailable') {
    console.error({ fault: read.fault, reason: 'unavailable' }, 'coach: calendar yes state unread');
    return null;
  }
  return read.status === 'grounded' ? read.fact : null;
}

function contextReadAborted(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'DeadlineError');
}

function contextFault(err: unknown): Record<string, unknown> {
  if (err instanceof QueryTimeoutError || err instanceof ConnectionAcquireTimeoutError) {
    return {
      fault: err.name,
      phase: err.phase,
      poolMax: err.poolMax,
      waiting: err.waiting,
      running: err.running,
      elapsedMs: err.elapsedMs,
    };
  }
  return { fault: err instanceof Error ? err.name : typeof err };
}

/** Forecast, the memory brief, and nothing else. Addenda are dropped at the call. */
function dropOptionalCoachContext<T extends object>(context: T): T {
  const { forecast: _dropped, ...rest } = context as T & { forecast?: unknown };
  return { ...rest, memoryBrief: unavailableMemoryBrief() } as T;
}

function coachRetryRecoverable(): boolean {
  return !turnSignalAborted();
}

export function channelCoachRuntime(ports: ChannelCoachPorts): ChannelCoachRuntime {
  return {
    async respond(
      turn: ChannelTurn,
      rejectedLastAttempt: readonly string[],
    ): Promise<ChannelTurnResult> {
      // This turn's own ledger of committed drafts. Every exit that is not an answer
      // carries it out (see `failed` below) — a draft is a row the parent can approve,
      // so a failure that hid it would leave them holding an action they never heard of.
      const draftedActionIds: string[] = [];
      // The plan this turn offered, if it offered one. LAST CALL WINS rather than a
      // list: the skill allows exactly one question per message, so a second offer in
      // one turn is a model that changed its mind mid-compose, and the offer the parent
      // can actually see is the one in the sentence it ended up writing.
      let planOffer: PlanOffer | null = null;
      // The referral link this turn handed over, if it did. Local to the runtime: unlike
      // an offer, nothing later resolves against it — there is no YES to match and no
      // ledger row to mint, because the parent forwarding a message is not a promise
      // Hale owes them.
      let referral: ReferralShare | null = null;
      // The "I'll come back to you" this turn said, if it said one. LAST CALL WINS, for
      // the reason the offer's does: the ledger permits one open activity promise per
      // family, so a turn that registered two changed its mind mid-compose and the one
      // the parent can read is the one in the sentence it ended up writing.
      let activityPromise: ActivityPromise | null = null;
      // What `search_village` put in front of the parent this turn — the rows, not the
      // sentences. It feeds two things that must never disagree: the `sourceRef` a
      // texted add records, and the nearby count appended below.
      const offeredThisTurn = createTurnOfferLedger();
      // The course page this turn started watching, if it started one. LAST CALL WINS
      // like the two above: one arming sentence can be written per message, so a second
      // call is a model that changed its mind mid-compose, and the page the parent can
      // read about is the one in the sentence it ended up writing.
      let spotWatch: SpotWatchIntent | null = null;
      let gmailNotice: GmailDraftNoticeBox | null = null;
      // VIL-497: the one find this turn chose to send as a card. LAST CALL WINS.
      let experienceCard: ExperienceCardIntent | null = null;
      // VIL-477: a member asked Hale to leave this group. LAST CALL WINS.
      let groupLeave: GroupLeaveIntent | null = null;
      // Every sign-up offer this turn recorded: several sites can be offered in one reply.
      const signupOffers: RecordedSignupOffer[] = [];
      // VIL-495: the model chose to say this reply as a voice memo.
      let voiceChosen = false;
      // VIL-792: the occasion on the page this turn asked to keep. One per message.
      let photoDateOffer: PhotoDateOffer | null = null;
      // VIL-680: the tapback the model chose for the parent's message. LAST CALL WINS.
      let reactionChoice: ReactionChoice | null = null;
      // VIL-447: writes a failed turn must take back (shared-list adds and check-offs), so
      // the router's "nothing was changed" is true. Run newest first; an undo that fails
      // is logged by fault class and never masks the turn's own failure.
      const undos: Array<() => Promise<void>> = [];
      const undoAll = async () => {
        for (const undo of undos.splice(0).reverse()) {
          await undo().catch((err: unknown) =>
            console.error(
              { fault: err instanceof Error ? err.name : typeof err },
              'coach: turn write undo failed',
            ),
          );
        }
      };
      const failed = (message: string, cause?: unknown, untouched = false): ChannelTurnFailed =>
        new ChannelTurnFailed(message, { cause, draftedActionIds, untouched });

      const now = ports.now();
      const resume = openTurnResume({
        familyId: turn.familyId,
        channelMessageId: turn.inboundChannelMessageId,
        store: ports.checkpoints,
      });
      const unread: string[] = [];
      const readOr = async <T>(loader: string, read: () => Promise<T>, fallback: T): Promise<T> => {
        try {
          return await read();
        } catch (err) {
          if (contextReadAborted(err)) throw err;
          unread.push(loader);
          console.error({ loader, ...contextFault(err) }, 'coach: context read failed');
          return fallback;
        }
      };
      // E7: optional reads that need nothing from the transcript or the find read
      // start now, beside the loaders below, and each has a short budget. A slow
      // one is left out of this turn rather than holding the first bubble.
      const loadOwedCorrections = ports.loadOwedCorrections;
      const privateSignupAskWaiting = ports.privateSignupAskWaiting;
      const owedCorrectionsRead = withinBudget(
        'owed_corrections',
        turn.audience === 'group' || !loadOwedCorrections
          ? []
          : readOr(
              'loadOwedCorrections',
              () =>
                resumeThrough(resume, 'loadOwedCorrections', () =>
                  loadOwedCorrections(turn.familyId, turn.parentUserId),
                ),
              [],
            ),
        [] as OwedCorrection[],
      );
      const signupWaitingRead = withinBudget(
        'signup_waiting',
        turn.audience === 'group' && privateSignupAskWaiting
          ? readOr('privateSignupAskWaiting', () => privateSignupAskWaiting(turn), false)
          : false,
        false,
      );
      const calendarYesRead = withinBudget(
        'calendar_yes',
        calendarYesFactForTurn(ports, turn),
        null as CalendarYesFact | null,
      );
      const loadTimeZone = ports.loadTimeZone;
      const loadForecast = ports.loadForecast;
      const loadRegistrationDistrict = ports.loadRegistrationDistrict;
      const loadProviderWatch = ports.loadProviderWatch;
      // VIL-524 / VIL-567. Only a nearby-find turn gets the find addenda. A model reads
      // the parent's words in any language; there is no word list, and a failed read is
      // not a find. The read needs the transcript and nothing else here, so it starts
      // as soon as that transcript is in, beside the skill and the other reads. The
      // router may already have started it beside the screen; that promise is the one
      // this turn awaits.
      const transcriptRead = readOr(
        'loadTranscript',
        () =>
          resumeThrough(resume, 'loadTranscript', () => ports.loadTranscript(turn.conversationId)),
        [],
      );
      const skillRead = (async () => {
        try {
          return await ports.loadSkill(turn.parentUserId, turn.familyId);
        } catch (err) {
          if (contextReadAborted(err)) throw err;
          unread.push('loadSkill');
          console.error(
            { loader: 'loadSkill', ...contextFault(err) },
            'coach: context read failed',
          );
          return loadCronSkill('coach-channel-sms');
        }
      })();
      const findTurnRead =
        turn.findTurnReading ??
        transcriptRead.then((transcript) =>
          resumeThrough(resume, 'readFindTurn', () =>
            ports.readFindTurn({
              text: turn.body,
              transcript,
              signal: currentTurnSignal(),
            }),
          ),
        );
      const familyContextRead = transcriptRead.then((transcript) =>
        readOr(
          'loadContext',
          () =>
            resumeThrough(resume, 'loadContext', () =>
              ports.loadContext({
                familyId: turn.familyId,
                question: turn.body,
                intent: null,
                // A text has no per-child chip to focus, so the turn is whole-family and the
                // model resolves who is meant from the words and the schedule.
                focusedChildId: null,
                transcript,
                sourceNote: null,
                readerUserId: turn.parentUserId,
                inGroup: turn.audience === 'group',
              }),
            ),
          agentContextUnread(
            {
              question: turn.body,
              intent: null,
              transcript,
              sourceNote: null,
            },
            ['family'],
          ),
        ),
      );
      const emailReader = turn.audience !== 'group' ? ports.emailReader : undefined;
      const providerWatchRead = withinBudget(
        'provider_watch',
        loadProviderWatch
          ? readOr(
              'loadProviderWatch',
              () =>
                resumeThrough(resume, 'loadProviderWatch', () =>
                  loadProviderWatch(turn.familyId, now),
                ),
              [],
            )
          : [],
        [] as ProviderWatchContext[],
      );
      const emailLitRead = withinBudget(
        'email_connected',
        emailReader
          ? readOr(
              'emailReader.connected',
              () => emailReader.connected(turn.familyId, turn.parentUserId),
              false,
            )
          : false,
        false,
      );
      const mediaRead = mediaForTurn(turn, ports);
      const timeZoneRead = loadTimeZone
        ? readOr(
            'loadTimeZone',
            () => resumeThrough(resume, 'loadTimeZone', () => loadTimeZone(turn.familyId)),
            null,
          )
        : Promise.resolve(null);
      const photoFactsRead = Promise.all([mediaRead, timeZoneRead]).then(([media, tz]) =>
        withLlmContext({ stage: 'coach', ...llmFamilyContext(turn.familyId) }, () =>
          photoFactsForTurn(turn, ports, media.blocks, now, tz),
        ),
      );
      const [
        loadedSkill,
        transcript,
        children,
        registrationWindows,
        timeZone,
        forecast,
        healthPlace,
        registrationDistrict,
      ] = await Promise.all([
        skillRead,
        transcriptRead,
        readOr(
          'loadChildren',
          () => resumeThrough(resume, 'loadChildren', () => ports.loadChildren(turn.familyId)),
          [],
        ),
        readOr(
          'loadRegistrationWindows',
          () =>
            resumeThrough(resume, 'loadRegistrationWindows', () =>
              ports.loadRegistrationWindows(turn.familyId, turn.parentUserId, now),
            ),
          [],
        ),
        timeZoneRead,
        withinBudget(
          'forecast',
          loadForecast
            ? readOr(
                'loadForecast',
                () => resumeThrough(resume, 'loadForecast', () => loadForecast(turn.familyId)),
                [],
              )
            : [],
          [] as ForecastDay[],
        ),
        // A group reply goes to everyone in it, so the province a health line names is not
        // said there: a group turn is told the lines for a family Hale cannot place.
        turn.audience === 'group'
          ? null
          : readOr(
              'loadHealthPlace',
              () =>
                resumeThrough(resume, 'loadHealthPlace', () =>
                  ports.loadHealthPlace(turn.familyId),
                ),
              null,
            ),
        turn.audience === 'group' || !loadRegistrationDistrict
          ? null
          : readOr(
              'loadRegistrationDistrict',
              () =>
                resumeThrough(resume, 'loadRegistrationDistrict', () =>
                  loadRegistrationDistrict(turn.familyId),
                ),
              null,
            ),
      ]);
      const localDay = localDayContext(timeZone ? familyLocalNow(now, timeZone) : null, forecast);
      const [providerWatch, emailLit, findReading, familyContext] = await Promise.all([
        providerWatchRead,
        emailLitRead,
        findTurnRead,
        familyContextRead,
      ]);
      const { findTurn } = findReading;
      await auditCoachMemoryBriefLoad(ports, turn, familyContext, now);
      const knownFindSignup =
        turn.audience !== 'group' && coachKnownFindSignupEnabled(turn.familyId);
      const knownFinds =
        knownFindSignup && ports.loadKnownFinds
          ? await readOr(
              'loadKnownFinds',
              () => ports.loadKnownFinds?.(turn.familyId) ?? Promise.resolve([]),
              [] as KnownFind[],
            )
          : [];
      // The 1:1 skill stays byte-identical. The group section is a second file,
      // loaded only when this turn is the family group.
      const cardsLit = turn.audience !== 'group' && (ports.experienceCardsEnabled?.() ?? false);
      const leaveLit = turn.audience === 'group' && (ports.groupLeaveEnabled?.() ?? false);
      const voiceLit = turn.audience !== 'group' && (ports.voiceMemosEnabled?.() ?? false);
      const groupedSkill =
        turn.audience === 'group'
          ? // VIL-447: the shared-list verbs exist only in a group, and only with the flag on.
            augmentCoachSkillForGroupLists(
              await appendGroupCoachSkill(loadedSkill),
              groupSharedListsEnabled(),
            )
          : loadedSkill;
      // VIL-510: nearby-find voice + link rules ride as an addendum so the disk
      // coach-channel-sms bytes (and every eval recording keyed on them) stay put.
      // Home place and live conditions are already in groupedSkill. These addenda
      // stay extras. Load them together: they are independent disk reads on the
      // first-bubble path (E7).
      // VIL-913: the one-find addendum is a 1:1 whose family the flag covers. It
      // rides last on every lit 1:1, SMS and RCS included, so it wins over
      // nearby-find, the find addenda, and a later note. A dark family loads
      // nothing, and the bytes below stay the ones the recordings use.
      const directBubbles = turn.replyBubbles === true && turn.audience === 'direct';
      const katReplyLit = turn.audience === 'direct' && katReplyEnabled(turn.familyId);
      const [
        nearbyFind,
        katReply,
        noStopSkill,
        findPrivate,
        findDay,
        contactCard,
        experienceCardSkill,
        voiceMemoSkill,
        emailSkill,
        localDaySkill,
        ageFitSkill,
        noRelaySkill,
        owedCorrections,
        signupWaiting,
        calendarYes,
      ] = await Promise.all([
        loadCronSkill('coach-nearby-find'),
        katReplyLit ? loadCronSkill('coach-kat-reply') : null,
        noStopKeywordCopyEnabled() ? loadCronSkill('coach-no-stop-keyword') : null,
        findTurn ? loadCronSkill('coach-find-private') : null,
        findTurn ? loadCronSkill('coach-find-day') : null,
        turn.inboundMedia?.some((part) => part.kind === 'contact')
          ? loadCronSkill('contact-card-read')
          : null,
        cardsLit ? loadCronSkill('experience-card-coach') : null,
        voiceLit ? loadCronSkill('coach-voice-memo') : null,
        emailLit ? loadCronSkill(READ_EMAIL_SKILL) : null,
        Object.keys(localDay).length > 0 ? loadCronSkill('coach-local-day') : null,
        turn.audience !== 'group' && ageFitCorrectionEnabled()
          ? loadCronSkill('age-fit-correction')
          : null,
        turn.audience !== 'group' && group1to1NoGroupRelayEnabled()
          ? loadCronSkill('coach-no-group-relay')
          : null,
        owedCorrectionsRead,
        signupWaitingRead,
        calendarYesRead,
      ]);
      const correctionSkill =
        owedCorrections.length > 0 ? await loadCronSkill('coach-capability-correction') : null;
      const askInPrivate =
        signupWaiting === true ? await loadCronSkill('coach-signup-group') : null;
      // Do not append coach-home-place again. Append order below is unchanged
      // so system bytes, and the recordings keyed on them, stay put. The one-find
      // addendum is appended last, after every other note, so nearby-find stays
      // the string a dark turn already recorded.
      const nearbyText = nearbyFind.instructions;
      const baseSkill = appendNoStopKeywordSkill(
        {
          ...groupedSkill,
          instructions: `${groupedSkill.instructions}\n\n${nearbyText}`,
        },
        noStopSkill,
      );
      const composedSkill = augmentCoachSkillForContactCard(
        augmentCoachSkillForReadEmail(
          augmentCoachSkillForFindPrivate(
            augmentCoachSkillForFindPrivate(
              augmentCoachSkillForGroupLeave(
                augmentCoachSkillForVoiceMemos(
                  augmentCoachSkillForExperienceCards(baseSkill, experienceCardSkill),
                  voiceMemoSkill,
                ),
                leaveLit,
              ),
              findPrivate,
            ),
            findDay,
          ),
          emailSkill,
        ),
        contactCard,
      );
      // The ref→page table for this turn: pages a tool handed over now, plus a class
      // Hale already found when the known-find flag loaded it. The reply's [link-…]
      // markers resolve against this list, so a card and a cited link can never point
      // at different pages. knownFinds is empty while the flag is dark.
      const turnLinks = () =>
        [
          ...knownFinds.flatMap((find) => (find.url ? [find.url] : [])),
          ...offeredThisTurn.read().flatMap((item) => (item.url ? [item.url] : [])),
          ...offeredThisTurn.links().map((link) => link.url),
          ...offeredThisTurn.finds().flatMap((find) => (find.url ? [find.url] : [])),
        ].map((url) => ({ ref: linkRef(url), url }));

      // VIL-566: the household-group addendum rides only when the fact does, so every
      // other turn keeps its system bytes. VIL-429's fact-source addendum is the same:
      // only a 1:1 turn holding a fact Hale read in email or the calendar carries it.
      const householdSkill = familyContext.householdGroup
        ? await appendHouseholdGroupSkill(composedSkill)
        : composedSkill;
      const coparentSkill =
        familyContext.coparentJoin === undefined
          ? householdSkill
          : await appendCoparentWaysSkill(householdSkill);
      const sourcedSkill =
        turn.audience !== 'group' && familyContext.memoryFacts.some((fact) => fact.seenIn)
          ? await appendFactSourceSkill(coparentSkill)
          : coparentSkill;
      const dayedSkill = augmentCoachSkillForLocalDay(sourcedSkill, localDaySkill);
      const darkNow = turn.audience === 'group' ? [] : darkCapabilities(turn.familyId);
      const skill = augmentCoachSkillForCapabilities(dayedSkill, {
        declined: darkNow.length > 0,
        correction: correctionSkill,
      });
      const declined: DeferredCapability[] = [];
      const corrected: DeferredCapability[] = [];
      const withAgeFit = appendAgeFitCorrectionSkill(skill, ageFitSkill);
      const withNoRelay = appendNoGroupRelaySkill(withAgeFit, noRelaySkill);
      const withGroupLists =
        turn.audience === 'group' && groupSharedListsEnabled()
          ? await appendGroupListsReply(withNoRelay)
          : withNoRelay;
      const coachSkill = askInPrivate
        ? {
            ...withGroupLists,
            instructions: `${withGroupLists.instructions}\n\n${askInPrivate.instructions}`,
          }
        : withGroupLists;

      // NO app link anywhere on this path, deliberately. The thread does the work and
      // the app is the receipts room a parent never needs, so a reply that sends them
      // there hands the job back to the person who texted to be rid of it — which is
      // what happened on launch day ("You can also add anything manually in the app:
      // https://…"). The skill says not to; a skill is a request. Holding no URL at all
      // is the guarantee: the model composes no link because it was handed none, and
      // the post-processor cannot append one to an over-budget reply because it no
      // longer takes one either (skill audit P0 #4).
      //
      // THE REFERRAL LINK DID NOT BREAK THAT, which is the whole reason it is shaped the
      // way it is. `share_referral_link` returns `{ shared: true }` and nothing else —
      // the URL is assembled down in this function, after the fit, from the family id.
      // So the invariant still reads exactly as it did: a URL in a model's answer is a
      // URL it invented. The one link Hale now sends is the one it was never in a
      // position to get wrong, and it points at /text (a stranger's front door) rather
      // than at the app.
      const context = {
        ...familyContext,
        channel: 'sms' as const,
        nowIso: now.toISOString(),
        // TODAY WHERE THE FAMILY LIVES, AND ITS WEATHER (VIL-435). Facts for the model to
        // reason over (a holiday there? a day for indoors?), never a filter and never
        // copy. Each key is absent when unknown.
        ...localDay,
        // What Hale is holding an answer for, in Hale's own words (see ChannelTurn). A
        // FACT about state, handed to the model the same way the family's schedule is —
        // so a turn that is plainly an answer to one of them can be treated as one, and a
        // turn that is not can stop claiming nothing is pending when something is.
        standingQuestions: turn.standingQuestions,
        // VIL-889. Absent unless a drafted add is waiting on a lit 1:1 turn, so
        // the ordinary turn's prompt bytes and cache prefix are untouched.
        ...(calendarYes ? { calendarYes } : {}),
        // Absent unless a sign-up ask stopped without moving, so the ordinary
        // turn's prompt bytes and cache prefix are untouched.
        ...(turn.signupAskUnmoved ? { signupAskUnmoved: true as const } : {}),
        // WHAT THE LAST ATTEMPT CLAIMED AND COULD NOT BACK (VIL-293). Absent on every
        // first attempt — the key does not appear at all rather than appearing empty, so
        // the ordinary turn's prompt bytes, and its cache prefix, are untouched.
        ...(rejectedLastAttempt.length > 0 ? { rejectedLastAttempt } : {}),
        // THE FAMILY GROUP (group onboarding v2). Absent on a 1:1 turn for the reason the
        // key above is: the ordinary turn's prompt bytes and cache prefix stay untouched.
        ...(turn.audience === 'group' ? { audience: 'group' as const } : {}),
        // The hand-verified municipal open dates this family must act on, soonest
        // first, each saying whether Hale's ladder is already on it. Empty for a family
        // outside the covered set — and then the skill has nothing to claim.
        registrationWindows,
        // The postal area's Toronto district. Absent unless the area names one, or
        // spans two mornings, so a non-Toronto turn's prompt bytes stay the same.
        ...(registrationDistrict ? { registrationDistrict } : {}),
        // The only help lines the reply may name (VIL-589), chosen for where the family is.
        // 811 is Ontario's nurse line and the call-before-you-dig line in the US.
        helpLines: healthLineFacts(healthPlace).facts,
        // What the watch last read on this family's providers. Absent when empty, so
        // the ordinary turn's prompt bytes and cache prefix are untouched.
        ...(providerWatch.length > 0 ? { providerWatch } : {}),
        // VIL-303: absent unless this parent is owed a correction, for the same reason.
        ...(owedCorrections.length > 0 ? { capabilityCorrections: owedCorrections } : {}),
        // Classes Hale already found. Absent when the flag is off or none are held,
        // so a dark turn's prompt bytes stay the same. URLs stay on the tool ledger.
        ...(knownFinds.length > 0 ? { knownFinds: knownFindsForModel(knownFinds) } : {}),
        // The last N user rows arrived back to back and this turn answers them together
        // (router/burst.ts). Absent on a lone text, so its prompt bytes are untouched.
        ...(turn.burstSize !== undefined && turn.burstSize >= 2
          ? { arrivedTogether: turn.burstSize }
          : {}),
        // Named reads that threw. Absent when everything loaded, so a healthy
        // turn's prompt bytes stay the same.
        ...(unread.length > 0 || (familyContext.unread?.length ?? 0) > 0
          ? { unread: [...unread, ...(familyContext.unread ?? [])] }
          : {}),
      };
      const media = await mediaRead;
      if (media.unwatched.length > 0) {
        Object.assign(context, { arrivedMedia: media.unwatched });
      }
      // VIL-482. Facts from a .vcf the parent attached. Absent when this turn had
      // none, so an ordinary turn's prompt bytes stay the same.
      if (media.contacts.length > 0) {
        Object.assign(context, {
          arrivedContacts: media.contacts,
          ...(media.contactsTruncated ? { arrivedContactsTruncated: true } : {}),
        });
      }
      // VIL-413. Facts read off this turn's photo or PDF, only while the flag is lit and
      // the read found some. Absent otherwise, so every other turn keeps its bytes.
      const photoFacts = await photoFactsRead;
      // VIL-792. Decided for every lit turn that carried a photo or a PDF, read or not: a
      // page nothing was read off must not be a way to draft from what only the model saw.
      const photoKeep =
        turn.audience === 'direct' &&
        media.blocks.length > 0 &&
        (ports.photoFactsEnabled?.() ?? false) &&
        (ports.photoDatesEnabled?.() ?? false)
          ? photoKeepFor({
              facts: photoFacts,
              parentWords: turn.body,
              children,
              now,
              timeZone,
            })
          : null;
      // A 1:1 turn the router lit for several bubbles gets their addendum. A group
      // turn gets them only when the router set groupKatVoice. Every other turn
      // keeps one text, and its recordings their keys. When kat-reply is lit on a
      // 1:1, that addendum rides after every other note, so the Kat reply is the
      // last thing the model reads.
      const groupKat = turn.groupKatVoice === true && turn.audience === 'group';
      const bubblesLit = directBubbles || groupKat;
      // VIL-680: the reaction verb and its addendum ride only a 1:1 turn the router lit.
      const reactLit = turn.reactions === true && turn.audience === 'direct';
      let skillForTurn = augmentCoachSkillForCalendarYes(
        augmentCoachSkillForBubbles(
          augmentCoachSkillForReactions(
            photoFacts
              ? augmentCoachSkillForPhotoFacts(
                  augmentCoachSkillForPhotoFacts(
                    coachSkill,
                    await loadCronSkill('coach-photo-facts'),
                  ),
                  photoKeep ? await loadCronSkill('coach-photo-dates') : null,
                )
              : coachSkill,
            reactLit ? await loadCronSkill('coach-reaction') : null,
          ),
          directBubbles ? await loadCronSkill('coach-bubbles') : null,
        ),
        calendarYes ? await loadCronSkill('coach-calendar-yes') : null,
      );
      if (turn.signupAskUnmoved) {
        const unmoved = await loadCronSkill('coach-signup-ask-unmoved');
        skillForTurn = {
          ...skillForTurn,
          instructions: `${skillForTurn.instructions}\n\n${unmoved.instructions}`,
        };
      }
      if (groupKat) skillForTurn = await appendGroupKatVoice(skillForTurn);
      // Search rides only a 1:1 turn the flag lit. The addendum is an extra after the
      // cached prefix. Dark turns keep the skill bytes the recordings use, and the
      // brief in context stays the memory that turn already had. Kat reply still
      // rides after every other note, so it stays the last thing the model reads.
      if (turn.audience !== 'group' && coachMemorySearchEnabled(turn.familyId)) {
        skillForTurn = augmentCoachSkillForMemorySearch(
          skillForTurn,
          await loadCronSkill('coach-memory-search'),
        );
      }
      if (knownFindSignup) {
        const knownFindSkill = await loadCronSkill('coach-known-find-signup');
        skillForTurn = {
          ...skillForTurn,
          instructions: `${skillForTurn.instructions}\n\n${knownFindSkill.instructions}`,
        };
      }
      skillForTurn = augmentCoachSkillForBubbles(skillForTurn, katReply);
      if (photoFacts) {
        Object.assign(context, {
          photoFacts: photoKeep
            ? { ...photoFacts, keep: photoKeepForModel(photoKeep) }
            : photoFacts,
        });
      }
      const turnForTools = {
        ...turn,
        ...(photoFacts ? { photoFacts } : {}),
        ...(photoKeep ? { photoKeep } : {}),
        ...(knownFindSignup ? { knownFindSignup: true as const, knownFinds } : {}),
      };
      // VIL-439 (T18): every group turn sees only group-safe context and tools. No flag:
      // the router sets the group audience for any message the door marked in_group.
      const groupScoped = turn.audience === 'group';
      const turnContext = groupScoped ? groupScopedContext(context) : context;

      return withLlmContext({ stage: 'coach', ...llmFamilyContext(turn.familyId) }, () =>
        traceAgentRun(
          {
            name: CHANNEL_AGENT_NAME,
            sessionId: turn.conversationId,
            userId: turn.parentUserId,
            tags: [CHANNEL_AGENT_NAME, familyContext.planTier].filter(Boolean) as string[],
            metadata: { familyId: turn.familyId },
          },
          async (trace) => {
            try {
              const startedAt = Date.now();
              // A fresh tool set per turn: the two-draft cap is a closure inside it, so a
              // reused set would spend this text's budget on the last one's.
              const builtTools = ports.buildTools(
                turnForTools,
                (actionId) => draftedActionIds.push(actionId),
                (offer) => {
                  planOffer = offer;
                },
                (share) => {
                  referral = share;
                },
                (promise) => {
                  activityPromise = promise;
                },
                (watch) => {
                  spotWatch = watch;
                },
                offeredThisTurn,
                (notice) => {
                  if (gmailNotice?.status === 'unsent') return;
                  gmailNotice = notice;
                },
                (undo) => {
                  undos.push(undo);
                },
                familyCountryOf(familyContext.location.country),
                (offer) => {
                  signupOffers.push(offer);
                },
                familyContext.planTier,
                (offer) => {
                  photoDateOffer = offer;
                },
              );
              // VIL-439 (T18): no inbox, memory or Gmail tools in a group, and calendar reads
              // are busy-only, on every group turn. VIL-615: once read_email returns text,
              // only reads run for the rest of the turn.
              const tainted = taintTurnOnEmailRead([
                ...(groupScoped ? groupScopedTools(builtTools) : builtTools),
                ...(cardsLit
                  ? [
                      shareExperienceCardTool({
                        links: turnLinks,
                        onCard: (card) => {
                          experienceCard = card;
                        },
                      }),
                    ]
                  : []),
                ...(voiceLit
                  ? [
                      replyAsVoiceMemoTool({
                        onChoose: () => {
                          voiceChosen = true;
                        },
                      }),
                    ]
                  : []),
                ...(reactLit
                  ? [
                      reactToParentMessageTool({
                        onReact: (choice) => {
                          reactionChoice = choice;
                        },
                      }),
                    ]
                  : []),
                ...(leaveLit
                  ? [
                      leaveGroupChatTool({
                        memberWords: turn.body,
                        onLeave: (intent) => {
                          groupLeave = intent;
                        },
                        ...(ports.groupLeaveCheck
                          ? {
                              check: async () => {
                                const chatId = turn.groupChatId;
                                if (!chatId)
                                  return { ok: false as const, reason: 'not_group' as const };
                                const g = await ports.groupLeaveCheck!(chatId);
                                if (g.status === 'eligible') return { ok: true as const };
                                if (g.status === 'failed')
                                  return { ok: false as const, reason: 'unavailable' as const };
                                return {
                                  ok: false as const,
                                  reason:
                                    g.reason === 'no_explicit_ask'
                                      ? ('unavailable' as const)
                                      : g.reason,
                                };
                              },
                            }
                          : {}),
                      }),
                    ]
                  : []),
                ...(darkNow.length > 0
                  ? [
                      noteCapabilityDeclinedTool({
                        dark: darkNow,
                        onDeclined: (capability) => declined.push(capability),
                      }),
                    ]
                  : []),
                ...(owedCorrections.length > 0
                  ? [
                      noteCapabilityCorrectionTool({
                        owed: owedCorrections.map((owed) => owed.capability),
                        onCorrected: (capability) => corrected.push(capability),
                      }),
                    ]
                  : []),
                ...(emailLit && emailReader
                  ? [
                      readEmailTool((gmailMessageId) =>
                        emailReader.read({
                          familyId: turn.familyId,
                          parentUserId: turn.parentUserId,
                          conversationId: turn.conversationId,
                          gmailMessageId,
                        }),
                      ),
                    ]
                  : []),
              ]);
              const resumed = wrapToolsForResume(tainted.tools, resume, offeredThisTurn);
              const findsLit = coachFindsInHandEnabled(turn.familyId);
              const handoff = emptyFindHandoff();
              const radarChildren = householdRadarChildren(children, now);
              const tools = findsLit
                ? wrapFindHandoffTools(resumed, handoff, {
                    findTurn,
                    children: radarChildren,
                  })
                : resumed;
              const emailRead = tainted.emailRead;
              const emailTexts = tainted.emailTexts;
              // A tool that throws, a provider that times out, a step that runs long: the
              // loop can break anywhere, and by then the drafts it made are already rows.
              // Re-thrown rather than handled — the router owns what a parent is told.
              const prefix = loadedSkill.instructions;
              const extraText =
                skillForTurn.instructions === prefix
                  ? ''
                  : skillForTurn.instructions.startsWith(`${prefix}\n\n`)
                    ? skillForTurn.instructions.slice(prefix.length + 2)
                    : '';
              const systemExtras = extraText.length > 0 ? [extraText] : undefined;
              const skillForAgent =
                systemExtras !== undefined
                  ? { ...skillForTurn, instructions: prefix }
                  : skillForTurn;
              // Every tool call writes its audit row before its handler runs, so a write
              // here means a tool has acted this turn and the loop must not run again.
              let toolActed = false;
              // VIL-680: the same rows, counted apart from the reaction verb's own.
              let otherToolCalls = 0;
              const guardDeps: GuardDeps = {
                ...ports.guardDeps,
                writeAudit: async (entry) => {
                  toolActed = true;
                  if (isOtherToolCall(entry.actionTaken)) otherToolCalls += 1;
                  await ports.guardDeps.writeAudit(entry);
                },
              };
              const turnSignal = currentTurnSignal();
              const cutover = currentCutover();
              // Cutover does not abort the slow path by itself. A live search that has
              // started is the answer; aborting it for a tool-less reply is how a find
              // was withheld (prod 2026-12-21). `slowStop` fires only when the fast
              // reply is actually taken. The query signal stays open through the tail
              // once a search has held it, so the reply that follows the search can
              // still finish.
              const slowStop = new AbortController();
              const querySignal = turnSignal ? turnQuerySignal(turnSignal) : undefined;
              const slowSignal = querySignal
                ? AbortSignal.any([querySignal, slowStop.signal])
                : cutover
                  ? slowStop.signal
                  : undefined;
              const runCoach = (
                attachments: Anthropic.ContentBlockParam[],
                coachContext: object,
                degraded: boolean,
              ) =>
                ports.runAgent({
                  skill: degraded ? { ...skillForAgent, instructions: prefix } : skillForAgent,
                  ...(!degraded && systemExtras ? { systemExtras } : {}),
                  context: degraded ? dropOptionalCoachContext(coachContext) : coachContext,
                  tools,
                  client: ports.client(),
                  maxSteps: MAX_STEPS,
                  maxTokens: MAX_TOKENS,
                  // VIL-893. The coach's tools, all lit, compile to a grammar over the API's
                  // limit, so a strict request is refused before the model runs. invokeTool
                  // still parses every argument against its Zod schema.
                  strictTools: false,
                  toolContext: { familyId: turn.familyId, actor: turn.parentUserId },
                  guardDeps,
                  ...(attachments.length > 0 ? { attachments } : {}),
                  ...(slowSignal ? { signal: slowSignal } : {}),
                });
              let coachBlocks = media.blocks;
              let coachContext: object = turnContext;
              let degraded = false;
              const degrade = (err: unknown) => {
                degraded = true;
                console.error(
                  { ...contextFault(err), dropped: ['forecast', 'memory_brief', 'addenda'] },
                  'coach: degraded retry',
                );
                return runCoach(coachBlocks, coachContext, true);
              };
              const nothingWritten = () => !toolActed && draftedActionIds.length === 0;
              let answeredOnCheapLane = false;
              const answerOnCheapLane = async (why: unknown): Promise<RunAgentResult> => {
                const lane = pickLane('answer');
                let last: unknown = why;
                for (let attempt = 0; attempt < 2; attempt++) {
                  console.error(
                    { ...contextFault(last), lane: 'answer', attempt },
                    'coach: cheap retry',
                  );
                  const cap = AbortSignal.timeout(CHEAP_ANSWER_TIMEOUT_MS);
                  const parentSignal = currentTurnSignal();
                  const signal = AbortSignal.any([
                    cap,
                    ...(parentSignal ? [parentSignal] : []),
                    ...(cutover ? [cutover.signal] : []),
                  ]);
                  try {
                    const next = await ports.runAgent({
                      skill: { ...skillForAgent, instructions: prefix },
                      context: dropOptionalCoachContext(coachContext),
                      tools,
                      client: ports.client(),
                      maxSteps: MAX_STEPS,
                      maxTokens: MAX_TOKENS,
                      strictTools: false,
                      lane,
                      toolContext: { familyId: turn.familyId, actor: turn.parentUserId },
                      guardDeps,
                      ...(coachBlocks.length > 0 ? { attachments: coachBlocks } : {}),
                      signal,
                    });
                    answeredOnCheapLane = true;
                    if (!unspokenAnswer(next.answer) || attempt === 1) return next;
                    last = new Error('no_answer');
                  } catch (err) {
                    if (
                      !nothingWritten() ||
                      !coachRetryRecoverable() ||
                      contextReadAborted(err) ||
                      turnSignalAborted()
                    ) {
                      throw err;
                    }
                    if (attempt === 1) throw err;
                    last = err;
                  }
                }
                throw last instanceof Error ? last : new Error('channel coach: cheap retry failed');
              };
              const cheapAfter = async (err: unknown): Promise<RunAgentResult> => {
                if (
                  !nothingWritten() ||
                  !coachRetryRecoverable() ||
                  contextReadAborted(err) ||
                  turnSignalAborted()
                ) {
                  throw failed(
                    err instanceof Error ? err.message : 'channel coach: agent loop failed',
                    err,
                  );
                }
                try {
                  return await answerOnCheapLane(err);
                } catch (cheapErr) {
                  throw failed(
                    cheapErr instanceof Error
                      ? cheapErr.message
                      : 'channel coach: agent loop failed',
                    cheapErr,
                    nothingWritten(),
                  );
                }
              };
              let cutoverHappened = false;
              const slowWork = (async (): Promise<RunAgentResult> => {
                let result: RunAgentResult;
                try {
                  try {
                    result = await runCoach(coachBlocks, coachContext, false);
                  } catch (err) {
                    // A file can open `%PDF-` and still be a PDF the API will not read
                    // (encrypted, damaged, past its page limit). It refuses the whole request,
                    // on the first call, since the document rides the first message. The turn
                    // goes on without it, and the coach is told a file came that it could not
                    // open.
                    if (
                      toolActed ||
                      draftedActionIds.length > 0 ||
                      !documentRefused(err, media.blocks)
                    )
                      throw err;
                    const kept = media.blocks.filter((block) => block.type !== 'document');
                    const refused = media.blocks.length - kept.length;
                    console.info(
                      { reason: 'provider_refused', count: refused },
                      'channel coach: inbound document unread',
                    );
                    coachBlocks = kept;
                    coachContext = {
                      ...turnContext,
                      arrivedMedia: [
                        ...media.unwatched,
                        ...Array.from({ length: refused }, () => ({ kind: 'file' as const })),
                      ],
                    };
                    result = await runCoach(coachBlocks, coachContext, false);
                  }
                } catch (err) {
                  if (
                    toolActed ||
                    draftedActionIds.length > 0 ||
                    !coachRetryRecoverable() ||
                    contextReadAborted(err)
                  ) {
                    throw failed(
                      err instanceof Error ? err.message : 'channel coach: agent loop failed',
                      err,
                    );
                  }
                  try {
                    result = await degrade(err);
                  } catch (retryErr) {
                    result = await cheapAfter(retryErr);
                  }
                }
                if (
                  unspokenAnswer(result.answer) &&
                  gmailNotice?.status !== 'ready' &&
                  !degraded &&
                  nothingWritten() &&
                  coachRetryRecoverable()
                ) {
                  try {
                    result = await degrade(new Error('no_answer'));
                  } catch (retryErr) {
                    result = await cheapAfter(retryErr);
                  }
                }
                if (
                  unspokenAnswer(result.answer) &&
                  gmailNotice?.status !== 'ready' &&
                  nothingWritten() &&
                  coachRetryRecoverable() &&
                  !turnSignalAborted() &&
                  !answeredOnCheapLane
                ) {
                  result = await cheapAfter(new Error('no_answer'));
                }
                return result;
              })();
              const pageCutover = async (): Promise<void> => {
                const channelMessageId = turn.inboundChannelMessageId;
                if (!ports.onCutover || !channelMessageId) {
                  // rule #11: a cutover nobody was told about is named, not silent.
                  console.error(
                    { reason: ports.onCutover ? 'no_message' : 'not_configured' },
                    'coach: cutover not paged',
                  );
                  return;
                }
                try {
                  await ports.onCutover({ familyId: turn.familyId, channelMessageId });
                } catch (err) {
                  console.error(
                    { fault: err instanceof Error ? err.name : 'unknown' },
                    'coach: cutover page failed',
                  );
                }
              };
              const fastReply = async (): Promise<RunAgentResult> => {
                if (!cutover) throw new DeadlineError(TURN_TIMEOUT);
                const budget = AbortSignal.timeout(cutover.budgetMs);
                const parent = currentTurnSignal();
                // The claim read can hold the tail after the 180s turn signal has
                // already fired. Binding that aborted signal here aborted the rewrite
                // in 2ms and discarded a drafted reply (prod 2026-12-22).
                const parentSignal = parent ? turnQuerySignal(parent) : undefined;
                const signal = parentSignal ? AbortSignal.any([parentSignal, budget]) : budget;
                const found = foundThisTurn(offeredThisTurn);
                try {
                  const client = ports.fastClient ? ports.fastClient() : createFastReplyClient();
                  return await ports.runAgent({
                    // The same composed skill the slow path was given. No new parent copy.
                    // The fast reply runs with no tools, so its skill lists none either:
                    // runAgent throws on a listed tool that was not provided (lookup_week).
                    skill: { ...skillForAgent, meta: { ...skillForAgent.meta, tools: [] } },
                    ...(systemExtras ? { systemExtras } : {}),
                    context: {
                      ...dropOptionalCoachContext(coachContext),
                      ...(found ? { foundThisTurn: found } : {}),
                    },
                    tools: [],
                    client,
                    maxSteps: 1,
                    maxTokens: MAX_TOKENS,
                    strictTools: false,
                    lane: pickLane('answer'),
                    toolContext: { familyId: turn.familyId, actor: turn.parentUserId },
                    guardDeps,
                    ...(coachBlocks.length > 0 ? { attachments: coachBlocks } : {}),
                    signal,
                  });
                } catch (err) {
                  if (turnSignalAborted()) throw err;
                  throw new CutoverUnanswered(
                    err instanceof Error ? err.message : 'channel coach: fast reply failed',
                    { cause: err, draftedActionIds, untouched: nothingWritten() },
                  );
                }
              };
              const takeFastReply = async (): Promise<RunAgentResult> => {
                if (turnSignalAborted()) throw new DeadlineError(TURN_TIMEOUT);
                // Bedrock's failover window is independent of the Gemini attempt and
                // can finish after the 180s turn deadline. Hold the tail first so a
                // real reply that arrives then is still sent.
                holdTurnForTail();
                cutoverHappened = true;
                await pageCutover();
                return fastReply();
              };
              const answerAfterCutover = async (): Promise<RunAgentResult> => {
                if (offeredThisTurn.liveSearchStarted()) {
                  console.info(
                    { reason: 'live_search' },
                    'coach: cutover held so the live search can answer',
                  );
                  try {
                    return await slowWork;
                  } catch (err) {
                    if (turnSignalAborted()) throw err;
                    slowStop.abort();
                    void slowWork.catch(() => undefined);
                    return takeFastReply();
                  }
                }
                slowStop.abort();
                void slowWork.catch(() => undefined);
                return takeFastReply();
              };
              let result: RunAgentResult;
              if (!cutover || turnSignalAborted()) {
                result = await slowWork;
              } else if (cutover.signal.aborted) {
                result = await answerAfterCutover();
              } else {
                const raced = await Promise.race([
                  slowWork.then(
                    (value) => ({ kind: 'reply' as const, value }),
                    (err: unknown) => ({ kind: 'error' as const, err }),
                  ),
                  whenAborted(cutover.signal).then(() => ({ kind: 'cutover' as const })),
                ]);
                if (raced.kind === 'cutover') {
                  result = await answerAfterCutover();
                } else if (raced.kind === 'error') {
                  throw raced.err;
                } else {
                  result = raced.value;
                }
              }

              const modelUsed = cutoverHappened
                ? pickLane('answer').model
                : answeredOnCheapLane
                  ? pickLane('answer').model
                  : servedParentReplyModel();
              trace.recordGeneration(`${CHANNEL_AGENT_NAME}-loop`, {
                model: modelUsed,
                usage: result.usage,
              });

              const record = (status: 'completed' | 'failed'): ChannelRunRecord => ({
                familyId: turn.familyId,
                agentName: CHANNEL_AGENT_NAME,
                status,
                latencyMs: Date.now() - startedAt,
                promptTokens: result.usage.promptTokens,
                completionTokens: result.usage.completionTokens,
                costUsd: coachRunCostUsd(modelUsed, result.usage),
                promptCacheHit: result.usage.cacheReadTokens > 0,
                cacheReadTokens: result.usage.cacheReadTokens,
                cacheWriteTokens: result.usage.cacheCreationTokens,
                langfuseTraceId: trace.traceId,
                modelUsed,
              });

              const failTurn = (message: string, cause?: unknown, untouched = false): never => {
                if (cutoverHappened) {
                  throw new CutoverUnanswered(message, { cause, draftedActionIds, untouched });
                }
                throw failed(message, cause, untouched);
              };

              if (gmailNotice?.status === 'unsent') {
                await ports.recordRun(record('failed'));
                throw failTurn(
                  'channel coach: gmail draft notice was not sent',
                  new GmailDraftNoticeUnsent(),
                );
              }

              if (unspokenAnswer(result.answer) && gmailNotice?.status !== 'ready') {
                await ports.recordRun(record('failed'));
                throw failTurn(
                  result.hitMaxSteps
                    ? 'channel coach: agent hit maxSteps without an answer'
                    : result.truncated
                      ? // The ceiling failed, not the model and not the context — a
                        // distinct event from "said nothing for its own reasons", and the
                        // only one of the three a lane-config change can fix (rule #11).
                        `channel coach: agent truncated before speaking (${result.truncatedRetries} re-ask)`
                      : 'channel coach: agent returned no answer',
                  undefined,
                  answeredOnCheapLane && nothingWritten(),
                );
              }

              const share = referral as ReferralShare | null;
              const offer = planOffer as PlanOffer | null;
              // PRECEDENCE: a promise or a link wins, and the count is not even looked up.
              // A count is the least important thing in any message that also carries one of
              // those — and a turn that offered nothing has nothing to count about.
              // E7: the nearby count is read beside the find judge below, not before it.
              const nearbyRead: Promise<Awaited<ReturnType<ChannelCoachPorts['nearbySaid']>>> =
                offer === null && share === null
                  ? ports.nearbySaid(turn.familyId, offeredThisTurn.read())
                  : Promise.resolve(null);
              // Awaited below; a failure still fails the turn there, not as an unhandled rejection.
              nearbyRead.catch(() => {});
              const noticeReady = gmailNotice !== null && gmailNotice.status === 'ready';
              const drafted =
                gmailNotice !== null && gmailNotice.status === 'ready'
                  ? gmailNotice.text
                  : result.answer;
              if (!drafted) {
                await ports.recordRun(record('failed'));
                throw failTurn(
                  'channel coach: gmail draft notice was not sent',
                  new GmailDraftNoticeUnsent(),
                );
              }
              // VIL-628: after read_email, a phone, code or host only the email gave is cut
              // before the judge reads the draft, so the judge sees what is sent.
              const emails = emailTexts();
              // The model read the email through the mark, so it can hand a code back as
              // `48&lt;29`, and the email may have written it with a look-alike of `<`. The
              // gate compares in one spelling; the parent gets the model's own characters
              // with only the mark undone. An escape the parent typed is theirs and stays.
              const emailMarked = emails.length > 0 && isEnabled('untrusted-field-marking');
              // lookup_conditions always marks its reading, flag or not. A reply that
              // copied that mark is undone here, the same edge read_email uses.
              const copiedMark =
                typeof drafted === 'string' && /(?:<|&lt;)\s*\/?\s*untrusted/i.test(drafted);
              const marked = emailMarked || copiedMark;
              const parentWords =
                emails.length > 0
                  ? [
                      ...trustedAfterEmail(turn, transcript),
                      ...((await ports
                        .loadParentStatedFacts?.(turn.familyId, turn.parentUserId, now)
                        .catch((err: unknown) => {
                          if (contextReadAborted(err)) throw err;
                          console.error(
                            { loader: 'loadParentStatedFacts', ...contextFault(err) },
                            'coach: context read failed',
                          );
                          return [];
                        })) ?? []),
                    ]
                  : [];
              const asWritten = withoutMark(marked, drafted, parentWords);
              const { text: written, dropped } = dropEmailOnlyTokens(asWritten, {
                emails,
                readThroughMark: emailMarked,
                trusted:
                  emails.length > 0
                    ? [...parentWords, JSON.stringify(healthLineFacts(healthPlace).facts)]
                    : [],
              });
              if (Object.values(dropped).some((count) => count > 0)) {
                console.info(
                  { outcome: 'email_only_tokens_dropped', ...dropped },
                  'channel coach: reply tokens only the email gave were dropped',
                );
              }
              let spoken = written;
              if (spoken === '') {
                await ports.recordRun(record('failed'));
                throw failTurn('channel coach: reply held only tokens the email gave');
              }
              // VIL-524. The judge is the gate on a find reply: a nearby-find ask, or a
              // turn whose tools handed over a find (any language). A draft that names
              // a program this turn handed over, or cites its page, is sent. A draft
              // that is only search talk gets one rewrite. A second withhold, or a
              // judge that failed, sends nothing. It reads the draft with teen names
              // already redacted, as the parent would (rule #1). A content withhold is
              // not a deadline miss: it throws ChannelTurnFailed, never CutoverUnanswered.
              const handed = offeredThisTurn.finds();
              const handedTitles = handed.map((find) => find.title);
              spoken = citeNamedFinds(spoken, handed);
              const handedOverFind =
                offeredThisTurn.read().length > 0 ||
                offeredThisTurn.findLinks().length > 0 ||
                handed.length > 0;
              // E7. The judge withholds a draft that names no find (the coach's own
              // search talk). A draft that cites the page of a find this turn returned
              // names one, by the same ref table the reply's links resolve against, so
              // the 2s model read adds nothing and the first bubble goes without it.
              const findPages = [
                ...knownFinds.flatMap((find) => (find.url ? [find.url] : [])),
                ...offeredThisTurn.read().flatMap((item) => (item.url ? [item.url] : [])),
                ...offeredThisTurn.findLinks().map((link) => link.url),
                ...handed.flatMap((find) => (find.url ? [find.url] : [])),
              ].map((url) => ({ ref: linkRef(url), url }));
              const citesFind = (text: string): boolean =>
                attachLinks(text, findPages).urls.length > 0 ||
                draftNamesHandedFind(text, handedTitles);
              const prepareSpoken = (draft: string): string => {
                const markedDraft = withoutMark(marked, draft, parentWords);
                return dropEmailOnlyTokens(markedDraft, {
                  emails,
                  readThroughMark: emailMarked,
                  trusted:
                    emails.length > 0
                      ? [...parentWords, JSON.stringify(healthLineFacts(healthPlace).facts)]
                      : [],
                }).text;
              };
              const rewriteFindReply = async (): Promise<string | null> => {
                if (turnSignalAborted()) return null;
                holdTurnForTail();
                const parentSignal = currentTurnSignal();
                const signal = parentSignal ? turnQuerySignal(parentSignal) : undefined;
                const found = foundThisTurn(offeredThisTurn);
                try {
                  const rewritten = await ports.runAgent({
                    skill: { ...skillForAgent, meta: { ...skillForAgent.meta, tools: [] } },
                    ...(systemExtras ? { systemExtras } : {}),
                    context: {
                      ...(cutoverHappened ? dropOptionalCoachContext(coachContext) : coachContext),
                      rejectedLastAttempt: [...rejectedLastAttempt, FIND_REASONING_REJECTION],
                      ...(found ? { foundThisTurn: found } : {}),
                    },
                    tools: [],
                    client: cutoverHappened
                      ? ports.fastClient
                        ? ports.fastClient()
                        : createFastReplyClient()
                      : ports.client(),
                    maxSteps: 1,
                    maxTokens: MAX_TOKENS,
                    strictTools: false,
                    ...(cutoverHappened ? { lane: pickLane('answer') } : {}),
                    toolContext: { familyId: turn.familyId, actor: turn.parentUserId },
                    guardDeps,
                    ...(coachBlocks.length > 0 ? { attachments: coachBlocks } : {}),
                    ...(signal ? { signal } : {}),
                  });
                  if (unspokenAnswer(rewritten.answer)) return null;
                  const prepared = citeNamedFinds(prepareSpoken(rewritten.answer ?? ''), handed);
                  return prepared.trim() === '' ? null : prepared;
                } catch (err) {
                  if (turnSignalAborted()) throw err;
                  console.error(
                    {
                      reason: 'rewrite_failed',
                      fault: err instanceof Error ? err.name : 'unknown',
                    },
                    'channel coach: find reply rewrite failed',
                  );
                  return null;
                }
              };
              if (!noticeReady && (findTurn || handedOverFind) && !citesFind(spoken)) {
                const gate = await ports.judgeFindReply(redactTeenNames(spoken, children, now));
                if (gate.verdict !== 'send') {
                  let recovered = gate.verdict === 'withhold' ? await rewriteFindReply() : null;
                  if (recovered !== null && recovered.trim() === spoken.trim()) recovered = null;
                  const recoveredOk =
                    recovered !== null &&
                    (citesFind(recovered) ||
                      (await ports.judgeFindReply(redactTeenNames(recovered, children, now)))
                        .verdict === 'send');
                  if (recovered !== null && recoveredOk) {
                    console.info(
                      { reason: 'find_reasoning' },
                      'channel coach: find reply rewritten after it was only search talk',
                    );
                    spoken = recovered;
                  } else {
                    console.error(
                      {
                        reason: gate.verdict === 'withhold' ? 'find_reasoning' : gate.reason,
                      },
                      'channel coach: find reply withheld - nothing sent',
                    );
                    await ports.recordRun(record('failed'));
                    // A failed turn, not a deliberate silence (Devin #983): the router's
                    // failed-turn path keeps the drafts receipt and the failed-turn ledger.
                    // The withheld draft itself is never sent. Not a cutover timeout:
                    // that classification is what dead-lettered a find (prod 2026-12-21).
                    throw failed(
                      gate.verdict === 'withhold'
                        ? 'channel coach: find reply withheld (find_reasoning)'
                        : `channel coach: find reply judge failed (${gate.reason})`,
                    );
                  }
                }
              }
              let promiseOnlyWithFinds = false;
              if (findsLit && findActivitiesReturnedAgeFit(handoff, radarChildren)) {
                const judge = ports.judgePromiseOnly ?? promiseOnlyNotJudged;
                const gate = await judge(redactTeenNames(spoken, children, now));
                if (gate.verdict === 'promise_only') {
                  promiseOnlyWithFinds = true;
                  console.error(
                    { reason: 'finds_in_hand' },
                    'channel coach: finds were in hand and the draft only promised to keep looking',
                  );
                } else if (gate.verdict === 'unjudged') {
                  console.error(
                    { reason: gate.reason },
                    'channel coach: promise-only judge did not run - draft kept',
                  );
                }
              }
              const nearby = await nearbyRead;
              // VIL-434: the model's answer goes out whole. Length is the model's judgment
              // (the skill, or a rewrite the model chooses). Code does not cut it, and it
              // does not call a shorten pass because a sentence ran past two segments.
              const smsArgs = {
                children,
                now,
                ...(noticeReady
                  ? {}
                  : {
                      planOffer: offer?.sentence,
                      referral: share ? referralBlock(share) : undefined,
                      activityLinks: turnLinks(),
                      nearby: nearby ?? undefined,
                    }),
              };
              // A lit turn's reply breaks between bubbles and nowhere else. A Gmail draft
              // notice is a receipt to read, so it is one bubble. Kat reply, when it is
              // lit, keeps each line the model wrote, then breaks a line past one phone
              // line at the sentences the model wrote. A sentence stays whole.
              // A dark turn is the branch below.
              const reply =
                katReply && !noticeReady
                  ? joinReplyBubbles(
                      settleKatReplyBubbles(
                        toSmsBubbles(katReplyBreaks(spoken), { ...smsArgs, bubbles: true }),
                      ),
                    )
                  : bubblesLit
                    ? joinReplyBubbles(toSmsBubbles(spoken, { ...smsArgs, bubbles: !noticeReady }))
                    : toSmsReply(spoken, smsArgs);
              await ports.recordRun(record('completed'));
              const card = experienceCard as ExperienceCardIntent | null;
              const capabilityNotes: CapabilityNotes | null =
                declined.length > 0 || corrected.length > 0 ? { declined, corrected } : null;
              const chosen = reactionChoice as ReactionChoice | null;
              const findsHanded =
                offeredThisTurn.read().length +
                offeredThisTurn.findLinks().length +
                offeredThisTurn.finds().filter((find) => find.url === null).length;
              return {
                reply,
                planOffer,
                activityPromise,
                spotWatch,
                capabilityNotes,
                // A Gmail draft notice replaces the answer, and the offer's text with it.
                signupOffers: noticeReady ? [] : signupOffers,
                // The title passes the same age-derived teen floor as the answer (rule #1).
                experienceCard:
                  card && !noticeReady
                    ? { url: card.url, title: redactTeenNames(card.title, children, now) }
                    : null,
                groupLeave: groupLeave
                  ? { ifLeaveFails: (groupLeave as GroupLeaveIntent).ifLeaveFails }
                  : null,
                // A Gmail draft notice is a receipt to read, so it stays text.
                voiceMemo: voiceChosen && !noticeReady,
                draftedActionIds,
                emailRead: emailRead(),
                // Absent when this turn handed nothing over, so a turn with no finds
                // keeps the result shape it had.
                ...(findsHanded > 0 ? { findsHanded } : {}),
                ...(promiseOnlyWithFinds ? { promiseOnlyWithFinds: true as const } : {}),
                ...(registrationDateHandedToTurn({
                  audience: turn.audience,
                  parentBody: turn.body,
                  windows: registrationWindows,
                  where: resolveRecMorningWhere({
                    city: familyContext.location.city,
                    postal: null,
                    country: familyContext.location.country,
                    province: familyContext.location.province,
                    timeZone,
                  }),
                }) === false
                  ? { registrationDateHanded: false }
                  : {}),
                // A Gmail draft notice replaces the answer, and the sentence that asked.
                ...(photoKeep ? { photoDate: { offer: noticeReady ? null : photoDateOffer } } : {}),
                // Absent on a turn not lit for reactions, so its result is today's.
                ...(reactLit ? { reaction: chosen ? { ...chosen, otherToolCalls } : null } : {}),
                // Absent on an ordinary turn, so its result shape is today's.
                ...(cutoverHappened ? { cutover: true as const } : {}),
              };
            } catch (err) {
              await undoAll();
              throw err;
            }
          },
        ),
      );
    },
    prereadFindTurn({ text, conversationId, signal, familyId, channelMessageId }) {
      const resume =
        familyId !== undefined
          ? openTurnResume({
              familyId,
              channelMessageId,
              store: ports.checkpoints,
            })
          : null;
      return resumeThrough(resume, 'loadTranscript', () =>
        ports.loadTranscript(conversationId),
      ).then(
        (transcript) =>
          resumeThrough(resume, 'readFindTurn', () =>
            ports.readFindTurn({ text, transcript, signal }),
          ),
        () =>
          resumeThrough(resume, 'readFindTurn', () =>
            ports.readFindTurn({ text, transcript: [], signal }),
          ),
      );
    },
    async lastResortReply(turn) {
      const resume = openTurnResume({
        familyId: turn.familyId,
        channelMessageId: turn.inboundChannelMessageId,
        store: ports.checkpoints,
      });
      const now = ports.now();
      const [skill, transcript, children, saved] = await Promise.all([
        ports.loadSkill(turn.parentUserId, turn.familyId),
        resumeThrough(resume, 'loadTranscript', () => ports.loadTranscript(turn.conversationId)),
        resumeThrough(resume, 'loadChildren', () => ports.loadChildren(turn.familyId)),
        resume ? resume.list() : Promise.resolve([]),
      ]);
      const familyContext = await resumeThrough(resume, 'loadContext', () =>
        ports.loadContext({
          familyId: turn.familyId,
          question: turn.body,
          intent: null,
          focusedChildId: null,
          transcript,
          sourceNote: null,
          readerUserId: turn.parentUserId,
          inGroup: turn.audience === 'group',
        }),
      );
      await auditCoachMemoryBriefLoad(ports, turn, familyContext, now);
      const found = foundFromCheckpoints(saved);
      const client = ports.fastClient ? ports.fastClient() : createFastReplyClient();
      const result = await ports.runAgent({
        skill: { ...skill, meta: { ...skill.meta, tools: [] } },
        context: {
          ...familyContext,
          channel: 'sms' as const,
          nowIso: now.toISOString(),
          standingQuestions: turn.standingQuestions,
          ...(found.length > 0 ? { foundThisTurn: found } : {}),
          transcript,
        },
        tools: [],
        client,
        maxSteps: 1,
        maxTokens: MAX_TOKENS,
        strictTools: false,
        lane: pickLane('answer'),
        toolContext: { familyId: turn.familyId, actor: turn.parentUserId },
        guardDeps: ports.guardDeps,
        signal: AbortSignal.timeout(TURN_LAST_RESORT_BUDGET_MS),
      });
      if (unspokenAnswer(result.answer) || result.answer === null) {
        throw new Error('channel coach: last resort wrote no answer');
      }
      return {
        reply: toSmsReply(result.answer, { children, now }),
        planOffer: null,
        activityPromise: null,
        spotWatch: null,
      };
    },
  };
}

function appendNoStopKeywordSkill(skill: Skill, addendum: Skill | null): Skill {
  if (addendum === null) return skill;
  return { ...skill, instructions: `${skill.instructions}\n\n${addendum.instructions}` };
}

/** Null returns the same skill object. A turn without a .vcf does not grow the prompt. */
function augmentCoachSkillForContactCard(skill: Skill, addendum: Skill | null): Skill {
  if (addendum === null) return skill;
  return { ...skill, instructions: `${skill.instructions}\n\n${addendum.instructions}` };
}

/**
 * VIL-628 · what a reply written after read_email may repeat from this turn: the
 * parent's own words in this 1:1 and the app's own origin. Hale's earlier turns are not
 * on it, because an alert can quote the email, and neither is a rejected attempt's claim.
 * Nor is the family context: the provider watch and registration windows are read off
 * provider pages, and memory facts and the brief can be read off an email or a calendar.
 */
function trustedAfterEmail(turn: ChannelTurn, transcript: readonly TranscriptMessage[]): string[] {
  return [
    turn.body,
    ...transcript.filter((message) => message.role === 'user').map((message) => message.content),
    appBaseUrl(),
  ];
}

/** Enough for every fact a parent has told Hale; a fact past it is not trusted, so the
 * bound can only drop a token, never let one through. */
const PARENT_STATED_FACT_LIMIT = 500;

async function loadParentStatedFactValues(
  database: Database,
  familyId: string,
  parentUserId: string,
  now: Date,
): Promise<string[]> {
  const rows = await factsForContext(database, familyId, {
    now,
    reader: { adult: parentUserId },
    limit: PARENT_STATED_FACT_LIMIT,
  });
  return rows
    .filter((row) => row.memorySource === 'parent_message')
    .map((row) => JSON.stringify({ factKey: row.factKey, factValue: row.factValue }));
}

/** The at-open addendum and, with pre-flight on for this family, what its refusals mean. */
async function coachSignupAtOpen(preflight: boolean): Promise<Skill> {
  const atOpen = await loadCronSkill('coach-signup-offer');
  if (!preflight) return atOpen;
  const terms = await loadCronSkill('coach-signup-terms');
  return { ...atOpen, instructions: `${atOpen.instructions}\n\n${terms.instructions}` };
}

async function appendHouseholdGroupSkill(skill: Skill): Promise<Skill> {
  const group = await loadCronSkill('household-group');
  return { ...skill, instructions: `${skill.instructions}\n\n${group.instructions}` };
}

async function appendCoparentWaysSkill(skill: Skill): Promise<Skill> {
  const ways = await loadCronSkill('coparent-ways');
  return { ...skill, instructions: `${skill.instructions}\n\n${ways.instructions}` };
}

async function appendFactSourceSkill(skill: Skill): Promise<Skill> {
  const addendum = await loadCronSkill('coach-fact-source');
  return { ...skill, instructions: `${skill.instructions}\n\n${addendum.instructions}` };
}

async function appendGroupCoachSkill(skill: Skill): Promise<Skill> {
  const group = await loadCronSkill('coach-channel-group');
  return { ...skill, instructions: `${skill.instructions}\n\n${group.instructions}` };
}

async function appendGroupKatVoice(skill: Skill): Promise<Skill> {
  const kat = await loadCronSkill('group-kat-voice');
  return { ...skill, instructions: `${skill.instructions}\n\n${kat.instructions}` };
}

let defaultClient: Anthropic | undefined;

function anthropicClient(): AgentClient {
  defaultClient ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'coach',
    env: coachReplyRouteEnv(),
  });
  return defaultClient;
}

/**
 * The production wiring: the one place the runtime meets real tables, the real skill
 * file, and the real reviewer. The draft port is bound to the SAME approval engine the
 * app's chips and the MCP proposals use, so a change asked for by text lands in the
 * queue indistinguishable from one asked for by tap (rule #3/#4/#6).
 */
export function productionChannelCoach(database: Database): ChannelCoachRuntime {
  return channelCoachRuntime(productionChannelCoachPorts(database));
}

/**
 * The ports themselves, exported so a test can drive the REAL ones. Two lines below —
 * the village tool's ledger callback and the add verb's read of it — are a pair that
 * compiles perfectly when either half is missing, and a fake port cannot fail on that.
 */
export function productionChannelCoachPorts(database: Database): ChannelCoachPorts {
  const findTurnReader = createFindTurnReader(anthropicClient);
  return {
    client: anthropicClient,
    onCutover: async ({ channelMessageId }) => {
      await pageOps(database, {
        site: 'coach_turn_deadline',
        facts: { reason: 'cutover' },
        ref: channelMessageId,
      });
    },
    readFindTurn: (input) => findTurnReader.read(input),
    checkpoints: postgresTurnCheckpoints(database),
    judgeFindReply: (draft) => judgeWholeFindReply(anthropicClient, draft),
    judgePromiseOnly: (draft) => judgePromiseOnlyDraft(anthropicClient, draft),
    experienceCardsEnabled: linqExperiencesEnabled,
    voiceMemosEnabled: linqVoiceMemosEnabled,
    photoFactsEnabled: inboundPhotoFactsEnabled,
    photoDatesEnabled: inboundPhotoDatesEnabled,
    loadCalendarYesGrounding: (familyId) => loadCalendarYesGrounding(database, familyId),
    groupLeaveEnabled: linqGroupLeaveEnabled,
    groupLeaveCheck: (chatId) => groupLeaveEligibility({ chatId, explicitAsk: true }),
    emailReader: productionCoachEmailReader(database),
    loadSkill: async (parentUserId, familyId) => {
      const [sms, grant, watches, atOpen] = await Promise.all([
        loadCronSkill('coach-channel-sms'),
        familyHasAutonomyGrant(familyId, database),
        loadParentLiveWatches(database, { familyId, parentUserId }),
        signupAtOpenEnabled(familyId)
          ? coachSignupAtOpen(registrationPreflightEnabled(familyId))
          : null,
      ]);
      return augmentCoachSkillForStopWatching(
        augmentCoachSkillForSignupOffer(
          augmentCoachSkillForProviderWatch(
            augmentCoachSkillForAutonomySwitchOff(
              await augmentCoachSkillForGoogleDrafts(sms, parentUserId),
              grant,
            ),
            browserUseWatchEnabled(),
          ),
          signupOfferToolEnabled(familyId),
          atOpen,
        ),
        watches.length > 0,
      );
    },
    loadTranscript: (conversationId) => loadTranscript(conversationId, database),
    loadKnownFinds: (familyId) => loadKnownFinds(database, familyId),
    recordMemoryBriefLoad: (input) => recordCoachMemoryBriefLoad(database, input),
    loadContext: async (input) => {
      // The join link is one parent's own: a group turn carries nothing of it.
      const [context, householdGroup, coparentJoin] = await Promise.all([
        loadAgentContext(input, database),
        loadHouseholdGroupFact(database, input.familyId),
        input.inGroup || !input.readerUserId
          ? undefined
          : coparentJoinForCoach(database, {
              familyId: input.familyId,
              parentUserId: input.readerUserId,
              now: new Date(),
            }),
      ]);
      return {
        ...context,
        ...(householdGroup ? { householdGroup } : {}),
        ...(coparentJoin === undefined ? {} : { coparentJoin }),
      };
    },
    loadChildren: (familyId) => loadReplyChildren(database, familyId),
    loadHealthPlace: (familyId) => readHealthPlace(database, familyId),
    privateSignupAskWaiting: async (turn) =>
      registrationPreflightEnabled(turn.familyId) &&
      (
        await loadLiveAsks(database, {
          familyId: turn.familyId,
          parentUserId: turn.parentUserId,
          now: turn.now,
          openQuestions: [],
        })
      ).length > 0,
    // Optional data: a failed read leaves it out rather than failing the parent's turn.
    // The line names the fault class only.
    loadTimeZone: (familyId) => loadCoachTimeZone(database, familyId),
    loadForecast: (familyId) => loadCoachForecast(database, familyId),
    loadOwedCorrections: (familyId, parentUserId) =>
      loadOwedCorrections(database, { familyId, parentUserId }).catch((err: unknown) => {
        console.error(
          { fault: err instanceof Error ? err.name : typeof err },
          'coach: owed capability corrections unavailable',
        );
        return [];
      }),
    loadParentStatedFacts: (familyId, parentUserId, now) =>
      loadParentStatedFactValues(database, familyId, parentUserId, now),
    loadProviderWatch: (familyId, now) =>
      loadProviderWatchContext(database, familyId, now).catch((err: unknown) => {
        console.error(
          { fault: err instanceof Error ? err.name : typeof err },
          'coach: provider watch context unavailable',
        );
        return [];
      }),
    loadRegistrationWindows: (familyId, parentUserId, now) =>
      loadRegistrationWindows(
        productionRegistrationContextPorts(database),
        familyId,
        parentUserId,
        DEFAULT_TIMEZONE,
        now,
      ),
    loadRegistrationDistrict: (familyId) =>
      loadCoachRegistrationDistrict(database, familyId).catch((err: unknown) => {
        console.error(
          { fault: err instanceof Error ? err.name : typeof err },
          'coach: registration district unavailable',
        );
        return null;
      }),
    buildTools: (
      turn,
      onDraft,
      onOffer,
      onShare,
      onPromise,
      onWatch,
      offered,
      onGmailNotice,
      onUndo,
      familyCountry,
      onSignupOffer,
      planTier,
      onPhotoDate,
    ) => {
      const listJournal = createGroupListJournal();
      const knownFinds = turn.knownFinds ?? [];
      const knownFindSignup = turn.knownFindSignup === true;
      const factReader: FactReader =
        turn.audience === 'group' ? 'every_adult' : { adult: turn.parentUserId };
      const listsLit = turn.audience === 'group' && groupSharedListsEnabled();
      if (listsLit && onUndo) {
        onUndo(() =>
          undoGroupListWrites(
            { database, actorUserId: turn.parentUserId, now: turn.now },
            listJournal,
          ),
        );
      }
      // Pages a tool put in front of the parent this turn. A photo's registration URL
      // joins them only for the signup ask, which names the host and waits for a yes; a
      // watch takes it only when the parent typed it (photoFactWatchLinks).
      const searchLinks = () => [
        ...knownFindLinks(knownFinds),
        ...offered.links(),
        ...offered
          .read()
          .flatMap((item) => (item.url ? [{ title: item.title, url: item.url }] : [])),
      ];
      const watchLinks = () => [
        ...searchLinks(),
        ...photoFactWatchLinks(turn.photoFacts, turn.body),
      ];
      return buildChannelCoachTools({
        familyId: turn.familyId,
        planTier,
        familyCountry,
        reader: channelScheduleReader(database, turn.now),
        // VIL-443: a calendar_add drafted in the family group records that origin, so its
        // placement is reported back to the group. Code writes it; the model never sees it.
        draftPort: groupPlanDraftPort(
          productionChannelDraftPort(database, anthropicClient(), {
            now: turn.now,
            parentUserId: turn.parentUserId,
            origin: draftOriginForTurn(turn),
          }),
          turn,
          productionRecordGroupPlanOrigin(database),
        ),
        // The turn's offer ledger, written by the search verb and read by the add verb:
        // a placement should carry what placed it, and the process already holds the row.
        // Never shown to the model, which is the whole point.
        villageTool: searchVillageTool(
          database,
          offered.record,
          undefined,
          undefined,
          {
            turnId: turn.inboundChannelMessageId,
          },
          offered.noteLiveSearch,
        ),
        recordActivityLinks: offered.recordLinks,
        recordFinds: offered.recordFinds,
        persistFinds: knownFindSignup
          ? (finds) => rememberKnownFindPages(database, turn.familyId, finds, turn.now)
          : undefined,
        onActivitySearch: offered.noteLiveSearch,
        recordReadingLinks: offered.recordReadingLinks,
        offeredThisTurn: offered.read,
        // The second activity source. Same key, same fail-closed resolver shape as the
        // loop's — a turn that could reach Anthropic for the loop and not for the search
        // is not a state worth being able to represent.
        activity: {
          reader: bindActivityReader(database, productionActivityFamilyReader(), factReader),
          // NOT the coach's client. A web-grounded search is a different job with a
          // different duration, and running it on the coach's 30s-plus-a-retry budget
          // meant the calls that needed forty seconds were killed twice before the lane
          // had its own go (see ACTIVITY_CLIENT_OPTIONS).
          finder: createActivityFinder(activityClient),
        },
        // The watch verb's ports. `fetchBody` rather than `fetchPage`: a BookMe4
        // course keeps its availability in a <script> block the strip deletes, so a
        // watch armed off the stripped page could never see a spot open. The consent
        // port is the outbound gate's spot-watch read, so a watch cannot be armed for a
        // household the gate would then refuse to text. The link ports are what the URL must be
        // one of: the parent's own words, or a page a tool showed them this turn.
        spots: {
          fetchBody: createFetchBody(MINT_FETCH_TIMEOUT_MS),
          reader: bindActivityReader(database, productionActivityFamilyReader(), factReader),
          watchConsentGranted: (() => {
            const gate = buildOutboundGatePorts(database);
            return gate.spotWatchConsentGranted ?? gate.watchConsentGranted;
          })(),
          readClassAvailability: createLiveClassAvailabilityReader(
            anthropicClient(),
            MINT_FETCH_TIMEOUT_MS,
          ),
          parentWords: turn.body,
          linksThisTurn: watchLinks,
          knownFindSignup,
          countLiveWatches: (familyId) => countFamilyLiveWatches(database, familyId),
          hasLiveSpotWatch: (familyId, sourceUrl) =>
            familyHasLiveSpotWatch(database, familyId, sourceUrl),
        },
        onDraft,
        onOffer,
        onShare,
        onPromise,
        onWatch,
        gmailDrafts: productionGmailDraftPorts(database, anthropicClient),
        onGmailNotice,
        spotRelease: {
          liveWatches: (scope) => loadParentLiveWatches(database, scope),
          release: (input) => releaseWatchByParent(database, { ...input, now: turn.now }),
        },
        autonomySwitchOff: {
          parentWords: turn.body,
          revoke: (input) =>
            revokeAutonomyForKind({ ...input, policyVersion: POLICY_VERSION }, database),
        },
        parentUserId: turn.parentUserId,
        memorySearch:
          turn.audience !== 'group' && coachMemorySearchEnabled(turn.familyId)
            ? { database, parentUserId: turn.parentUserId }
            : null,
        now: turn.now,
        activitySignup: midActivitySignupToolEnabled()
          ? {
              database,
              familyId: turn.familyId,
              parentUserId: turn.parentUserId,
              now: turn.now,
              timeZone: () => channelScheduleReader(database, turn.now).timeZone(turn.familyId),
              offeredThisTurn: offered.read,
            }
          : null,
        groupLists: listsLit
          ? {
              database,
              familyId: turn.familyId,
              conversationId: turn.conversationId,
              actorUserId: turn.parentUserId,
              now: turn.now,
              journal: listJournal,
            }
          : null,
        ...(turn.photoKeep && onPhotoDate
          ? {
              photoDate: {
                keep: turn.photoKeep,
                alreadyHeld: ({ title, startsAt }) =>
                  occasionAlreadyHeld(database, {
                    familyId: turn.familyId,
                    parentUserId: turn.parentUserId,
                    title,
                    startsAt,
                  }),
                onOffer: onPhotoDate,
              },
            }
          : {}),
        providerWatch: browserUseWatchEnabled()
          ? {
              database,
              familyId: turn.familyId,
              parentUserId: turn.parentUserId,
              conversationId: turn.conversationId,
              parentWords: turn.body,
              linksThisTurn: watchLinks,
            }
          : null,
        signupOffer: signupOfferToolEnabled(turn.familyId)
          ? {
              database,
              familyId: turn.familyId,
              parentUserId: turn.parentUserId,
              now: turn.now,
              parentWords: turn.body,
              optOutUnread: turn.optOutUnread === true,
              audience: turn.audience,
              linksThisTurn: () => [
                ...searchLinks(),
                ...photoFactSignupLinks(turn.photoFacts, turn.body),
              ],
              knownFindSignup,
              onRecorded: onSignupOffer,
            }
          : null,
      });
    },
    nearbySaid: (familyId, offers) => nearbySaidFor(database, familyId, offers),
    guardDeps: buildGuardDeps(database),
    runAgent,
    recordRun: async (run) => {
      const servedCalls = servedCallsThisTurn();
      const last = servedCalls[servedCalls.length - 1];
      console.info(
        {
          event: 'coach_turn_served',
          provider: last?.provider ?? null,
          model: last?.model ?? null,
          outcome: last?.outcome ?? (last ? 'ok' : 'no_model_call'),
          latencyMs: run.latencyMs,
          recorded: servedCalls.length > 0,
          calls: servedCalls.length,
        },
        'coach turn served',
      );
      await recordAgentRun(database, {
        familyId: run.familyId,
        agentName: run.agentName,
        modelUsed: run.modelUsed,
        promptTokens: run.promptTokens,
        completionTokens: run.completionTokens,
        costUsd: run.costUsd,
        latencyMs: run.latencyMs,
        promptCacheHit: run.promptCacheHit,
        cacheReadTokens: run.cacheReadTokens,
        cacheWriteTokens: run.cacheWriteTokens,
        status: run.status,
        langfuseTraceId: run.langfuseTraceId,
        servedCalls,
      });
    },
    now: () => new Date(),
    // VIL-495: a voice memo is heard only while the flag is lit, and only on a 1:1 turn.
    // VIL-413: a PDF is read the same way, only while inbound photo facts are lit.
    readInboundMedia: (parts, audience) =>
      readInboundMedia(
        parts,
        fetch,
        audience === 'direct' && linqVoiceMemosEnabled()
          ? (part) => hearVoiceMemo(part, audience)
          : undefined,
        undefined,
        { documents: audience === 'direct' && inboundPhotoFactsEnabled() },
      ),
    readPhotoFacts: (input) => extractInboundPhotoFacts({ ...input, client: anthropicClient() }),
  };
}

async function photoFactsForTurn(
  turn: ChannelTurn,
  ports: ChannelCoachPorts,
  blocks: Anthropic.ContentBlockParam[],
  now: Date,
  timeZone: string | null,
): Promise<TurnPhotoFacts | null> {
  // A 1:1 turn only: registration is never group content (VIL-439), and a group turn
  // keeps the image it already sees and the prompt bytes it already has.
  const lit = turn.audience === 'direct' && (ports.photoFactsEnabled?.() ?? false);
  if (!lit || blocks.length === 0) return null;
  if (!ports.readPhotoFacts) {
    console.info({ reason: 'not_configured' }, 'channel coach: inbound photo facts unread');
    return null;
  }
  try {
    const facts = await ports.readPhotoFacts({
      blocks,
      parentWords: turn.body,
      now,
      timeZone,
    });
    if (!facts) return null;
    // Facts read beside a PDF may be the PDF's, so they are the document's.
    const readFrom = blocks.some((block) => block.type === 'document') ? 'document' : 'image';
    return { ...facts, readFrom };
  } catch (err) {
    console.info(
      { reason: 'extract_failed', err: err instanceof Error ? err.name : 'unknown' },
      'channel coach: inbound photo facts unread',
    );
    return null;
  }
}

/** The API refused a request that carried a document: a 400, not an outage. */
function documentRefused(err: unknown, blocks: readonly Anthropic.ContentBlockParam[]): boolean {
  return (
    blocks.some((block) => block.type === 'document') &&
    err instanceof Anthropic.APIError &&
    err.status === 400
  );
}

async function mediaForTurn(
  turn: ChannelTurn,
  ports: ChannelCoachPorts,
): Promise<ReadInboundMedia> {
  const parts = turn.inboundMedia ?? [];
  if (parts.length === 0) {
    return { blocks: [], unwatched: [], contacts: [], contactsTruncated: false };
  }
  if (!ports.readInboundMedia) {
    console.info(
      { reason: 'not_configured', count: parts.length },
      'channel coach: inbound media unread',
    );
    return {
      blocks: [],
      unwatched: parts.map((part) => ({ kind: part.kind })),
      contacts: [],
      contactsTruncated: false,
    };
  }
  return ports.readInboundMedia(parts, turn.audience);
}

async function loadReplyChildren(database: Database, familyId: string): Promise<ReplyChild[]> {
  return database
    .select({
      name: schema.children.name,
      gender: schema.children.gender,
      dateOfBirth: schema.children.dateOfBirth,
    })
    .from(schema.children)
    .where(eq(schema.children.familyId, familyId));
}

/**
 * The production `nearbySaid`: the surface flag, the family's area, one indexed scan,
 * and the pure gate.
 *
 * IT FAILS CLOSED AT EVERY STEP and silence is always an acceptable answer — the flag is
 * off for months by design, a household with no FSA-shaped area has no "near you", and an
 * offer with no shared identity has nothing to pool on.
 */
export async function nearbySaidFor(
  database: Database,
  familyId: string,
  offers: readonly OfferedCandidate[],
): Promise<{ clause: string; title: string; otherTitles: string[] } | null> {
  if (!activityReviewsSurfaceEnabled()) return null;
  if (offers.length === 0) return null;
  const subjects = offers
    .map(offeredSubject)
    .filter((subject): subject is NonNullable<typeof subject> => subject !== null);
  if (subjects.length === 0) return null;
  const areaKey = await familyAreaKey(database, familyId);
  if (areaKey === null) return null;
  const verdicts = await readSubjectVerdicts(database, subjects, areaKey);
  return nearbyClauseTarget(offers, verdicts);
}
