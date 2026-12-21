import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type HaleStage,
  type LlmTraceContext,
  anthropicCreditAlertEnabled,
  buildGenerationProperties,
  generationRoute,
  hashLlmFamilyId,
  llmContentCaptureEnabled,
  logModelFailure,
  servedCallsForContext,
  servedRouteOf,
} from '@hale/agent';
import { canaryCaptureExtras } from '@hale/agent/canary-analytics';
import type { PostHog } from 'posthog-node';
import { observeAnthropicCall } from '../monitoring/anthropic-credit';
import { familyIsCanary } from './canary-tag';
import { projectClient } from './posthog-node';

/**
 * LLM analytics for every Anthropic call.
 *
 * Every client in apps/web is built by lib/pipeline/client.ts, and that factory hands it
 * through {@link traceAnthropic}. A call that fails logs why, whatever is configured.
 * With POSTHOG_PROJECT_API_KEY unset and the prepaid credit alert off, that is all:
 * nothing is captured or observed. With the key set, `messages.create` and
 * `messages.stream` report one `$ai_generation` per call: model, tokens, cache, cost,
 * latency, stage, hashed family. The credit observer also runs when
 * ANTHROPIC_CREDIT_ALERT_ENABLED is exactly `true`, even without PostHog.
 *
 * Content ($ai_input / $ai_output_choices) is behind POSTHOG_LLM_CONTENT_ENABLED (exact
 * `true`, default off). When on, phones, emails, and street addresses are redacted first.
 * The family id is HMAC-SHA256'd with POSTHOG_ID_SALT; without a salt the distinct id is
 * `system`, never the raw id.
 *
 * Why not `@posthog/ai`'s wrapper: it requires `@anthropic-ai/sdk >= 0.112`, and Hale pins
 * 0.41. The event shape here is PostHog's documented LLM-analytics schema.
 */

export type { HaleStage, LlmTraceContext };

const storage = new AsyncLocalStorage<LlmTraceContext>();

/** Run `fn` with a trace context; nested calls inherit and override field by field. */
export function withLlmContext<T>(ctx: LlmTraceContext, fn: () => T): T {
  const parent = storage.getStore();
  const servedCalls = servedCallsForContext(parent, ctx);
  return storage.run({ ...parent, ...ctx, servedCalls }, fn);
}

/** The served calls collected for the turn currently on the stack. */
export function servedCallsThisTurn(): {
  provider: string;
  model: string;
  latencyMs?: number;
  outcome?: 'ok' | 'failed' | 'failover';
}[] {
  const calls = storage.getStore()?.servedCalls;
  if (!calls || calls.length === 0) return [];
  return calls.map((call) => ({
    provider: call.provider,
    model: call.model,
    ...(typeof call.latencyMs === 'number' ? { latencyMs: call.latencyMs } : {}),
    ...(call.outcome ? { outcome: call.outcome } : {}),
  }));
}

/**
 * Hashed family id for distinct_id, or empty when the salt is unset. The raw
 * family id stays on the context so the capture can tag the probe household.
 * It is not a PostHog property.
 */
export function llmFamilyContext(
  familyId: string,
): Pick<LlmTraceContext, 'distinctId' | 'familyId'> {
  const distinctId = hashLlmFamilyId(familyId, process.env.POSTHOG_ID_SALT);
  return { ...(distinctId ? { distinctId } : {}), familyId };
}

export { buildGenerationProperties };

function afterCall(
  posthog: PostHog | null,
  ctx: LlmTraceContext,
  model: string,
  started: number,
  result: { usage?: unknown; stop_reason?: string | null; content?: unknown } | null,
  error: unknown | undefined,
  request: { model?: string; system?: unknown; messages?: unknown } | null,
): void {
  const served = generationRoute(error !== undefined ? error : result, model);
  const stamped = servedRouteOf(error !== undefined ? error : result);
  if (stamped) {
    const failedBefore = ctx.servedCalls?.some((call) => call.outcome === 'failed') === true;
    ctx.servedCalls?.push({
      provider: stamped.provider,
      model: stamped.model,
      latencyMs: Math.max(0, Date.now() - started),
      outcome:
        stamped.outcome ?? (error !== undefined ? 'failed' : failedBefore ? 'failover' : 'ok'),
    });
  }
  if (error !== undefined) {
    logModelFailure({ model: served.model, ...(ctx.stage ? { stage: ctx.stage } : {}) }, error);
  }
  if (posthog || anthropicCreditAlertEnabled()) {
    observeAnthropicCall(
      error !== undefined
        ? { model: served.model, error }
        : { model: served.model, usage: (result?.usage as never) ?? undefined },
    );
  }
  if (posthog) report(posthog, ctx, served, started, result, error, request);
}

function report(
  client: PostHog,
  ctx: LlmTraceContext,
  served: { provider: string; model: string },
  started: number,
  result: { usage?: unknown; stop_reason?: string | null; content?: unknown } | null,
  error?: unknown,
  request?: { model?: string; system?: unknown; messages?: unknown } | null,
): void {
  // After the model has returned. The probe lookup must not sit on the parent's turn.
  void stampAndSend(client, ctx, served, started, result, error, request);
}

async function stampAndSend(
  client: PostHog,
  ctx: LlmTraceContext,
  served: { provider: string; model: string },
  started: number,
  result: { usage?: unknown; stop_reason?: string | null; content?: unknown } | null,
  error?: unknown,
  request?: { model?: string; system?: unknown; messages?: unknown } | null,
): Promise<void> {
  try {
    const isCanary =
      ctx.canary === true || (ctx.familyId ? await familyIsCanary(ctx.familyId) : false);
    const distinctId = ctx.distinctId ?? 'system';
    const extras = canaryCaptureExtras(isCanary, distinctId);
    const properties = buildGenerationProperties({
      ctx: { ...ctx, canary: isCanary },
      model: served.model,
      provider: served.provider,
      latencyMs: Date.now() - started,
      usage: (result?.usage as never) ?? null,
      stopReason: result?.stop_reason ?? null,
      error,
      contentEnabled: llmContentCaptureEnabled() && !ctx.omitContent,
      request: request ?? null,
      response: result,
    });
    client.capture({
      distinctId,
      event: '$ai_generation',
      properties: extras.set ? { ...properties, $set: extras.set } : properties,
    });
    // flushAt: 1 already sends; the explicit flush is not awaited so the parent's
    // turn never waits on PostHog. Routes flush again in `after()`.
    void client.flush().catch(() => {});
  } catch {
    // Tracing must never fail a model call.
  }
}

interface MessagesLike {
  create: (...args: never[]) => unknown;
  stream?: (...args: never[]) => unknown;
}

/**
 * Wrap an Anthropic client's `messages.create` / `messages.stream` with the failure log,
 * LLM-analytics tracing and the prepaid-credit spend observer. Without
 * POSTHOG_PROJECT_API_KEY, and with ANTHROPIC_CREDIT_ALERT_ENABLED not exactly `true`,
 * only the failure log is left.
 */
export function traceAnthropic<C extends { messages: MessagesLike }>(
  client: C,
  base: LlmTraceContext = {},
  posthog: PostHog | null = projectClient(),
): C {
  const messages = client.messages;
  const ctxNow = (): LlmTraceContext => ({ ...base, ...storage.getStore() });

  const wrappedMessages = new Proxy(messages, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'create' && typeof value === 'function') {
        return (
          params: { model?: string; system?: unknown; messages?: unknown },
          ...rest: unknown[]
        ) => {
          const ctx = ctxNow();
          const started = Date.now();
          const model = params?.model ?? 'unknown';
          const out = (value as (...a: unknown[]) => unknown).call(target, params, ...rest);
          if (out && typeof (out as Promise<unknown>).then === 'function') {
            (out as Promise<unknown>).then(
              (res) => afterCall(posthog, ctx, model, started, res as never, undefined, params),
              (err) => afterCall(posthog, ctx, model, started, null, err, params),
            );
          }
          return out;
        };
      }
      if (prop === 'stream' && typeof value === 'function') {
        return (
          params: { model?: string; system?: unknown; messages?: unknown },
          ...rest: unknown[]
        ) => {
          const ctx = ctxNow();
          const started = Date.now();
          const model = params?.model ?? 'unknown';
          const stream = (value as (...a: unknown[]) => unknown).call(target, params, ...rest) as {
            finalMessage?: () => Promise<unknown>;
          };
          if (stream && typeof stream.finalMessage === 'function') {
            stream.finalMessage().then(
              (res) => afterCall(posthog, ctx, model, started, res as never, undefined, params),
              (err) => afterCall(posthog, ctx, model, started, null, err, params),
            );
          }
          return stream;
        };
      }
      return value;
    },
  });

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'messages') return wrappedMessages;
      return Reflect.get(target, prop, receiver);
    },
  });
}
