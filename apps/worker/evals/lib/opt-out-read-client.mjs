// The opt-out reader's eval client: gemini-4-hydrogen on background_classify_extract,
// the same pin as apps/web/lib/channel/intake/opt-out-read-route.ts. Shared by the
// opt-out-read and crisis-reply suites, which replay the same production reader.

export const OPT_OUT_READ_MODEL = 'gemini-4-hydrogen';
export const OPT_OUT_READ_LANE = { model: OPT_OUT_READ_MODEL, thinking: 'disabled', effort: 'low' };

function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

/** Built on the first live miss. `--cached-only` and `--dry` never need a key. */
export function optOutGeminiClient(agent, suite = 'opt-out-read') {
  let client;
  return () => {
    if (client) return client;
    const apiKey = geminiApiKey();
    if (!apiKey) throw new Error(`${suite} eval: GEMINI_API_KEY is not set`);
    client = agent.createRoutedClient({
      taskClass: 'background_classify_extract',
      fetch: globalThis.fetch,
      env: {
        ...process.env,
        GEMINI_API_KEY: apiKey,
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${OPT_OUT_READ_MODEL}`,
      },
    });
    return client;
  };
}
