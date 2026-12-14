import { isEnabled } from '@hale/flags';
import {
  type AskFacts,
  type IngestedEventPayload,
  actionClassesFor,
  askTierFor,
  coverageSatisfiedWithResults,
  isCrossParentActionType,
} from '@hale/tools-contracts';
import {
  type ActionType,
  type ApprovedAction,
  type DraftedAction,
  type FamilyStage,
  gcalItemAlreadyEnded,
  mintApprovedAction,
  stageFromAgeInMonths,
} from '@hale/types';
import { computeActionHash } from '../agents/action-hash.js';
import { runClassifier } from '../agents/classifier.js';
import { dedupHashFor } from '../agents/dedup.js';
import { runDrafter } from '../agents/drafter.js';
import { runReviewer } from '../agents/reviewer.js';
import type { AgentRunMetrics } from '../agents/run-metrics.js';
import { logger } from '../logger.js';
import {
  type CalendarInviteSender,
  type EmailSender,
  type ExecutorDeps,
  defaultExecutorDeps,
  runExecutor,
} from '../services/executor.js';
import type {
  GoogleCalendarOp,
  GoogleCalendarPlacement,
} from '../services/google-calendar-placement.js';
import {
  autonomyTurnOnDelivered,
  getMemorySlice,
  loadActionForApproval,
  loadActionForEvent,
  loadApprovedVerdictForAction,
  loadAutonomyStanding,
  loadCrossParentConsent,
  loadFamilyContext,
  loadFamilyCreatedAt,
  loadHumanApprover,
  loadResumePoint,
  markEventStage,
  recordAction,
  recordActionGate,
  recordDrop,
  recordEvent,
  recordExecution,
  recordHumanApproval,
  recordReviewerRejection,
  recordReviewerVerdict,
} from '../services/memory-writer.js';
import { invokeReviewerTool } from '../tools/registry.js';
import {
  askPolicyTiersEnabled,
  autonomyDeniedForKind,
  commitsParentToEnrollmentBookingOrPayment,
  storedAskFacts,
  teenRedactionCapApplies,
  withinObservationWindow,
} from './autonomy-gate.js';

const CONFIDENCE_AUTONOMY_THRESHOLD = 0.85;
const CONFIDENCE_HUMAN_THRESHOLD = 0.7;

/**
 * VIL-719 · what an `action.gated.ask_first` row records: the classes that put the action in
 * ask first, and the fact that raised it when one did, so the audit names why.
 */
function askFirstDetail(actionType: ActionType, facts: AskFacts): Record<string, unknown> {
  return {
    askTier: 'ask_first',
    classes: actionClassesFor(actionType, facts),
    ...(facts.commitsFamily === true ? { commitsFamily: true } : {}),
    ...(facts.writesAnotherParentsCalendar === true ? { writesAnotherParentsCalendar: true } : {}),
  };
}

const GOOGLE_OP_BY_CALENDAR_KIND: Partial<Record<ActionType, GoogleCalendarOp>> = {
  calendar_add: 'create',
  calendar_move: 'update',
  calendar_cancel: 'delete',
};

/**
 * VIL-719 · where a calendar kind's Google leg would land with no approving parent: the
 * family's one scoped connection, or the connection already holding the event, whoever owns
 * it. A live grant is that parent's standing yes for their own calendar; anyone else's
 * calendar is another person's information, so the action waits for a yes. `unread` is a
 * read that failed: the owner is unknown, and Hale asks rather than guesses.
 */
type GoogleWriteReach = 'clear' | 'another_parent' | 'unread';

async function googleWriteReach(
  familyId: string,
  action: { actionType: ActionType; payload: Record<string, unknown> },
  googleCalendar?: GoogleCalendarPlacement,
): Promise<GoogleWriteReach> {
  const op = GOOGLE_OP_BY_CALENDAR_KIND[action.actionType];
  if (!op || !googleCalendar) return 'clear';
  const { reversalHandle } = action.payload;
  try {
    const target = await googleCalendar.writeTarget({
      familyId,
      op,
      familyEventId: op !== 'create' && typeof reversalHandle === 'string' ? reversalHandle : null,
      actorUserId: null,
    });
    if (!target.writes) return 'clear';
    const standing = await loadAutonomyStanding(familyId, action.actionType);
    const holds = standing.some(
      (parent) =>
        parent.parentUserId === target.ownerUserId && parent.streakReached && parent.optedIn,
    );
    return holds ? 'clear' : 'another_parent';
  } catch (err) {
    logger.error(
      {
        familyId,
        actionType: action.actionType,
        err: err instanceof Error ? err.name : 'unknown',
      },
      'orchestrator: could not read whose calendar the Google write would land on',
    );
    return 'unread';
  }
}

/**
 * Kill switch for AUTONOMOUS execution only (a human approval is not braked). Off
 * unless the variable is exactly `true`, untrimmed; off holds the action for approval
 * with the named outcome `lane_off`. Checked before the execute checkpoint, never on
 * resume: an `approved_pending_execute` checkpoint may be a human approval's claim.
 */
const AUTONOMOUS_EXECUTE_ENV = 'AUTONOMOUS_EXECUTE_ENABLED';

function autonomousExecuteEnabled(familyId?: string): boolean {
  return isEnabled('autonomous-execute', familyId);
}

// An accepted village item is a KNOWN, user-initiated intent — the parent tapped
// "accept" on a surfaced activity. It must NOT be re-derived by the probabilistic
// classifier (which has no add_to_routine instruction and routes activity notices
// to surface_only → dropped). source='village' + this marker short-circuits the
// classify stage with a deterministic add_to_routine suggestion, then runs the
// rest of the spine (draft → reviewer → autonomy gates → drafted_for_approval)
// unchanged. Mirrors the accept-flow contract in apps/web/lib/village/accept.ts.
const VILLAGE_SOURCE = 'village';
const VILLAGE_ACCEPT_EVENT_TYPE = 'activity_signup_open' as const;

const KNOWN_ACTION_TYPES: ReadonlySet<ActionType> = new Set<ActionType>([
  'send_email',
  'reply_to_email',
  'create_calendar_event',
  'update_calendar_event',
  'place_supply_order',
  'cancel_supply_order',
  'fill_pdf_form',
  'submit_government_form',
  'book_clinic_portal',
  'cancel_clinic_appointment',
  'share_photos_with_family',
  'add_to_digest_only',
  'add_to_routine',
  'calendar_add',
  'calendar_move',
  'calendar_cancel',
]);

/**
 * Deterministic workflow runner. Spec §1.3 — Orchestrator has no LLM
 * calls of its own; it routes jobs through the LLM agents and
 * deterministic services in sequence and records everything.
 *
 * The job shape is the shared `events.ingested` contract
 * (`IngestedEventPayload`), validated by the consumer before this runs.
 */
/** What the classify stage yields, whether fresh or replayed from a checkpoint. */
interface ClassifiedState {
  eventId: string;
  eventType: import('@hale/types').EventType;
  payload: Record<string, unknown>;
  confidence: number;
  suggestion: import('@hale/types').ClassifierSuggestion;
  /** Teen-content flag from the classifier, persisted on the event (FIX 1) so a
   * crash-resume re-applies the rule-#1 teen-redaction cap with the same value
   * the fresh pass saw. The cap is live on both the fresh and resume paths. */
  teenContent: boolean;
}

/** The classify-stage output the fresh path consumes — produced by the LLM
 * classifier OR, for an accepted village item, deterministically. */
type FreshClassification = Awaited<ReturnType<typeof runClassifier>>;

/**
 * Deterministic classify for an accepted village item (hard-known intent). No
 * LLM call: the suggestion is fixed to add_to_routine at full confidence and the
 * dedupHash matches the live classifier's so a re-accept of the same candidate
 * still dedups. The event payload is the accepted candidate's already-coarse
 * fields (rule #1 — no precise location ever reaches here). teen_content is false
 * (an activity signup is not teen-personal content) and child attribution is null
 * (the accept payload carries no child id).
 */
function classifyAcceptedVillageItem(job: IngestedEventPayload): FreshClassification {
  return {
    eventType: VILLAGE_ACCEPT_EVENT_TYPE,
    payload: job.payload,
    confidence: { score: 1, rationale: 'accepted village item — deterministic add_to_routine' },
    suggestion: { kind: 'autonomous_action', actionType: 'add_to_routine' },
    teenContent: false,
    concernsChildId: null,
    dedupHash: dedupHashFor(job.family_id, job.source, JSON.stringify(job.payload)),
    runMetrics: {
      agentName: 'classifier',
      modelUsed: 'deterministic',
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      latencyMs: 0,
    },
  };
}

/**
 * Deterministic classify for a calendar item that has already ended. No LLM
 * call. The suggestion is ignore at full confidence so the event is recorded
 * (dedup, rule #6) and the pipeline does not draft. Future and in-progress
 * items never reach here.
 */
function classifyEndedCalendarItem(job: IngestedEventPayload): FreshClassification {
  return {
    eventType: 'unclassified',
    payload: job.payload,
    confidence: {
      score: 1,
      rationale: 'calendar item already ended — classifier not called',
    },
    suggestion: { kind: 'ignore' },
    teenContent: false,
    concernsChildId: null,
    dedupHash: dedupHashFor(job.family_id, job.source, JSON.stringify(job.payload)),
    runMetrics: {
      agentName: 'classifier',
      modelUsed: 'deterministic',
      promptTokens: 0,
      completionTokens: 0,
      costUsd: 0,
      latencyMs: 0,
    },
  };
}

/**
 * The payload to store for a classified signal. events.payload holds what the classifier
 * wrote from a redacted copy of the signal, so an id it carried across can be the redacted
 * form, and the Gmail draft path reads a Gmail row's `id` back as the message to reply to.
 * Only an id the classifier already wrote is replaced, and only with Gmail's own.
 */
function withGmailMessageId(
  job: IngestedEventPayload,
  classified: Record<string, unknown>,
): Record<string, unknown> {
  const messageId = job.payload.id;
  return job.source === 'gmail' && typeof messageId === 'string' && 'id' in classified
    ? { ...classified, id: messageId }
    : classified;
}

/**
 * The collaborators the pipeline cannot build for itself: the calendar-invite sender,
 * the Google Calendar writer and the Gmail email sender all live in apps/web (they
 * need the A2 dispatch or the OAuth token vault) and are bound by the web drain.
 * Unbound, the executor names its own absence.
 */
export interface OrchestratorOptions {
  calendarInvites?: CalendarInviteSender;
  /** Google Calendar writes for a placement. Unbound, the executor names the skip. */
  googleCalendar?: GoogleCalendarPlacement;
  /** Approved-email sends from the parent's own Gmail. Unbound, send_email fails loud. */
  sendEmail?: EmailSender;
}

/**
 * The executor deps with the web-bound ports folded in. UNDEFINED when the caller
 * has neither, so the executor resolves its own defaults (including the unwired
 * sender and the unwired Google port) rather than this module deciding for it.
 */
function executorDeps(
  calendarInvites?: CalendarInviteSender,
  googleCalendar?: GoogleCalendarPlacement,
  sendEmail?: EmailSender,
): ExecutorDeps | undefined {
  if (!calendarInvites && !googleCalendar && !sendEmail) return undefined;
  return {
    ...defaultExecutorDeps(),
    ...(calendarInvites ? { sendCalendarInvites: calendarInvites } : {}),
    ...(googleCalendar ? { googleCalendar } : {}),
    ...(sendEmail ? { sendEmail } : {}),
  };
}

export async function runOrchestrator(
  job: IngestedEventPayload,
  opts: OrchestratorOptions = {},
): Promise<void> {
  const familyId = job.family_id;
  const rawContent = JSON.stringify(job.payload);
  const dedupHash = dedupHashFor(familyId, job.source, rawContent);
  logger.debug({ familyId, source: job.source }, 'orchestrator: start');

  // B10 checkpoint/resume: probe by content hash BEFORE the billable classify
  // call. A crash-and-retry reads the stored classification and skips ahead;
  // the classifier never fires twice for the same signal.
  const resume = await loadResumePoint(familyId, dedupHash);

  // Terminal stages: a prior pass already finished routing this event. 'reviewed'
  // is terminal here because it now marks ONLY non-execute outcomes (rejection,
  // a structural gate, below-autonomy-threshold) — an action that qualified for
  // autonomous execution is checkpointed at 'approved_pending_execute' instead,
  // which is RESUMABLE below (FIX 1).
  if (resume && ['reviewed', 'routed', 'actioned', 'ignored', 'failed'].includes(resume.status)) {
    logger.debug(
      { familyId, eventId: resume.eventId, status: resume.status },
      'orchestrator: event already terminal on a prior pass — nothing to resume',
    );
    return;
  }

  // FIX 1 resume: a prior pass approved + autonomy-qualified the action and
  // checkpointed it, then crashed before (or during) the executor send. Re-drive
  // the executor exactly once — the outbound_sends claim dedups a true
  // double-send — and advance the event to its terminal outcome. The rule-#1
  // teen-redaction cap is re-applied inside resumeIntoExecutor using the
  // persisted teen_content, so an autonomous-eligible teen-content action that
  // crashed at the checkpoint is still capped on resume (never reaches executor).
  if (resume && resume.status === 'approved_pending_execute') {
    await resumeIntoExecutor(
      familyId,
      resume.eventId,
      resume.teenContent,
      opts.calendarInvites,
      opts.googleCalendar,
      opts.sendEmail,
    );
    return;
  }

  // Stage-aware family context, loaded once and reused: the classifier reads
  // the context slice + stages (so a teenager family gets the teenager pack, not
  // the default newborn pack), and the rule-#1 teen-redaction cap below reads the
  // same stages. Empty children → ['newborn'] (the conservative default).
  const familyContext = await loadFamilyContext(familyId);
  const stages: FamilyStage[] =
    familyContext.stages.length > 0 ? familyContext.stages : ['newborn'];

  // 1. Classify — skipped on resume, loaded from the checkpointed event instead.
  let classified: ClassifiedState;
  if (resume) {
    if (!resume.suggestion) {
      throw new Error(
        `orchestrator: event ${resume.eventId} checkpointed at '${resume.status}' without a stored suggestion — cannot resume routing`,
      );
    }
    logger.info(
      { familyId, eventId: resume.eventId, status: resume.status },
      'orchestrator: resuming from stored classification (classifier NOT re-run)',
    );
    classified = {
      eventId: resume.eventId,
      eventType: resume.eventType,
      payload: resume.payload,
      confidence: resume.classifierConfidence,
      suggestion: resume.suggestion,
      teenContent: resume.teenContent,
    };
  } else {
    const childNames = familyContext.children.flatMap((child) => (child.name ? [child.name] : []));

    const isAcceptedVillageItem =
      job.source === VILLAGE_SOURCE && job.payload.event_type === VILLAGE_ACCEPT_EVENT_TYPE;
    const skipEndedCalendar =
      !isAcceptedVillageItem &&
      isEnabled('gcal-past-classify-skip', familyId) &&
      job.source === 'gcal' &&
      gcalItemAlreadyEnded(job.payload, new Date());
    if (skipEndedCalendar) {
      logger.info(
        { familyId, source: job.source },
        'orchestrator: ended calendar item skipped the classifier',
      );
    }
    const fresh = isAcceptedVillageItem
      ? classifyAcceptedVillageItem(job)
      : skipEndedCalendar
        ? classifyEndedCalendarItem(job)
        : await runClassifier({
            familyId,
            source: job.source,
            payload: job.payload,
            childNames,
            stages,
            familyContextSlice: familyContext.contextSlice,
          });
    // Child attribution: trust the classifier's concerns_child_id ONLY if it
    // names a real child of this family — a hallucinated or stale id is dropped
    // to null rather than written as a dangling reference. events.child_id is
    // additive + nullable, so null (undeterminable or family-wide) is fine.
    const knownChild = fresh.concernsChildId
      ? familyContext.children.find((c) => c.id === fresh.concernsChildId)
      : undefined;
    const childId = knownChild?.id ?? null;
    // Rule #1 write-site backstop: the classifier's teen_content is a probabilistic
    // signal, never the sole gate. When the event resolves to a known child whose
    // age makes them a teenager (deriveStage boundary 156mo, via stageFromAgeInMonths
    // on the age already loaded here), the stored flag is OR'd to true — so a
    // classify miss can't leak a teen's raw content to the mask/autonomy cap that
    // read this flag.
    const teenContent =
      fresh.teenContent ||
      (knownChild !== undefined && stageFromAgeInMonths(knownChild.ageInMonths) === 'teenager');
    const storedPayload = withGmailMessageId(job, fresh.payload);
    const gmailMessageId = job.payload.id;
    const { eventId, duplicate } = await recordEvent({
      familyId,
      source: job.source,
      sourceExternalId:
        job.source === 'gmail' && typeof gmailMessageId === 'string' && gmailMessageId.length > 0
          ? gmailMessageId
          : undefined,
      eventType: fresh.eventType,
      payload: storedPayload,
      classifierConfidence: fresh.confidence.score,
      // The stored key is the one computed at the top of the run, BEFORE the
      // resume probe read it — so a crash-and-retry probes to this same row.
      dedupHash,
      suggestion: fresh.suggestion,
      teenContent,
      childId,
      classifierMetrics: fresh.runMetrics,
    });

    if (duplicate) {
      logger.debug({ familyId, eventId }, 'orchestrator: duplicate event, skipping downstream');
      return;
    }
    classified = {
      eventId,
      eventType: fresh.eventType,
      payload: storedPayload,
      confidence: fresh.confidence.score,
      suggestion: fresh.suggestion,
      teenContent,
    };
  }

  const eventId = classified.eventId;
  const resumingFromDraft = resume?.status === 'drafted';

  // 3. Route by confidence + suggestion.
  if (classified.confidence < CONFIDENCE_HUMAN_THRESHOLD) {
    logger.info(
      { familyId, eventId, confidence: classified.confidence },
      'orchestrator: low classifier confidence — routed to human queue',
    );
    await recordDrop({
      familyId,
      eventId,
      reason: 'low_confidence',
      detail: { confidence: classified.confidence },
    });
    return;
  }

  if (classified.suggestion.kind === 'ignore' || classified.suggestion.kind === 'surface_only') {
    logger.debug(
      { familyId, eventId, kind: classified.suggestion.kind },
      'orchestrator: classifier routed to digest only',
    );
    return;
  }

  if (classified.suggestion.kind === 'needs_human') {
    logger.info({ familyId, eventId }, 'orchestrator: classifier flagged needs_human');
    await recordDrop({
      familyId,
      eventId,
      reason: 'needs_human',
      detail: { suggestion: classified.suggestion.kind },
    });
    return;
  }

  if (classified.suggestion.kind !== 'autonomous_action') {
    logger.debug(
      { familyId, eventId },
      'orchestrator: classifier did not suggest autonomous action',
    );
    return;
  }

  const actionType = classified.suggestion.actionType as ActionType;
  if (!KNOWN_ACTION_TYPES.has(actionType)) {
    logger.warn(
      { familyId, eventId, actionType },
      'orchestrator: classifier proposed unknown action_type — routed to human queue',
    );
    await recordDrop({
      familyId,
      eventId,
      reason: 'unknown_action_type',
      detail: { actionType },
    });
    return;
  }

  // 4. Draft — skipped if a prior pass already drafted (resume from `drafted`).
  // The autonomy threshold gates *execution*, not drafting; drafting runs for
  // everything ≥ HUMAN_THRESHOLD to populate /drafts.
  let draft: DraftedAction;
  let actionId: string;
  if (resumingFromDraft) {
    const existing = await loadActionForEvent(eventId);
    if (!existing) {
      throw new Error(
        `orchestrator: event ${eventId} at 'drafted' but no action row found — cannot resume`,
      );
    }
    actionId = existing.actionId;
    draft = {
      id: existing.actionId,
      eventId,
      familyId,
      actionType: existing.actionType,
      payload: existing.payload,
      draftConfidence: classified.confidence,
      rationale: 'resumed from stored draft',
      recipientVisibility: 'internal_only',
      draftedAt: new Date().toISOString(),
      commitsParentToEnrollmentBookingOrPayment:
        existing.payload.commits_parent_to_enrollment_booking_or_payment === true,
    };
    logger.info({ familyId, eventId, actionId }, 'orchestrator: resuming from stored draft');
  } else {
    // add_to_routine is a deterministic, internal-only routine pin built from the
    // already-known accepted-candidate payload (title/kind/summary) — there is
    // nothing for the drafter to compose, so we skip its LLM call rather than
    // prompt for content we already have. Every other action type drafts via the
    // LLM as before. Both feed the same recordAction (and therefore the same
    // reviewer → autonomy-gate spine).
    let drafterMetrics: AgentRunMetrics;
    if (actionType === 'add_to_routine') {
      // Stamp a deterministic action_hash so the reviewer's REQUIRED check
      // check_action_idempotency has a real key to verify (ISSUE-5): without it
      // the check errored → coverage failed → every accepted item was flagged and
      // silently stuck. Keyed on the accepted candidate so a re-accept dedups.
      const candidateId =
        typeof classified.payload.candidate_id === 'string'
          ? classified.payload.candidate_id
          : eventId;
      draft = {
        id: crypto.randomUUID(),
        eventId,
        familyId,
        actionType,
        payload: {
          ...classified.payload,
          action_hash: computeActionHash(familyId, actionType, candidateId),
        },
        draftConfidence: classified.confidence,
        rationale: 'accepted village item pinned to routine',
        recipientVisibility: 'internal_only',
        draftedAt: new Date().toISOString(),
      };
      drafterMetrics = {
        agentName: 'drafter',
        modelUsed: 'deterministic',
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        latencyMs: 0,
      };
    } else {
      // The drafter consults the family's longitudinal memory for context
      // (voice, routines, preferences). An empty slice {facts:[],episodes:[]}
      // is passed through as-is so a memory-less family drafts gracefully —
      // never null-masked.
      const slice = await getMemorySlice(familyId);
      const drafted = await runDrafter({
        familyId,
        source: job.source,
        event: { eventId, eventType: classified.eventType, payload: classified.payload },
        actionType,
        memorySlice: { relevantFacts: slice.facts, relevantEpisodes: slice.episodes },
      });
      draft = drafted.draft;
      drafterMetrics = drafted.runMetrics;
    }

    // The flag rides the stored payload so a resume from `drafted` still sees it.
    // The executor reads to/subject/body and leaves this key alone.
    if (draft.commitsParentToEnrollmentBookingOrPayment === true) {
      draft = {
        ...draft,
        payload: {
          ...draft.payload,
          commits_parent_to_enrollment_booking_or_payment: true,
        },
      };
    }

    // recordAction advances the event to 'drafted' inside its own transaction
    // (FIX 2 atomic fold) — no separate markEventStage('drafted') needed.
    const recorded = await recordAction({
      familyId,
      eventId,
      actionType: draft.actionType,
      payload: draft.payload,
      drafterMetrics,
    });
    actionId = recorded.actionId;
  }

  // 5. Review
  // The reviewer's check_action_idempotency excludes the action UNDER REVIEW by
  // id (ISSUE-5b self-match). recordAction mints a fresh DB id (defaultRandom),
  // which differs from the drafter's transient draft.id — so the reviewer must
  // see the PERSISTED id, or the exclusion misses and the draft matches itself.
  draft = { ...draft, id: actionId ?? draft.id };
  const reviewed = await runReviewer({ familyId, draft });
  const verdict = reviewed.verdict;
  await recordReviewerVerdict({ actionId, verdict, reviewerMetrics: reviewed.runMetrics });

  // FIX 1: 'reviewed' is marked ONLY for outcomes that do NOT execute (a
  // rejection, a structural gate, or below-autonomy-threshold) — those are
  // terminal on resume. The execute path checkpoints 'approved_pending_execute'
  // instead, so a crash in the execute window is re-driven, not dropped.

  if (verdict.kind !== 'approve') {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, verdict: verdict.kind, rationale: verdict.rationale },
      'orchestrator: reviewer did not approve — surfaced to user',
    );
    await recordReviewerRejection({
      familyId,
      actionId,
      verdictKind: verdict.kind,
      rationale: verdict.rationale,
    });
    return;
  }

  if (autonomyDeniedForKind(draft.actionType)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, actionType: draft.actionType },
      'orchestrator: action kind is never autonomous (booking, registration, paying) — drafted for approval',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'autonomy_denied_kind',
      detail: {},
    });
    return;
  }

  if (classified.confidence < CONFIDENCE_AUTONOMY_THRESHOLD) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, confidence: classified.confidence },
      'orchestrator: reviewer approved but confidence below autonomy threshold — drafted for approval',
    );
    return;
  }

  // Rule #1 teen-redaction cap — a HARD structural cap that overrides the model:
  // a family with a teenager + a teen-content event never auto-executes,
  // regardless of suggestion. Reuses the `stages` loaded once above (same source
  // the classifier was given), so the model's pack and this cap can't disagree.
  if (teenRedactionCapApplies(stages, classified.teenContent)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, actionType: draft.actionType },
      'orchestrator: teen-content event in a family with a teenager — hard-capped to drafted_for_approval',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'teen_redaction',
      detail: { stages },
    });
    return;
  }

  // VIL-719 — the three-tier ask policy. An ask-first action (money, a registration or a
  // booking, a third party, another person's information, or the drafter's commitment
  // reading) never runs on its own, whatever the streak and the opt-in say: it waits as a
  // draft for the parent's recorded yes. Pure tightening. After the teen cap, so a teenager's
  // private content keeps its own reason and trail line.
  if (askPolicyTiersEnabled(familyId)) {
    const facts = storedAskFacts(draft);
    if (askTierFor(draft.actionType, facts) === 'ask_first') {
      await markEventStage(familyId, eventId, 'reviewed');
      logger.info(
        { familyId, actionId, actionType: draft.actionType },
        'orchestrator: ask policy puts this action in ask first — drafted for approval',
      );
      await recordActionGate({
        familyId,
        actionId,
        actionType: draft.actionType,
        reason: 'ask_first',
        detail: askFirstDetail(draft.actionType, facts),
      });
      return;
    }
  }

  // Rule #4 — the 7-day observe window. A family younger than the window NEVER
  // auto-executes; everything is drafted for approval.
  const familyCreatedAt = await loadFamilyCreatedAt(familyId);
  if (withinObservationWindow(familyCreatedAt)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, familyCreatedAt },
      'orchestrator: family inside 7-day observe window — drafted for approval (not autonomous)',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'observation_window',
      detail: { familyCreatedAt: familyCreatedAt.toISOString() },
    });
    return;
  }

  // Rule #4 — the per-action-type 5-streak, counted per parent. Autonomy of an action
  // type unlocks only after one parent's own ≥5 consecutive most-recent approvals of it.
  const standing = await loadAutonomyStanding(familyId, draft.actionType);
  if (!standing.some((parent) => parent.streakReached)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, actionType: draft.actionType },
      'orchestrator: action type has not reached the 5-streak unlock — drafted for approval',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'streak',
      detail: { required: 5 },
    });
    return;
  }

  // G1 (VIL-222) — per-action-type autonomy OPT-IN. The 5-streak proves Hale is
  // reliable at this action type; this gate proves that same parent's grant for it is
  // live (a standing consent_records opt-in). One parent must hold both before Hale
  // acts unprompted (rule #4). Pure tightening: it can only hold an action for
  // approval, never make a family more autonomous. The grant is written by the
  // parent's own approval that completes their streak (recordHumanApproval); either
  // parent's switch-off ends it.
  if (!standing.some((parent) => parent.streakReached && parent.optedIn)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, actionType: draft.actionType },
      'orchestrator: action type not opted into autonomy — drafted for approval',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'autonomy_not_opted_in',
      detail: { consentType: 'autonomous_action_class', consentScope: draft.actionType },
    });
    return;
  }

  // Rule #5 — cross-parent consent. For an action type that touches both
  // parents' data, a co-parent's presence requires an active consent record;
  // missing → never autonomous. No co-parent → single-parent household, proceeds.
  if (isCrossParentActionType(draft.actionType)) {
    const consent = await loadCrossParentConsent(familyId, draft.actionType);
    if (consent.hasCoParent && !consent.coParentConsentGranted) {
      await markEventStage(familyId, eventId, 'reviewed');
      logger.info(
        { familyId, actionId, actionType: draft.actionType },
        'orchestrator: cross-parent action without co-parent consent — drafted for approval',
      );
      await recordActionGate({
        familyId,
        actionId,
        actionType: draft.actionType,
        reason: 'cross_parent_consent',
        detail: { hasCoParent: true, coParentConsentGranted: false },
      });
      return;
    }
  }

  // Enrollment, a booking, or a payment is never autonomous, whatever the streak
  // and the opt-in say. The parent's tap is executeApprovedAction, which does not
  // re-apply this gate.
  if (commitsParentToEnrollmentBookingOrPayment(draft)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, actionType: draft.actionType },
      'orchestrator: reply commits the parent to enrollment, booking, or payment — held for their tap',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'parent_commitment',
      detail: { commitsParentToEnrollmentBookingOrPayment: true },
    });
    return;
  }

  if (!autonomousExecuteEnabled(familyId)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, actionType: draft.actionType },
      'orchestrator: autonomous execute lane off — drafted for approval',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'lane_off',
      detail: { lane: AUTONOMOUS_EXECUTE_ENV },
    });
    return;
  }

  // The turn-on text has to have been delivered before Hale does the kind, including
  // when quiet hours held it overnight. The lane being on is not that text.
  if (!(await autonomyTurnOnDelivered(familyId, draft.actionType))) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, actionId, actionType: draft.actionType },
      'orchestrator: turn-on text not delivered — drafted for approval',
    );
    await recordActionGate({
      familyId,
      actionId,
      actionType: draft.actionType,
      reason: 'autonomy_notice_pending',
      detail: { consentType: 'autonomous_action_class', consentScope: draft.actionType },
    });
    return;
  }

  // Mint BEFORE the checkpoint: minting can throw (coverage/result gate, hard
  // rules #3 + #7), and a throw here must NOT leave a phantom
  // 'approved_pending_execute' that resume would re-drive.
  const approved = mintApprovedAction(draft, verdict, coverageSatisfiedWithResults);

  // FIX 1: the resumable pre-executor checkpoint. A crash after this and before
  // recordExecution leaves the event here; the redelivery re-drives the executor.
  await markEventStage(familyId, eventId, 'approved_pending_execute');
  await executeAndRecord(
    familyId,
    eventId,
    actionId,
    approved,
    opts.calendarInvites,
    opts.googleCalendar,
    null,
    opts.sendEmail,
  );
}

/**
 * Runs the executor for a minted, autonomy-qualified action and advances the
 * event to its terminal outcome ('actioned' on success, 'failed' otherwise).
 * Shared by the live path and the FIX 1 resume path so both record identically.
 * The outbound_sends claim inside the executor is the true double-send guard;
 * this advances the event status so resume sees a terminal state next time.
 */
async function executeAndRecord(
  familyId: string,
  eventId: string,
  actionId: string,
  approved: ApprovedAction,
  calendarInvites?: CalendarInviteSender,
  googleCalendar?: GoogleCalendarPlacement,
  actorUserId?: string | null,
  sendEmail?: EmailSender,
): Promise<void> {
  const policyOn = askPolicyTiersEnabled(familyId);
  const reach: GoogleWriteReach =
    policyOn && !actorUserId ? await googleWriteReach(familyId, approved, googleCalendar) : 'clear';
  const writesAnotherParentsCalendar = reach !== 'clear';
  const facts: AskFacts = { ...storedAskFacts(approved), writesAnotherParentsCalendar };
  const askTier = policyOn ? askTierFor(approved.actionType, facts) : null;
  // VIL-719 — the door for the autonomous pass, a resume, and a parent's tap that landed on
  // an autonomous checkpoint: an ask-first action runs only on a recorded yes, the
  // `action.approved_by_human` row. It cannot refuse a lane calling executeApprovedAction,
  // which writes that row itself from the approvedBy it was given, so each such lane must
  // enforce the tier before calling (team-schedule does, in calendarKindAutonomous).
  // Refused, it goes back to the parent as a draft (`reviewed`), never into the failed
  // bucket. Every other gate has already cleared a calendar kind, so a write to another
  // parent's calendar is held here, the first point that knows whose calendar it is; that
  // hold is expected, not a backstop.
  if (askTier === 'ask_first' && (await loadHumanApprover(actionId)) === null) {
    await markEventStage(familyId, eventId, 'reviewed');
    if (writesAnotherParentsCalendar) {
      logger.info(
        { familyId, actionId, actionType: approved.actionType },
        "orchestrator: Google write would land on another parent's calendar — drafted for approval",
      );
    } else {
      logger.error(
        { familyId, actionId, actionType: approved.actionType },
        'orchestrator: ask-first action reached the executor with no recorded yes — held for approval, not executed',
      );
    }
    await recordActionGate({
      familyId,
      actionId,
      actionType: approved.actionType,
      reason: 'ask_first',
      detail: {
        ...askFirstDetail(approved.actionType, facts),
        ...(reach === 'unread' ? { calendarOwnerUnread: true } : {}),
        ...(writesAnotherParentsCalendar ? {} : { backstop: true }),
      },
    });
    return;
  }
  const decision = {
    source: actorUserId ? ('human' as const) : ('autonomous' as const),
    reason: approved.verdict.rationale,
    ...(askTier !== null ? { askTier } : {}),
  };
  try {
    const execution = await runExecutor(
      { familyId, approved, actorUserId: actorUserId ?? null },
      executorDeps(calendarInvites, googleCalendar, sendEmail),
    );
    await recordExecution({ actionId, result: execution.detail, ok: execution.ok, decision });
    await markEventStage(familyId, eventId, execution.ok ? 'actioned' : 'failed');
    logger.info({ familyId, actionId, ok: execution.ok }, 'orchestrator: action executed');
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown executor error';
    logger.error({ familyId, actionId, err }, 'orchestrator: executor failed');
    await recordExecution({ actionId, result: { error: message }, ok: false, decision });
    await markEventStage(familyId, eventId, 'failed');
  }
}

/**
 * FIX 1 resume: re-drive a crashed-mid-execute action. Loads the persisted
 * draft + approved verdict, re-mints the ApprovedAction (the stored tool-result
 * `ok` flags re-gate it exactly as the original pass), and runs the executor.
 * The outbound_sends claim guarantees the provider is hit at most once.
 *
 * Before re-driving, the rule-#1 teen-redaction cap is re-applied with the
 * PERSISTED teen_content + the family's current stages — a hard structural cap
 * that overrides a stale checkpoint. A teen-content action in a teenager family
 * that reached this checkpoint (e.g. a checkpoint written before the cap was
 * wired) is held back to drafted_for_approval, NOT executed.
 */
async function resumeIntoExecutor(
  familyId: string,
  eventId: string,
  teenContent: boolean,
  calendarInvites?: CalendarInviteSender,
  googleCalendar?: GoogleCalendarPlacement,
  sendEmail?: EmailSender,
): Promise<void> {
  const existing = await loadActionForEvent(eventId);
  if (!existing) {
    throw new Error(
      `orchestrator: event ${eventId} at 'approved_pending_execute' but no action row found`,
    );
  }

  const familyContext = await loadFamilyContext(familyId);
  const stages: FamilyStage[] =
    familyContext.stages.length > 0 ? familyContext.stages : ['newborn'];
  if (teenRedactionCapApplies(stages, teenContent)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, eventId, actionId: existing.actionId, actionType: existing.actionType },
      'orchestrator: teen-content event at approved_pending_execute in a family with a teenager — re-capped on resume (executor not reached)',
    );
    await recordActionGate({
      familyId,
      actionId: existing.actionId,
      actionType: existing.actionType,
      reason: 'teen_redaction',
      detail: { stages, resumed: true },
    });
    return;
  }

  // A checkpoint is either an autonomous pass's or a human approval's claim; only the
  // autonomous one is held for a denied kind, so a parent's approval is never rewound.
  const humanApprover = await loadHumanApprover(existing.actionId);
  if (humanApprover === null && autonomyDeniedForKind(existing.actionType)) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, eventId, actionId: existing.actionId, actionType: existing.actionType },
      'orchestrator: never-autonomous action kind at approved_pending_execute with no human approval — re-gated on resume (executor not reached)',
    );
    await recordActionGate({
      familyId,
      actionId: existing.actionId,
      actionType: existing.actionType,
      reason: 'autonomy_denied_kind',
      detail: { resumed: true },
    });
    return;
  }

  // VIL-719 — an ask-first action checkpointed by an autonomous pass (before the policy was
  // on, or across the flip) goes back to the parent rather than to the executor.
  if (humanApprover === null && askPolicyTiersEnabled(familyId)) {
    const facts = storedAskFacts(existing);
    if (askTierFor(existing.actionType, facts) === 'ask_first') {
      await markEventStage(familyId, eventId, 'reviewed');
      logger.info(
        { familyId, eventId, actionId: existing.actionId, actionType: existing.actionType },
        'orchestrator: ask-first action at approved_pending_execute with no recorded yes — re-gated on resume (executor not reached)',
      );
      await recordActionGate({
        familyId,
        actionId: existing.actionId,
        actionType: existing.actionType,
        reason: 'ask_first',
        detail: { ...askFirstDetail(existing.actionType, facts), resumed: true },
      });
      return;
    }
  }

  if (humanApprover === null && !(await autonomyTurnOnDelivered(familyId, existing.actionType))) {
    await markEventStage(familyId, eventId, 'reviewed');
    logger.info(
      { familyId, eventId, actionId: existing.actionId, actionType: existing.actionType },
      'orchestrator: turn-on text not delivered — re-gated on resume (executor not reached)',
    );
    await recordActionGate({
      familyId,
      actionId: existing.actionId,
      actionType: existing.actionType,
      reason: 'autonomy_notice_pending',
      detail: { resumed: true },
    });
    return;
  }

  const verdict = await loadApprovedVerdictForAction(existing.actionId);
  if (!verdict || verdict.kind !== 'approve') {
    throw new Error(
      `orchestrator: action ${existing.actionId} at 'approved_pending_execute' has no stored approve verdict`,
    );
  }
  const draft: DraftedAction = {
    id: existing.actionId,
    eventId,
    familyId,
    actionType: existing.actionType,
    payload: existing.payload,
    draftConfidence: CONFIDENCE_AUTONOMY_THRESHOLD,
    rationale: 'resumed from approved_pending_execute checkpoint',
    recipientVisibility: 'internal_only',
    draftedAt: new Date().toISOString(),
  };
  logger.info(
    { familyId, eventId, actionId: existing.actionId },
    'orchestrator: resuming approved_pending_execute into executor',
  );
  const approved = mintApprovedAction(draft, verdict, coverageSatisfiedWithResults);
  await executeAndRecord(
    familyId,
    eventId,
    existing.actionId,
    approved,
    calendarInvites,
    googleCalendar,
    humanApprover,
    sendEmail,
  );
}

/**
 * Injectable seams for the human-approve execution path, so the control flow is
 * unit-testable without a live DB/executor/queue. Defaults bind to the real
 * memory-writer + the orchestrator's own mint+execute machinery.
 */
export interface ExecuteApprovedDeps {
  loadAction: typeof loadActionForApproval;
  /** The web-bound invite sender, threaded to the executor. Absent ⇒ the executor's
   * own {@link unwiredCalendarInvites}, which names itself in the execution detail. */
  calendarInvites?: CalendarInviteSender;
  /** Google Calendar writes. Absent ⇒ the executor's unwired port (`not_configured`). */
  googleCalendar?: GoogleCalendarPlacement;
  /** Gmail sends for approved email. Absent ⇒ the executor's unwired sender (fails loud). */
  sendEmail?: EmailSender;
  loadConsent: typeof loadCrossParentConsent;
  recordApproval: typeof recordHumanApproval;
  recordGate: typeof recordActionGate;
  /** VIL-357 · the reviewer's window check, re-run against the REAL execution instant. */
  checkWindow: (familyId: string, at: Date) => Promise<{ withinWindow: boolean; detail: unknown }>;
  execute: typeof executeAndRecord;
  log: Pick<typeof logger, 'info' | 'warn'>;
}

export function defaultExecuteApprovedDeps(): ExecuteApprovedDeps {
  return {
    loadAction: loadActionForApproval,
    loadConsent: loadCrossParentConsent,
    recordApproval: recordHumanApproval,
    recordGate: recordActionGate,
    checkWindow: async (familyId, at) => {
      const result = await invokeReviewerTool('check_action_time_window', {
        familyId,
        proposedExecutionAt: at.toISOString(),
      });
      const within = (result.result as { withinWindow?: unknown } | null)?.withinWindow === true;
      return { withinWindow: result.ok && within, detail: result.result };
    },
    execute: executeAndRecord,
    log: logger,
  };
}

/**
 * Drives a HUMAN-approved drafted action into execution (definition-of-done
 * box 3, worker half — the consumer of the actions.approved contract).
 *
 * Preconditions, both required (a non-approved or already-executed action must
 * never execute here): the action is still 'drafted_for_approval' AND it carries
 * a stored reviewer 'approve' verdict whose tool results re-gate the mint exactly
 * as the autonomous path does (hard rules #3 + #7, via coverageSatisfiedWithResults
 * inside mintApprovedAction). A failed precondition logs and drops — never throws,
 * never executes (a queue throw would only spin pg-boss's retry on a payload that
 * can't become valid).
 *
 * CONSENT BOUNDARY (hard rule #5): a human's approval IS the override for the
 * AUTONOMY gates (streak / 7-day window / confidence / the execute lane) —
 * that is the entire point of L2 "draft → human approves → execute". Those gates
 * decide whether HALE may act on its own; once a parent says "yes, send it", they
 * no longer apply. Cross-parent consent is NOT an autonomy gate — it is a separate
 * legal requirement that BOTH parents authorize Hale to act on their jointly-held
 * child's data. One parent's approval cannot waive the other parent's consent, so
 * this gate is re-checked here and a missing co-parent consent REFUSES execution
 * (audited action.gated.cross_parent_consent), even with a valid human approval.
 */
export async function executeApprovedAction(
  input: { actionId: string; familyId: string; approvedBy: string; policyVersion: string },
  deps: ExecuteApprovedDeps = defaultExecuteApprovedDeps(),
): Promise<void> {
  const { actionId, familyId, approvedBy, policyVersion } = input;

  const action = await deps.loadAction(actionId);
  if (!action) {
    deps.log.warn({ familyId, actionId }, 'actions.approved: action not found — dropping');
    return;
  }
  if (action.userVisibleState !== 'drafted_for_approval') {
    deps.log.warn(
      { familyId, actionId, userVisibleState: action.userVisibleState },
      'actions.approved: action not in drafted_for_approval (already executed or held) — dropping',
    );
    return;
  }
  if (!action.verdict) {
    deps.log.warn(
      { familyId, actionId },
      'actions.approved: action has no stored approve verdict — dropping',
    );
    return;
  }

  // Hard rule #5 — the one gate a human approval CANNOT override (see the
  // CONSENT BOUNDARY note above). Re-checked at approval time, not just at draft
  // time, because the co-parent may have signed up between draft and approval.
  if (isCrossParentActionType(action.actionType)) {
    const consent = await deps.loadConsent(familyId, action.actionType);
    if (consent.hasCoParent && !consent.coParentConsentGranted) {
      deps.log.warn(
        { familyId, actionId, actionType: action.actionType },
        'actions.approved: cross-parent action without co-parent consent — refused (human approval cannot waive two-parent consent)',
      );
      await deps.recordGate({
        familyId,
        actionId,
        actionType: action.actionType,
        reason: 'cross_parent_consent',
        detail: { hasCoParent: true, coParentConsentGranted: false, approvedBy },
      });
      return;
    }
  }

  // VIL-357 · the reviewer judged the window at DRAFT time. The parent may approve hours
  // later, so the window is re-judged against the instant this would actually run. The
  // draft-time verdict stays as the receipt of what was proposed; outside the window
  // nothing executes and the action stays drafted for a later approval.
  const executeAt = new Date();
  const window = await deps.checkWindow(familyId, executeAt);
  if (!window.withinWindow) {
    deps.log.warn(
      { familyId, actionId, actionType: action.actionType },
      'actions.approved: approval landed outside the action window — not executed',
    );
    await deps.recordGate({
      familyId,
      actionId,
      actionType: action.actionType,
      reason: 'outside_time_window',
      detail: { approvedBy, executeAt: executeAt.toISOString(), window: window.detail },
    });
    return;
  }

  const draft: DraftedAction = {
    id: actionId,
    eventId: action.eventId,
    familyId,
    actionType: action.actionType,
    payload: action.payload,
    draftConfidence: CONFIDENCE_HUMAN_THRESHOLD,
    rationale: 'human-approved drafted action',
    recipientVisibility: 'internal_only',
    draftedAt: new Date().toISOString(),
  };

  // Re-mint BEFORE recording the approval/checkpoint: a coverage/result failure
  // must throw before any 'approved_pending_execute' state is written.
  const approved = mintApprovedAction(draft, action.verdict, coverageSatisfiedWithResults);

  // Record WHO approved (PIPEDA right-to-access) and advance to the resumable
  // pre-executor checkpoint atomically. The record is a CLAIM (audit P1-4): the
  // conditional UPDATE inside recordHumanApproval admits exactly one delivery, so a
  // duplicate cannot write a second "the parent approved this" audit row or regress a
  // finished event back to the checkpoint. Both refused worlds are named outcomes:
  //  - the event sits AT the checkpoint → a prior attempt claimed it and died before
  //    finishing (or is mid-flight) — re-drive the executor, exactly as the autonomous
  //    path's resume does; the true double-send guards are the executor's own
  //    effect-level claims (outbound_sends, the calendar placement claim).
  //  - any other status → execution already finished — dropping is the only honest act.
  const approval = await deps.recordApproval({
    familyId,
    eventId: action.eventId,
    actionId,
    approvedBy,
    policyVersion,
  });
  if (!approval.claimed) {
    if (approval.eventStatus !== 'approved_pending_execute') {
      deps.log.warn(
        { familyId, actionId, eventStatus: approval.eventStatus },
        'actions.approved: approval already recorded and execution finished — dropping duplicate delivery',
      );
      return;
    }
    deps.log.warn(
      { familyId, actionId, eventStatus: approval.eventStatus },
      'actions.approved: approval already claimed at the pre-executor checkpoint — resuming into executor',
    );
  } else {
    deps.log.info(
      {
        familyId,
        actionId,
        approvedBy,
        actionType: action.actionType,
        autonomy: approval.autonomy.outcome,
      },
      'actions.approved: human-approved action driving into execution',
    );
  }
  await deps.execute(
    familyId,
    action.eventId,
    actionId,
    approved,
    deps.calendarInvites,
    deps.googleCalendar,
    approvedBy,
    deps.sendEmail,
  );
}
