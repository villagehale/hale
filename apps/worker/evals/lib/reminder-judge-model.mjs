import { graderSymbol } from '../../../../packages/agent/src/claude-provider.mjs';

/**
 * The reminder eval's judge: the shared judge's model (agent.SONNET_MODEL, as #919/#922
 * grade with), unless REMINDER_JUDGE_MODEL names another for a comparison run.
 * EVAL_GRADER_MODEL (haiku, sonnet, opus) applies when that override is unset.
 * The id is read from packages/agent, never pinned here.
 */
export function reminderJudgeModel(env, agent) {
  if (env.REMINDER_JUDGE_MODEL) return env.REMINDER_JUDGE_MODEL;
  const grader = typeof env.EVAL_GRADER_MODEL === 'string' ? env.EVAL_GRADER_MODEL.trim() : '';
  if (grader) return agent[graderSymbol(undefined, env)];
  return agent.SONNET_MODEL;
}
