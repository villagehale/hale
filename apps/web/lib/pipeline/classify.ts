import type { AgentClient, AgentUsage, LaneConfig, ModelId } from '@hale/agent';
import {
  SONNET_MODEL,
  SPARSE_CACHE_TTL,
  pickLane,
  presentUntrusted,
  untrustedSourceFor,
  withoutMark,
} from '@hale/agent';
import { isEnabled } from '@hale/flags';
import type { ClassifierSuggestion, EventType } from '@hale/types';
import { redactEventPayload } from '@hale/worker/redaction';
import { z } from 'zod';
import { recordModelFallback } from './model-fallback';
import { parseModelMode } from './model-mode';
import { loadClassifyEventSkill } from './skill';
import { forceToolJson } from './structured';

/**
 * Classify stage — the inbound signal → structured classification, on the
 * @hale/agent harness model routing (classify → Haiku via pickLane). The prompt
 * is the classify-event SKILL body (rule #2: never inline). Single LLM turn via
 * forced-tool JSON; the result is Zod-validated, so a hallucinated event_type /
 * routing is rejected at the boundary rather than trusted downstream.
 */

const MAX_TOKENS = 1024;
const CANDIDATE_LANE: LaneConfig = {
  model: SONNET_MODEL,
  thinking: 'adaptive',
  effort: 'high',
};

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

const classifyOutputSchema = z.object({
  event_type: eventTypeSchema,
  confidence: z.number().min(0).max(1),
  rationale: z.string(),
  payload: z.record(z.string(), z.unknown()),
  suggested_action: suggestionSchema,
  teen_content: z.boolean().optional().default(false),
  concerns_child_id: z.string().nullable().optional().default(null),
});

const classifyOutputJsonSchema = {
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

export interface ClassifyInput {
  source: string;
  /**
   * The ORIGINAL inbound payload. The stage redacts it itself (rule #1) rather
   * than trusting each caller to hand over a pre-redacted string — there is no
   * field here that could carry a raw one.
   */
  payload: Record<string, unknown>;
  /**
   * The family's known children's names, matched to [CHILD]. Required, never
   * defaulted; `[]` is the honest value for a childless family.
   */
  childNames: readonly string[];
  familyContextSlice?: {
    childrenAgesMonths: number[];
    province: string;
    timezone: string;
    children?: Array<{ id: string; name: string; ageInMonths: number }>;
  };
}

export interface ClassifyResult {
  eventType: EventType;
  payload: Record<string, unknown>;
  confidence: number;
  rationale: string;
  suggestion: ClassifierSuggestion;
  teenContent: boolean;
  concernsChildId: string | null;
  usage: AgentUsage;
  /** The model this call RAN on. Returned rather than re-derived by the caller, so the
   * agent_runs row and the cost priced off it can only ever name the model that was
   * actually billed (the recorded label used to be a second, drifting copy). */
  model: ModelId;
}

interface ClassifyDeps {
  modelMode?: 'current' | 'candidate';
}

export async function classifyEvent(
  input: ClassifyInput,
  client: AgentClient,
  deps: ClassifyDeps = {},
): Promise<ClassifyResult> {
  const skill = await loadClassifyEventSkill();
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

  const currentLane = pickLane(skill.meta.task);
  const run = (lane: LaneConfig) =>
    forceToolJson({
      client,
      lane,
      system: skill.instructions,
      cacheTtl: SPARSE_CACHE_TTL,
      userMessage,
      toolName: 'classification',
      toolDescription: 'Return the structured classification of the inbound signal.',
      inputJsonSchema: classifyOutputJsonSchema,
      schema: classifyOutputSchema,
      maxTokens: MAX_TOKENS,
    });

  let lane = currentLane;
  let call: Awaited<ReturnType<typeof run>> | undefined;
  if (
    (deps.modelMode ??
      parseModelMode(process.env.HALE_CLASSIFY_EVENT_MODEL_MODE, 'classify event')) === 'candidate'
  ) {
    try {
      lane = CANDIDATE_LANE;
      call = await run(lane);
    } catch (error) {
      recordModelFallback('classify event candidate', error);
      lane = currentLane;
    }
  }
  call ??= await run(lane);
  const { usage } = call;
  const value = withoutMark(isEnabled('untrusted-field-marking'), call.value);

  return {
    eventType: value.event_type,
    payload: value.payload,
    confidence: value.confidence,
    rationale: value.rationale,
    suggestion: value.suggested_action,
    teenContent: value.teen_content,
    concernsChildId: value.concerns_child_id,
    model: lane.model,
    usage: {
      promptTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0),
      completionTokens: usage.output_tokens,
      cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    },
  };
}
