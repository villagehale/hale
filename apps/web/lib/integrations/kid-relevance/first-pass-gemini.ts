import { pickLane } from '@hale/agent';
import { z } from 'zod';
import { budgetedAnthropic } from '~/lib/pipeline/client';
import type { JevChoiceArgs, JevChoiceResult } from '~/lib/pipeline/jev';
import {
  GOOGLE_CONTENT_PROVIDERS,
  type ProviderClearance,
  assertClearance,
} from '~/lib/pipeline/provider-clearance';
import { forceToolJson } from '~/lib/pipeline/structured';

/** Cheap Gemini choice for the kid-relevance first pass. Not a parent-facing model. */
export const FIRST_PASS_GEMINI_MODEL = 'gemini-3.5-flash-lite';

const CHOICE_TOOL = 'kid_first_pass';

const choiceSchema = z.object({
  choice: z.enum(['kid', 'adult', 'unsure']),
  confidence: z.number(),
});

/**
 * One structured choice on Gemini. The skill text is the instructions the caller
 * already loaded (rule #2). `state` is the skill input. No mailbox body. A miss
 * throws, and the first pass escalates. This call does not fail over: the
 * escalation is the next step.
 */
export async function evaluateGeminiFirstPass<TChoice extends string>(
  args: JevChoiceArgs<TChoice>,
  clearance: ProviderClearance,
  options: { timeoutMs: number } = { timeoutMs: 2_000 },
): Promise<JevChoiceResult<TChoice>> {
  assertClearance(clearance, GOOGLE_CONTENT_PROVIDERS.gemini);
  const client = budgetedAnthropic(
    { timeout: options.timeoutMs, maxRetries: 0 },
    {
      stage: 'kid_relevance',
      taskClass: 'triage_relevance',
      failover: false,
      env: {
        ...process.env,
        MODEL_ROUTE_TRIAGE_RELEVANCE: `gemini:${FIRST_PASS_GEMINI_MODEL}`,
      },
    },
  );
  const { value, usage } = await forceToolJson({
    client,
    lane: pickLane('speak'),
    system: args.instructions,
    userMessage: JSON.stringify(args.state),
    toolName: CHOICE_TOOL,
    toolDescription: 'Choose kid, adult, or unsure for the one item, and a confidence from 0 to 1.',
    inputJsonSchema: {
      type: 'object',
      properties: {
        choice: { type: 'string', enum: ['kid', 'adult', 'unsure'] },
        confidence: { type: 'number' },
      },
      required: ['choice', 'confidence'],
    },
    schema: choiceSchema,
    maxTokens: 256,
    transport: 'create',
  });
  const choice = value.choice as TChoice;
  const confidence = Number.isFinite(value.confidence)
    ? Math.min(1, Math.max(0, value.confidence))
    : 0;
  return {
    choice,
    probabilities: { [choice]: confidence },
    confidence,
    usage: {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
    },
  };
}
