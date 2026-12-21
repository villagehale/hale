// The Kat email-alert and calendar-alert subject client. Same pin as
// apps/web/lib/integrations/kat-alert-model.ts: Gemini 4 Hydrogen on GCP,
// failover off. The cache key still uses the skill lane, so a recorded
// request replays without a re-record. `--cached-only` never calls this.
// Judges stay on the eval's Claude judge client.

function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

function katAlertEnv(apiKey) {
  const env = { ...process.env, GEMINI_API_KEY: apiKey };
  for (const key of Object.keys(env)) {
    if (key.startsWith('MODEL_FALLBACK_') || key === 'MODEL_ROUTES' || key === 'LLM_PROVIDER') {
      delete env[key];
    }
  }
  env.MODEL_ROUTE_PARENT_REPLY = 'gemini:gemini-4-hydrogen';
  env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT = 'gemini:gemini-4-hydrogen';
  return env;
}

/** Built on the first live miss. A cache hit never needs a key. */
export function katAlertGeminiClient(agent, taskClass = 'background_classify_extract') {
  let client;
  return () => {
    if (client) return client;
    const apiKey = geminiApiKey();
    if (!apiKey) throw new Error('kat alert eval: GEMINI_API_KEY is not set');
    client = agent.createRoutedClient({
      taskClass,
      fetch: globalThis.fetch,
      failover: false,
      env: katAlertEnv(apiKey),
    });
    return client;
  };
}
