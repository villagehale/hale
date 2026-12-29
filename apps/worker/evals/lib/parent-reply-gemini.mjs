// Parent replies for the onboarding recording. Same routed Gemini client as
// thread-onboarding-v2: gemini-4-neon, failover off, no Claude, no Bedrock,
// no direct Anthropic. The cache key still keeps the speak lane id.
import { capSdkClient } from '../../../web/lib/testing/spend-cap.mjs';
import { priceRates, wrapEvalAnthropic } from './harness.mjs';

export const PARENT_REPLY_MODEL = 'gemini-4-neon';
export const JUDGE_MODEL = 'gemini-4-neon';
const OTHER_CALL_MODEL = 'gemini-4-carbon';

/**
 * The speak request still carries the lane id. Price the call that actually
 * runs: gemini-4-neon at $3 input and $15 output per million. Thinking is
 * already inside output_tokens.
 */
export function neonSpendRates(_model) {
  return priceRates(PARENT_REPLY_MODEL);
}

/** Bill every prompt token at the neon input rate, including a cache read. */
export function billedNeonMessage(message) {
  const usage = message?.usage;
  if (!usage) return message;
  const cached = usage.cache_read_input_tokens ?? 0;
  if (!cached) return message;
  return {
    ...message,
    usage: {
      ...usage,
      input_tokens: (usage.input_tokens ?? 0) + cached,
      cache_read_input_tokens: 0,
    },
  };
}

function billedNeonClient(client) {
  const messages = client.messages;
  return {
    ...client,
    messages: {
      countTokens: (request) => messages.countTokens(request),
      create: async (request, options) => billedNeonMessage(await messages.create(request, options)),
      stream: (request, options) => {
        const stream = messages.stream(request, options);
        return {
          ...stream,
          finalMessage: async () => billedNeonMessage(await stream.finalMessage()),
        };
      },
    },
  };
}

/** Judge route for this recording: Gemini neon, no Claude and no Bedrock peer. */
export function geminiJudgeEnv(env = process.env) {
  const next = { ...env, MODEL_ROUTE_EVAL_GRADER: `gemini:${JUDGE_MODEL}` };
  for (const key of Object.keys(next)) {
    if (key.startsWith('MODEL_FALLBACK_')) delete next[key];
  }
  if (String(next.MODEL_ROUTE_EVAL_GRADER).includes('gemini-3.8-flash')) {
    throw new Error('gemini-3.8-flash is not a recording route');
  }
  return next;
}

function geminiApiKey(env = process.env) {
  const named = (env.GEMINI_API_KEY ?? '').trim();
  if (named) return named;
  return (env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
}

/**
 * Built on the first live miss, so `--cached-only` and `--dry` never need a key.
 * Failover stays off: this client does not send the subject through Bedrock or Claude.
 */
export function parentReplyGeminiClient(agent, suite) {
  let client;
  return () => {
    if (client) return client;
    const apiKey = geminiApiKey();
    if (!apiKey) throw new Error(`${suite}: GEMINI_API_KEY is not set`);
    const env = { ...process.env, GEMINI_API_KEY: apiKey };
    for (const key of Object.keys(env)) {
      if (key.startsWith('MODEL_FALLBACK_') || key === 'MODEL_ROUTES' || key === 'LLM_PROVIDER') {
        delete env[key];
      }
    }
    const parentRoute =
      (process.env.MODEL_ROUTE_PARENT_REPLY ?? '').trim() || `gemini:${PARENT_REPLY_MODEL}`;
    const otherRoute =
      (process.env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT ?? '').trim() ||
      `gemini:${OTHER_CALL_MODEL}`;
    if (!parentRoute.startsWith('gemini:') || !otherRoute.startsWith('gemini:')) {
      throw new Error(`${suite}: the subject route must be Gemini`);
    }
    if (parentRoute.includes('gemini-3.8-flash') || otherRoute.includes('gemini-3.8-flash')) {
      throw new Error(`${suite}: gemini-3.8-flash is not a recording route`);
    }
    env.MODEL_ROUTE_PARENT_REPLY = parentRoute;
    env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT = otherRoute;
    client = capSdkClient(
      billedNeonClient(
        wrapEvalAnthropic(
          agent.createRoutedClient({
            taskClass: 'parent_reply',
            fetch: globalThis.fetch,
            failover: false,
            env,
          }),
          { suite, stage: 'gemini-reply' },
        ),
      ),
      { rates: neonSpendRates, tag: suite },
    );
    return client;
  };
}
