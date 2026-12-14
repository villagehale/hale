/**
 * The kid-relevance classifier.
 *
 * The skill's task stays `screen`, whose lane id is `claude-haiku-5-5`. Bedrock
 * cannot serve Claude 5.5, and the class default (`gemini-3.8-flash`) is not the
 * model this judge runs. This client is pinned to Gemini 4 Carbon on GCP. Other
 * `background_classify_extract` callers keep their own route.
 */
export const KID_RELEVANCE_MODEL = 'gemini-4-carbon';

export const KID_RELEVANCE_ROUTE = `gemini:${KID_RELEVANCE_MODEL}`;

export function kidRelevanceJudgeEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: KID_RELEVANCE_ROUTE,
  };
}
