import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { captureAgentError, thrownCause } from '~/lib/analytics/server-capture';
import { loadCronSkill } from '~/lib/cron/skill';
import {
  type IncidentFailure,
  classifyChainedProviderFailure,
} from '~/lib/monitoring/provider-health';
import { forceToolJson } from '~/lib/pipeline/structured';
import { proactiveBatchWriterEnabled } from './flag';
import type { FamilySnapshot } from './snapshot';
import {
  DECIDER_MAX_TOKENS,
  DECIDER_TOOL,
  DECIDER_TOOL_SCHEMA,
  DECIDER_TOOL_SCHEMA_BATCH,
  type DeciderDecision,
  parseDeciderDecision,
} from './tools';

/**
 * VIL-226 · one per-family decision: send now, hold, or drop, and which queued items.
 * The skill (`proactive-decider.md`) is the guidance; this file shapes the call, checks
 * the answer, and refuses to call the model at all when the queue is empty.
 */

export const DECIDER_SKILL = 'proactive-decider';
/** Appended while PROACTIVE_BATCH_WRITER_ENABLED is on: how to read a line's words and age. */
export const DECIDER_BATCH_SKILL = 'proactive-decider-batch';

export { DECIDER_TOOL_SCHEMA, type DeciderDecision, parseDeciderDecision };

export type DecideSkip = 'empty_queue' | 'no_client' | 'model_failed' | 'unparsed';

export interface DecideResult {
  decision: DeciderDecision | null;
  skipped: DecideSkip | null;
  /**
   * Set when the model call failed in a class that will fail for every family
   * (billing, auth, usage limit). The review stops the rest of the run on it
   * once the guards flag is on. Absent for a transient miss or a parse miss.
   */
  failure?: IncidentFailure;
}

/**
 * Never calls the model when `candidates` is empty. A null client is a named skip, not
 * a send. A failed or malformed call is a named skip, logged without the snapshot.
 */
export async function decideForFamily(input: {
  snapshot: FamilySnapshot;
  client: AgentClient | null;
  familyId?: string;
}): Promise<DecideResult> {
  if (input.snapshot.candidates.length === 0) return { decision: null, skipped: 'empty_queue' };
  if (!input.client) return { decision: null, skipped: 'no_client' };
  const skill = await loadCronSkill(DECIDER_SKILL);
  const batch = proactiveBatchWriterEnabled();
  const system = batch
    ? `${skill.instructions}\n\n${(await loadCronSkill(DECIDER_BATCH_SKILL)).instructions}`
    : skill.instructions;
  let value: unknown;
  try {
    const result = await forceToolJson({
      client: input.client,
      lane: pickLane(skill.meta.task),
      system,
      userMessage: JSON.stringify(input.snapshot),
      toolName: DECIDER_TOOL,
      toolDescription: 'Your one decision for this family right now.',
      inputJsonSchema: batch ? DECIDER_TOOL_SCHEMA_BATCH : DECIDER_TOOL_SCHEMA,
      schema: z.unknown(),
      maxTokens: DECIDER_MAX_TOKENS,
    });
    value = result.value;
  } catch (err) {
    // Never the message: a provider 400 can quote the request, parent words and all.
    console.error(
      { err: err instanceof Error ? err.constructor.name : 'unknown' },
      'proactive decider: model call failed',
    );
    const cause = thrownCause(err);
    await captureAgentError({
      lane: 'proactive',
      reason: cause.reason,
      familyId: input.familyId ?? null,
      stage: 'decider',
      ...(cause.httpStatus !== undefined ? { httpStatus: cause.httpStatus } : {}),
      ...(cause.pgCode ? { pgCode: cause.pgCode } : {}),
    });
    const failure = classifyChainedProviderFailure(err);
    return {
      decision: null,
      skipped: 'model_failed',
      ...(failure ? { failure } : {}),
    };
  }
  const decision = parseDeciderDecision(value);
  if (!decision) return { decision: null, skipped: 'unparsed' };
  return { decision, skipped: null };
}
