import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * One line per model call. The providers emit it, so a caller that skips the
 * trace wrapper still names the model that answered. The line is these fields
 * only: a stage token, the provider, the requested id, the id on the response,
 * the latency, and the outcome. Prompt text, phone numbers, and secrets are
 * not fields, and a value that is not an id is dropped rather than printed.
 */

const storage = new AsyncLocalStorage();

const STAGE = /^[a-z0-9_]{1,64}$/;
const PROVIDER = /^[a-z0-9_]{1,32}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,160}$/;

function keep(value, shape) {
  return typeof value === 'string' && shape.test(value) ? value : null;
}

/** The stage on the current call, or null when the caller set none. */
export function currentLlmCallStage() {
  return storage.getStore()?.stage ?? null;
}

/** Publish `stage` for the provider log while `fn` runs. Nested calls override. */
export function withLlmCallContext(ctx, fn) {
  return storage.run({ stage: keep(ctx?.stage, STAGE) }, fn);
}

function servedModelOf(result) {
  if (!result || typeof result !== 'object') return null;
  return keep(result.model, MODEL);
}

export function logLlmCall(fields) {
  try {
    const latency = Number(fields.latencyMs);
    const line = {
      event: 'llm_call',
      stage: keep(fields.stage, STAGE),
      provider: keep(fields.provider, PROVIDER),
      requested_model: keep(fields.requestedModel, MODEL),
      served_model: keep(fields.servedModel, MODEL),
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

function finishCall(stage, provider, requested, started, outcome, served) {
  logLlmCall({
    stage,
    provider,
    requestedModel: requested,
    servedModel: outcome === 'success' ? served : null,
    latencyMs: Date.now() - started,
    outcome,
  });
}

function observeStream(stream, stage, provider, requested, started) {
  if (!stream || typeof stream !== 'object' || typeof stream.finalMessage !== 'function') {
    finishCall(stage, provider, requested, started, 'failure', null);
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
        finishCall(stage, provider, requested, started, 'success', servedModelOf(result));
        return result;
      },
      (err) => {
        finishCall(stage, provider, requested, started, 'failure', null);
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
export function observeLlmClient(client, provider) {
  const messages = new Proxy(client.messages, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if ((prop !== 'create' && prop !== 'stream') || typeof value !== 'function') return value;
      return (params, ...rest) => {
        const started = Date.now();
        const requested = requestedModelOf(params);
        const stage = currentLlmCallStage();
        let out;
        try {
          out = value.call(target, params, ...rest);
        } catch (err) {
          finishCall(stage, provider, requested, started, 'failure', null);
          throw err;
        }
        if (prop === 'stream') return observeStream(out, stage, provider, requested, started);
        if (out && typeof out.then === 'function') {
          return out.then(
            (result) => {
              finishCall(stage, provider, requested, started, 'success', servedModelOf(result));
              return result;
            },
            (err) => {
              finishCall(stage, provider, requested, started, 'failure', null);
              throw err;
            },
          );
        }
        finishCall(stage, provider, requested, started, 'success', servedModelOf(out));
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
