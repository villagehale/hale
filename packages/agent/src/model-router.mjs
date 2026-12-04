// One config-driven route per task class. Defaults are today's path: direct
// Anthropic, and the model id the call site already chose. A fallback is off
// until MODEL_FALLBACK_<CLASS> or MODEL_ROUTES names one. A provider error
// (billing, 403, 429, 5xx, timeout) retries that same turn on the fallback.
// Nothing here writes a parent-facing line.
//
// triage_relevance and browser_signup_agent are slots. Nothing in the product
// calls them yet. Browser Use stays its own client. A TypeSafe Jev client is
// not built here.

import { LlmProviderError, createClaudeClient } from './claude-provider.mjs';
import { createGeminiGraderClient, geminiModelId } from './gemini-grader.mjs';

export const TASK_CLASSES = Object.freeze([
  'parent_reply',
  'background_classify_extract',
  'hard_reasoning_rules',
  'vision_photos_flyers',
  'browser_signup_agent',
  'eval_grader',
  'triage_relevance',
]);

const PROVIDERS = new Set(['anthropic', 'bedrock', 'gemini', 'openai']);

const SERVER_TOOL_PREFIXES = ['web_search_', 'web_fetch_', 'code_execution_', 'tool_search_'];

function read(env, name) {
  const value = env?.[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function assertClass(taskClass) {
  if (!TASK_CLASSES.includes(taskClass)) {
    throw new LlmProviderError(`unknown task class ${taskClass}`, 'unknown_class');
  }
}

export function parseProviderModel(spec, label) {
  if (typeof spec !== 'string' || spec.trim() === '') {
    throw new LlmProviderError(`${label} is empty`, 'bad_config');
  }
  const value = spec.trim();
  const colon = value.indexOf(':');
  const provider = (colon === -1 ? value : value.slice(0, colon)).trim().toLowerCase();
  const model = colon === -1 ? null : value.slice(colon + 1).trim();
  if (!PROVIDERS.has(provider)) {
    throw new LlmProviderError(
      `${label} provider must be anthropic, bedrock, gemini, or openai`,
      'unknown_provider',
    );
  }
  if (model === '') throw new LlmProviderError(`${label} is missing a model id`, 'bad_config');
  return { provider, model };
}

function jsonTable(env) {
  const raw = read(env, 'MODEL_ROUTES');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new LlmProviderError('MODEL_ROUTES must be a JSON object', 'bad_config');
  }
}

function jsonClass(env, taskClass) {
  const table = jsonTable(env);
  if (!table || !Object.hasOwn(table, taskClass)) return null;
  const entry = table[taskClass];
  if (!entry || typeof entry !== 'object') {
    throw new LlmProviderError(`MODEL_ROUTES.${taskClass} must be an object`, 'bad_config');
  }
  return entry;
}

function routeFromSpec(spec, label) {
  return { ...parseProviderModel(spec, label), source: label };
}

/**
 * Primary route. An explicit MODEL_ROUTE_<CLASS> wins, then MODEL_ROUTES,
 * then EVAL_GRADER_PROVIDER for the grader, then LLM_PROVIDER, then Anthropic
 * with the caller's own model id.
 */
export function resolveTaskRoute(taskClass, env = process.env, scope = 'runtime') {
  assertClass(taskClass);
  const suffix = taskClass.toUpperCase();
  const specific = read(env, `MODEL_ROUTE_${suffix}`);
  if (specific) return routeFromSpec(specific, `MODEL_ROUTE_${suffix}`);
  const entry = jsonClass(env, taskClass);
  if (typeof entry?.route === 'string') return routeFromSpec(entry.route, 'MODEL_ROUTES');
  if (taskClass === 'eval_grader') {
    const grader = read(env, 'EVAL_GRADER_PROVIDER');
    if (grader) {
      const parsed = parseProviderModel(grader, 'EVAL_GRADER_PROVIDER');
      return { ...parsed, source: 'EVAL_GRADER_PROVIDER' };
    }
    if (scope === 'eval') {
      const over = read(env, 'EVAL_LLM_PROVIDER');
      if (over && over.toLowerCase() !== 'gemini') {
        return routeFromSpec(over, 'EVAL_LLM_PROVIDER');
      }
    }
  }
  const global = read(env, 'LLM_PROVIDER');
  if (global) return routeFromSpec(global, 'LLM_PROVIDER');
  return { provider: 'anthropic', model: null, source: 'default' };
}

export function resolveTaskFallback(taskClass, env = process.env) {
  assertClass(taskClass);
  const suffix = taskClass.toUpperCase();
  const specific = read(env, `MODEL_FALLBACK_${suffix}`);
  if (specific) return parseProviderModel(specific, `MODEL_FALLBACK_${suffix}`);
  const entry = jsonClass(env, taskClass);
  if (typeof entry?.fallback === 'string') {
    return parseProviderModel(entry.fallback, 'MODEL_ROUTES');
  }
  return null;
}

/**
 * triage_relevance only. Unset threshold and unset escalate route means the
 * caller stays on its primary and does not make a second call. Not wired to
 * a call site.
 */
export function triageEscalation(confidence, env = process.env) {
  const entry = jsonClass(env, 'triage_relevance');
  const spec =
    read(env, 'MODEL_ESCALATE_TRIAGE_RELEVANCE') ??
    (typeof entry?.escalate === 'string' ? entry.escalate : undefined);
  const fromEnv = read(env, 'TRIAGE_RELEVANCE_MIN_CONFIDENCE');
  const fromJson =
    entry?.minConfidence === undefined || entry?.minConfidence === null
      ? undefined
      : String(entry.minConfidence);
  const raw = fromEnv ?? fromJson;
  if (!spec && raw === undefined) return { escalate: false, reason: 'unset' };
  const route = spec ? parseProviderModel(spec, 'MODEL_ESCALATE_TRIAGE_RELEVANCE') : null;
  if (!route) return { escalate: false, reason: 'no_escalate_route' };
  if (raw === undefined) return { escalate: false, reason: 'no_threshold', route };
  const threshold = Number(raw);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new LlmProviderError(
      'TRIAGE_RELEVANCE_MIN_CONFIDENCE must be between 0 and 1',
      'bad_config',
    );
  }
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    return { escalate: false, reason: 'no_confidence', route, threshold };
  }
  if (confidence >= threshold) return { escalate: false, reason: 'confident', route, threshold };
  return { escalate: true, reason: 'below_threshold', route, threshold };
}

/** Crusoe later. The slot records the endpoint and model. It does not call them. */
export function openAiCompatibleTarget(env = process.env) {
  return {
    endpoint: read(env, 'OPENAI_COMPAT_BASE_URL') ?? null,
    model: read(env, 'OPENAI_COMPAT_MODEL') ?? null,
  };
}

export function isFailoverError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'APIUserAbortError') return false;
  const status = typeof err.status === 'number' ? err.status : null;
  const type = err.error?.error?.type;
  if (type === 'billing_error') return true;
  if (status === 402 || status === 403 || status === 408 || status === 429) return true;
  if (status !== null && status >= 500) return true;
  if (
    err.name === 'APIConnectionTimeoutError' ||
    err.name === 'TimeoutError' ||
    err.name === 'APIConnectionError'
  ) {
    return true;
  }
  if (status === 400) {
    const message = String(err.error?.error?.message ?? err.message ?? '').toLowerCase();
    if (message.includes('credit balance') || message.includes('billing')) return true;
  }
  return false;
}

function serverTool(params) {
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

function pinModel(client, model) {
  if (!model) return client;
  const messages = new Proxy(client.messages, {
    get(target, prop, receiver) {
      if (prop !== 'create' && prop !== 'stream') return Reflect.get(target, prop, receiver);
      const value = Reflect.get(target, prop, receiver);
      return (params, ...rest) => value.call(target, { ...params, model }, ...rest);
    },
  });
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'messages') return messages;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function logLine(log, line) {
  (log ?? ((text) => console.info(text)))(JSON.stringify(line));
}

export function withProviderFailover(primary, options) {
  if (!options?.fallback) return primary;
  let fallbackClient;
  const clientFor = () => {
    fallbackClient ??= options.buildFallback();
    return fallbackClient;
  };
  const send = async (method, params, rest) => {
    const feature = serverTool(params);
    try {
      const value = primary.messages[method];
      return await value.call(primary.messages, params, ...rest);
    } catch (err) {
      if (!isFailoverError(err)) throw err;
      if (feature && options.fallback.provider !== 'anthropic') {
        logLine(options.log, {
          event: 'model_route_failover',
          class: options.taskClass,
          provider: options.from,
          fallback: options.fallback.provider,
          skipped: 'server_tool',
          feature,
        });
        throw err;
      }
      logLine(options.log, {
        event: 'model_route_failover',
        class: options.taskClass,
        provider: options.from,
        fallback: options.fallback.provider,
        status: typeof err.status === 'number' ? err.status : null,
        type: err.error?.error?.type ?? err.name ?? null,
      });
      const next = {
        ...params,
        model: options.fallback.model ?? options.primaryModel ?? params?.model,
      };
      try {
        const fallback = clientFor();
        return await fallback.messages[method].call(fallback.messages, next, ...rest);
      } catch (fallbackErr) {
        if (fallbackErr && typeof fallbackErr === 'object' && !fallbackErr.cause) {
          fallbackErr.cause = err;
        }
        throw fallbackErr;
      }
    }
  };
  const messages = {
    create: (params, ...rest) => send('create', params, rest),
    stream: (params, ...rest) => send('stream', params, rest),
    countTokens: (params, ...rest) =>
      primary.messages.countTokens?.call(primary.messages, params, ...rest),
  };
  return new Proxy(primary, {
    get(target, prop, receiver) {
      if (prop === 'messages') return messages;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function buildProvider(route, options, env, taskClass) {
  if (route.provider === 'openai') {
    const target = openAiCompatibleTarget(env);
    throw new LlmProviderError(
      `openai-compatible provider is not wired (class=${taskClass}, endpoint=${target.endpoint ?? 'OPENAI_COMPAT_BASE_URL'})`,
      'provider_not_wired',
    );
  }
  if (route.provider === 'gemini') {
    if (taskClass !== 'eval_grader') {
      throw new LlmProviderError('gemini is wired for eval_grader only', 'provider_not_wired');
    }
    return createGeminiGraderClient({
      env,
      model: route.model ?? geminiModelId(env),
      fetch: options.fetch,
    });
  }
  if (route.provider === 'bedrock') {
    return createClaudeClient({
      apiKey: options.apiKey,
      timeout: options.timeout,
      maxRetries: options.maxRetries,
      fetch: options.fetch,
      scope: options.scope,
      env: { ...env, LLM_PROVIDER: 'bedrock' },
    });
  }
  return createClaudeClient({
    apiKey: options.apiKey,
    timeout: options.timeout,
    maxRetries: options.maxRetries,
    fetch: options.fetch,
    scope: options.scope,
    env: { ...env, LLM_PROVIDER: 'anthropic' },
  });
}

/**
 * The production and grader door. With no route and no fallback this is the
 * raw Anthropic client the call site built before this router existed.
 */
export function createRoutedClient(options = {}) {
  const env = options.env ?? process.env;
  const taskClass = options.taskClass ?? 'parent_reply';
  if (options.baseURL) {
    return createClaudeClient({ ...options, env });
  }
  const route = resolveTaskRoute(taskClass, env, options.scope ?? 'runtime');
  const fallback = resolveTaskFallback(taskClass, env);
  if (route.provider === 'anthropic' && !route.model && !fallback) {
    return createClaudeClient({
      apiKey: options.apiKey,
      timeout: options.timeout,
      maxRetries: options.maxRetries,
      fetch: options.fetch,
      scope: options.scope,
      env,
    });
  }
  const primary = pinModel(buildProvider(route, options, env, taskClass), route.model);
  if (!fallback) return primary;
  return withProviderFailover(primary, {
    taskClass,
    from: route.provider,
    fallback,
    primaryModel: route.model,
    log: options.log,
    buildFallback: () => pinModel(buildProvider(fallback, options, env, taskClass), fallback.model),
  });
}
