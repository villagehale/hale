/**
 * Reviewer verification tools — Zod-typed input/output schemas.
 *
 * The Reviewer agent MUST invoke relevant tools and the route handlers
 * MUST validate inputs/outputs against these schemas. This prevents
 * hallucinated tool args from triggering real-world actions.
 */
import type { ActionType } from '@hale/types';
import { z } from 'zod';

export {
  type PolicyQueueCreator,
  type QueueCreateOptions,
  type QueuePolicySpec,
  type QueueRetryPolicy,
  createQueueWithPolicy,
} from './queue-policy';

export {
  ACTION_CLASSES,
  ACTION_CLASSES_BY_KIND,
  ASK_TIERS,
  ASK_TIER_BY_CLASS,
  type ActionClass,
  type AskFacts,
  type AskTier,
  actionClassesFor,
  askTierFor,
  isAskPolicyKind,
  strictestAskTier,
} from './ask-policy';

// ─────────────────────────────────────────────────────────────────────────────
// events.ingested — the pg-boss payload contract between apps/web (producer)
// and apps/worker (consumer). Defined once here so a field rename on either
// side fails at compile time (via IngestedEventPayload) and at runtime (via
// safeParse in the consumer), instead of failing silently.
// ─────────────────────────────────────────────────────────────────────────────
export const ingestedEventPayloadSchema = z.object({
  family_id: z.string().uuid(),
  source: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  received_at: z.string().datetime(),
});
export type IngestedEventPayload = z.infer<typeof ingestedEventPayloadSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// actions.approved — the async contract for a human approving a drafted action.
// The web app enqueues it from the approve route; the worker consumes it and
// drives the action into execution. Carrying approvedBy keeps the audit trail
// answering "which parent approved this" (PIPEDA right-to-access).
// ─────────────────────────────────────────────────────────────────────────────
export const approvedActionPayloadSchema = z.object({
  action_id: z.string().uuid(),
  family_id: z.string().uuid(),
  approved_by: z.string().min(1),
  approved_at: z.string().datetime(),
});
export type ApprovedActionPayload = z.infer<typeof approvedActionPayloadSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// village.rerank — the async contract for re-materializing a family's feed rank.
// Enqueued (by discovery, endorse, and a cold read) whenever a family's candidate
// set may have changed; the drain consumes it and runs the ranker in the
// BACKGROUND so the ~25s model call never lands in the home-page request path.
// Carries only the family id — the candidates and their order are read from / are
// written to Postgres, so nothing precise (rule #1) crosses the queue.
// ─────────────────────────────────────────────────────────────────────────────
export const rerankJobPayloadSchema = z.object({
  family_id: z.string().uuid(),
});
export type RerankJobPayload = z.infer<typeof rerankJobPayloadSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// deep.research — the async contract for keeping an activity promise AT QUESTION
// TIME rather than a day later.
//
// A coach turn that names a place and promises to come back writes the promise to
// the MEM-10 ledger and enqueues this. The drain runs it within the minute: three
// concurrent research legs, an Opus synthesis, an adversarial refutation, and a
// second text.
//
// POINTERS ONLY, and here that is not merely the convention. Everything the job
// needs — the de-identified subject, the child it is about, the message that
// carried the promise — is on the `agent_commitments` row the id points at, and
// re-reading it is what makes a redelivery safe: a promise fulfilled between the
// enqueue and the run is no longer open, so the handler drops rather than texting
// a parent twice. A payload carrying the subject would carry a parent's own words
// across a queue for no benefit (rule #1).
// ─────────────────────────────────────────────────────────────────────────────
export const deepResearchPayloadSchema = z.object({
  commitment_id: z.string().uuid(),
  family_id: z.string().uuid(),
});
export type DeepResearchPayload = z.infer<typeof deepResearchPayloadSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// F11 · The Sunday Loop (VIL-213 · A2): the channel.send queue payload — one loop
// message to dispatch. The dispatch resolves the parent's prefs/consent/timezone
// from Postgres, so the payload carries ids + a structured (already-safe) payload
// object, never a rendered child-data body (rule #1).
// ─────────────────────────────────────────────────────────────────────────────
export const channelSendJobPayloadSchema = z.object({
  templateKey: z.string().min(1),
  familyId: z.string().uuid(),
  parentUserId: z.string().uuid(),
  category: z.enum(['reminder', 'approval', 'alert']),
  urgency: z.enum(['normal', 'time_sensitive']),
  payload: z.record(z.unknown()),
  dedupeKey: z.string().optional(),
  relatedActionId: z.string().uuid().optional(),
  relatedConversationId: z.string().uuid().optional(),
  deepLink: z.string().optional(),
  // The PINNED delivery leg (LoopMessage.channel), for a message whose content exists
  // on one channel or whose recipient holds one. Absent = the recipient's loop_channel.
  //
  // It was missing here while `LoopMessage` carried it, which made the pin expressible
  // in the domain and unrepresentable on the wire: zod stripped it, and a queued message
  // silently took the recipient's default leg instead. That is invisible for a parent who
  // has both addresses and fatal for one who does not — a texted caregiver has
  // `users.email = null`, so the dropped pin routed their schedule to the email adapter
  // and produced a `no_address` failure every week instead of a text.
  channel: z.enum(['sms']).optional(),
});
export type ChannelSendJobPayload = z.infer<typeof channelSendJobPayloadSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// F14 · channel.message.received (VIL-214 · A3 produces, VIL-220 · C1 consumes):
// one inbound text from a parent whose family is already past intake.
//
// It carries POINTERS ONLY — no body, no phone number. The text itself is already
// on the `channel_messages` row named by `channel_message_id`, and the router
// reads it from there, so a parent's words never sit in a queue table, a job
// payload, or a drain log line (rule #1). `provider_message_id` rides along as
// the idempotency key the ledger dedupes on.
// ─────────────────────────────────────────────────────────────────────────────
export const channelMessageReceivedPayloadSchema = z.object({
  family_id: z.string().uuid(),
  parent_user_id: z.string().uuid(),
  channel_message_id: z.string().uuid(),
  provider_message_id: z.string().min(1),
  received_at: z.string().datetime(),
  // Whether the text arrived in a group chat, as the door saw it. The row cannot say, so
  // the door's bit rides here. Optional because a job queued before it existed, or
  // re-driven by the reconciler from the row alone, does not carry it.
  in_group: z.boolean().optional(),
  // True when the door's opt-out read could not read this text, so it may be a stop: the
  // router moves no sign-up ask on that turn. Optional because a job queued before it
  // existed does not carry it; such a job runs as before, guarded by the door's hold row.
  opt_out_unread: z.boolean().optional(),
  // The prod-text-gate candidate. Absent on a parent's job, which any deployment
  // may claim. A drain whose id does not match leaves the job for that candidate.
  gate_deployment_id: z.string().min(1).optional(),
});
export type ChannelMessageReceivedPayload = z.infer<typeof channelMessageReceivedPayloadSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// check_calendar_conflict
// ─────────────────────────────────────────────────────────────────────────────
export const calendarConflictInput = z.object({
  familyId: z.string().uuid(),
  startsAt: z.string().datetime(),
  durationMinutes: z.number().int().positive(),
});
/**
 * Deliberately no `title` (VIL-270): the reviewer is a third-party model, this check is
 * FORCED on every calendar draft, and a verdict about a TIME COLLISION needs the window
 * and the id — never the words. Returning the overlapping rows' titles put a private
 * sibling event in front of Anthropic on a draft that had nothing to do with it, with no
 * teen or sensitive filter anywhere on the path.
 */
export const calendarConflictOutput = z.object({
  hasConflict: z.boolean(),
  conflictingEvents: z.array(
    z.object({
      id: z.string(),
      startsAt: z.string().datetime(),
      endsAt: z.string().datetime(),
    }),
  ),
});
export type CalendarConflictInput = z.infer<typeof calendarConflictInput>;
export type CalendarConflictOutput = z.infer<typeof calendarConflictOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_vaccine_schedule — Health Canada / CDC
// ─────────────────────────────────────────────────────────────────────────────
export const vaccineScheduleInput = z.object({
  childId: z.string().uuid(),
  vaccineType: z.string(),
  proposedDate: z.string().datetime(),
});
export const vaccineScheduleOutput = z.object({
  onSchedule: z.boolean(),
  expectedWindow: z
    .object({
      earliestDate: z.string().datetime(),
      latestDate: z.string().datetime(),
    })
    .optional(),
  rationale: z.string(),
});
export type VaccineScheduleInput = z.infer<typeof vaccineScheduleInput>;
export type VaccineScheduleOutput = z.infer<typeof vaccineScheduleOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_spending_cap
// ─────────────────────────────────────────────────────────────────────────────
export const spendingCapInput = z.object({
  familyId: z.string().uuid(),
  amountUsd: z.number().nonnegative(),
  category: z.string(),
});
export const spendingCapOutput = z.object({
  withinLimits: z.boolean(),
  exceededCap: z
    .enum(['per_action', 'per_day', 'per_month', 'category_requires_approval'])
    .optional(),
  limitUsd: z.number().optional(),
  rationale: z.string(),
});
export type SpendingCapInput = z.infer<typeof spendingCapInput>;
export type SpendingCapOutput = z.infer<typeof spendingCapOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_recipient_allowlist
// ─────────────────────────────────────────────────────────────────────────────
export const recipientAllowlistInput = z.object({
  familyId: z.string().uuid(),
  recipient: z.string(),
  recipientCategory: z.enum(['general', 'medical', 'legal', 'financial', 'unknown']),
});
export const recipientAllowlistOutput = z.object({
  allowed: z.boolean(),
  requiresApproval: z.boolean(),
  rationale: z.string(),
});
export type RecipientAllowlistInput = z.infer<typeof recipientAllowlistInput>;
export type RecipientAllowlistOutput = z.infer<typeof recipientAllowlistOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_sender_allowlist (for inbound triggers)
// ─────────────────────────────────────────────────────────────────────────────
export const senderAllowlistInput = z.object({
  familyId: z.string().uuid(),
  sender: z.string(),
});
export const senderAllowlistOutput = z.object({
  trusted: z.boolean(),
  firstSeenAt: z.string().datetime().optional(),
  rationale: z.string(),
});
export type SenderAllowlistInput = z.infer<typeof senderAllowlistInput>;
export type SenderAllowlistOutput = z.infer<typeof senderAllowlistOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_action_time_window
// ─────────────────────────────────────────────────────────────────────────────
export const actionTimeWindowInput = z.object({
  familyId: z.string().uuid(),
  proposedExecutionAt: z.string().datetime(),
});
export const actionTimeWindowOutput = z.object({
  withinWindow: z.boolean(),
  windowDescription: z.string(),
  nextAllowedAt: z.string().datetime().optional(),
  /** The proposed hour in the family's own timezone — declared because the registry
   * returns it and the reviewer reasons with it, and the door only sends what is
   * declared (VIL-270). */
  observedHour: z.number().int().min(0).max(23).optional(),
});
export type ActionTimeWindowInput = z.infer<typeof actionTimeWindowInput>;
export type ActionTimeWindowOutput = z.infer<typeof actionTimeWindowOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_action_idempotency
// ─────────────────────────────────────────────────────────────────────────────
export const actionIdempotencyInput = z.object({
  familyId: z.string().uuid(),
  actionHash: z.string(),
  /** The action UNDER REVIEW, excluded from the duplicate scan. recordAction
   * persists the draft (with its action_hash) before the reviewer runs, so
   * without this the check finds the draft matching itself (ISSUE-5b). Injected
   * server-side by the worker reviewer; OPTIONAL so the legacy web pipeline
   * (which doesn't inject it) still validates — the exclusion is simply skipped
   * when it's absent. */
  actionId: z.string().uuid().optional(),
  lookbackHours: z.number().int().positive().default(24),
});
export const actionIdempotencyOutput = z.object({
  isDuplicate: z.boolean(),
  matchedActionId: z.string().uuid().optional(),
  rationale: z.string(),
});
export type ActionIdempotencyInput = z.infer<typeof actionIdempotencyInput>;
export type ActionIdempotencyOutput = z.infer<typeof actionIdempotencyOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_pii_leak
// ─────────────────────────────────────────────────────────────────────────────
export const piiLeakInput = z.object({
  familyId: z.string().uuid(),
  content: z.string(),
  allowedRecipients: z.array(z.string()),
  /**
   * The family's children's names, so child_full_name leaks can be matched
   * against the real names. Optional + additive: when omitted (no child data
   * wired for this family), the tool result notes names_unavailable rather than
   * silently passing — a degraded, observable state, not a hidden one.
   */
  knownChildNames: z.array(z.string()).optional(),
});
export const piiLeakOutput = z.object({
  leakDetected: z.boolean(),
  detections: z.array(
    z.object({
      kind: z.enum(['child_full_name', 'child_dob', 'medical_record', 'sin', 'phone', 'address']),
      excerpt: z.string(),
      recommendation: z.string(),
    }),
  ),
  /** True when no child names were supplied, so child_full_name could not be checked. */
  namesUnavailable: z.boolean().optional(),
});
export type PiiLeakInput = z.infer<typeof piiLeakInput>;
export type PiiLeakOutput = z.infer<typeof piiLeakOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// check_user_override
// ─────────────────────────────────────────────────────────────────────────────
export const userOverrideInput = z.object({
  familyId: z.string().uuid(),
  userId: z.string().uuid().optional(),
  actionType: z.string(),
});
export const userOverrideOutput = z.object({
  override: z.enum(['none', 'always_ask', 'autonomous_allowed', 'never']),
  setBy: z.string().uuid().optional(),
  setAt: z.string().datetime().optional(),
});
export type UserOverrideInput = z.infer<typeof userOverrideInput>;
export type UserOverrideOutput = z.infer<typeof userOverrideOutput>;

// ─────────────────────────────────────────────────────────────────────────────
// Registry — name → { input, output } pairs for Reviewer tool dispatch
// ─────────────────────────────────────────────────────────────────────────────
export const REVIEWER_TOOLS = {
  check_calendar_conflict: {
    input: calendarConflictInput,
    output: calendarConflictOutput,
  },
  check_vaccine_schedule: {
    input: vaccineScheduleInput,
    output: vaccineScheduleOutput,
  },
  check_spending_cap: {
    input: spendingCapInput,
    output: spendingCapOutput,
  },
  check_recipient_allowlist: {
    input: recipientAllowlistInput,
    output: recipientAllowlistOutput,
  },
  check_sender_allowlist: {
    input: senderAllowlistInput,
    output: senderAllowlistOutput,
  },
  check_action_time_window: {
    input: actionTimeWindowInput,
    output: actionTimeWindowOutput,
  },
  check_action_idempotency: {
    input: actionIdempotencyInput,
    output: actionIdempotencyOutput,
  },
  check_pii_leak: {
    input: piiLeakInput,
    output: piiLeakOutput,
  },
  check_user_override: {
    input: userOverrideInput,
    output: userOverrideOutput,
  },
} as const;

export type ReviewerToolName = keyof typeof REVIEWER_TOOLS;

// ─────────────────────────────────────────────────────────────────────────────
// REQUIRED_CHECKS — per-action-type verification policy (hard rules #3 + #7)
//
// The Reviewer MUST have invoked every check listed here AND received ok:true
// from each before its `approve` verdict can be accepted (enforced downstream
// via `coverageSatisfiedWithResults`).
//
// `satisfies Record<ActionType, ...>` is load-bearing: it makes adding a new
// ActionType in @hale/types without a matrix entry a COMPILE ERROR. As the
// product fans action types out across the four family stages, no new outward
// action can ship un-gated by accident.
//
// check_vaccine_schedule is deliberately ABSENT: it is a permanent not_configured
// stub, and requiring an unsatisfiable check would deadlock the pipeline. As of
// VIL-219, check_calendar_conflict is NO LONGER a stub — it queries the family's
// family_events placements — so the calendar_add / calendar_move types below require
// it (it returns ok:true on no conflict; the deadlock risk is gone).
// ─────────────────────────────────────────────────────────────────────────────
export const REQUIRED_CHECKS = {
  // Outbound email to a recipient: PII leak guard + recipient allowlist +
  // dedup. No inbound sender, so no sender allowlist.
  send_email: ['check_pii_leak', 'check_recipient_allowlist', 'check_action_idempotency'],

  // Reply to inbound mail: as send_email PLUS the sender must be a trusted
  // origin (a reply implies an inbound thread). Hard rule #1 / task: PII +
  // recipient + sender allowlist all required.
  reply_to_email: [
    'check_pii_leak',
    'check_recipient_allowlist',
    'check_sender_allowlist',
    'check_action_idempotency',
  ],

  // New calendar event: respect quiet-hours window + don't double-create.
  create_calendar_event: ['check_action_time_window', 'check_action_idempotency'],

  // Mutating an existing event: same gates as creation.
  update_calendar_event: ['check_action_time_window', 'check_action_idempotency'],

  // Spends money (Stripe + merchant) → check_spending_cap is mandatory
  // (hard rule #7). Plus dedup and the user's autonomy override.
  place_supply_order: ['check_spending_cap', 'check_action_idempotency', 'check_user_override'],

  // Cancelling an order can incur restock/cancellation fees → monetary,
  // so check_spending_cap applies. Plus dedup.
  cancel_supply_order: ['check_spending_cap', 'check_action_idempotency'],

  // Government/clinic PDFs carry newborn PII → leak guard + dedup.
  fill_pdf_form: ['check_pii_leak', 'check_action_idempotency'],

  // CRA/ESDC submissions: may carry fees (monetary → spending cap) and always
  // carry PII; high-stakes so the user's override is consulted.
  submit_government_form: [
    'check_spending_cap',
    'check_pii_leak',
    'check_action_idempotency',
    'check_user_override',
  ],

  // Booking a clinic portal slot (Computer Use): may incur booking/no-show
  // fees (monetary → spending cap), must respect time window, and not double-book.
  book_clinic_portal: [
    'check_spending_cap',
    'check_action_time_window',
    'check_action_idempotency',
  ],

  // Cancelling an appointment: time-sensitive + idempotent. No money leaves.
  cancel_clinic_appointment: ['check_action_time_window', 'check_action_idempotency'],

  // Sharing photos outward leaks the most sensitive PII (a child's image) to a
  // recipient → PII guard + recipient allowlist + dedup.
  share_photos_with_family: [
    'check_pii_leak',
    'check_recipient_allowlist',
    'check_action_idempotency',
  ],

  // Internal-only digest entry: no outward effect, but still must be idempotent
  // so retries don't double-post. Non-empty per policy.
  add_to_digest_only: ['check_action_idempotency'],

  // Pinning a discovered activity to the family's routine: internal-only at
  // launch (no calendar write), so the only gate is dedup — pinning the same
  // activity twice must be a no-op. Deliberately NOT check_calendar_conflict /
  // check_vaccine_schedule (permanent not_configured stubs → un-approvable).
  add_to_routine: ['check_action_idempotency'],

  // Placing an item on Hale's own family calendar (VIL-219): the time window bounds
  // when HALE acts — the drafting instant against the family's allowActionsBetween,
  // never the hour the placement starts — don't double-place (idempotency), and don't
  // clash with an existing placement for the same child (check_calendar_conflict,
  // now a REAL query over family_events — no longer the not_configured stub).
  calendar_add: ['check_action_time_window', 'check_action_idempotency', 'check_calendar_conflict'],
  calendar_move: [
    'check_action_time_window',
    'check_action_idempotency',
    'check_calendar_conflict',
  ],
  // Removing a placement can't conflict or run early — the only gate is dedup so a
  // redelivered cancel is a no-op.
  calendar_cancel: ['check_action_idempotency'],
} as const satisfies Record<ActionType, readonly ReviewerToolName[]>;

// ─────────────────────────────────────────────────────────────────────────────
// CROSS_PARENT_ACTION_TYPES — action types whose effect touches BOTH parents'
// data, requiring two-parent consent before autonomous execution (hard rule #5).
//
// Membership is derived from the ActionType union by effect, justified per type:
//   share_photos_with_family — shares a child's image (data both parents jointly
//     hold) OUTWARD to a recipient; a unilateral share exposes the co-parent's
//     child too.
//   create_calendar_event / update_calendar_event — writes to the shared family
//     calendar; an event/invite commits the co-parent's schedule, not just the
//     acting parent's.
//   family_event_invite is an EVENT type, not an ActionType — its calendar-write
//     effect is already covered by the two calendar action types above.
//   calendar_add / calendar_move / calendar_cancel (VIL-219) are deliberately NOT
//     here: they write Hale's INTERNAL family_events (a read-model rendered in /plan
//     + the ICS feed), not an external shared calendar that commits the co-parent.
//     A placement is family-scoped, reversible (UNDO), visible to the co-parent, and
//     approved by a single parent's YES — so it is not gated by two-parent consent.
//     Since VIL-454 a placement also has a Google leg: with no approving parent (an
//     autonomous pass) it writes to the family's one scoped Google connection, which
//     can be the co-parent's own calendar. With ASK_POLICY_TIERS_ENABLED on, that write
//     waits for a yes unless the calendar's owner holds the kind (docs/ask-policy.md).
//     The membership here is unchanged.
//
// All other action types touch only the acting parent's surface (their email
// thread, their order, their form) or internal-only state (digest), so they are
// out of scope for two-parent consent.
// ─────────────────────────────────────────────────────────────────────────────
export const CROSS_PARENT_ACTION_TYPES: ReadonlySet<ActionType> = new Set<ActionType>([
  'share_photos_with_family',
  'create_calendar_event',
  'update_calendar_event',
]);

/** True iff `actionType` affects both parents' data (hard rule #5). Pure — no I/O. */
export function isCrossParentActionType(actionType: ActionType): boolean {
  return CROSS_PARENT_ACTION_TYPES.has(actionType);
}

/**
 * True iff every check required for `actionType` was invoked AND returned
 * ok:true. Pure — no I/O. This is the structural enforcement of hard rules
 * #3 (no approval on prose alone) + #7 (cap exceeded → reject): a check that
 * ran but failed (e.g. check_spending_cap {ok:false}) blocks approval, not just
 * a missing check. Name presence alone is insufficient — the RESULT must be ok.
 *
 * Extra tool results are harmless; an empty list never satisfies a non-empty
 * policy, so it always fails (every entry is non-empty by construction).
 */
export function coverageSatisfiedWithResults(
  actionType: ActionType,
  results: { tool: string; ok: boolean }[],
): boolean {
  const okByTool = new Map<string, boolean>();
  for (const r of results) okByTool.set(r.tool, (okByTool.get(r.tool) ?? true) && r.ok);
  return REQUIRED_CHECKS[actionType].every((check) => okByTool.get(check) === true);
}

/**
 * The first required check for `actionType` that is missing or returned
 * ok:false — the machine-readable reason a coverage gate failed. Returns null
 * when coverage is fully satisfied.
 */
export function firstUnsatisfiedCheck(
  actionType: ActionType,
  results: { tool: string; ok: boolean }[],
): string | null {
  const okByTool = new Map<string, boolean>();
  for (const r of results) okByTool.set(r.tool, (okByTool.get(r.tool) ?? true) && r.ok);
  return REQUIRED_CHECKS[actionType].find((check) => okByTool.get(check) !== true) ?? null;
}
