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

/** Hale id -> Bedrock foundation model id and the inference profiles that exist. */
export const BEDROCK_MODELS = {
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
};

// AWS has not opened Claude 5.5 on the Hale Bedrock account (156189283302): the model
// agreement reads NOT_AVAILABLE and every 5.5 call is a 403 "not available for this
// account" (Dec 3 and Dec 7 2026). Runtime failover therefore sends the newest
// generation the account can call, until BEDROCK_CLAUDE_GEN=5.5 says the gate is open.
// Eval scope never downgrades: an eval on Bedrock names the model it really ran.
// Each target was called live on the account on 2026-12-07.
export const BEDROCK_LEGACY = {
  'claude-haiku-5-5': {
    kind: 'haiku',
    profiles: {
      us: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      global: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    },
  },
  'claude-sonnet-5-5': {
    kind: 'sonnet',
    profiles: {
      us: 'us.anthropic.claude-sonnet-4-6',
      global: 'global.anthropic.claude-sonnet-4-6',
    },
  },
  'claude-opus-5-5': {
    kind: 'opus',
    profiles: {
      us: 'us.anthropic.claude-opus-4-6-v1',
      global: 'global.anthropic.claude-opus-4-6-v1',
    },
  },
};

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
  if (picked.value === '' || picked.value === 'anthropic') return 'anthropic';
  if (picked.value === 'bedrock') return 'bedrock';
  throw new LlmProviderError(`${picked.name} must be anthropic or bedrock`, 'unknown_provider');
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

/** The legacy Bedrock profile for a Hale 5.5 lane id, or null when the id is not one. */
export function bedrockLegacyTarget(model, geo = 'us') {
  const row = typeof model === 'string' ? BEDROCK_LEGACY[model] : undefined;
  if (!row) return null;
  return { id: geo === 'us' ? row.profiles.us : row.profiles.global, kind: row.kind };
}

/**
 * The request a 5.5 lane built, made valid for the 4.x model that stands in for it.
 * Measured on the account: Haiku 4.5 400s on adaptive thinking and on any effort;
 * Sonnet 4.6 and Opus 4.6 400 on `between_tools` and on effort `xhigh`.
 */
export function bedrockLegacyParams(params, kind) {
  const { thinking, output_config: outputConfig, ...rest } = params;
  const out = { ...rest };
  if (thinking?.type === 'between_tools') out.thinking = { type: 'disabled' };
  else if (thinking && !(kind === 'haiku' && thinking.type === 'adaptive')) out.thinking = thinking;
  if (outputConfig) {
    const { effort, ...config } = outputConfig;
    if (kind !== 'haiku' && effort !== undefined) {
      config.effort = effort === 'xhigh' ? 'high' : effort;
    }
    if (Object.keys(config).length > 0) out.output_config = config;
  }
  return out;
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

function noteStay(reason, feature) {
  const key = feature ? `${reason}:${feature}` : reason;
  if (noted.has(key)) return;
  noted.add(key);
  const featurePart = feature ? ` feature=${feature}` : '';
  console.info(`llm_provider stayed=anthropic reason=${reason}${featurePart}`);
}

function noteLegacy(lane, id) {
  const key = `legacy:${lane}`;
  if (noted.has(key)) return;
  noted.add(key);
  console.info(
    `llm_provider bedrock_legacy lane=${lane} model=${id} reason=claude_5_5_not_granted`,
  );
}

function anthropicStay(options, env, reason, feature) {
  const apiKey = options.apiKey ?? read(env, 'ANTHROPIC_API_KEY');
  if (!apiKey) {
    const featurePart = feature ? ` feature=${feature}` : '';
    throw new LlmProviderError(
      `llm_provider stayed=anthropic reason=${reason}${featurePart}; ANTHROPIC_API_KEY is not set`,
      reason,
    );
  }
  return new Anthropic(anthropicOptions({ ...options, apiKey, baseURL: undefined }));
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
          let stayed;
          try {
            stayed = ctx.stay('server_tool', feature);
          } catch (err) {
            return Promise.reject(err);
          }
          const method = stayed.messages[prop];
          return method.call(stayed.messages, params, ...rest);
        }
        const legacy = ctx.legacy ? bedrockLegacyTarget(params?.model, ctx.geo) : null;
        if (legacy) {
          noteLegacy(params.model, legacy.id);
          return value.call(
            target,
            { ...bedrockLegacyParams(params, legacy.kind), model: legacy.id },
            ...rest,
          );
        }
        const model = bedrockModelId(params?.model, ctx.geo);
        return value.call(target, { ...params, model }, ...rest);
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
  let stayed;
  return attachModelRouting(raw, {
    geo,
    legacy: (options.scope ?? 'runtime') !== 'eval' && read(env, 'BEDROCK_CLAUDE_GEN') !== '5.5',
    stay(reason, feature) {
      noteStay(reason, feature);
      stayed ??= anthropicStay(options, env, reason, feature);
      return stayed;
    },
  });
}

/**
 * The only Anthropic / AnthropicBedrock construction in the repo.
 * A baseURL (the AI Gateway) stays on the Anthropic SDK even when the switch is Bedrock.
 */
export function createClaudeClient(options = {}) {
  const env = options.env ?? process.env;
  if (options.baseURL || resolveLlmProvider(env, options.scope ?? 'runtime') === 'anthropic') {
    const client = new Anthropic(anthropicOptions(options));
    // A baseURL is the AI Gateway. Its count_tokens route may not exist; the
    // spend cap still needs a number from this same client.
    return options.baseURL ? withCountTokensFallback(client) : client;
  }
  return bedrockClient(options, env);
}
