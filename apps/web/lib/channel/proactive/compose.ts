import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { captureAgentError, thrownCause } from '~/lib/analytics/server-capture';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';
import { proactiveBatchWriterEnabled, proactiveNoRepeatEnabled } from './flag';
import {
  type ToolCandidate,
  WRITER_MAX_TOKENS,
  WRITER_TOOL,
  WRITER_TOOL_SCHEMA,
  WRITER_TOOL_SCHEMA_OR_NOTHING,
  type WriterResult,
  readWriterText,
  withActivityLinks,
  writerContext,
} from './tools';

/**
 * VIL-226 · one writer for a batch the decider already chose. There is no template
 * behind it: a missing client, a failed call, or a text carrying a link or a time it was
 * not given is a named skip and nothing is sent. A link the model left out for an
 * activity it named is appended after the grounding check.
 */

export const WRITER_SKILL = 'proactive-writer';
/** Loaded only when the repeat guard is on and there is a recent text to compare. */
export const WRITER_NO_REPEAT_SKILL = 'proactive-writer-no-repeat';
/** Loaded while PROACTIVE_BATCH_WRITER_ENABLED is on: one short thread for everything due. */
export const WRITER_BATCH_SKILL = 'proactive-writer-batch';

export { WRITER_TOOL_SCHEMA, type WriterResult, readWriterText, withActivityLinks };

export async function composeProactiveBatch(input: {
  items: readonly ToolCandidate[];
  client: AgentClient | null;
  /** The family's stored language tag, handed to the writer as-is. */
  language?: string | null;
  /** Texts Hale already sent this parent. Ignored unless the repeat flag is exactly `true`. */
  recentTexts?: readonly string[];
  familyId?: string;
  /** The parent's wall clock. Handed to the writer only with the batch writer on. */
  localNow?: string | null;
}): Promise<WriterResult> {
  if (!input.client) return { skipped: 'no_client' };
  const recent = proactiveNoRepeatEnabled() ? (input.recentTexts ?? []) : [];
  const guard = recent.length > 0;
  const skill = await loadCronSkill(WRITER_SKILL);
  const batch = proactiveBatchWriterEnabled();
  const parts = [skill.instructions];
  if (batch) parts.push((await loadCronSkill(WRITER_BATCH_SKILL)).instructions);
  if (guard) parts.push((await loadCronSkill(WRITER_NO_REPEAT_SKILL)).instructions);
  const system = parts.join('\n\n');
  let value: unknown;
  try {
    const result = await forceToolJson({
      client: input.client,
      lane: pickLane(skill.meta.task),
      system,
      // No cadence note: a parent's words about pace are not stored (preference.ts).
      userMessage: writerContext(
        input.items,
        null,
        input.language ?? null,
        recent,
        batch ? (input.localNow ?? null) : null,
      ),
      toolName: WRITER_TOOL,
      toolDescription: guard
        ? 'The one text Hale sends, or null when it would repeat a recent text.'
        : 'The one text Hale sends.',
      inputJsonSchema: guard ? WRITER_TOOL_SCHEMA_OR_NOTHING : WRITER_TOOL_SCHEMA,
      schema: z.unknown(),
      maxTokens: WRITER_MAX_TOKENS,
    });
    value = result.value;
  } catch (err) {
    // Never the message: a provider 400 can quote the request, parent words and all.
    console.error(
      { err: err instanceof Error ? err.constructor.name : 'unknown' },
      'proactive writer: model call failed',
    );
    const cause = thrownCause(err);
    await captureAgentError({
      lane: 'proactive',
      reason: cause.reason,
      familyId: input.familyId ?? null,
      stage: 'writer',
      ...(cause.httpStatus !== undefined ? { httpStatus: cause.httpStatus } : {}),
      ...(cause.pgCode ? { pgCode: cause.pgCode } : {}),
    });
    return { skipped: 'model_failed' };
  }
  return readWriterText(value, input.items, guard);
}
