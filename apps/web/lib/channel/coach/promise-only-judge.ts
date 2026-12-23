import type Anthropic from '@anthropic-ai/sdk';
import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * Whether a coach draft, on a turn that already holds age-fit finds, only
 * promises to keep looking or come back later and names no class. The model
 * reads the meaning. Code does not match words, count characters, or rewrite.
 *
 * `unjudged` is a named fault (rule #11). The send check then leaves the draft
 * alone so the parent is still answered.
 */
export type PromiseOnlyGate =
  | { verdict: 'promise_only' }
  | { verdict: 'send' }
  | { verdict: 'unjudged'; reason: JudgeFault };

const VERDICT_SCHEMA: Anthropic.Tool.InputSchema = {
  type: 'object',
  properties: {
    reason: {
      type: 'string',
      description: 'One short clause for the decision. Not a sentence for the parent.',
    },
    promise_only: {
      type: 'string',
      enum: ['yes', 'no'],
      description:
        'yes only when the draft names no class and only promises to keep looking or come back later.',
    },
  },
  required: ['reason', 'promise_only'],
  additionalProperties: false,
};

const verdictSchema = z.object({
  reason: z.string(),
  promise_only: z.enum(['yes', 'no']),
});

const MAX_TOKENS = 256;
const TOOL_NAME = 'promise_only';
const TOOL_DESCRIPTION =
  'Decide whether this draft only promises to keep looking or come back, without naming a class.';

export const PROMISE_ONLY_SKILL = 'coach-promise-only-judge';

export function promiseOnlyUserMessage(draft: string): string {
  return JSON.stringify({ draft });
}

export const PROMISE_ONLY_TOOL = {
  name: TOOL_NAME,
  description: TOOL_DESCRIPTION,
  schema: VERDICT_SCHEMA,
  maxTokens: MAX_TOKENS,
} as const;

export async function judgePromiseOnlyDraft(
  client: () => AgentClient,
  draft: string,
): Promise<PromiseOnlyGate> {
  let resolved: AgentClient;
  try {
    resolved = client();
  } catch {
    return { verdict: 'unjudged', reason: 'client_unavailable' };
  }

  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  try {
    skill = await loadCronSkill(PROMISE_ONLY_SKILL);
  } catch {
    return { verdict: 'unjudged', reason: 'skill_unavailable' };
  }

  try {
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: promiseOnlyUserMessage(draft),
      toolName: PROMISE_ONLY_TOOL.name,
      toolDescription: PROMISE_ONLY_TOOL.description,
      inputJsonSchema: PROMISE_ONLY_TOOL.schema,
      schema: verdictSchema,
      maxTokens: PROMISE_ONLY_TOOL.maxTokens,
    });
    return value.promise_only === 'yes' ? { verdict: 'promise_only' } : { verdict: 'send' };
  } catch {
    return { verdict: 'unjudged', reason: 'judge_failed' };
  }
}

/**
 * The promise-only port for a coach built without a model. It sends the draft
 * and logs that it went unjudged (rule #11). Production wires
 * {@link judgePromiseOnlyDraft}.
 */
export async function promiseOnlyNotJudged(): Promise<PromiseOnlyGate> {
  console.error(
    { reason: 'not_configured' },
    'channel coach: promise-only judge not wired - draft sent unjudged',
  );
  return { verdict: 'send' };
}

type JudgeFault = 'client_unavailable' | 'skill_unavailable' | 'judge_failed';
