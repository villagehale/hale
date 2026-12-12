// config.ts allows a missing DATABASE_URL at import (Preview web builds load
// the worker with no URL). The dummy stays so a test that opens the pool has
// a stable non-server value instead of taking the unconfigured branch.
process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';
process.env.NODE_ENV ??= 'test';

// Removed, not vi.stubEnv and not '': unstubAllEnvs restores whatever a later stub
// captured, which is already absent, and the worker env schema rejects an empty
// string. Assigning undefined would store the string "undefined". No test can bring
// a live key back.
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.ANTHROPIC_API_KEY;
// A shell export must not flip the suite onto Bedrock or a different grader.
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.LLM_PROVIDER;
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.EVAL_LLM_PROVIDER;
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.EVAL_GRADER_MODEL;
// biome-ignore lint/performance/noDelete: process.env only unsets with delete
delete process.env.BEDROCK_INFERENCE_GEO;
for (const key of [
  'MODEL_ROUTES',
  'EVAL_GRADER_PROVIDER',
  'EVAL_GEMINI_MODEL',
  'EVAL_GEMINI_PRO_MODEL',
  'TRIAGE_RELEVANCE_MIN_CONFIDENCE',
  'GEMINI_API_KEY',
  'OPENAI_COMPAT_BASE_URL',
  'OPENAI_COMPAT_MODEL',
  'MODEL_CIRCUIT_FAILURES',
  'MODEL_CIRCUIT_COOLDOWN_MS',
]) {
  delete process.env[key];
}
for (const key of Object.keys(process.env)) {
  if (
    key.startsWith('MODEL_ROUTE_') ||
    key.startsWith('MODEL_FALLBACK_') ||
    key.startsWith('MODEL_ESCALATE_') ||
    key.startsWith('BEDROCK_AWS_')
  ) {
    delete process.env[key];
  }
}

// Gemini is the default client, and construction throws when the key is absent.
// This is not a live key. A test that asserts the missing-key error deletes it.
process.env.GEMINI_API_KEY = 'AQ.test-vitest-placeholder';
