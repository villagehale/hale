/**
 * Email and calendar classification and alerts run on Gemini 4 Hydrogen on GCP.
 * Never Claude, never Gateway Gemini, never Bedrock. Bedrock stays the parent-reply
 * failover and is not a peer of this route.
 *
 * The skill lane id in the Anthropic-shaped request stays the skill's task id so
 * recorded eval caches still hit. `pinModel` replaces that id with this route
 * before the HTTP call. Failover is off, so a Gemini miss cannot continue on Bedrock.
 */
export const EMAIL_CALENDAR_GEMINI_MODEL = 'gemini-4-hydrogen';
export const EMAIL_CALENDAR_ROUTE = `gemini:${EMAIL_CALENDAR_GEMINI_MODEL}`;

/** Connector and ingest sources whose classifier must use this route. */
export function isEmailCalendarClassifierSource(source: string): boolean {
  return source === 'gmail' || source === 'gcal';
}

function nonempty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Route env for one email or calendar client. A process-wide Claude, gateway,
 * or Bedrock route cannot move it. The Gemini key is copied; a missing key stays
 * missing so the call fails named instead of borrowing another provider.
 */
export function emailCalendarRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const key of Object.keys(env)) {
    if (key.startsWith('MODEL_FALLBACK_') || key === 'MODEL_ROUTES' || key === 'LLM_PROVIDER') {
      env[key] = undefined;
    }
  }
  env.MODEL_ROUTE_PARENT_REPLY = EMAIL_CALENDAR_ROUTE;
  env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT = EMAIL_CALENDAR_ROUTE;
  const geminiKey = nonempty(base.GEMINI_API_KEY) ?? nonempty(base.GOOGLE_GENERATIVE_AI_API_KEY);
  if (geminiKey) env.GEMINI_API_KEY = geminiKey;
  else env.GEMINI_API_KEY = undefined;
  return env;
}

/**
 * The id `agent_runs.model_used` stores for one classifier call.
 *
 * Gmail and calendar record the model that served the call. With no stamp, a
 * production client records the Gemini pin. An injected client with no stamp
 * keeps the lane id the fake actually received. Any other source keeps the lane id.
 */
export function emailCalendarRecordedModel(
  source: string,
  laneModel: string,
  served: readonly { model?: string | null }[],
  productionClient: boolean,
): string {
  if (!isEmailCalendarClassifierSource(source)) return laneModel;
  const last = served[served.length - 1]?.model;
  if (typeof last === 'string' && last.length > 0) return last;
  return productionClient ? EMAIL_CALENDAR_GEMINI_MODEL : laneModel;
}
