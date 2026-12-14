// The kid-relevance eval client. Same pin as
// apps/web/lib/integrations/kid-relevance/judge-route.ts: Gemini 4 Carbon on
// background_classify_extract. The skill's screen lane id is claude-haiku-5-5,
// which Bedrock refuses. `--cached-only` never calls this.

function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

/** Built on the first live miss. A cache hit never needs a key. */
export function kidRelevanceGeminiClient(agent, model) {
  let client;
  return () => {
    if (client) return client;
    const apiKey = geminiApiKey();
    if (!apiKey) throw new Error('kid-relevance eval: GEMINI_API_KEY is not set');
    client = agent.createRoutedClient({
      taskClass: 'background_classify_extract',
      fetch: globalThis.fetch,
      env: {
        ...process.env,
        GEMINI_API_KEY: apiKey,
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: `gemini:${model}`,
      },
    });
    return client;
  };
}
