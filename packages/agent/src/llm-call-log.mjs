import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * One line per model call. The providers emit it, so a caller that skips the
 * trace wrapper still names the model that answered. The line carries the
 * stage, the lane (the skill task when the agent set one, otherwise the router
 * class), the provider, the requested id, the id on the response, the
 * provider's input, cached-input, and output token counts, the latency, and
 * the outcome. Counts are copied off the response usage. A missing field is
 * null, not a character estimate. Prompt text, phone numbers, and secrets are
 * not fields, and a value that is not an id is dropped rather than printed.
 */

const storage = new AsyncLocalStorage();

const STAGE = /^[a-z0-9_]{1,64}$/;
const LANE = /^[a-z0-9_-]{1,64}$/;
const PROVIDER = /^[a-z0-9_]{1,32}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,160}$/;

function keep(value, shape) {
  return typeof value === 'string' && shape.test(value) ? value : null;
}

/** The stage on the current call, or null when the caller set none. */
export function currentLlmCallStage() {
  return storage.getStore()?.stage ?? null;
}

/** The skill task on the current call, or null when the caller set none. */
export function currentLlmCallLane() {
  return storage.getStore()?.lane ?? null;
}

/**
 * Publish `stage` and `lane` for the provider log while `fn` runs.
 * A nested call overrides only the fields it passes, so a trace wrapper that
 * sets the stage keeps the lane the agent already set.
 */
export function withLlmCallContext(ctx, fn) {
  const parent = storage.getStore() ?? {};
  const next = { stage: parent.stage ?? null, lane: parent.lane ?? null };
  if (ctx && Object.hasOwn(ctx, 'stage')) next.stage = keep(ctx.stage, STAGE);
  if (ctx && Object.hasOwn(ctx, 'lane')) next.lane = keep(ctx.lane, LANE);
  return storage.run(next, fn);
}

function servedModelOf(result) {
  if (!result || typeof result !== 'object') return null;
  return keep(result.model, MODEL);
}

/** A finite provider count, or null when the response did not include one. */
function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
}

/**
 * Input is the provider's uncached `input_tokens`. Cached input is
 * `cache_read_input_tokens`. Output is `output_tokens`. Gemini's client maps
 * `usageMetadata` into those fields before this runs. Nothing here estimates.
 */
function usageCounts(result) {
  const usage = result && typeof result === 'object' ? result.usage : null;
  if (!usage || typeof usage !== 'object') {
    return { input_tokens: null, cached_input_tokens: null, output_tokens: null };
  }
  return {
    input_tokens: tokenCount(usage.input_tokens),
    cached_input_tokens: tokenCount(usage.cache_read_input_tokens),
    output_tokens: tokenCount(usage.output_tokens),
  };
}

export function logLlmCall(fields) {
  try {
    const latency = Number(fields.latencyMs);
    const counts = fields.usage ?? {
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
    };
    const line = {
      event: 'llm_call',
      stage: keep(fields.stage, STAGE),
      lane: keep(fields.lane, LANE),
      provider: keep(fields.provider, PROVIDER),
      requested_model: keep(fields.requestedModel, MODEL),
      served_model: keep(fields.servedModel, MODEL),
      input_tokens: counts.input_tokens,
      cached_input_tokens: counts.cached_input_tokens,
      output_tokens: counts.output_tokens,
      latency_ms: Number.isFinite(latency) ? Math.max(0, Math.round(latency)) : null,
      outcome: fields.outcome === 'success' ? 'success' : 'failure',
    };
    console.info(JSON.stringify(line));
  } catch {
    // A log must not fail the call.
  }
}

function requestedModelOf(params) {
  return typeof params?.model === 'string' ? params.model : null;
}

function finishCall(stage, lane, provider, requested, started, outcome, result) {
  logLlmCall({
    stage,
    lane,
    provider,
    requestedModel: requested,
    servedModel: outcome === 'success' ? servedModelOf(result) : null,
    usage: outcome === 'success' ? usageCounts(result) : usageCounts(null),
    latencyMs: Date.now() - started,
    outcome,
  });
}

function observeStream(stream, stage, lane, provider, requested, started) {
  if (!stream || typeof stream !== 'object' || typeof stream.finalMessage !== 'function') {
    finishCall(stage, lane, provider, requested, started, 'failure', null);
    return stream;
  }
  let logged = false;
  const original = stream.finalMessage.bind(stream);
  const finalMessage = () => {
    const pending = Promise.resolve().then(() => original());
    if (logged) return pending;
    logged = true;
    return pending.then(
      (result) => {
        finishCall(stage, lane, provider, requested, started, 'success', result);
        return result;
      },
      (err) => {
        finishCall(stage, lane, provider, requested, started, 'failure', null);
        throw err;
      },
    );
  };
  return new Proxy(stream, {
    get(target, prop) {
      if (prop === 'finalMessage') return finalMessage;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Wrap `messages.create` and `messages.stream`. `countTokens` is not a call
 * that answers. The line is written when the call settles.
 */
export function observeLlmClient(client, provider, defaults = {}) {
  const fallbackLane = keep(defaults.lane, LANE);
  const messages = new Proxy(client.messages, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if ((prop !== 'create' && prop !== 'stream') || typeof value !== 'function') return value;
      return (params, ...rest) => {
        const started = Date.now();
        const requested = requestedModelOf(params);
        const stage = currentLlmCallStage();
        const lane = currentLlmCallLane() ?? fallbackLane;
        let out;
        try {
          out = value.call(target, params, ...rest);
        } catch (err) {
          finishCall(stage, lane, provider, requested, started, 'failure', null);
          throw err;
        }
        if (prop === 'stream') return observeStream(out, stage, lane, provider, requested, started);
        if (out && typeof out.then === 'function') {
          return out.then(
            (result) => {
              finishCall(stage, lane, provider, requested, started, 'success', result);
              return result;
            },
            (err) => {
              finishCall(stage, lane, provider, requested, started, 'failure', null);
              throw err;
            },
          );
        }
        finishCall(stage, lane, provider, requested, started, 'success', out);
        return out;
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
