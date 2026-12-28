// One config-driven route per task class. The code default is Gemini for every
// class, including production, so an unset MODEL_ROUTE_* cannot fall through to
// the Anthropic API. An empty or whitespace MODEL_ROUTE_* throws bad_config at
// client build. It does not fall back. A Gemini primary fails over to
// BEDROCK_FAILOVER_MODEL (the us profile of Sonnet 4.6, env-overridable) on a
// timeout, a 5xx, a 400, or a credit/quota error, even when
// MODEL_FALLBACK_<CLASS> is unset. A Bedrock 429 or ThrottlingException waits
// through two short jittered retries inside the turn budget, then the same
// lane's Gemini model is called again. Any other 4xx is logged and thrown.
// The turn does not become an empty reply. A Bedrock primary still fails
// over to Gemini. A configured fallback to a different provider is honored. A
// same-provider fallback is not the other provider, so the peer is used
// instead. Direct Anthropic and a Claude model on the AI Gateway are rejected
// at the route, not left as a dormant client. There is no {provider:'anthropic',
// model:null} default.
//
// MODEL_HEDGE_ENABLED must be the exact string `true` (a trailing space or
// newline leaves it off) and MODEL_HEDGE_MS_PARENT_REPLY must be a positive
// integer. Unset, the hedge stays off and the turn is failover-only. When both
// are set, a parent-reply call starts the fallback in parallel if the primary
// has not produced an answer by that delay. The first answer is the one the
// parent sees. The other call is aborted. A parent is not sent two replies.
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
// A parent_reply Gemini lane still calls Gemini while the circuit is open:
// Bedrock stays last resort, and an open circuit is not evidence Gemini cannot
// answer this turn. Each transition is one JSON line, event model_route_circuit.
//
// Route, fallback, and circuit env are read on every call. The worker
// (anthropicClient) and the web factories (pipelineClient, activityClient)
// keep this client for the process, so a process.env edit is picked up on the
// next call. Preview and Prod inject env at process start, so an env edit
// there still needs a new process. The key and timeout are the ones from
// construction. A Gemini primary retries transient 429, 5xx, network errors,
// an empty spoken reply (with a raised output budget), and one parent-reply
// attempt timeout, before Bedrock, even when the caller set maxRetries to 0.
// The timeout retry uses a fresh attempt window: the first window is already
// spent, and the onboarding lane abort is not this retry. Any other primary
// still drops that retry when a peer is armed: the second attempt is the other
// provider, not a second wait on the one that just failed.
// Nothing here writes a parent-facing line.
//
// triage_relevance and browser_signup_agent are slots. Nothing in the product
// calls them yet. Browser Use stays its own client. A TypeSafe Jev client is
// not built here.

import Anthropic from '@anthropic-ai/sdk';
import {
  LlmProviderError,
  assertBedrockRoutable,
  createClaudeClient,
  isClaudeModel,
  resolveBedrockFailoverModel,
} from './claude-provider.mjs';
import { DEFAULT_GEMINI_MODEL, createGeminiGraderClient, geminiModelId } from './gemini-grader.mjs';
import {
  DEFAULT_GEMINI_RUNTIME_MODEL,
  createGeminiClient,
  geminiRetrySleepMs,
  liveGeminiModel,
} from './gemini-provider.mjs';
import { SHORT_BUBBLE_SKILL } from './short-bubble-skill.mjs';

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

/** The model each class uses when no route env is set. Replies stay on Gemini. */
const DEFAULT_GCP_MODELS = Object.freeze({
  parent_reply: 'gemini-4-hydrogen',
  hard_reasoning_rules: 'gemini-4-hydrogen',
  background_classify_extract: DEFAULT_GEMINI_RUNTIME_MODEL,
  vision_photos_flyers: DEFAULT_GEMINI_RUNTIME_MODEL,
  triage_relevance: DEFAULT_GEMINI_RUNTIME_MODEL,
  eval_grader: DEFAULT_GEMINI_MODEL,
  browser_signup_agent: DEFAULT_GEMINI_RUNTIME_MODEL,
});

// These names are not routes. A value here does not move the class.
const RETIRED_MODEL_ROUTE_VARS = new Set([
  'MODEL_ROUTE_VISION_PHOTOS_FLYERS',
  'MODEL_ROUTE_TRIAGE_RELEVANCE',
  'MODEL_ROUTE_HARD_REASONING_RULES',
]);

function defaultGcpRoute(taskClass) {
  return {
    provider: 'gemini',
    model: DEFAULT_GCP_MODELS[taskClass] ?? DEFAULT_GEMINI_RUNTIME_MODEL,
    source: 'default',
  };
}

// hard rule #2: the reminder is the skill file. short-bubble-skill.mjs is that
// file loaded at build time. A runtime read beside this module follows
// import.meta.url, which the server bundle rewrites to the build machine, so
// the file is missed at /var/task.
function shortBubbleReminder() {
  const text = SHORT_BUBBLE_SKILL.trim();
  if (text === '') {
    throw new LlmProviderError('short-bubble skill is empty', 'bad_config');
  }
  return text;
}

function systemHasReminder(system, reminder) {
  if (typeof system === 'string') return system.includes(reminder);
  if (!Array.isArray(system)) return false;
  return system.some((block) => typeof block?.text === 'string' && block.text.includes(reminder));
}

/** Append the short-bubble skill when Bedrock is the model that writes the reply. */
export function withShortBubbleReminder(params) {
  if (!params || typeof params !== 'object') return params;
  const reminder = shortBubbleReminder();
  const system = params.system;
  if (systemHasReminder(system, reminder)) return params;
  if (typeof system === 'string') return { ...params, system: `${system}\n\n${reminder}` };
  if (Array.isArray(system)) {
    return { ...params, system: [...system, { type: 'text', text: reminder }] };
  }
  if (system == null) return { ...params, system: reminder };
  return params;
}

const PARENT_REPLY_BEDROCK_MIN_TOKENS = 1024;
const PARENT_REPLY_BEDROCK_MAX_TOKENS = 4096;

/** Modest thinking and a sane output cap on the Bedrock parent-reply backup. */
function shapeParentReplyBedrock(params) {
  if (!params || typeof params !== 'object') return params;
  const asked = Number(params.max_tokens);
  const maxTokens = Number.isFinite(asked)
    ? Math.min(Math.max(asked, PARENT_REPLY_BEDROCK_MIN_TOKENS), PARENT_REPLY_BEDROCK_MAX_TOKENS)
    : PARENT_REPLY_BEDROCK_MIN_TOKENS;
  const output =
    params.output_config && typeof params.output_config === 'object'
      ? { ...params.output_config, effort: 'low' }
      : { effort: 'low' };
  return {
    ...params,
    max_tokens: maxTokens,
    thinking: { type: 'adaptive' },
    output_config: output,
  };
}

export function prepareParentReply(params, taskClass, provider, model) {
  if (taskClass !== 'parent_reply') return params;
  if (provider !== 'bedrock') return params;
  if (typeof model !== 'string' || model.trim() === '') return params;
  return shapeParentReplyBedrock(withShortBubbleReminder(params));
}

/**
 * Milliseconds before a parent-reply hedge starts, or null when the hedge is off.
 * The flag is exact `true`. An unset delay is off. A delay that is not a positive
 * integer is a bad config, not a silent off.
 */
export function hedgeDelayMs(options) {
  if (options?.taskClass !== 'parent_reply') return null;
  const env = options.env ?? process.env;
  if (!env || env.MODEL_HEDGE_ENABLED !== 'true') return null;
  const raw = env.MODEL_HEDGE_MS_PARENT_REPLY;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new LlmProviderError(
      'MODEL_HEDGE_MS_PARENT_REPLY must be a positive integer number of milliseconds',
      'bad_config',
    );
  }
  const ms = Number(trimmed);
  if (!Number.isSafeInteger(ms) || ms < 1) return null;
  return ms;
}

const BEDROCK_THROTTLE_RETRIES = 2;
const BEDROCK_THROTTLE_MIN_MS = 80;
const BEDROCK_THROTTLE_MAX_MS = 250;

function isBedrockThrottle(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.status === 429) return true;
  const type = err.error?.error?.type ?? err.error?.type ?? err.type ?? err.name;
  if (type === 'ThrottlingException') return true;
  const message = String(err.error?.error?.message ?? err.error?.message ?? err.message ?? '');
  return message.includes('ThrottlingException');
}

function throttleWaitMs(random) {
  const roll = typeof random === 'function' ? Number(random()) : Math.random();
  const unit = Number.isFinite(roll) ? Math.min(1, Math.max(0, roll)) : Math.random();
  return (
    BEDROCK_THROTTLE_MIN_MS + Math.floor(unit * (BEDROCK_THROTTLE_MAX_MS - BEDROCK_THROTTLE_MIN_MS))
  );
}

// After Bedrock is throttled or fails and Gemini already failed this call (or its
// circuit is open), the call is not sent back to Gemini. One short Bedrock retry with
// jitter, capped at 1.5s, then the call fails so the lane's own default can answer.
const BEDROCK_LAST_RETRY_MAX_MS = 1500;
const BEDROCK_LAST_RETRY_MIN_MS = 250;
function lastRetryWaitMs(random) {
  const roll = typeof random === 'function' ? Number(random()) : Math.random();
  const unit = Number.isFinite(roll) ? Math.min(1, Math.max(0, roll)) : Math.random();
  return (
    BEDROCK_LAST_RETRY_MIN_MS +
    Math.floor(unit * (BEDROCK_LAST_RETRY_MAX_MS - BEDROCK_LAST_RETRY_MIN_MS))
  );
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Anthropic.APIUserAbortError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Anthropic.APIUserAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof Anthropic.APIUserAbortError) return true;
  return err.name === 'APIUserAbortError' || err.name === 'AbortError';
}

function callerSignal(rest) {
  const extra = rest?.[0];
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return undefined;
  return extra.signal;
}

function anySignal(signals) {
  const live = signals.filter(Boolean);
  if (live.length === 0) return undefined;
  if (live.length === 1) return live[0];
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const signal of live) {
    if (signal.aborted) {
      abort();
      break;
    }
    signal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

function restWithSignal(rest, signal) {
  if (!signal) return rest ?? [];
  const extra = rest?.[0];
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    return [{ ...extra, signal: anySignal([extra.signal, signal]) }, ...rest.slice(1)];
  }
  return [{ signal }, ...(rest ?? [])];
}

/**
 * Bedrock's own budget once Gemini has failed over. The caller's signal is the
 * attempt timer (8s fast pass, 12s full pass). It is not this request: a fresh
 * timeout starts here, and an optional preserve signal (the hedge loser) is the
 * only other abort.
 */
export const BEDROCK_FAILOVER_TIMEOUT_MS = 25_000;

/** One extra Gemini window after a parent-reply attempt timeout, before Bedrock. */
export const GEMINI_TIMEOUT_RETRIES = 1;

function restForBedrockFailover(rest, preserve) {
  const budget = AbortSignal.timeout(BEDROCK_FAILOVER_TIMEOUT_MS);
  const signal = preserve ? anySignal([budget, preserve]) : budget;
  const extra = rest?.[0];
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    return [{ ...extra, signal }, ...rest.slice(1)];
  }
  return [{ signal }, ...(rest ?? [])];
}

function isGeminiAttemptTimeout(err) {
  if (!err || typeof err !== 'object') return false;
  if (timeoutReasonOf(err) === 'caller_abort') return false;
  if (timeoutReasonOf(err) === 'attempt_timeout') return true;
  if (err instanceof Anthropic.APIConnectionTimeoutError) return true;
  const kind = errorKind(err);
  return kind === 'APIConnectionTimeoutError' || kind === 'TimeoutError';
}

function geminiTimeoutRetryMs(options) {
  return typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : 30_000;
}

/**
 * Fresh Gemini window after an attempt timeout. The first window is spent, and
 * the onboarding lane timer may already have aborted the caller signal. A live
 * turn signal still rides along so a turn that ends during the retry stops it.
 */
function restForGeminiTimeoutRetry(rest, timeoutMs) {
  const budget = AbortSignal.timeout(timeoutMs);
  const caller = callerSignal(rest);
  const live = caller && !caller.aborted ? caller : undefined;
  const signal = live ? anySignal([budget, live]) : budget;
  const extra = rest?.[0];
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    return [{ ...extra, signal }, ...rest.slice(1)];
  }
  return [{ signal }, ...(rest ?? [])];
}

function canRetryGeminiTimeout(options, err, retries) {
  return (
    options.taskClass === 'parent_reply' &&
    options.from === 'gemini' &&
    retries < GEMINI_TIMEOUT_RETRIES &&
    isGeminiAttemptTimeout(err)
  );
}

function settle(promise) {
  let done = false;
  const wrapped = Promise.resolve(promise).then(
    (result) => {
      done = true;
      return { ok: true, result };
    },
    (err) => {
      done = true;
      return { ok: false, err };
    },
  );
  return { promise: wrapped, finished: () => done };
}

function elapsedMs(options, started) {
  const now = (options.now ?? Date.now)();
  return Math.max(0, now - started);
}

function logHedge(options, fields) {
  logLine(options.log, {
    event: 'model_route_hedge',
    class: options.taskClass,
    primary: options.from,
    fallback: options.fallback?.provider ?? null,
    fired: fields.fired,
    winner: fields.winner,
    ms: fields.ms,
  });
}

function read(env, name) {
  const value = env?.[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** A present but blank MODEL_ROUTE_* is a broken deploy, not an unset default. */
function assertModelRouteEnv(env) {
  if (!env) return;
  for (const key of Object.keys(env)) {
    if (!key.startsWith('MODEL_ROUTE_') || RETIRED_MODEL_ROUTE_VARS.has(key)) continue;
    const value = env[key];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new LlmProviderError(`${key} is empty`, 'bad_config');
    }
  }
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
      `${label} provider must be bedrock, gemini, gateway, or openai`,
      'unknown_provider',
    );
  }
  if (provider === 'anthropic') {
    throw new LlmProviderError(`${label} cannot use direct Anthropic`, 'anthropic_retired');
  }
  if (provider === 'gateway' && isClaudeModel(model)) {
    throw new LlmProviderError(
      `${label} cannot send Claude through the AI Gateway`,
      'anthropic_retired',
    );
  }
  if (provider === 'bedrock' && model) assertBedrockRoutable(model);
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
 * then EVAL_GRADER_PROVIDER for the grader, then LLM_PROVIDER, then the Gemini
 * default for that class. The default does not read an env value.
 */
export function resolveTaskRoute(taskClass, env = process.env, scope = 'runtime') {
  assertClass(taskClass);
  assertModelRouteEnv(env);
  const suffix = taskClass.toUpperCase();
  const name = `MODEL_ROUTE_${suffix}`;
  if (!RETIRED_MODEL_ROUTE_VARS.has(name)) {
    const specific = read(env, name);
    if (specific) return routeFromSpec(specific, name);
  }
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
  return defaultGcpRoute(taskClass);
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
  // A production bundle renames SDK classes (constructor.name becomes "i") and
  // the SDK leaves .name as "Error". instanceof still matches the class that
  // was thrown. A minified one-letter name is never logged.
  if (!err || typeof err !== 'object') return 'Error';
  if (err instanceof Anthropic.APIUserAbortError) return 'APIUserAbortError';
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'APIConnectionTimeoutError';
  if (err instanceof Anthropic.APIConnectionError) return 'APIConnectionError';
  if (err instanceof Anthropic.RateLimitError) return 'RateLimitError';
  if (err instanceof Anthropic.InternalServerError) return 'InternalServerError';
  if (err instanceof LlmProviderError) return 'LlmProviderError';
  const status = typeof err.status === 'number' ? err.status : null;
  if (status === 429) return 'RateLimitError';
  if (status !== null && status >= 500) return 'InternalServerError';
  if (
    typeof err.name === 'string' &&
    err.name !== 'Error' &&
    err.name !== '' &&
    err.name.length > 2
  ) {
    return err.name;
  }
  const ctor = err.constructor?.name;
  if (typeof ctor === 'string' && ctor !== 'Error' && ctor !== 'Object' && ctor.length > 2) {
    return ctor;
  }
  return typeof err.name === 'string' && err.name !== '' ? err.name : 'Error';
}

function timeoutReasonOf(err) {
  if (err && typeof err === 'object' && typeof err.timeoutReason === 'string') {
    return err.timeoutReason;
  }
  if (err instanceof Anthropic.APIUserAbortError) return 'caller_abort';
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'attempt_timeout';
  return null;
}

function httpStatusOf(err) {
  return typeof err?.status === 'number' ? err.status : null;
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

export function stampServedRoute(value, provider, model, outcome, reason) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value;
  const servedModel =
    typeof value.model === 'string' && value.model
      ? value.model
      : typeof model === 'string' && model
        ? model
        : null;
  const failover =
    reason && typeof reason === 'object'
      ? {
          ...(typeof reason.httpStatus === 'number' || reason.httpStatus === null
            ? { httpStatus: reason.httpStatus }
            : {}),
          ...(typeof reason.errorKind === 'string' || reason.errorKind === null
            ? { errorKind: reason.errorKind }
            : {}),
          ...(reason.timeoutReason === null || typeof reason.timeoutReason === 'string'
            ? { timeoutReason: reason.timeoutReason }
            : {}),
          ...(typeof reason.geminiRetry === 'boolean' ? { geminiRetry: reason.geminiRetry } : {}),
        }
      : {};
  try {
    Object.defineProperty(value, SERVED_ROUTE, {
      value: {
        provider,
        model: servedModel,
        ...(outcome === 'ok' || outcome === 'failed' || outcome === 'failover' ? { outcome } : {}),
        ...failover,
      },
      enumerable: false,
      configurable: true,
    });
  } catch {
    // A frozen error still has its status. The trace falls back to the request model.
  }
  return value;
}

function geminiRetryRan(err, timeoutRetries, emptyRetries) {
  return timeoutRetries > 0 || emptyRetries > 0 || err?.geminiRetry === true;
}

function failoverReasonFrom(err, extras = {}) {
  return {
    httpStatus: extras.httpStatus !== undefined ? extras.httpStatus : httpStatusOf(err),
    errorKind: extras.errorKind ?? (err ? errorKind(err) : null),
    timeoutReason:
      extras.timeoutReason !== undefined ? extras.timeoutReason : timeoutReasonOf(err),
    geminiRetry: extras.geminiRetry === true || err?.geminiRetry === true,
  };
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

/**
 * The other provider. A Gemini lane's peer is the Bedrock failover model. A
 * Bedrock primary still peers with that class's Gemini model.
 */
export function crossProviderPeer(route, _callerModel, taskClass, env = process.env) {
  if (!route) return null;
  if (route.provider === 'gemini') {
    return { provider: 'bedrock', model: resolveBedrockFailoverModel(env) };
  }
  if (route.provider === 'bedrock') {
    return {
      provider: 'gemini',
      model: DEFAULT_GCP_MODELS[taskClass] ?? DEFAULT_GEMINI_RUNTIME_MODEL,
    };
  }
  return null;
}

function failoverRoute(route, configured, callerModel, taskClass, env) {
  const peer = crossProviderPeer(route, callerModel, taskClass, env);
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

function primaryCircuitOpen(options) {
  if (options.from !== 'gemini') return false;
  const settings = circuitSettings(circuitEnv(options));
  const row = circuitRow(options.taskClass, options.from);
  if (row.state !== 'open') return false;
  return circuitClock(options)() - row.openedAt < settings.cooldownMs;
}

/** Closed and half-open call the primary. Open, inside the cooldown, does not. */
function parentReplyKeepsGemini(options) {
  return options.taskClass === 'parent_reply' && options.from === 'gemini';
}

function beginPrimary(options) {
  const settings = circuitSettings(circuitEnv(options));
  const row = circuitRow(options.taskClass, options.from);
  const now = circuitClock(options)();
  if (row.state !== 'open') return true;
  if (now - row.openedAt < settings.cooldownMs) {
    // Parent replies stay on Gemini while that lane can still be asked. An open
    // circuit records earlier misses; it does not skip this turn's Gemini call.
    return parentReplyKeepsGemini(options);
  }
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
      // An empty completion is a miss the router can retry. Releasing the held
      // preamble here would put this attempt's message_start on the parent
      // stream ahead of the retry or the fallback.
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

function abortStream(stream) {
  if (!stream || typeof stream !== 'object') return;
  try {
    if (typeof stream.abort === 'function') stream.abort();
  } catch {
    // The abort is best-effort. The signal on the request is what stops the bill.
  }
}

/**
 * Reads a stream into a queue until release. The first content event, a clean
 * end, or an error before content settles `first`. Events stay queued until
 * this stream is the one the parent will see.
 */
function watchStream(stream) {
  let released = false;
  let forward = null;
  const queue = [];
  let saw = false;
  let resolved = false;
  let resolveFirst;
  const first = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  const resolveOnce = (value) => {
    if (resolved) return;
    resolved = true;
    resolveFirst(value);
  };
  const onEvent = (event) => {
    if (!saw && isContentEvent(event)) {
      saw = true;
      resolveOnce({ kind: 'content' });
    }
    if (!released) queue.push(event);
    else if (forward) forward(event);
  };
  const reading = readStream(stream, onEvent).then(
    (outcome) => {
      if (!saw) {
        resolveOnce(outcome.error ? { kind: 'error', error: outcome.error } : { kind: 'end' });
      }
      return outcome;
    },
    (error) => {
      if (!saw) resolveOnce({ kind: 'error', error });
      return { saw, error, message: null };
    },
  );
  return {
    first,
    saw: () => saw,
    release(fn) {
      forward = fn;
      released = true;
      const batch = queue.splice(0, queue.length);
      for (const event of batch) fn(event);
    },
    drop() {
      released = true;
      forward = null;
      queue.length = 0;
      abortStream(stream);
    },
    reading,
  };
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

const GEMINI_PRIMARY_RETRIES = 2;
const GEMINI_EMPTY_RETRIES = 2;

function cacheTelemetry(result, taskClass) {
  const usage = result?.usage;
  const parentReply = taskClass === 'parent_reply';
  if (!usage || typeof usage !== 'object') {
    return parentReply
      ? { promptTokens: 0, cachedTokens: 0, cacheHitTokens: 0, cacheHit: false, cacheHitRate: 0 }
      : {};
  }
  const cached = Number(usage.cache_read_input_tokens ?? 0) || 0;
  const created = Number(usage.cache_creation_input_tokens ?? 0) || 0;
  const input = Number(usage.input_tokens ?? 0) || 0;
  const promptTokens = cached + created + input;
  if (promptTokens <= 0 && cached <= 0) {
    return parentReply
      ? { promptTokens: 0, cachedTokens: 0, cacheHitTokens: 0, cacheHit: false, cacheHitRate: 0 }
      : {};
  }
  const cacheHitRate = promptTokens > 0 ? Math.round((cached / promptTokens) * 1000) / 1000 : 0;
  return {
    promptTokens,
    cachedTokens: cached,
    cacheHitTokens: cached,
    cacheHit: cached > 0,
    cacheHitRate,
  };
}

function emptyReplyDiagnostics(result) {
  return {
    finishReason: result?.geminiFinishReason ?? result?.stop_reason ?? null,
    thoughtsTokens: result?.geminiThoughtsTokens ?? null,
    outputTokens: result?.usage?.output_tokens ?? null,
  };
}

function raiseEmptyReplyBudget(params) {
  if (!params || typeof params !== 'object') return params;
  const asked = Number(params.max_tokens) || 0;
  return {
    ...params,
    max_tokens: Math.max(asked * 2, 8192),
    _haleGeminiBudgetBump: true,
  };
}

/** A tool-less completion with no spoken text is a miss the other provider can still answer. */
function spokenReplyMissing(result) {
  const content = result?.content;
  if (!Array.isArray(content)) return false;
  if (
    content.some(
      (block) =>
        block &&
        (block.type === 'tool_use' ||
          block.type === 'server_tool_use' ||
          block.type === 'tool_result'),
    )
  ) {
    return false;
  }
  const text = content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim();
  return text.length === 0;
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
    // Gateway is the Anthropic Messages API. It serves the same server tools.
    const serves =
      options.fallback.provider === 'anthropic' ||
      options.fallback.provider === 'gemini' ||
      options.fallback.provider === 'gateway';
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
  const logCall = (fields) => {
    logLine(options.log, {
      event: 'model_route_call',
      class: options.taskClass,
      ...fields,
    });
  };
  const logFailover = (err, durationMs) => {
    logLine(options.log, {
      event: 'model_route_failover',
      class: options.taskClass,
      provider: options.from,
      fallback: options.fallback.provider,
      durationMs: durationMs ?? null,
      outcome: 'failover',
      httpStatus: httpStatusOf(err),
      status: httpStatusOf(err),
      errorKind: errorKind(err),
      timeoutReason: timeoutReasonOf(err),
      geminiRetry: err?.geminiRetry === true,
      type: err?.error?.error?.type ?? errorKind(err),
    });
  };
  const logFallbackFailure = (err) => {
    const status = typeof err?.status === 'number' ? err.status : null;
    if (status == null || status < 400 || status >= 500) return;
    logLine(options.log, {
      event: 'model_route_failover',
      class: options.taskClass,
      provider: options.from,
      fallback: options.fallback.provider,
      failed: true,
      status,
      type: errorKind(err),
    });
  };
  const shapePrimary = (params) =>
    prepareParentReply(
      params,
      options.taskClass,
      options.from,
      options.primaryModel ?? params?.model,
    );
  const fallbackParams = (params) => {
    const model = options.fallback.model ?? options.primaryModel ?? params?.model ?? null;
    const base = paramsForFallback(params, options.fallback.provider);
    const next = base && typeof base === 'object' ? { ...base, model } : { model };
    return prepareParentReply(next, options.taskClass, options.fallback.provider, model);
  };
  const primaryModelOf = (params) => options.primaryModel ?? params?.model ?? null;
  const fallbackModelOf = (params) =>
    options.fallback.model ?? options.primaryModel ?? params?.model ?? null;
  const finishFallbackError = (fallbackErr, params, cause, reason) => {
    logFallbackFailure(fallbackErr);
    if (fallbackUnavailable(fallbackErr)) return refuseFallback(fallbackErr, params, cause);
    if (fallbackErr && typeof fallbackErr === 'object' && cause && !fallbackErr.cause) {
      fallbackErr.cause = cause;
    }
    throw stampServedRoute(
      fallbackErr,
      options.fallback.provider,
      fallbackModelOf(params),
      'failover',
      reason ?? failoverReasonFrom(cause),
    );
  };
  const callFallback = async (method, params, rest, cause, reason) => {
    const failover = reason ?? failoverReasonFrom(cause);
    const started = (options.now ?? Date.now)();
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
    if (method === 'create' && options.fallback.provider === 'bedrock') {
      const outcome = await bedrockCreateWithBackoff(params, rest, null);
      if (outcome.ok) {
        logCall({
          provider: options.fallback.provider,
          durationMs: elapsedMs(options, started),
          outcome: 'ok',
          httpStatus: 200,
          errorKind: null,
          timeoutReason: null,
          ...cacheTelemetry(outcome.result, options.taskClass),
        });
        return stampServedRoute(
          outcome.result,
          options.fallback.provider,
          fallbackModelOf(params),
          'failover',
          failover,
        );
      }
      if (options.from === 'gemini' && isBedrockThrottle(outcome.err)) {
        if (cause || primaryCircuitOpen(options)) {
          return bedrockLastRetry(params, rest, outcome.err, cause, failover);
        }
        return geminiAfterThrottle(params, rest, outcome.err);
      }
      return finishFallbackError(outcome.err, params, cause, failover);
    }
    try {
      const attemptRest =
        options.fallback.provider === 'bedrock' ? restForBedrockFailover(rest) : rest;
      const result = await fallback.messages[method].call(
        fallback.messages,
        fallbackParams(params),
        ...attemptRest,
      );
      logCall({
        provider: options.fallback.provider,
        durationMs: elapsedMs(options, started),
        outcome: 'ok',
        httpStatus: 200,
        errorKind: null,
        timeoutReason: null,
        ...cacheTelemetry(result, options.taskClass),
      });
      return stampServedRoute(
        result,
        options.fallback.provider,
        fallbackModelOf(params),
        'failover',
        failover,
      );
    } catch (fallbackErr) {
      return finishFallbackError(fallbackErr, params, cause, failover);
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
  const sleep = (ms, signal) => (options.sleep ?? defaultSleep)(ms, signal);
  const throttleStarted = (options.now ?? Date.now)();
  const throttleBudgetMs =
    typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : 500;
  const throttleRemaining = () =>
    throttleBudgetMs - ((options.now ?? Date.now)() - throttleStarted);
  async function pauseForThrottle(rest) {
    const wait = throttleWaitMs(options.random);
    if (throttleRemaining() < wait) return false;
    await sleep(wait, callerSignal(rest));
    return true;
  }
  const logThrottle = (err, extra) => {
    logLine(options.log, {
      event: 'model_route_failover',
      class: options.taskClass,
      provider: 'bedrock',
      fallback: options.from,
      throttled: true,
      status: typeof err?.status === 'number' ? err.status : 429,
      type: errorKind(err),
      ...extra,
    });
  };
  async function bedrockCreate(params, rest) {
    const fallback = clientFor();
    return fallback.messages.create.call(fallback.messages, fallbackParams(params), ...rest);
  }
  async function geminiAfterThrottle(params, rest, throttleErr) {
    logThrottle(throttleErr, { retry: 'gemini' });
    try {
      const result = await primary.messages.create.call(
        primary.messages,
        shapePrimary(params),
        ...rest,
      );
      return stampServedRoute(result, options.from, primaryModelOf(params));
    } catch (err) {
      logLine(options.log, {
        event: 'model_route_failover',
        class: options.taskClass,
        provider: options.from,
        failed: true,
        status: typeof err?.status === 'number' ? err.status : null,
        type: errorKind(err),
      });
      if (err && typeof err === 'object' && throttleErr && !err.cause) {
        try {
          err.cause = throttleErr;
        } catch {
          // A frozen error still surfaces. The cause is only for the trace.
        }
      }
      throw stampServedRoute(err, options.from, primaryModelOf(params));
    }
  }
  async function bedrockLastRetry(params, rest, firstThrottleErr, cause, reason) {
    const failover = reason ?? failoverReasonFrom(cause);
    const failoverRest = restForBedrockFailover(rest);
    let throttleErr = firstThrottleErr;
    const wait = lastRetryWaitMs(options.random);
    const budget =
      typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : 5000;
    if (wait <= Math.min(budget, BEDROCK_LAST_RETRY_MAX_MS)) {
      await sleep(wait, callerSignal(failoverRest));
      logThrottle(throttleErr, { retry: 'bedrock_last' });
      try {
        const result = await bedrockCreate(params, failoverRest);
        return stampServedRoute(
          result,
          options.fallback.provider,
          fallbackModelOf(params),
          'failover',
          failover,
        );
      } catch (err) {
        if (isAbortError(err)) {
          throw stampServedRoute(err, options.fallback.provider, fallbackModelOf(params));
        }
        throttleErr = err;
      }
    }
    logThrottle(throttleErr, { retry: 'none', skipped: 'gemini_already_failed' });
    return finishFallbackError(throttleErr, params, cause ?? throttleErr, failover);
  }
  async function bedrockCreateWithBackoff(params, rest, priorErr) {
    const failoverRest = restForBedrockFailover(rest);
    let lastErr = priorErr ?? null;
    const first = priorErr ? 2 : 1;
    for (let attempt = first; attempt <= 1 + BEDROCK_THROTTLE_RETRIES; attempt += 1) {
      if (attempt > 1) {
        const waited = await pauseForThrottle(failoverRest);
        if (!waited) break;
        logThrottle(lastErr, { retry: attempt - 1 });
      }
      try {
        return { ok: true, result: await bedrockCreate(params, failoverRest) };
      } catch (err) {
        if (isAbortError(err)) {
          throw stampServedRoute(err, options.fallback.provider, fallbackModelOf(params));
        }
        lastErr = err;
        if (!isBedrockThrottle(err)) break;
      }
    }
    return { ok: false, err: lastErr };
  }
  const hedgeOn = (params) =>
    !fallbackBlocked(params) &&
    hedgeDelayMs({ taskClass: options.taskClass, env: options.env }) != null;

  async function hedgedCreate(params, rest) {
    const delay = hedgeDelayMs({ taskClass: options.taskClass, env: options.env });
    const started = (options.now ?? Date.now)();
    if (!beginPrimary(options)) {
      logHedge(options, { fired: false, winner: 'fallback', ms: 0 });
      return callFallback('create', params, rest, null, {
        httpStatus: null,
        errorKind: 'circuit_open',
        timeoutReason: null,
        geminiRetry: false,
      });
    }
    const primaryAbort = new AbortController();
    const timerAbort = new AbortController();
    const caller = callerSignal(rest);
    if (caller?.aborted) throw new Anthropic.APIUserAbortError();
    caller?.addEventListener(
      'abort',
      () => {
        primaryAbort.abort();
        timerAbort.abort();
      },
      { once: true },
    );
    const primaryCall = settle(
      Promise.resolve().then(() =>
        primary.messages.create.call(
          primary.messages,
          shapePrimary(params),
          ...restWithSignal(rest, primaryAbort.signal),
        ),
      ),
    );
    const timer = settle(sleep(delay, timerAbort.signal));
    const first = await Promise.race([
      primaryCall.promise.then((outcome) => ({ from: 'primary', outcome })),
      timer.promise.then((outcome) => ({ from: 'timer', outcome })),
    ]);
    const finishPrimary = (outcome) => {
      timerAbort.abort();
      if (outcome.ok) {
        notePrimary(options, false);
        logHedge(options, { fired: false, winner: 'primary', ms: elapsedMs(options, started) });
        return stampServedRoute(outcome.result, options.from, primaryModelOf(params));
      }
      if (isAbortError(outcome.err) || !isFailoverError(outcome.err)) {
        throw stampServedRoute(outcome.err, options.from, primaryModelOf(params));
      }
      notePrimary(options, true);
      logFailover(outcome.err, elapsedMs(options, started));
      logHedge(options, { fired: false, winner: null, ms: elapsedMs(options, started) });
      return callFallback(
        'create',
        params,
        rest,
        outcome.err,
        failoverReasonFrom(outcome.err, { geminiRetry: geminiRetryRan(outcome.err, 0, 0) }),
      );
    };
    if (first.from === 'primary' || primaryCall.finished()) {
      const outcome = first.from === 'primary' ? first.outcome : await primaryCall.promise;
      return finishPrimary(outcome);
    }
    if (!first.outcome.ok && isAbortError(first.outcome.err)) {
      return finishPrimary(await primaryCall.promise);
    }
    const fallbackAbort = new AbortController();
    // The attempt timer is the caller's signal. Once Bedrock has started, that
    // timer must not cancel it. The loser is still cancelled when the other
    // side wins.
    if (options.fallback.provider !== 'bedrock') {
      caller?.addEventListener('abort', () => fallbackAbort.abort(), { once: true });
    }
    const fallbackRest =
      options.fallback.provider === 'bedrock'
        ? restForBedrockFailover(rest, fallbackAbort.signal)
        : restWithSignal(rest, fallbackAbort.signal);
    const fallbackCall = settle(
      Promise.resolve().then(async () => {
        const fallback = clientFor();
        return fallback.messages.create.call(
          fallback.messages,
          fallbackParams(params),
          ...fallbackRest,
        );
      }),
    );
    const raced = await Promise.race([
      primaryCall.promise.then((outcome) => ({ who: 'primary', outcome })),
      fallbackCall.promise.then((outcome) => ({ who: 'fallback', outcome })),
    ]);
    const take = (who, outcome) => {
      timerAbort.abort();
      if (who === 'primary') fallbackAbort.abort();
      else primaryAbort.abort();
      const loser = who === 'primary' ? fallbackCall.promise : primaryCall.promise;
      loser.then(
        () => {},
        () => {},
      );
      if (who === 'primary') notePrimary(options, false);
      logHedge(options, { fired: true, winner: who, ms: elapsedMs(options, started) });
      const provider = who === 'primary' ? options.from : options.fallback.provider;
      const model = who === 'primary' ? primaryModelOf(params) : fallbackModelOf(params);
      return stampServedRoute(outcome.result, provider, model);
    };
    if (raced.outcome.ok) return take(raced.who, raced.outcome);
    if (isAbortError(raced.outcome.err)) {
      primaryAbort.abort();
      fallbackAbort.abort();
      timerAbort.abort();
      const provider = raced.who === 'primary' ? options.from : options.fallback.provider;
      const model = raced.who === 'primary' ? primaryModelOf(params) : fallbackModelOf(params);
      throw stampServedRoute(raced.outcome.err, provider, model);
    }
    const otherWho = raced.who === 'primary' ? 'fallback' : 'primary';
    const other = otherWho === 'primary' ? await primaryCall.promise : await fallbackCall.promise;
    if (other.ok) return take(otherWho, other);
    primaryAbort.abort();
    fallbackAbort.abort();
    timerAbort.abort();
    const primaryOutcome = raced.who === 'primary' ? raced.outcome : other;
    const fallbackOutcome = raced.who === 'fallback' ? raced.outcome : other;
    if (isFailoverError(primaryOutcome.err)) notePrimary(options, true);
    logHedge(options, { fired: true, winner: null, ms: elapsedMs(options, started) });
    if (isAbortError(primaryOutcome.err)) {
      throw stampServedRoute(primaryOutcome.err, options.from, primaryModelOf(params));
    }
    if (fallbackUnavailable(fallbackOutcome.err)) {
      return refuseFallback(fallbackOutcome.err, params, primaryOutcome.err);
    }
    if (
      options.fallback.provider === 'bedrock' &&
      options.from === 'gemini' &&
      isBedrockThrottle(fallbackOutcome.err)
    ) {
      const more = await bedrockCreateWithBackoff(params, rest, fallbackOutcome.err);
      if (more.ok) {
        return stampServedRoute(
          more.result,
          options.fallback.provider,
          fallbackModelOf(params),
          'failover',
          failoverReasonFrom(primaryOutcome.err),
        );
      }
      if (isFailoverError(primaryOutcome.err) || primaryCircuitOpen(options)) {
        return bedrockLastRetry(
          params,
          rest,
          more.err ?? fallbackOutcome.err,
          primaryOutcome.err,
          failoverReasonFrom(primaryOutcome.err),
        );
      }
      return geminiAfterThrottle(params, rest, more.err ?? fallbackOutcome.err);
    }
    if (
      fallbackOutcome.err &&
      typeof fallbackOutcome.err === 'object' &&
      primaryOutcome.err &&
      !fallbackOutcome.err.cause
    ) {
      try {
        fallbackOutcome.err.cause = primaryOutcome.err;
      } catch {
        // A frozen error still surfaces. The cause is only for the trace.
      }
    }
    throw stampServedRoute(fallbackOutcome.err, options.fallback.provider, fallbackModelOf(params));
  }

  const send = async (method, params, rest) => {
    const blocked = fallbackBlocked(params);
    if (method === 'create' && hedgeOn(params)) return hedgedCreate(params, rest);
    if (!blocked && !beginPrimary(options)) {
      return callFallback(method, params, rest, null, {
        httpStatus: null,
        errorKind: 'circuit_open',
        timeoutReason: null,
        geminiRetry: false,
      });
    }
    const started = (options.now ?? Date.now)();
    let attemptParams = params;
    let attemptRest = rest;
    let emptyRetries = 0;
    let timeoutRetries = 0;
    try {
      while (true) {
        const value = primary.messages[method];
        let result;
        try {
          result = await value.call(
            primary.messages,
            shapePrimary(attemptParams),
            ...attemptRest,
          );
        } catch (attemptErr) {
          if (!blocked && canRetryGeminiTimeout(options, attemptErr, timeoutRetries)) {
            timeoutRetries += 1;
            logCall({
              provider: options.from,
              durationMs: elapsedMs(options, started),
              outcome: 'retry',
              httpStatus: httpStatusOf(attemptErr),
              errorKind: errorKind(attemptErr),
              timeoutReason: timeoutReasonOf(attemptErr) ?? 'attempt_timeout',
            });
            attemptRest = restForGeminiTimeoutRetry(rest, geminiTimeoutRetryMs(options));
            continue;
          }
          throw attemptErr;
        }
        notePrimary(options, false);
        const durationMs = elapsedMs(options, started);
        if (method === 'create' && !blocked && spokenReplyMissing(result)) {
          const diagnostics = emptyReplyDiagnostics(result);
          if (options.from === 'gemini' && emptyRetries < GEMINI_EMPTY_RETRIES) {
            emptyRetries += 1;
            logCall({
              provider: options.from,
              durationMs,
              outcome: 'retry',
              httpStatus: 200,
              errorKind: 'empty_reply',
              timeoutReason: null,
              ...diagnostics,
              ...cacheTelemetry(result, options.taskClass),
            });
            attemptParams =
              options.from === 'gemini' ? raiseEmptyReplyBudget(attemptParams) : attemptParams;
            const wait = geminiRetrySleepMs(process.env, options.random);
            if (wait > 0) await sleep(wait, callerSignal(attemptRest));
            continue;
          }
          logCall({
            provider: options.from,
            durationMs,
            outcome: 'failover',
            httpStatus: 200,
            errorKind: 'empty_reply',
            timeoutReason: null,
            ...diagnostics,
            ...cacheTelemetry(result, options.taskClass),
          });
          logLine(options.log, {
            event: 'model_route_failover',
            class: options.taskClass,
            provider: options.from,
            fallback: options.fallback.provider,
            durationMs,
            outcome: 'failover',
            httpStatus: 200,
            status: 200,
            errorKind: 'empty_reply',
            timeoutReason: null,
            type: 'empty_reply',
            geminiRetry: emptyRetries > 0,
            ...diagnostics,
          });
          return callFallback(method, params, rest, null, {
            httpStatus: 200,
            errorKind: 'empty_reply',
            timeoutReason: null,
            geminiRetry: emptyRetries > 0,
          });
        }
        logCall({
          provider: options.from,
          durationMs,
          outcome: 'ok',
          httpStatus: 200,
          errorKind: null,
          timeoutReason: null,
          ...cacheTelemetry(result, options.taskClass),
        });
        return stampServedRoute(result, options.from, primaryModelOf(params));
      }
    } catch (err) {
      const durationMs = elapsedMs(options, started);
      if (!isFailoverError(err)) {
        logCall({
          provider: options.from,
          durationMs,
          outcome: 'error',
          httpStatus: httpStatusOf(err),
          errorKind: errorKind(err),
          timeoutReason: timeoutReasonOf(err),
        });
        throw stampServedRoute(err, options.from, primaryModelOf(params));
      }
      notePrimary(options, true);
      if (blocked) {
        logSkip(blocked);
        throw stampServedRoute(err, options.from, primaryModelOf(params));
      }
      logCall({
        provider: options.from,
        durationMs,
        outcome: 'failover',
        httpStatus: httpStatusOf(err),
        errorKind: errorKind(err),
        timeoutReason: timeoutReasonOf(err),
      });
      logFailover(err, durationMs);
      return callFallback(
        method,
        params,
        rest,
        err,
        failoverReasonFrom(err, {
          geminiRetry: geminiRetryRan(err, timeoutRetries, emptyRetries),
        }),
      );
    }
  };
  async function retryGeminiStream(facade, params, rest, throttleErr) {
    logThrottle(throttleErr, { retry: 'gemini' });
    let stream;
    try {
      const method = primary.messages.stream;
      if (typeof method !== 'function') {
        throw new LlmProviderError('gemini provider has no messages.stream', 'provider_not_wired');
      }
      stream = method.call(primary.messages, shapePrimary(params), ...rest);
    } catch (err) {
      if (err && typeof err === 'object' && throttleErr && !err.cause) {
        try {
          err.cause = throttleErr;
        } catch {
          // A frozen error still surfaces.
        }
      }
      throw stampServedRoute(err, options.from, primaryModelOf(params));
    }
    const outcome = await readStream(stream, (event) => facade.push(event));
    if (outcome.error) {
      throw stampServedRoute(outcome.error, options.from, primaryModelOf(params));
    }
    facade.finish(stampServedRoute(outcome.message, options.from, primaryModelOf(params)));
  }
  async function pipeFallback(facade, params, rest, cause, reason) {
    const failover = reason ?? failoverReasonFrom(cause);
    const started = (options.now ?? Date.now)();
    const attemptRest =
      options.fallback.provider === 'bedrock' ? restForBedrockFailover(rest) : rest;
    const attempts = options.fallback.provider === 'bedrock' ? 1 + BEDROCK_THROTTLE_RETRIES : 1;
    let lastErr = null;
    let saw = false;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) {
        const waited = await pauseForThrottle(attemptRest);
        if (!waited) break;
        logThrottle(lastErr, { retry: attempt - 1 });
      }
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
        stream = method.call(fallback.messages, fallbackParams(params), ...attemptRest);
      } catch (err) {
        lastErr = err;
        if (isAbortError(err)) {
          throw stampServedRoute(err, options.fallback.provider, fallbackModelOf(params));
        }
        if (
          options.fallback.provider === 'bedrock' &&
          isBedrockThrottle(err) &&
          attempt < attempts
        ) {
          continue;
        }
        break;
      }
      const outcome = await readStream(stream, (event) => facade.push(event));
      if (!outcome.error) {
        logCall({
          provider: options.fallback.provider,
          durationMs: elapsedMs(options, started),
          outcome: 'ok',
          httpStatus: 200,
          errorKind: null,
          timeoutReason: null,
          ...cacheTelemetry(outcome.message, options.taskClass),
        });
        facade.finish(
          stampServedRoute(
            outcome.message,
            options.fallback.provider,
            fallbackModelOf(params),
            'failover',
            failover,
          ),
        );
        return;
      }
      saw = outcome.saw;
      lastErr = outcome.error;
      if (saw || isAbortError(outcome.error)) break;
      if (
        !(
          options.fallback.provider === 'bedrock' &&
          isBedrockThrottle(outcome.error) &&
          attempt < attempts
        )
      ) {
        break;
      }
    }
    if (
      !saw &&
      options.fallback.provider === 'bedrock' &&
      options.from === 'gemini' &&
      isBedrockThrottle(lastErr) &&
      !(cause || primaryCircuitOpen(options))
    ) {
      await retryGeminiStream(facade, params, rest, lastErr);
      return;
    }
    logFallbackFailure(lastErr);
    if (!saw && fallbackUnavailable(lastErr)) refuseFallback(lastErr, params, cause);
    if (lastErr && typeof lastErr === 'object' && cause && !lastErr.cause) {
      lastErr.cause = cause;
    }
    throw stampServedRoute(
      lastErr,
      options.fallback.provider,
      fallbackModelOf(params),
      'failover',
      failover,
    );
  }
  function streamUsable(event) {
    return event?.kind === 'content' || event?.kind === 'end';
  }
  async function finishWatch(facade, watch, who, params, rest, started, fired) {
    watch.release((event) => facade.push(event));
    const outcome = await watch.reading;
    const provider = who === 'primary' ? options.from : options.fallback.provider;
    const model = who === 'primary' ? primaryModelOf(params) : fallbackModelOf(params);
    if (outcome.error) {
      if (!outcome.saw && who === 'primary' && isFailoverError(outcome.error) && !fired) {
        notePrimary(options, true);
        logFailover(outcome.error, elapsedMs(options, started));
        logHedge(options, { fired, winner: null, ms: elapsedMs(options, started) });
        await pipeFallback(facade, params, rest, outcome.error);
        return;
      }
      if (who === 'primary' && isFailoverError(outcome.error)) notePrimary(options, true);
      logHedge(options, { fired, winner: who, ms: elapsedMs(options, started) });
      throw stampServedRoute(outcome.error, provider, model);
    }
    if (who === 'primary') notePrimary(options, false);
    logHedge(options, { fired, winner: who, ms: elapsedMs(options, started) });
    facade.finish(
      stampServedRoute(
        outcome.message,
        provider,
        model,
        who === 'fallback' ? 'failover' : undefined,
        who === 'fallback' ? failoverReasonFrom(null) : undefined,
      ),
    );
  }
  async function hedgedDrive(facade, params, rest) {
    const delay = hedgeDelayMs({ taskClass: options.taskClass, env: options.env });
    const started = (options.now ?? Date.now)();
    if (!beginPrimary(options)) {
      logHedge(options, { fired: false, winner: 'fallback', ms: 0 });
      await pipeFallback(facade, params, rest, null, {
        httpStatus: null,
        errorKind: 'circuit_open',
        timeoutReason: null,
        geminiRetry: false,
      });
      return;
    }
    const primaryAbort = new AbortController();
    const timerAbort = new AbortController();
    const caller = callerSignal(rest);
    if (caller?.aborted) throw new Anthropic.APIUserAbortError();
    let stream;
    try {
      stream = primary.messages.stream.call(
        primary.messages,
        shapePrimary(params),
        ...restWithSignal(rest, primaryAbort.signal),
      );
    } catch (err) {
      timerAbort.abort();
      if (!isFailoverError(err)) throw stampServedRoute(err, options.from, primaryModelOf(params));
      notePrimary(options, true);
      logFailover(err, elapsedMs(options, started));
      logHedge(options, { fired: false, winner: null, ms: elapsedMs(options, started) });
      await pipeFallback(facade, params, rest, err);
      return;
    }
    const watch = watchStream(stream);
    caller?.addEventListener(
      'abort',
      () => {
        primaryAbort.abort();
        timerAbort.abort();
        watch.drop();
      },
      { once: true },
    );
    const timer = settle(sleep(delay, timerAbort.signal));
    const first = await Promise.race([
      watch.first.then((event) => ({ from: 'primary', event })),
      timer.promise.then((outcome) => ({ from: 'timer', outcome })),
    ]);
    const primaryAlready = first.from === 'primary' || watch.saw();
    const primaryEvent = first.from === 'primary' ? first.event : { kind: 'content' };
    if (primaryAlready && streamUsable(primaryEvent)) {
      timerAbort.abort();
      await finishWatch(facade, watch, 'primary', params, rest, started, false);
      return;
    }
    if (first.from === 'primary' && first.event.kind === 'error') {
      timerAbort.abort();
      watch.drop();
      if (isAbortError(first.event.error) || !isFailoverError(first.event.error)) {
        throw stampServedRoute(first.event.error, options.from, primaryModelOf(params));
      }
      notePrimary(options, true);
      logFailover(first.event.error, elapsedMs(options, started));
      logHedge(options, { fired: false, winner: null, ms: elapsedMs(options, started) });
      await pipeFallback(facade, params, rest, first.event.error);
      return;
    }
    if (!first.outcome?.ok && isAbortError(first.outcome?.err)) {
      watch.drop();
      const outcome = await watch.reading;
      throw stampServedRoute(
        outcome.error ?? first.outcome.err,
        options.from,
        primaryModelOf(params),
      );
    }
    const fallbackAbort = new AbortController();
    if (options.fallback.provider !== 'bedrock') {
      caller?.addEventListener('abort', () => fallbackAbort.abort(), { once: true });
    }
    const fallbackRest =
      options.fallback.provider === 'bedrock'
        ? restForBedrockFailover(rest, fallbackAbort.signal)
        : restWithSignal(rest, fallbackAbort.signal);
    let fallbackStream;
    try {
      const fallback = clientFor();
      const method = fallback.messages.stream;
      if (typeof method !== 'function') {
        throw new LlmProviderError(
          'fallback provider has no messages.stream',
          'provider_not_wired',
        );
      }
      fallbackStream = method.call(fallback.messages, fallbackParams(params), ...fallbackRest);
    } catch (err) {
      timerAbort.abort();
      logFallbackFailure(err);
      if (fallbackUnavailable(err)) {
        await finishWatch(facade, watch, 'primary', params, rest, started, false);
        return;
      }
      watch.drop();
      primaryAbort.abort();
      throw stampServedRoute(err, options.fallback.provider, fallbackModelOf(params));
    }
    const other = watchStream(fallbackStream);
    const raced = await Promise.race([
      watch.first.then((event) => ({ who: 'primary', event })),
      other.first.then((event) => ({ who: 'fallback', event })),
    ]);
    const winner = streamUsable(raced.event)
      ? raced
      : await (raced.who === 'primary' ? other.first : watch.first).then((event) => ({
          who: raced.who === 'primary' ? 'fallback' : 'primary',
          event,
        }));
    timerAbort.abort();
    if (!streamUsable(winner.event)) {
      watch.drop();
      other.drop();
      primaryAbort.abort();
      fallbackAbort.abort();
      const err = winner.event?.error ?? raced.event?.error;
      if (isFailoverError(err)) notePrimary(options, true);
      logFallbackFailure(err);
      logHedge(options, { fired: true, winner: null, ms: elapsedMs(options, started) });
      throw stampServedRoute(err, options.fallback.provider, fallbackModelOf(params));
    }
    if (winner.who === 'primary') {
      other.drop();
      fallbackAbort.abort();
      other.reading.then(
        () => {},
        () => {},
      );
      if (isFailoverError(raced.who === 'fallback' ? raced.event?.error : null)) {
        // The fallback lost. Its error is not the parent's.
      }
      await finishWatch(facade, watch, 'primary', params, rest, started, true);
      return;
    }
    watch.drop();
    primaryAbort.abort();
    watch.reading.then(
      () => {},
      () => {},
    );
    const primaryErr = raced.who === 'primary' ? raced.event : null;
    if (primaryErr?.kind === 'error' && isFailoverError(primaryErr.error))
      notePrimary(options, true);
    await finishWatch(facade, other, 'fallback', params, rest, started, true);
  }
  async function driveStream(facade, params, rest) {
    const started = (options.now ?? Date.now)();
    const blocked = fallbackBlocked(params);
    if (!blocked && hedgeOn(params)) {
      await hedgedDrive(facade, params, rest);
      return;
    }
    if (!blocked && !beginPrimary(options)) {
      await pipeFallback(facade, params, rest, null, {
        httpStatus: null,
        errorKind: 'circuit_open',
        timeoutReason: null,
        geminiRetry: false,
      });
      return;
    }
    let attemptParams = params;
    let attemptRest = rest;
    let emptyRetries = 0;
    let timeoutRetries = 0;
    while (true) {
      let stream;
      try {
        stream = primary.messages.stream.call(
          primary.messages,
          shapePrimary(attemptParams),
          ...attemptRest,
        );
      } catch (err) {
        if (!blocked && canRetryGeminiTimeout(options, err, timeoutRetries)) {
          timeoutRetries += 1;
          logCall({
            provider: options.from,
            durationMs: elapsedMs(options, started),
            outcome: 'retry',
            httpStatus: httpStatusOf(err),
            errorKind: errorKind(err),
            timeoutReason: timeoutReasonOf(err) ?? 'attempt_timeout',
          });
          attemptRest = restForGeminiTimeoutRetry(rest, geminiTimeoutRetryMs(options));
          continue;
        }
        if (!isFailoverError(err) || blocked) {
          if (blocked && isFailoverError(err)) {
            notePrimary(options, true);
            logSkip(blocked);
          }
          throw stampServedRoute(err, options.from, primaryModelOf(params));
        }
        notePrimary(options, true);
        logFailover(err, elapsedMs(options, started));
        await pipeFallback(
          facade,
          params,
          rest,
          err,
          failoverReasonFrom(err, {
            geminiRetry: geminiRetryRan(err, timeoutRetries, emptyRetries),
          }),
        );
        return;
      }
      const outcome = await readStream(stream, (event) => facade.push(event));
      if (outcome.error) {
        if (
          !outcome.saw &&
          !blocked &&
          canRetryGeminiTimeout(options, outcome.error, timeoutRetries)
        ) {
          timeoutRetries += 1;
          logCall({
            provider: options.from,
            durationMs: elapsedMs(options, started),
            outcome: 'retry',
            httpStatus: httpStatusOf(outcome.error),
            errorKind: errorKind(outcome.error),
            timeoutReason: timeoutReasonOf(outcome.error) ?? 'attempt_timeout',
          });
          attemptRest = restForGeminiTimeoutRetry(rest, geminiTimeoutRetryMs(options));
          continue;
        }
        if (!outcome.saw && isFailoverError(outcome.error) && !blocked) {
          notePrimary(options, true);
          logFailover(outcome.error, elapsedMs(options, started));
          await pipeFallback(
            facade,
            params,
            rest,
            outcome.error,
            failoverReasonFrom(outcome.error, {
              geminiRetry: geminiRetryRan(outcome.error, timeoutRetries, emptyRetries),
            }),
          );
          return;
        }
        if (isFailoverError(outcome.error)) notePrimary(options, true);
        if (blocked && !outcome.saw && isFailoverError(outcome.error)) logSkip(blocked);
        throw stampServedRoute(outcome.error, options.from, primaryModelOf(params));
      }
      if (!blocked && !outcome.saw && spokenReplyMissing(outcome.message)) {
        const diagnostics = emptyReplyDiagnostics(outcome.message);
        if (options.from === 'gemini' && emptyRetries < GEMINI_EMPTY_RETRIES) {
          emptyRetries += 1;
          logCall({
            provider: options.from,
            durationMs: elapsedMs(options, started),
            outcome: 'retry',
            httpStatus: 200,
            errorKind: 'empty_reply',
            timeoutReason: null,
            ...diagnostics,
            ...cacheTelemetry(outcome.message, options.taskClass),
          });
          attemptParams = raiseEmptyReplyBudget(attemptParams);
          const wait = geminiRetrySleepMs(process.env, options.random);
          if (wait > 0) await sleep(wait, callerSignal(attemptRest));
          continue;
        }
        logCall({
          provider: options.from,
          durationMs: elapsedMs(options, started),
          outcome: 'failover',
          httpStatus: 200,
          errorKind: 'empty_reply',
          timeoutReason: null,
          ...diagnostics,
        });
        logLine(options.log, {
          event: 'model_route_failover',
          class: options.taskClass,
          provider: options.from,
          fallback: options.fallback.provider,
          durationMs: elapsedMs(options, started),
          outcome: 'failover',
          httpStatus: 200,
          status: 200,
          errorKind: 'empty_reply',
          timeoutReason: null,
          type: 'empty_reply',
          geminiRetry: emptyRetries > 0,
          ...diagnostics,
        });
        await pipeFallback(facade, params, rest, null, {
          httpStatus: 200,
          errorKind: 'empty_reply',
          timeoutReason: null,
          geminiRetry: emptyRetries > 0,
        });
        return;
      }
      notePrimary(options, false);
      logCall({
        provider: options.from,
        durationMs: elapsedMs(options, started),
        outcome: 'ok',
        httpStatus: 200,
        errorKind: null,
        timeoutReason: null,
        ...cacheTelemetry(outcome.message, options.taskClass),
      });
      facade.finish(stampServedRoute(outcome.message, options.from, primaryModelOf(params)));
      return;
    }
  }
  const messages = {
    create: (params, ...rest) => send('create', params, rest),
    // Returned on this turn. A fallback must not make stream() a Promise:
    // the caller reads finalMessage before the primary has answered.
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
        taskClass,
        timeout: options.timeout,
        streamIdleTimeout: options.streamIdleTimeout,
        maxRetries: options.maxRetries,
        fetch: options.fetch,
      });
    }
    return createGeminiGraderClient({
      env,
      model: liveGeminiModel(route.model ?? geminiModelId(env)),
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
      timeout: options.timeout,
      streamIdleTimeout: options.streamIdleTimeout,
      maxRetries: options.maxRetries,
      fetch: options.fetch,
      scope: options.scope,
      env: { ...env, LLM_PROVIDER: 'bedrock' },
    });
  }
  throw new LlmProviderError(
    `direct Anthropic is not a Hale provider (class=${taskClass})`,
    'anthropic_retired',
  );
}

/**
 * The production and grader door. The client is a proxy so each call re-reads
 * the route. With no fallback, create and stream call the SDK and return its
 * own promise or MessageStream.
 */
export function createRoutedClient(options = {}) {
  const env = options.env ?? process.env;
  assertModelRouteEnv(env);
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
    const chosen =
      options.failover === false
        ? null
        : failoverRoute(route, fallback, params?.model, taskClass, env);
    // Gemini retries transient errors before Bedrock, even when the caller
    // asked for none. Any other primary still drops that retry when a peer is
    // armed: the second attempt is the other provider.
    const geminiRetries = Math.max(
      typeof options.maxRetries === 'number' ? options.maxRetries : 1,
      GEMINI_PRIMARY_RETRIES,
    );
    const primary = clientFor(
      route,
      route.provider === 'gemini'
        ? { ...options, maxRetries: geminiRetries }
        : chosen
          ? { ...options, maxRetries: 0 }
          : options,
    );
    const model = route.model ?? params?.model ?? null;
    if (!chosen) {
      const outgoing = prepareParentReply(params, taskClass, route.provider, model);
      const pending = primary.messages[method].call(primary.messages, outgoing, ...rest);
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
      sleep: options.sleep,
      timeout: options.timeout,
      random: options.random,
      buildFallback: () =>
        clientFor(
          chosen,
          chosen.provider === 'bedrock'
            ? {
                ...options,
                maxRetries: 0,
                // The primary attempt timeout is the Gemini budget. Bedrock gets its
                // own window so a 5s fast-reply miss is not also a 5s Bedrock miss.
                timeout: Math.max(
                  typeof options.timeout === 'number' ? options.timeout : 0,
                  BEDROCK_FAILOVER_TIMEOUT_MS,
                ),
              }
            : options,
        ),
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
