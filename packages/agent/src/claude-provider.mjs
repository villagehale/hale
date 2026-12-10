// One Claude client for the runtime and the eval harness.
//
// LLM_PROVIDER=anthropic|bedrock, default anthropic. EVAL_LLM_PROVIDER overrides
// that for eval clients only, so a grader run can move first. Unset, this file
// returns the same Anthropic SDK client the apps built by hand: no proxy, no
// model rewrite. Prod credentials are BEDROCK_AWS_* because
// Vercel reserves AWS_*; AWS_* remains the local-dev fallback.
//
// Bedrock ids are inference profiles. bedrock-runtime does not take the bare
// model id for Claude 5.5 outside a single region that is not ours (Opus
// in-region is eu-west-2 only; Haiku and Sonnet have no in-region id). Checked
// against the Bedrock model cards on 2026-12-04.
//
// Calls Bedrock cannot serve stay on Anthropic, and say so. They are not
// silently dropped and not sent to a host that will 400:
//   - server-side tools (web_search, web_fetch, code execution, tool search)
// messages.countTokens stays on the same client. Bedrock's SDK deletes the
// method, and the AI Gateway may not serve /v1/messages/count_tokens. Either
// case returns a local token estimate so a spend cap still has a number. It
// does not fall through to direct Anthropic.
// The Messages body otherwise goes through unchanged, including thinking,
// output_config, cache_control, and tool_use. Prompt caching (5 minute and 1
// hour) is supported on Haiku 5.5, Sonnet 5.5, and Opus 5.5. Files API,
// Message Batches, and beta-only endpoints are unused; do not point them at
// Bedrock.
//
// Bedrock batch (CreateModelInvocationJob) is not wired. It needs an S3 bucket
// in the job's region, a service role Bedrock can assume (s3:GetObject on the
// input, s3:PutObject on the output, bedrock:InvokeModel on the profile), JSONL
// of at least 100 records, and a model card that lists batch. Prompt caching
// does not apply to batch. Opus 5.5 has been reported unsupported while Opus 5
// was supported, so confirm the card before building a path.

import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import Anthropic from '@anthropic-ai/sdk';

const noted = new Set();

export class LlmProviderError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'LlmProviderError';
    this.code = code;
  }
}

/**
 * Newest Claude this account can invoke: Opus 4.6, us geo profile.
 * Account 156189283302 (us-east-1) returns AccessDenied for every Claude 5.x
 * id, including Haiku 5.5, on the us and global profiles. The invocable ids
 * are Opus 4.6, Opus 4.5, Sonnet 4.6, and Haiku 4.5. There is no second attempt
 * on a 5.x id. BEDROCK_FAILOVER_MODEL overrides this profile.
 *
 * Opus 4.6 model card (bedrock-runtime): geo id us.anthropic.claude-opus-4-6-v1.
 * Adaptive thinking and output_config.effort are supported. between_tools is a 400.
 */
export const BEDROCK_FAILOVER_MODEL = 'us.anthropic.claude-opus-4-6-v1';

export function resolveBedrockFailoverModel(env = process.env) {
  const value = env?.BEDROCK_FAILOVER_MODEL;
  if (typeof value !== 'string') return BEDROCK_FAILOVER_MODEL;
  const trimmed = value.trim();
  return trimmed === '' ? BEDROCK_FAILOVER_MODEL : trimmed;
}

export const BEDROCK_MODELS = {
  // Dated profile. Haiku 4.5 answered on this account (Dec 3 2026). Claude 5.5 did not.
  'claude-haiku-4-5': {
    modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    profiles: {
      us: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      eu: 'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
      au: 'au.anthropic.claude-haiku-4-5-20251001-v1:0',
      jp: 'jp.anthropic.claude-haiku-4-5-20251001-v1:0',
      global: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    },
  },
  // Opus 4.6 model card: no in-region id. us / eu / au / global profiles.
  'claude-opus-4-6': {
    modelId: 'anthropic.claude-opus-4-6-v1',
    profiles: {
      us: 'us.anthropic.claude-opus-4-6-v1',
      eu: 'eu.anthropic.claude-opus-4-6-v1',
      au: 'au.anthropic.claude-opus-4-6-v1',
      global: 'global.anthropic.claude-opus-4-6-v1',
    },
  },
  'claude-sonnet-4-6': {
    modelId: 'anthropic.claude-sonnet-4-6',
    profiles: {
      us: 'us.anthropic.claude-sonnet-4-6',
      global: 'global.anthropic.claude-sonnet-4-6',
    },
  },
  'claude-opus-4-5': {
    modelId: 'anthropic.claude-opus-4-5-20251101-v1:0',
    profiles: {
      us: 'us.anthropic.claude-opus-4-5-20251101-v1:0',
      global: 'global.anthropic.claude-opus-4-5-20251101-v1:0',
    },
  },
  'claude-haiku-5-5': {
    modelId: 'anthropic.claude-haiku-5-5',
    profiles: {
      us: 'us.anthropic.claude-haiku-5-5',
      ca: 'ca.anthropic.claude-haiku-5-5',
      eu: 'eu.anthropic.claude-haiku-5-5',
      au: 'au.anthropic.claude-haiku-5-5',
      jp: 'jp.anthropic.claude-haiku-5-5',
      global: 'global.anthropic.claude-haiku-5-5',
    },
  },
  'claude-sonnet-5-5': {
    modelId: 'anthropic.claude-sonnet-5-5',
    profiles: {
      us: 'us.anthropic.claude-sonnet-5-5',
      ca: 'ca.anthropic.claude-sonnet-5-5',
      eu: 'eu.anthropic.claude-sonnet-5-5',
      au: 'au.anthropic.claude-sonnet-5-5',
      global: 'global.anthropic.claude-sonnet-5-5',
    },
  },
  'claude-opus-5-5': {
    modelId: 'anthropic.claude-opus-5-5',
    profiles: {
      us: 'us.anthropic.claude-opus-5-5',
      eu: 'eu.anthropic.claude-opus-5-5',
      au: 'au.anthropic.claude-opus-5-5',
      jp: 'jp.anthropic.claude-opus-5-5',
      global: 'global.anthropic.claude-opus-5-5',
    },
  },
  // Sonnet 4.6 is the Claude id this account can call. There is no ca. profile
  // (checked against the Bedrock model card, 2026-12). 5.5 stays mapped for the
  // lanes that still name it; Bedrock returns AccessDenied for those.
  'claude-sonnet-4-6': {
    modelId: 'anthropic.claude-sonnet-4-6',
    profiles: {
      us: 'us.anthropic.claude-sonnet-4-6',
      eu: 'eu.anthropic.claude-sonnet-4-6',
      au: 'au.anthropic.claude-sonnet-4-6',
      jp: 'jp.anthropic.claude-sonnet-4-6',
      global: 'global.anthropic.claude-sonnet-4-6',
    },
  },
};

// The 5.5 profiles stay so an explicit route still resolves. This account is not
// granted them, and failover does not try them.

const GEOS = new Set(['us', 'ca', 'eu', 'au', 'jp', 'global']);

const SERVER_TOOL_PREFIXES = ['web_search_', 'web_fetch_', 'code_execution_', 'tool_search_'];

const PROFILE_ID = /^(?:us|ca|eu|au|jp|global)\.anthropic\.claude-/;

function read(env, name) {
  const value = env?.[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function pickProvider(env, scope) {
  if (scope === 'eval') {
    const over = read(env, 'EVAL_LLM_PROVIDER');
    if (over) return { name: 'EVAL_LLM_PROVIDER', value: over.toLowerCase() };
  }
  return { name: 'LLM_PROVIDER', value: (read(env, 'LLM_PROVIDER') ?? '').toLowerCase() };
}

export function resolveLlmProvider(env = process.env, scope = 'runtime') {
  const picked = pickProvider(env, scope);
  if (picked.value === '' || picked.value === 'anthropic') {
    throw new LlmProviderError('direct Anthropic is not a Hale provider', 'anthropic_retired');
  }
  if (picked.value === 'bedrock') return 'bedrock';
  throw new LlmProviderError(`${picked.name} must be bedrock`, 'unknown_provider');
}

export function inferenceGeo(env = process.env) {
  const raw = (read(env, 'BEDROCK_INFERENCE_GEO') ?? 'us').toLowerCase();
  if (!GEOS.has(raw)) {
    throw new LlmProviderError(
      'BEDROCK_INFERENCE_GEO must be us, ca, eu, au, jp, or global',
      'unsupported_geo',
    );
  }
  return raw;
}

export function bedrockModelId(model, geo = 'us') {
  if (typeof model !== 'string' || model === '') {
    throw new LlmProviderError('llm_provider: missing model id', 'unknown_model');
  }
  if (PROFILE_ID.test(model)) return model;
  const row = BEDROCK_MODELS[model];
  if (!row) {
    throw new LlmProviderError(`llm_provider: no Bedrock model id for ${model}`, 'unknown_model');
  }
  const id = row.profiles[geo];
  if (!id) {
    throw new LlmProviderError(
      `llm_provider: ${model} has no ${geo} inference profile on Bedrock`,
      'unsupported_geo',
    );
  }
  return id;
}

export function graderSymbol(tier, env = process.env) {
  const raw = (read(env, 'EVAL_GRADER_MODEL') ?? '').toLowerCase();
  if (raw === 'haiku') return 'HAIKU_MODEL';
  if (raw === 'opus') return 'OPUS_MODEL';
  if (raw === 'sonnet') return 'SONNET_MODEL';
  if (raw !== '') {
    throw new LlmProviderError(
      'EVAL_GRADER_MODEL must be haiku, sonnet, or opus',
      'unknown_provider',
    );
  }
  return tier === 'sonnet' ? 'JUDGE_MODEL' : 'HAIKU_MODEL';
}

function serverToolFeature(params) {
  const tools = params?.tools;
  if (!Array.isArray(tools)) return null;
  for (const tool of tools) {
    const type = tool?.type;
    if (typeof type !== 'string') continue;
    for (const prefix of SERVER_TOOL_PREFIXES) {
      if (type.startsWith(prefix)) return type;
    }
  }
  return null;
}

/**
 * Silence after response headers before the stream is failed. The Anthropic SDK
 * clears its request timeout once headers arrive, so this is what stops a
 * Bedrock or Anthropic stream from hanging. A caller can set `streamIdleTimeout`.
 */
export const STREAM_IDLE_TIMEOUT_MS = 15_000;

function requestUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object' && 'url' in input) return String(input.url);
  return '';
}

function bodyRequestsStream(body) {
  if (typeof body !== 'string') return false;
  try {
    return JSON.parse(body).stream === true;
  } catch {
    return false;
  }
}

function isStreamRequest(input, init) {
  const url = requestUrl(input);
  if (url.includes('streamGenerateContent') || url.includes('invoke-with-response-stream')) {
    return true;
  }
  const headers = new Headers(init?.headers ?? input?.headers);
  const accept = headers.get('accept');
  if (accept?.includes('text/event-stream')) return true;
  return bodyRequestsStream(init?.body);
}

/**
 * Errors the response body when a stream goes quiet. Non-stream responses are
 * returned as the transport gave them: a create call is still bounded by the
 * request timeout, which stays armed until the body arrives.
 */
export function fetchWithStreamIdle(fetchImpl, idleMs) {
  const base = fetchImpl ?? globalThis.fetch.bind(globalThis);
  if (!(idleMs > 0)) return base;
  return async (input, init) => {
    const response = await base(input, init);
    if (!response?.body || !isStreamRequest(input, init)) return response;
    const headers = new Headers(response.headers);
    // fetch has already decoded the body. Leaving these on would make the next
    // reader gunzip or stop at a length that no longer matches.
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(bodyWithIdleTimeout(response.body, idleMs), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

function bodyWithIdleTimeout(body, idleMs) {
  const reader = body.getReader();
  let timer;
  let settled = false;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return new ReadableStream({
    async pull(controller) {
      if (settled) return;
      const read = reader.read();
      read.catch(() => {});
      const idle = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new DOMException(`The stream was idle for ${idleMs}ms`, 'TimeoutError'));
        }, idleMs);
      });
      // Race can settle on the read while this timer still fires.
      idle.catch(() => {});
      try {
        const next = await Promise.race([read, idle]);
        clear();
        if (next.done) {
          settled = true;
          controller.close();
          return;
        }
        if (next.value !== undefined) controller.enqueue(next.value);
      } catch (err) {
        clear();
        settled = true;
        reader.cancel(err).catch(() => {});
        try {
          controller.error(err);
        } catch {
          // The consumer already cancelled this stream.
        }
      }
    },
    cancel(reason) {
      clear();
      settled = true;
      return reader.cancel(reason);
    },
  });
}

function anthropicOptions(options) {
  const opts = {};
  if (options.apiKey !== undefined) opts.apiKey = options.apiKey;
  if (options.timeout !== undefined) opts.timeout = options.timeout;
  if (options.maxRetries !== undefined) opts.maxRetries = options.maxRetries;
  const idle = options.streamIdleTimeout ?? STREAM_IDLE_TIMEOUT_MS;
  opts.fetch = fetchWithStreamIdle(options.fetch, idle);
  if (options.baseURL) opts.baseURL = options.baseURL;
  return opts;
}

// A static import on purpose: the Next bundler does not follow a runtime
// createRequire, so Prod shipped without this package and every Bedrock
// failover threw "Cannot find module" (Dec 6 2026).
function loadAnthropicBedrock() {
  const ctor = AnthropicBedrock;
  if (typeof ctor !== 'function') {
    throw new LlmProviderError(
      'llm_provider: @anthropic-ai/bedrock-sdk did not load',
      'bedrock_config',
    );
  }
  return ctor;
}

/** A Claude model id, including one prefixed with the Anthropic creator on a gateway. */
export function isClaudeModel(model) {
  if (typeof model !== 'string') return false;
  const id = model.trim().toLowerCase();
  return id.includes('claude') || id.startsWith('anthropic/');
}

function rejectGatewayClaude(params) {
  if (!isClaudeModel(params?.model)) return;
  throw new LlmProviderError('Claude is not sent through the AI Gateway', 'anthropic_retired');
}

function guardGatewayClaude(client) {
  const messages = client.messages;
  for (const name of ['create', 'stream', 'countTokens']) {
    const original = messages[name];
    if (typeof original !== 'function') continue;
    const bound = original.bind(messages);
    messages[name] = (params, ...rest) => {
      rejectGatewayClaude(params);
      return bound(params, ...rest);
    };
  }
  return client;
}

function serverToolUnsupported(feature) {
  const err = new Error(`llm_provider: Bedrock cannot serve ${feature}`);
  err.status = 400;
  err.name = 'BadRequestError';
  return err;
}

/**
 * Input tokens for a spend cap when the client cannot count. Same bytes/3
 * heuristic as the eval dry-run estimate: not a bound, and not a skipped cap.
 */
export function estimateInputTokens(request) {
  const { system, messages, tools, output_config } = request ?? {};
  const bytes = Buffer.byteLength(JSON.stringify({ system, messages, tools, output_config }));
  return Math.ceil(bytes / 3);
}

function countTokensUnsupported(err) {
  const status = err?.status ?? err?.statusCode;
  if (status === 404 || status === 405 || status === 501) return true;
  if (err?.name === 'NotFoundError') return true;
  const message = String(err?.message ?? '').toLowerCase();
  return (
    status === 400 &&
    /count[_ ]tokens/.test(message) &&
    /not found|not supported|unknown|unrecognized/.test(message)
  );
}

function noteCountEstimate(reason) {
  const key = `count_estimate:${reason}`;
  if (noted.has(key)) return;
  noted.add(key);
  console.info(`llm_provider count_tokens=estimate reason=${reason}`);
}

function estimatedCount(request, reason) {
  noteCountEstimate(reason);
  return { input_tokens: estimateInputTokens(request) };
}

/** Count on this client. A missing or unsupported endpoint estimates instead. */
function countTokensOrEstimate(method, thisArg, params, rest) {
  if (typeof method !== 'function') return Promise.resolve(estimatedCount(params, 'missing'));
  return Promise.resolve()
    .then(() => method.call(thisArg, params, ...rest))
    .catch((err) => {
      if (countTokensUnsupported(err)) return estimatedCount(params, 'unsupported');
      throw err;
    });
}

/** Gateway clients keep create on their base URL and estimate when count_tokens 404s. */
function withCountTokensFallback(client) {
  const messages = client.messages;
  const method =
    typeof messages.countTokens === 'function' ? messages.countTokens.bind(messages) : undefined;
  messages.countTokens = (params, ...rest) => countTokensOrEstimate(method, messages, params, rest);
  return client;
}

/**
 * What a Bedrock Claude id accepts. Opus 4.6 and Sonnet 4.6 take adaptive
 * thinking and output_config.effort (Bedrock adaptive-thinking table). Haiku
 * 4.5 and Opus 4.5 400 on both. between_tools is a 400 on the 4.6 models.
 * output_config.format stays on every model: dropping it broke tool parsing.
 */
function bedrockCapabilities(model) {
  const id = String(model ?? '');
  if (/claude-(?:opus|sonnet)-4-6/.test(id)) {
    return { adaptive: true, effort: true, betweenTools: false };
  }
  if (/claude-(?:haiku|opus|sonnet)-4-5/.test(id)) {
    return { adaptive: false, effort: false, betweenTools: false };
  }
  return { adaptive: true, effort: true, betweenTools: true };
}

export function shapeBedrockRequest(model, params) {
  if (!params || typeof params !== 'object') return params;
  const caps = bedrockCapabilities(model);
  const next = { ...params };
  let changed = false;
  const thinking = params.thinking;
  if (thinking && typeof thinking === 'object' && typeof thinking.type === 'string') {
    if (
      (thinking.type === 'adaptive' && !caps.adaptive) ||
      (thinking.type === 'between_tools' && !caps.betweenTools)
    ) {
      next.thinking = { type: 'disabled' };
      changed = true;
    }
  }
  const output = params.output_config;
  if (output && typeof output === 'object' && Object.hasOwn(output, 'effort') && !caps.effort) {
    const { effort: _effort, ...rest } = output;
    next.output_config = Object.keys(rest).length === 0 ? undefined : rest;
    changed = true;
  }
  return changed ? next : params;
}

export function attachModelRouting(client, ctx) {
  const messages = new Proxy(client.messages, {
    get(target, prop, receiver) {
      if (prop !== 'create' && prop !== 'stream' && prop !== 'countTokens') {
        return Reflect.get(target, prop, receiver);
      }
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'countTokens') {
        return (params, ...rest) => countTokensOrEstimate(value, target, params, rest);
      }
      return (params, ...rest) => {
        const feature = serverToolFeature(params);
        if (feature) {
          const err = serverToolUnsupported(feature);
          if (prop === 'stream') throw err;
          return Promise.reject(err);
        }
        const requested = typeof params?.model === 'string' ? params.model : '';
        const model = bedrockModelId(requested, ctx.geo);
        const shaped = shapeBedrockRequest(model, params);
        return value.call(target, { ...shaped, model }, ...rest);
      };
    },
  });
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'messages') return messages;
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * Vercel reserves AWS_* on hale-web, so Prod and Preview set BEDROCK_AWS_*.
 * A local shell can keep the standard AWS_* chain. When any BEDROCK_AWS_*
 * value is present, the standard chain is not mixed in (a leftover session
 * token would belong to a different account).
 */
export function bedrockCredentials(env = process.env) {
  const prefixed =
    read(env, 'BEDROCK_AWS_ACCESS_KEY_ID') ||
    read(env, 'BEDROCK_AWS_SECRET_ACCESS_KEY') ||
    read(env, 'BEDROCK_AWS_REGION') ||
    read(env, 'BEDROCK_AWS_SESSION_TOKEN');
  if (prefixed) {
    return {
      region: read(env, 'BEDROCK_AWS_REGION'),
      accessKey: read(env, 'BEDROCK_AWS_ACCESS_KEY_ID'),
      secretKey: read(env, 'BEDROCK_AWS_SECRET_ACCESS_KEY'),
      sessionToken: read(env, 'BEDROCK_AWS_SESSION_TOKEN') ?? null,
      source: 'BEDROCK_AWS',
    };
  }
  return {
    region: read(env, 'AWS_REGION') ?? read(env, 'AWS_DEFAULT_REGION'),
    accessKey: read(env, 'AWS_ACCESS_KEY_ID'),
    secretKey: read(env, 'AWS_SECRET_ACCESS_KEY'),
    sessionToken: read(env, 'AWS_SESSION_TOKEN') ?? null,
    source: 'AWS',
  };
}

function bedrockClient(options, env) {
  const creds = bedrockCredentials(env);
  if (!creds.region) {
    throw new LlmProviderError(`${creds.source}_REGION is not set`, 'bedrock_config');
  }
  if (!creds.accessKey || !creds.secretKey) {
    throw new LlmProviderError(
      `${creds.source}_ACCESS_KEY_ID and ${creds.source}_SECRET_ACCESS_KEY are not set`,
      'bedrock_config',
    );
  }
  const geo = inferenceGeo(env);
  const AnthropicBedrock = loadAnthropicBedrock();
  const raw = new AnthropicBedrock({
    awsRegion: creds.region,
    awsAccessKey: creds.accessKey,
    awsSecretKey: creds.secretKey,
    awsSessionToken: creds.sessionToken,
    ...anthropicOptions({
      timeout: options.timeout,
      maxRetries: options.maxRetries,
      fetch: options.fetch,
      streamIdleTimeout: options.streamIdleTimeout,
    }),
  });
  return attachModelRouting(raw, { geo });
}

/**
 * The only Anthropic / AnthropicBedrock construction in the repo.
 * A baseURL is the AI Gateway, and it refuses a Claude model. There is no
 * direct Anthropic client.
 */
export function createClaudeClient(options = {}) {
  const env = options.env ?? process.env;
  if (options.baseURL) {
    return guardGatewayClaude(withCountTokensFallback(new Anthropic(anthropicOptions(options))));
  }
  if (resolveLlmProvider(env, options.scope ?? 'runtime') === 'bedrock') {
    return bedrockClient(options, env);
  }
  throw new LlmProviderError('direct Anthropic is not a Hale provider', 'anthropic_retired');
}
