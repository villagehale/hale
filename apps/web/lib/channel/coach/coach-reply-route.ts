import {
  type AgentUsage,
  agentRunCostUsd,
  pickModel,
  resolveBedrockFailoverModel,
  resolveTaskFallback,
  resolveTaskRoute,
  tryEstimateCostUsd,
} from '@hale/agent';

/**
 * The model a 1:1 coach turn is pinned to.
 *
 * `KAT_REPLY_ENABLED` loads the Kat addendum on a direct turn. It does not
 * change this function. With no `MODEL_ROUTE_PARENT_REPLY`, `MODEL_ROUTES`
 * parent_reply route, or `LLM_PROVIDER`, `parent_reply` is gemini-4-hydrogen.
 * That class asks Gemini at thinkingLevel low with thought summaries off.
 * {@link coachReplyRouteEnv} is what the production coach client fails over
 * with. An explicit route still wins. With no model on the route, the
 * converse lane id is what the row records.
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
 * Env for the production coach client. The route stays the process
 * `parent_reply` route. When nothing has configured a fallback, a miss on
 * that route fails over to {@link resolveBedrockFailoverModel}. A fallback
 * already set, including one in `MODEL_ROUTES`, is left as it is.
 */
export function coachReplyRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  if (resolveTaskFallback('parent_reply', base)) return base;
  return {
    ...base,
    MODEL_FALLBACK_PARENT_REPLY: `bedrock:${resolveBedrockFailoverModel(base)}`,
  };
}

/**
 * Dollar estimate for the agent_runs row. Gemini 4 is priced from its own card.
 * An id with no card keeps the converse estimate, and the turn still records
 * the model that served.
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
