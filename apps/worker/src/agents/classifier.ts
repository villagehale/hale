import type Anthropic from '@anthropic-ai/sdk';
import {
  SPARSE_CACHE_TTL,
  emailCalendarRecordedModel,
  forceToolJson,
  isEmailCalendarClassifierSource,
  pickLane,
  presentUntrusted,
  untrustedSourceFor,
  withoutMark,
} from '@hale/agent';
import { isEnabled } from '@hale/flags';
import type { ClassifierSuggestion, EventType, FamilyStage } from '@hale/types';
import { z } from 'zod';
import { llmFamilyContext, servedCallsThisTurn, withLlmContext } from '../analytics/llm-trace.js';
import { anthropicClient, emailCalendarClassifierClient } from '../anthropic/client.js';
import { loadPrompt } from '../prompts/loader.js';
import { redactEventPayload } from '../redaction/redact.js';
import { dedupHashFor } from './dedup.js';
import { type AgentRunMetrics, metricsFromUsage } from './run-metrics.js';
import { loadStagePacks, stagePackFor } from './stage-pack.js';

const eventTypeSchema = z.enum([
  'pediatric_appointment_reminder',
  'pediatric_appointment_request',
  'lab_results_ready',
  'pediatric_office_message',
  'vaccine_schedule_update',
  'ei_correspondence',
  'provincial_leave_correspondence',
  'employer_hr_correspondence',
  'tax_credit_eligibility_change',
  'supply_low_signal',
  'subscription_renewal_due',
  'order_confirmation',
  'delivery_update',
  'daycare_application_response',
  'daycare_communication',
  'school_communication',
  'activity_signup_open',
  'milestone_photo_detected',
  'family_share_request',
  'calendar_conflict_detected',
  'family_event_invite',
  'legal_milestone_due',
  'age_stage_milestone_due',
  'sleep_pattern_signal',
  'feeding_pattern_signal',
  'unclassified',
]);

const suggestionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('autonomous_action'), actionType: z.string() }),
  z.object({ kind: z.literal('surface_only') }),
  z.object({ kind: z.literal('ignore') }),
  z.object({ kind: z.literal('needs_human') }),
]);

const classifierOutputSchema = z.object({
  event_type: eventTypeSchema,
  confidence: z.number().min(0).max(1),
  rationale: z.string(),
  payload: z.record(z.string(), z.unknown()),
  suggested_action: suggestionSchema,
  /**
   * True when the signal's raw content concerns a teen personally (teen-content,
   * per the teenager pack's redaction rule). Additive + optional with a false
   * default: existing cached eval responses lack it and read as false, so the
   * cached-only eval is unaffected. The orchestrator HARD-CAPS routing on this
   * flag when a teenager is in the family (rule #1 structural enforcement).
   */
  teen_content: z.boolean().optional().default(false),
  /**
   * Which of the family's known children this signal concerns, identified by the
   * child id passed in the context slice — a name match against the family's
   * children, or an unambiguous age/stage cue. Null when undeterminable or
   * family-wide. Additive + optional: existing cached eval responses lack it and
   * read as null, so the cached-only eval is unaffected. The orchestrator
   * VALIDATES the returned id against the known children before persisting
   * events.child_id, so a hallucinated id is dropped to null, not trusted. */
  concerns_child_id: z.string().nullable().optional().default(null),
});

const classifierOutputJsonSchema = {
  type: 'object',
  properties: {
    event_type: { type: 'string', enum: eventTypeSchema.options },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    rationale: { type: 'string' },
    payload: { type: 'object', additionalProperties: true },
    suggested_action: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['autonomous_action', 'surface_only', 'ignore', 'needs_human'],
        },
        actionType: { type: 'string' },
      },
      required: ['kind'],
    },
    teen_content: { type: 'boolean' },
    concerns_child_id: { type: ['string', 'null'] },
  },
  required: ['event_type', 'confidence', 'rationale', 'payload', 'suggested_action'],
} as const;

export type ClassifierAnthropicClient = Pick<Anthropic, 'messages'>;

interface ClassifierDeps {
  client?: ClassifierAnthropicClient;
}

interface ClassifierRunInput {
  familyId: string;
  source: string;
  /**
   * The ORIGINAL inbound payload. The stage redacts it itself (rule #1) rather
   * than trusting each caller to hand over a pre-redacted string — a string
   * field could not tell a redacted copy from a raw one, and there is no field
   * here that could carry one.
   */
  payload: Record<string, unknown>;
  /**
   * The family's known children's names, matched to [CHILD]. Required, never
   * defaulted: a nameless call is the same bug one level down. `[]` is the
   * honest value for a childless family — and the only hole the type leaves.
   */
  childNames: readonly string[];
  /**
   * Distinct family stages, used to inject stage-aware context packs. The
   * orchestrator derives these from the family's children + dateOfBirth
   * (loadFamilyContext) and passes them in; callers default to ['newborn'].
   */
  stages?: FamilyStage[];
  /**
   * Disambiguation slice. childrenAgesMonths/province/timezone come from the
   * family's rows; knownClinics/knownDaycares are optional — the schema has no
   * source-of-truth for them yet, so the orchestrator omits them rather than
   * fabricating, and fixtures may still supply them.
   *
   * `children` carries the family's known children {id, name, ageInMonths} so the
   * classifier can attribute a signal to a specific child (name match or age/stage
   * cue) and return its id in `concerns_child_id`. Optional: omitted for single-
   * unknown-child contexts and absent from the existing eval fixtures, so their
   * serialized slice is byte-identical and the cached eval is unaffected.
   */
  familyContextSlice?: {
    childrenAgesMonths: number[];
    province: string;
    timezone: string;
    knownClinics?: string[];
    knownDaycares?: string[];
    children?: Array<{ id: string; name: string | null; ageInMonths: number }>;
  };
}

interface ClassifierRunOutput {
  eventType: EventType;
  payload: Record<string, unknown>;
  confidence: { score: number; rationale: string };
  suggestion: ClassifierSuggestion;
  /** Teen-content flag (teenager pack redaction rule) — drives the orchestrator's
   * structural teen-redaction cap. */
  teenContent: boolean;
  /** Raw child-attribution id the model returned, or null. The orchestrator
   * validates this against the family's known children before persisting. */
  concernsChildId: string | null;
  dedupHash: string;
  runMetrics: AgentRunMetrics;
}

export async function runClassifier(
  input: ClassifierRunInput,
  deps: ClassifierDeps = {},
): Promise<ClassifierRunOutput> {
  const basePrompt = await loadPrompt('classifier');
  await loadStagePacks();
  const pack = stagePackFor(input.stages ?? ['newborn']);
  const extras = pack ? [pack] : [];

  // The dedup key is the ORIGINAL content's, so a signal that arrives twice
  // still probes to the same row whether or not the family's names changed
  // between the two arrivals.
  const dedupHash = dedupHashFor(input.familyId, input.source, JSON.stringify(input.payload));
  let redacted = JSON.stringify(redactEventPayload(input.payload, input.childNames));
  redacted = presentUntrusted(
    isEnabled('untrusted-field-marking'),
    untrustedSourceFor(input.source),
    'payload',
    redacted,
  );

  const userMessage = JSON.stringify({
    signal: { source: input.source, raw_content: redacted },
    family_context_slice: input.familyContextSlice ?? null,
  });

  const lane = pickLane('classify');
  const emailCalendar = isEmailCalendarClassifierSource(input.source);
  // An injected client is the test seam. Production Gmail and calendar use the
  // Gemini pin and never the shared parent-reply client, whose Bedrock peer is on.
  const client =
    deps.client ??
    (emailCalendar ? emailCalendarClassifierClient() : anthropicClient('classify_event'));
  const startedAt = Date.now();
  const {
    value: answer,
    usage,
    servedCalls,
  } = await withLlmContext(
    { stage: 'classify_event', ...llmFamilyContext(input.familyId) },
    async () => {
      const result = await forceToolJson({
        client,
        lane,
        system: basePrompt,
        systemExtras: extras,
        cacheTtl: SPARSE_CACHE_TTL,
        userMessage,
        toolName: 'classification',
        toolDescription: 'Return the structured classification of the inbound signal.',
        inputJsonSchema: classifierOutputJsonSchema,
        schema: classifierOutputSchema,
        maxTokens: 4096,
      });
      // The store dies when this callback returns. Copy the stamps first.
      return { ...result, servedCalls: servedCallsThisTurn() };
    },
  );
  const parsed = withoutMark(isEnabled('untrusted-field-marking'), answer);
  const modelUsed = emailCalendarRecordedModel(
    input.source,
    lane.model,
    servedCalls,
    deps.client === undefined,
  );

  return {
    eventType: parsed.event_type,
    payload: parsed.payload,
    confidence: { score: parsed.confidence, rationale: parsed.rationale },
    suggestion: parsed.suggested_action,
    teenContent: parsed.teen_content,
    concernsChildId: parsed.concerns_child_id,
    dedupHash,
    runMetrics: {
      ...metricsFromUsage('classifier', modelUsed, usage, Date.now() - startedAt),
      ...(servedCalls.length > 0 ? { servedCalls } : {}),
    },
  };
}
