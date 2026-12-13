import {
  type AgentUsage,
  agentRunCostUsd,
  pickModel,
  resolveTaskRoute,
  tryEstimateCostUsd,
} from '@hale/agent';

/**
 * The model a 1:1 coach turn is pinned to.
 *
 * `KAT_REPLY_ENABLED` loads the Kat addendum on a direct turn. It does not
 * choose this model. On Preview or development, with `GEMINI_API_KEY` set and
 * no `MODEL_ROUTE_PARENT_REPLY`, `MODEL_ROUTES` parent_reply route, or
 * `LLM_PROVIDER`, `parent_reply` is gemini-4-hydrogen and thinkingLevel is low.
 * An explicit route wins. With no model on the route, the converse lane id is
 * what the row records.
 */
export function servedParentReplyModel(
  env: Record<string, string | undefined> = process.env,
): string {
  try {
    const route = resolveTaskRoute('parent_reply', env, 'runtime');
    if (route.model) return route.model;
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'coach: parent reply route unreadable',
    );
  }
  return pickModel('converse');
}

/**
 * Dollar estimate for the agent_runs row. Gemini has no card in the rate
 * table, so an unpriced id keeps the converse estimate and the turn still
 * records the model that served.
 */
export function coachRunCostUsd(model: string, usage: AgentUsage): number {
  const priced = tryEstimateCostUsd(model, {
    inputTokens: usage.promptTokens - usage.cacheCreationTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    cacheCreation1hTokens: usage.cacheCreation1hTokens,
    cacheReadTokens: usage.cacheReadTokens,
    outputTokens: usage.completionTokens,
  });
  if (priced !== undefined) return priced;
  return agentRunCostUsd(pickModel('converse'), usage);
}
