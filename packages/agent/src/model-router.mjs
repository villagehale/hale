// One config-driven route per task class. Defaults are today's path: direct
// Anthropic, and the model id the call site already chose. A Gemini or Bedrock
// primary also fails over to the other of those two on a timeout, a 5xx, a 400,
// or a credit/quota error, even when MODEL_FALLBACK_<CLASS> is unset. A
// configured fallback to a different provider is honored. A same-provider
// fallback is not the other provider, so the peer is used instead.
// messages.stream() returns its stream object on the same turn. The fallback
// runs only when the primary errors before the first content event: a text
// delta, or a tool_use start or input delta. message_start arrives with the
// headers, so it is held, with the other preamble, until that content, and
// dropped if this stream fails first. A parent then never sees the primary's
// events ahead of the fallback. An error after content stays on this turn,
// so a parent is not sent two replies.
//
// MODEL_CIRCUIT_FAILURES consecutive primary failures or timeouts (default 3)
// send that provider and class straight to the fallback for
// MODEL_CIRCUIT_COOLDOWN_MS (default 30000). The next call probes the primary.
// Each transition is one JSON line, event model_route_circuit.
//
// Route, fallback, and circuit env are read on every call. The worker
// (anthropicClient) and the web factories (pipelineClient, activityClient)
// keep this client for the process, so a process.env edit is picked up on the
// next call. Preview and Prod inject env at process start, so an env edit
// there still needs a new process. The key and timeout are the ones from
// construction. When a cross-provider peer is armed, the primary is built
// with maxRetries 0: the caller's retry is the other provider, not a second
// wait on the one that just timed out.
// Nothing here writes a parent-facing line.
//
// triage_relevance and browser_signup_agent are slots. Nothing in the product
// calls them yet. Browser Use stays its own client. A TypeSafe Jev client is
// not built here.

import Anthropic from '@anthropic-ai/sdk';
import { BEDROCK_MODELS, LlmProviderError, createClaudeClient } from './claude-provider.mjs';
import { createGeminiGraderClient, geminiModelId } from './gemini-grader.mjs';
import { DEFAULT_GEMINI_RUNTIME_MODEL, createGeminiClient } from './gemini-provider.mjs';

export const TASK_CLASSES = Object.freeze([
  'parent_reply',
  'background_classify_extract',
  'hard_reasoning_rules',
  'vision_photos_flyers',
  'browser_signup_agent',
  'eval_grader',
  'triage_relevance',
]);

const PROVIDERS = new Set(['anthropic', 'bedrock', 'gemini', 'gateway', 'openai']);

// VIL-952: an env-switchable lane option (DeepSeek V4 Flash/Pro, GLM-5.3 Flash) through
// the AI Gateway's Anthropic Messages surface. Not a default anywhere: a lane moves to it
// only by MODEL_ROUTE_<CLASS>=gateway:<creator/model>, after Gemini fails that lane's eval.
const GATEWAY_MESSAGES_BASE_URL = 'https://ai-gateway.vercel.sh';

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
      `${label} provider must be anthropic, bedrock, gemini, gateway, or openai`,
      'unknown_provider',
    );
  }
  if (model === '') throw new LlmProviderError(`${label} is missing a model id`, 'bad_config');
  return { provider, model };
}

// Preview and Development carry no Anthropic key (Sloane, 2026-12-06). A branch deploy
// with no route of its own runs on Gemini, on the models Prod's routes use, so it never
// falls to the direct-Anthropic default with nothing to call it with. Prod is not
// touched: VERCEL_ENV must say preview or development, and an explicit MODEL_ROUTE_*,
// MODEL_ROUTES or LLM_PROVIDER still wins over this.
const NON_PROD_GEMINI_MODELS = Object.freeze({
  parent_reply: 'gemini-4-hydrogen',
  hard_reasoning_rules: 'gemini-4-hydrogen',
  background_classify_extract: 'gemini-3.8-flash',
  vision_photos_flyers: 'gemini-3.8-flash',
  triage_relevance: 'gemini-3.5-flash-lite',
});

function nonProdGeminiRoute(taskClass, env, scope) {
  if (scope !== 'runtime') return null;
  const deploy = read(env, 'VERCEL_ENV');
  if (deploy !== 'preview' && deploy !== 'development') return null;
  if (!read(env, 'GEMINI_API_KEY')) return null;
  const model = NON_PROD_GEMINI_MODELS[taskClass];
  return model ? { provider: 'gemini', model, source: 'non_prod_default' } : null;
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
 * then EVAL_GRADER_PROVIDER for the grader, then LLM_PROVIDER, then Gemini on a
 * Preview or Development deploy that has a Gemini key, then Anthropic with the
 * caller's own model id.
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
  const nonProd = nonProdGeminiRoute(taskClass, env, scope);
  if (nonProd) return nonProd;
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

function errorKind(err) {
  // The SDK's APIConnectionTimeoutError and APIUserAbortError leave .name as
  // "Error". The constructor name is the class. A hand-built test error sets .name.
  if (typeof err.name === 'string' && err.name !== 'Error' && err.name !== '') return err.name;
  const ctor = err.constructor?.name;
  if (typeof ctor === 'string' && ctor !== 'Error' && ctor !== 'Object') return ctor;
  return typeof err.name === 'string' ? err.name : 'Error';
}

export function isFailoverError(err) {
  if (!err || typeof err !== 'object') return false;
  // A production bundle renames the SDK class (constructor.name becomes "i")
  // and the SDK leaves .name as "Error", so errorKind misses a real timeout.
  // instanceof still matches the class the provider threw. A caller abort is
  // the turn ending, not a reason to spend the other provider.
  if (err instanceof Anthropic.APIUserAbortError || err instanceof LlmProviderError) return false;
  const kind = errorKind(err);
  if (kind === 'APIUserAbortError' || kind === 'LlmProviderError') return false;
  if (
    err instanceof Anthropic.APIConnectionTimeoutError ||
    err instanceof Anthropic.APIConnectionError
  ) {
    return true;
  }
  const status = typeof err.status === 'number' ? err.status : null;
  const type = err.error?.error?.type;
  if (type === 'billing_error') return true;
  // 400 includes a malformed request and a credit-balance refusal. Both move to
  // the other provider once. 401 stays: a bad key is not a reason to spend the
  // other account on the same request. 429 includes the tier spend cap; one
  // attempt on the other bill, then the error stands.
  if (status === 400 || status === 402 || status === 403 || status === 408 || status === 429) {
    return true;
  }
  if (status !== null && status >= 500) return true;
  if (
    kind === 'APIConnectionTimeoutError' ||
    kind === 'TimeoutError' ||
    kind === 'APIConnectionError'
  ) {
    return true;
  }
  const message = String(err.error?.error?.message ?? err.message ?? '').toLowerCase();
  return (
    message.includes('credit balance') ||
    message.includes('billing') ||
    message.includes('quota') ||
    message.includes('usage limit') ||
    message.includes('insufficient credit')
  );
}

/** The trace reads this. The request model is the lane id, which is not the provider that ran. */
const SERVED_ROUTE = Symbol.for('hale.servedRoute');

export function stampServedRoute(value, provider, model) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value;
  const servedModel =
    typeof value.model === 'string' && value.model
      ? value.model
      : typeof model === 'string' && model
        ? model
        : null;
  try {
    Object.defineProperty(value, SERVED_ROUTE, {
      value: { provider, model: servedModel },
      enumerable: false,
      configurable: true,
    });
  } catch {
    // A frozen error still has its status. The trace falls back to the request model.
  }
  return value;
}

function stampStream(stream, provider, model) {
  if (!stream || typeof stream !== 'object' || typeof stream.finalMessage !== 'function') {
    return stream;
  }
  const original = stream.finalMessage.bind(stream);
  const finalMessage = async () => {
    try {
      return stampServedRoute(await original(), provider, model);
    } catch (err) {
      throw stampServedRoute(err, provider, model);
    }
  };
  return new Proxy(stream, {
    get(target, prop, receiver) {
      if (prop === 'finalMessage') return finalMessage;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function isProviderConfigError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'LlmProviderError') return true;
  return (
    err.code === 'bedrock_config' ||
    err.code === 'gemini_config' ||
    err.code === 'bad_config' ||
    err.code === 'unknown_provider' ||
    err.code === 'provider_not_wired'
  );
}

/** The other provider cannot serve this call (missing credentials, or no access
 * to the model). That refusal must not replace a timeout or a 5xx: the reader
 * retries those, and a 403 would be filed as a finished rejection. */
function fallbackUnavailable(err) {
  if (isProviderConfigError(err)) return true;
  const status = typeof err?.status === 'number' ? err.status : null;
  return status === 401 || status === 403;
}

function bedrockCallerModel(callerModel) {
  if (typeof callerModel === 'string' && Object.hasOwn(BEDROCK_MODELS, callerModel)) {
    return callerModel;
  }
  return 'claude-haiku-5-5';
}

/**
 * The other of Gemini and Bedrock. The Bedrock model is the caller's Claude
 * lane id when Bedrock has that profile. The Gemini model is never a Claude id.
 */
export function crossProviderPeer(route, callerModel) {
  if (!route) return null;
  if (route.provider === 'gemini') {
    return { provider: 'bedrock', model: bedrockCallerModel(callerModel) };
  }
  if (route.provider === 'bedrock') {
    const model =
      typeof route.model === 'string' && route.model.startsWith('gemini-')
        ? route.model
        : DEFAULT_GEMINI_RUNTIME_MODEL;
    return { provider: 'gemini', model };
  }
  return null;
}

function failoverRoute(route, configured, callerModel) {
  const peer = crossProviderPeer(route, callerModel);
  if (configured && configured.provider !== route.provider) return configured;
  return peer ?? configured;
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

const DEFAULT_CIRCUIT_FAILURES = 3;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;

const circuits = new Map();

export function resetProviderCircuits() {
  circuits.clear();
}

function circuitSettings(env) {
  const failuresRaw = read(env, 'MODEL_CIRCUIT_FAILURES');
  const cooldownRaw = read(env, 'MODEL_CIRCUIT_COOLDOWN_MS');
  const failures = failuresRaw === undefined ? DEFAULT_CIRCUIT_FAILURES : Number(failuresRaw);
  const cooldownMs = cooldownRaw === undefined ? DEFAULT_CIRCUIT_COOLDOWN_MS : Number(cooldownRaw);
  if (!Number.isInteger(failures) || failures < 1) {
    throw new LlmProviderError('MODEL_CIRCUIT_FAILURES must be a positive integer', 'bad_config');
  }
  if (!Number.isInteger(cooldownMs) || cooldownMs < 0) {
    throw new LlmProviderError(
      'MODEL_CIRCUIT_COOLDOWN_MS must be a non-negative integer',
      'bad_config',
    );
  }
  return { failures, cooldownMs };
}

function circuitRow(taskClass, provider) {
  const key = `${taskClass}:${provider}`;
  let row = circuits.get(key);
  if (!row) {
    row = { failures: 0, state: 'closed', openedAt: 0 };
    circuits.set(key, row);
  }
  return row;
}

function circuitClock(options) {
  return options.now ?? Date.now;
}

function circuitEnv(options) {
  return options.env ?? process.env;
}

function logCircuit(options, from, to, failures, cooldownMs) {
  logLine(options.log, {
    event: 'model_route_circuit',
    class: options.taskClass,
    provider: options.from,
    from,
    to,
    failures,
    cooldown_ms: cooldownMs,
  });
}

/** Closed and half-open call the primary. Open, inside the cooldown, does not. */
function beginPrimary(options) {
  const settings = circuitSettings(circuitEnv(options));
  const row = circuitRow(options.taskClass, options.from);
  const now = circuitClock(options)();
  if (row.state !== 'open') return true;
  if (now - row.openedAt < settings.cooldownMs) return false;
  row.state = 'half_open';
  logCircuit(options, 'open', 'half_open', row.failures, settings.cooldownMs);
  return true;
}

function notePrimary(options, failed) {
  const settings = circuitSettings(circuitEnv(options));
  const row = circuitRow(options.taskClass, options.from);
  if (!failed) {
    const from = row.state;
    row.failures = 0;
    row.state = 'closed';
    if (from !== 'closed') logCircuit(options, from, 'closed', 0, settings.cooldownMs);
    return;
  }
  row.failures += 1;
  if (row.state === 'half_open') {
    row.state = 'open';
    row.openedAt = circuitClock(options)();
    logCircuit(options, 'half_open', 'open', row.failures, settings.cooldownMs);
    return;
  }
  if (row.failures >= settings.failures && row.state !== 'open') {
    const from = row.state;
    row.state = 'open';
    row.openedAt = circuitClock(options)();
    logCircuit(options, from, 'open', row.failures, settings.cooldownMs);
  }
}

function armStream(stream) {
  if (stream && typeof stream.on === 'function') stream.on('error', () => {});
}

function guardFinal(stream) {
  if (!stream || typeof stream.finalMessage !== 'function') {
    return Promise.resolve({ ok: true, message: null });
  }
  try {
    return Promise.resolve(stream.finalMessage()).then(
      (message) => ({ ok: true, message }),
      (error) => ({ ok: false, error }),
    );
  } catch (error) {
    return Promise.resolve({ ok: false, error });
  }
}

function pull(iterator) {
  try {
    return Promise.resolve(iterator.next()).then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
  } catch (error) {
    return Promise.resolve({ error });
  }
}

/**
 * A text delta or a tool_use start/delta is parent-visible content. message_start
 * and a text block's open are not: Gemini emits message_start as soon as headers
 * arrive, before any token.
 */
function isContentEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
    return true;
  }
  if (event.type !== 'content_block_delta') return false;
  const kind = event.delta?.type;
  return kind === 'text_delta' || kind === 'input_json_delta';
}

/**
 * Reads one stream. finalMessage is caught before the first await so a primary
 * 403 cannot become an unhandled rejection. Failover looks at the iterator:
 * finalMessage can reject before the first yield on a fake, and that rejection
 * must not hide an event that already left the model.
 *
 * Preamble is held until the first content event. A failure before that drops
 * the held events, so the parent-facing stream stays empty and the fallback
 * can start clean.
 */
async function readStream(stream, onEvent) {
  armStream(stream);
  const guarded = guardFinal(stream);
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    const outcome = await guarded;
    return outcome.ok
      ? { saw: false, error: null, message: outcome.message }
      : { saw: false, error: outcome.error, message: null };
  }
  const iterator = stream[Symbol.asyncIterator]();
  let saw = false;
  const held = [];
  const release = () => {
    for (const event of held) onEvent(event);
    held.length = 0;
  };
  let pending = pull(iterator);
  while (true) {
    const step = await pending;
    if (step.error) return { saw, error: step.error, message: null };
    if (step.result.done) {
      const outcome = await guarded;
      if (!outcome.ok) return { saw, error: outcome.error, message: null };
      if (!saw) release();
      return { saw, error: null, message: outcome.message };
    }
    const event = step.result.value;
    if (!saw && !isContentEvent(event)) {
      held.push(event);
      pending = pull(iterator);
      continue;
    }
    if (!saw) {
      saw = true;
      release();
    }
    onEvent(event);
    pending = pull(iterator);
  }
}

function createMessageFacade() {
  const listeners = new Map();
  const queue = [];
  const readers = [];
  let finished = false;
  let failure = null;
  let resolveFinal;
  let rejectFinal;
  const finalPromise = new Promise((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  finalPromise.catch(() => {});

  function emit(event, ...args) {
    const list = listeners.get(event);
    if (!list?.length) return;
    for (const listener of list.slice()) listener(...args);
  }

  function wake() {
    for (const reader of readers.splice(0)) reader();
  }

  const facade = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return facade;
    },
    off(event, listener) {
      const list = listeners.get(event);
      if (!list) return facade;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
      return facade;
    },
    push(event) {
      if (finished) return;
      queue.push(event);
      emit('streamEvent', event);
      if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        emit('text', event.delta.text);
      }
      wake();
    },
    finish(value) {
      if (finished) return;
      finished = true;
      resolveFinal(value);
      emit('finalMessage', value);
      emit('message', value);
      emit('end');
      wake();
    },
    fail(error) {
      if (finished) return;
      finished = true;
      failure = error;
      rejectFinal(error);
      emit('error', error);
      emit('end');
      wake();
    },
    finalMessage() {
      return finalPromise;
    },
    async finalText() {
      const value = await finalPromise;
      const blocks = Array.isArray(value?.content) ? value.content : [];
      return blocks
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('');
    },
    async done() {
      await finalPromise;
    },
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          while (true) {
            if (index < queue.length) return { value: queue[index++], done: false };
            if (failure) throw failure;
            if (finished) return { value: undefined, done: true };
            await new Promise((resolve) => readers.push(resolve));
          }
        },
        async return() {
          return { value: undefined, done: true };
        },
      };
    },
  };
  return facade;
}

const GEMINI_SIGNATURE = '_gemini_signature';

// Gemini stamps thought signatures onto text and tool_use. Bedrock and Anthropic
// reject that extra field. A Gemini fallback still needs it, and the caller's
// messages stay as they were.
function withoutGeminiSignature(value) {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const stripped = withoutGeminiSignature(item);
      if (stripped !== item) changed = true;
      return stripped;
    });
    return changed ? next : value;
  }
  if (!value || typeof value !== 'object') return value;

  const signed = Object.hasOwn(value, GEMINI_SIGNATURE);
  let content = value.content;
  let contentChanged = false;
  if (Array.isArray(content)) {
    const stripped = withoutGeminiSignature(content);
    if (stripped !== content) {
      content = stripped;
      contentChanged = true;
    }
  }
  if (!signed && !contentChanged) return value;

  const copy = {};
  for (const key of Object.keys(value)) {
    if (key === GEMINI_SIGNATURE) continue;
    copy[key] = key === 'content' && contentChanged ? content : value[key];
  }
  return copy;
}

function paramsForFallback(params, provider) {
  if (provider === 'gemini' || !params || typeof params !== 'object') return params;
  const messages = withoutGeminiSignature(params.messages);
  if (messages === params.messages) return params;
  return { ...params, messages };
}

export function withProviderFailover(primary, options) {
  if (!options?.fallback) return primary;
  let fallbackClient;
  const clientFor = () => {
    fallbackClient ??= options.buildFallback();
    return fallbackClient;
  };
  const fallbackBlocked = (params) => {
    const feature = serverTool(params);
    // Gemini serves web_search / web_fetch through grounding and url_context.
    const serves =
      options.fallback.provider === 'anthropic' || options.fallback.provider === 'gemini';
    return feature && !serves ? feature : null;
  };
  const logSkip = (feature) => {
    logLine(options.log, {
      event: 'model_route_failover',
      class: options.taskClass,
      provider: options.from,
      fallback: options.fallback.provider,
      skipped: 'server_tool',
      feature,
    });
  };
  const logFailover = (err) => {
    logLine(options.log, {
      event: 'model_route_failover',
      class: options.taskClass,
      provider: options.from,
      fallback: options.fallback.provider,
      status: typeof err?.status === 'number' ? err.status : null,
      type: err?.error?.error?.type ?? errorKind(err),
    });
  };
  const fallbackParams = (params) => ({
    ...paramsForFallback(params, options.fallback.provider),
    model: options.fallback.model ?? options.primaryModel ?? params?.model,
  });
  const primaryModelOf = (params) => options.primaryModel ?? params?.model ?? null;
  const fallbackModelOf = (params) =>
    options.fallback.model ?? options.primaryModel ?? params?.model ?? null;
  const callFallback = async (method, params, rest, cause) => {
    const next = fallbackParams(params);
    let fallback;
    try {
      fallback = clientFor();
    } catch (configErr) {
      // A peer that is not configured must not replace the provider error.
      if (fallbackUnavailable(configErr)) {
        return refuseFallback(configErr, params, cause);
      }
      throw configErr;
    }
    try {
      const result = await fallback.messages[method].call(fallback.messages, next, ...rest);
      return stampServedRoute(result, options.fallback.provider, fallbackModelOf(params));
    } catch (fallbackErr) {
      if (fallbackUnavailable(fallbackErr)) return refuseFallback(fallbackErr, params, cause);
      if (fallbackErr && typeof fallbackErr === 'object' && cause && !fallbackErr.cause) {
        fallbackErr.cause = cause;
      }
      throw stampServedRoute(fallbackErr, options.fallback.provider, fallbackModelOf(params));
    }
  };
  const refuseFallback = (err, params, cause) => {
    logLine(options.log, {
      event: 'model_route_failover',
      class: options.taskClass,
      provider: options.from,
      fallback: options.fallback.provider,
      skipped: 'fallback_unavailable',
      status: typeof err?.status === 'number' ? err.status : null,
      type: errorKind(err),
    });
    if (cause) throw stampServedRoute(cause, options.from, primaryModelOf(params));
    throw stampServedRoute(err, options.fallback.provider, fallbackModelOf(params));
  };
  const send = async (method, params, rest) => {
    const blocked = fallbackBlocked(params);
    if (!blocked && !beginPrimary(options)) return callFallback(method, params, rest, null);
    try {
      const value = primary.messages[method];
      const result = await value.call(primary.messages, params, ...rest);
      notePrimary(options, false);
      return stampServedRoute(result, options.from, primaryModelOf(params));
    } catch (err) {
      if (!isFailoverError(err)) throw stampServedRoute(err, options.from, primaryModelOf(params));
      notePrimary(options, true);
      if (blocked) {
        logSkip(blocked);
        throw stampServedRoute(err, options.from, primaryModelOf(params));
      }
      logFailover(err);
      return callFallback(method, params, rest, err);
    }
  };
  async function pipeFallback(facade, params, rest, cause) {
    let stream;
    try {
      const fallback = clientFor();
      const method = fallback.messages.stream;
      if (typeof method !== 'function') {
        throw new LlmProviderError(
          'fallback provider has no messages.stream',
          'provider_not_wired',
        );
      }
      stream = method.call(fallback.messages, fallbackParams(params), ...rest);
    } catch (err) {
      if (fallbackUnavailable(err)) refuseFallback(err, params, cause);
      if (err && typeof err === 'object' && cause && !err.cause) err.cause = cause;
      throw stampServedRoute(err, options.fallback.provider, fallbackModelOf(params));
    }
    const outcome = await readStream(stream, (event) => facade.push(event));
    if (outcome.error) {
      // Content already left this stream. Do not swap in the primary error:
      // the caller has seen the fallback's bytes.
      if (!outcome.saw && fallbackUnavailable(outcome.error)) {
        refuseFallback(outcome.error, params, cause);
      }
      if (typeof outcome.error === 'object' && outcome.error && cause && !outcome.error.cause) {
        outcome.error.cause = cause;
      }
      throw stampServedRoute(outcome.error, options.fallback.provider, fallbackModelOf(params));
    }
    facade.finish(
      stampServedRoute(outcome.message, options.fallback.provider, fallbackModelOf(params)),
    );
  }
  async function driveStream(facade, params, rest) {
    const blocked = fallbackBlocked(params);
    if (!blocked && !beginPrimary(options)) {
      await pipeFallback(facade, params, rest, null);
      return;
    }
    let stream;
    try {
      stream = primary.messages.stream.call(primary.messages, params, ...rest);
    } catch (err) {
      if (!isFailoverError(err) || blocked) {
        if (blocked && isFailoverError(err)) {
          notePrimary(options, true);
          logSkip(blocked);
        }
        throw stampServedRoute(err, options.from, primaryModelOf(params));
      }
      notePrimary(options, true);
      logFailover(err);
      await pipeFallback(facade, params, rest, err);
      return;
    }
    const outcome = await readStream(stream, (event) => facade.push(event));
    if (outcome.error) {
      if (!outcome.saw && isFailoverError(outcome.error) && !blocked) {
        notePrimary(options, true);
        logFailover(outcome.error);
        await pipeFallback(facade, params, rest, outcome.error);
        return;
      }
      if (isFailoverError(outcome.error)) notePrimary(options, true);
      if (blocked && !outcome.saw && isFailoverError(outcome.error)) logSkip(blocked);
      throw stampServedRoute(outcome.error, options.from, primaryModelOf(params));
    }
    notePrimary(options, false);
    facade.finish(stampServedRoute(outcome.message, options.from, primaryModelOf(params)));
  }
  const messages = {
    create: (params, ...rest) => send('create', params, rest),
    stream: (params, ...rest) => {
      const facade = createMessageFacade();
      driveStream(facade, params, rest).catch((err) => facade.fail(err));
      return facade;
    },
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
      return createGeminiClient({
        env,
        model: route.model ?? DEFAULT_GEMINI_RUNTIME_MODEL,
        timeout: options.timeout,
        streamIdleTimeout: options.streamIdleTimeout,
        maxRetries: options.maxRetries,
        fetch: options.fetch,
      });
    }
    return createGeminiGraderClient({
      env,
      model: route.model ?? geminiModelId(env),
      fetch: options.fetch,
    });
  }
  if (route.provider === 'gateway') {
    const apiKey = read(env, 'AI_GATEWAY_API_KEY');
    if (!apiKey) {
      throw new LlmProviderError(
        `gateway route needs AI_GATEWAY_API_KEY (class=${taskClass})`,
        'bad_config',
      );
    }
    return createClaudeClient({
      apiKey,
      baseURL: GATEWAY_MESSAGES_BASE_URL,
      timeout: options.timeout,
      streamIdleTimeout: options.streamIdleTimeout,
      maxRetries: options.maxRetries,
      fetch: options.fetch,
      scope: options.scope,
      env,
    });
  }
  if (route.provider === 'bedrock') {
    return createClaudeClient({
      apiKey: options.apiKey,
      timeout: options.timeout,
      streamIdleTimeout: options.streamIdleTimeout,
      maxRetries: options.maxRetries,
      fetch: options.fetch,
      scope: options.scope,
      env: { ...env, LLM_PROVIDER: 'bedrock' },
    });
  }
  return createClaudeClient({
    apiKey: options.apiKey,
    timeout: options.timeout,
    streamIdleTimeout: options.streamIdleTimeout,
    maxRetries: options.maxRetries,
    fetch: options.fetch,
    scope: options.scope,
    env: { ...env, LLM_PROVIDER: 'anthropic' },
  });
}

/**
 * The production and grader door. The client is a proxy so each call re-reads
 * the route. With no fallback, create and stream call the SDK and return its
 * own promise or MessageStream.
 */
export function createRoutedClient(options = {}) {
  const env = options.env ?? process.env;
  const taskClass = options.taskClass ?? 'parent_reply';
  const scope = options.scope ?? 'runtime';
  if (options.baseURL) {
    return createClaudeClient({ ...options, env });
  }
  const built = new Map();
  const clientFor = (route, buildOptions = options) => {
    // The primary and the peer can share a provider:model and still differ in
    // retries. The key has to say so, or the first build wins for both.
    const retries = buildOptions.maxRetries ?? 'default';
    const key = `${route.provider}:${route.model ?? ''}:${String(retries)}`;
    let client = built.get(key);
    if (!client) {
      client = pinModel(buildProvider(route, buildOptions, env, taskClass), route.model);
      built.set(key, client);
    }
    return client;
  };
  // Misconfig still throws here, before a turn. The live route is read again
  // on each call so a cached client sees a later env edit.
  const root = clientFor(resolveTaskRoute(taskClass, env, scope));
  const live = () => ({
    route: resolveTaskRoute(taskClass, env, scope),
    fallback: resolveTaskFallback(taskClass, env),
  });
  const dispatch = (method, params, rest) => {
    const { route, fallback } = live();
    const chosen = failoverRoute(route, fallback, params?.model);
    // The second attempt is the other provider. Leaving the caller's retry on
    // the primary spends another full timeout on the provider that just failed.
    const primary = clientFor(route, chosen ? { ...options, maxRetries: 0 } : options);
    const model = route.model ?? params?.model ?? null;
    if (!chosen) {
      const pending = primary.messages[method].call(primary.messages, params, ...rest);
      if (method === 'stream') return stampStream(pending, route.provider, model);
      return Promise.resolve(pending).then(
        (result) => stampServedRoute(result, route.provider, model),
        (err) => {
          throw stampServedRoute(err, route.provider, model);
        },
      );
    }
    return withProviderFailover(primary, {
      taskClass,
      from: route.provider,
      fallback: chosen,
      primaryModel: route.model,
      log: options.log,
      env,
      now: options.now,
      buildFallback: () => clientFor(chosen),
    }).messages[method](params, ...rest);
  };
  const messages = new Proxy(root.messages, {
    get(target, prop, receiver) {
      if (prop === 'create' || prop === 'stream') {
        return (params, ...rest) => dispatch(prop, params, rest);
      }
      if (prop === 'countTokens') {
        return (params, ...rest) => {
          const primary = clientFor(live().route);
          return primary.messages.countTokens?.call(primary.messages, params, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return new Proxy(root, {
    get(target, prop, receiver) {
      if (prop === 'messages') return messages;
      return Reflect.get(target, prop, receiver);
    },
  });
}
