// Gemini 4 hydrogen on GCP for the email-alert and Kat classifier evals.
// Same pin as emailAlertClient / the kid judge / the inbound screen:
// background_classify_extract → gemini:gemini-4-hydrogen, and contextCache so
// system+tools are stored as cachedContents. The first call is still
// generateContent. --cached-only never builds this client.

function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

/** Built on the first live miss. `--cached-only` and `--dry` never need a key. */
export function geminiHydrogenClient(agent, suite) {
  let client;
  return () => {
    if (client) return client;
    const apiKey = geminiApiKey();
    if (!apiKey) throw new Error(`${suite} eval: GEMINI_API_KEY is not set`);
    client = agent.createRoutedClient({
      taskClass: 'background_classify_extract',
      fetch: globalThis.fetch,
      contextCache: true,
      env: {
        ...process.env,
        GEMINI_API_KEY: apiKey,
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-hydrogen',
      },
    });
    return client;
  };
}
