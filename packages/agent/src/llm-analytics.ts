import { createHmac, randomUUID } from 'node:crypto';
import { tryEstimateCostUsd } from './cost.js';
import { cacheCreation1hFromUsage, cacheHitRate } from './prompt-cache.js';

/**
 * Shared `$ai_generation` property bag for PostHog LLM analytics.
 *
 * Both processes capture through this builder so web and worker cannot drift on
 * the event shape, the cost arithmetic, or the PII redaction. The wrapper that
 * talks to posthog-node stays in each app (worker cannot import from web).
 */

/** The stages the LLM dashboard breaks down by. 'unattributed' is a real bucket, not a default to hide. */
export type HaleStage =
  | 'triage'
  | 'reply_intent'
  | 'memory_infer'
  | 'intake_extract'
  | 'inbound_screen'
  | 'classify_event'
  | 'kid_relevance'
  | 'drafter'
  | 'reviewer'
  | 'discovery'
  | 'coach'
  | 'retention'
  | 'claim_read'
  | 'reminder'
  | 'voice'
  | 'plan'
  | 'activity'
  | 'notice'
  | 'spoken_line'
  | 'onboarding'
  | 'compose'
  | 'group'
  | 'registration'
  | 'unattributed';

export type LlmDeployEnv = 'prod' | 'preview' | 'eval';

export interface LlmTraceContext {
  /** HMAC of the family id, or 'system' for crons. Never a phone number or raw id. */
  distinctId?: string;
  /** agent_runs.id when the call belongs to an agent turn. */
  traceId?: string;
  stage?: HaleStage;
  promptVersion?: string;
  channel?: 'sms' | 'imessage' | 'email' | 'none';
  mode?: string;
  /** prod / preview / eval. Eval harness sets this; otherwise derived from VERCEL_ENV. */
  env?: LlmDeployEnv;
  /** Eval suite name. */
  suite?: string;
  /** Eval case / fixture name. */
  caseName?: string;
  /** True when this generation was replayed from the eval cache. */
  cached?: boolean;
  /**
   * When true, `$ai_input` / `$ai_output_choices` stay off even if content capture is
   * on. Set when the request holds an email body for one compose (VIL-619).
   */
  omitContent?: boolean;
  /**
   * Server-only family id. The capture path uses it to decide `canary` from the
   * probe household. Never copied onto the PostHog payload.
   */
  familyId?: string;
  /** Set only after the probe-household lookup. Never inferred from prompt text. */
  canary?: boolean;
  /**
   * Providers that actually served calls inside this turn, in order. The trace
   * wrapper appends after routing and failover. Not a PostHog property.
   */
  servedCalls?: ServedModelCall[];
}

export interface ServedModelCall {
  provider: string;
  model: string;
  latencyMs?: number;
  outcome?: 'ok' | 'failed' | 'failover';
  /** HTTP status of the Gemini miss that caused a failover. */
  httpStatus?: number | null;
  /** Error kind of that miss, including `empty_reply` and `circuit_open`. */
  errorKind?: string | null;
  timeoutReason?: string | null;
  /** True when a Gemini retry ran on this call before Bedrock answered. */
  geminiRetry?: boolean;
}

/** Copy a served call without dropping the failover reason stored on the run. */
export function copyServedCall(call: ServedModelCall): ServedModelCall {
  return {
    provider: call.provider,
    model: call.model,
    ...(typeof call.latencyMs === 'number' ? { latencyMs: call.latencyMs } : {}),
    ...(call.outcome ? { outcome: call.outcome } : {}),
    ...(typeof call.httpStatus === 'number' || call.httpStatus === null
      ? { httpStatus: call.httpStatus }
      : {}),
    ...(typeof call.errorKind === 'string' || call.errorKind === null
      ? { errorKind: call.errorKind }
      : {}),
    ...(call.timeoutReason === null || typeof call.timeoutReason === 'string'
      ? { timeoutReason: call.timeoutReason }
      : {}),
    ...(typeof call.geminiRetry === 'boolean' ? { geminiRetry: call.geminiRetry } : {}),
  };
}

export function servedCallFromRoute(
  stamped: {
    provider: string;
    model: string;
    outcome?: 'ok' | 'failed' | 'failover';
    httpStatus?: number | null;
    errorKind?: string | null;
    timeoutReason?: string | null;
    geminiRetry?: boolean;
  },
  latencyMs: number,
  outcome: 'ok' | 'failed' | 'failover',
): ServedModelCall {
  return copyServedCall({
    provider: stamped.provider,
    model: stamped.model,
    latencyMs,
    outcome: stamped.outcome ?? outcome,
    ...(typeof stamped.httpStatus === 'number' || stamped.httpStatus === null
      ? { httpStatus: stamped.httpStatus }
      : {}),
    ...(typeof stamped.errorKind === 'string' || stamped.errorKind === null
      ? { errorKind: stamped.errorKind }
      : {}),
    ...(stamped.timeoutReason === null || typeof stamped.timeoutReason === 'string'
      ? { timeoutReason: stamped.timeoutReason }
      : {}),
    ...(typeof stamped.geminiRetry === 'boolean' ? { geminiRetry: stamped.geminiRetry } : {}),
  });
}

/**
 * One array per turn. A nested call for the same family and trace appends to
 * the parent's array. A different family, or a different trace, starts clean
 * so a cron that wraps many families does not stamp one family's calls onto
 * the next.
 */
export function servedCallsForContext(
  parent: LlmTraceContext | undefined,
  ctx: LlmTraceContext,
): ServedModelCall[] {
  if (
    parent?.servedCalls &&
    (!ctx.familyId || parent.familyId === ctx.familyId) &&
    (!ctx.traceId || parent.traceId === ctx.traceId)
  ) {
    return parent.servedCalls;
  }
  return ctx.servedCalls ? [...ctx.servedCalls] : [];
}

export interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/** E.164 and common North-American forms, in any script's digits, and any longer run of
 * digits: a card number goes as one. A character that is not seen does not split one. Digit
 * runs shorter than a phone are left. */
const PHONE = /(?<!\p{Nd})(?:\+?\p{Nd}[\p{Nd}\s().\p{Pd}−\p{Cf}\p{M}]{8,}\p{Nd})(?!\p{Nd})/gu;
const STREET =
  /\b\d{1,5}\s+(?:[A-Za-z0-9.'-]+\s+){0,5}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct|Way|Place|Pl|Crescent|Cres|Terrace|Ter)\.?\b/gi;

/** Redact phones, emails, and street addresses from a string. Names are not stripped
 * (that would be a word list). Applied only to prompt/completion bodies. */
export function redactLlmPii(text: string): string {
  return text.replace(EMAIL, '[email]').replace(PHONE, '[phone]').replace(STREET, '[address]');
}

export function redactLlmPiiDeep<T>(value: T): T {
  if (typeof value === 'string') return redactLlmPii(value) as T;
  if (Number.isInteger(value)) {
    const digits = String(value);
    const redacted = redactLlmPii(digits);
    return (redacted === digits ? value : redacted) as T;
  }
  if (Array.isArray(value)) return value.map((item) => redactLlmPiiDeep(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[redactLlmPii(key)] = redactLlmPiiDeep(nested);
    }
    return out as T;
  }
  return value;
}

/**
 * HMAC-SHA256 of a family id keyed by POSTHOG_ID_SALT. Null when the salt is unset so a
 * caller can fall back to `system` rather than emit the raw id.
 */
export function hashLlmFamilyId(familyId: string, salt: string | undefined): string | null {
  if (!salt || !familyId) return null;
  return createHmac('sha256', salt).update(familyId).digest('hex');
}

/** Exact `true` (Hale flag posture). Anything else, including unset, is off. */
export function llmContentCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.POSTHOG_LLM_CONTENT_ENABLED === 'true';
}

export function llmDeployEnv(env: NodeJS.ProcessEnv = process.env): LlmDeployEnv {
  if (env.VERCEL_ENV === 'production') return 'prod';
  if (env.VERCEL_ENV === 'preview') return 'preview';
  return 'preview';
}

export function serializeAiInput(params: {
  system?: unknown;
  messages?: unknown;
}): Array<{ role: string; content: unknown }> {
  const input: Array<{ role: string; content: unknown }> = [];
  if (params.system !== undefined) {
    input.push({ role: 'system', content: redactLlmPiiDeep(params.system) });
  }
  if (Array.isArray(params.messages)) {
    for (const message of params.messages) {
      const row = message as { role?: unknown; content?: unknown };
      input.push({
        role: typeof row?.role === 'string' ? row.role : 'user',
        content: redactLlmPiiDeep(row?.content),
      });
    }
  }
  return input;
}

export function serializeAiOutput(result: { content?: unknown } | null): Array<{
  role: string;
  content: unknown;
}> {
  return [{ role: 'assistant', content: redactLlmPiiDeep(result?.content ?? '') }];
}

/** Stamped by the router on the message or the error. The request model is the lane id. */
const SERVED_ROUTE = Symbol.for('hale.servedRoute');

function providerForModel(model: string): string {
  if (model.startsWith('gemini')) return 'gemini';
  if (/^(us|ca|eu|au|jp|global)\.anthropic\./.test(model)) return 'bedrock';
  if (model.includes('/')) return 'gateway';
  return 'anthropic';
}

/**
 * The provider and model that actually ran. A stamp wins. Otherwise the echoed
 * response model, then the model the caller asked for.
 */
/** The router's stamp, or null when the call never named who served it. */
export function servedRouteOf(value: unknown): {
  provider: string;
  model: string;
  outcome?: 'ok' | 'failed' | 'failover';
  httpStatus?: number | null;
  errorKind?: string | null;
  timeoutReason?: string | null;
  geminiRetry?: boolean;
} | null {
  if (!value || typeof value !== 'object') return null;
  const served = (
    value as {
      [SERVED_ROUTE]?: {
        provider?: unknown;
        model?: unknown;
        outcome?: unknown;
        httpStatus?: unknown;
        errorKind?: unknown;
        timeoutReason?: unknown;
        geminiRetry?: unknown;
      };
    }
  )[SERVED_ROUTE];
  if (!served || typeof served.provider !== 'string' || typeof served.model !== 'string') {
    return null;
  }
  if (!served.model) return null;
  const outcome =
    served.outcome === 'ok' || served.outcome === 'failed' || served.outcome === 'failover'
      ? served.outcome
      : undefined;
  return {
    provider: served.provider,
    model: served.model,
    ...(outcome ? { outcome } : {}),
    ...(typeof served.httpStatus === 'number' || served.httpStatus === null
      ? { httpStatus: served.httpStatus }
      : {}),
    ...(typeof served.errorKind === 'string' || served.errorKind === null
      ? { errorKind: served.errorKind }
      : {}),
    ...(served.timeoutReason === null || typeof served.timeoutReason === 'string'
      ? { timeoutReason: served.timeoutReason }
      : {}),
    ...(typeof served.geminiRetry === 'boolean' ? { geminiRetry: served.geminiRetry } : {}),
  };
}

export function generationRoute(
  value: unknown,
  requestedModel: string,
): { provider: string; model: string } {
  if (value && typeof value === 'object') {
    const served = (value as { [SERVED_ROUTE]?: { provider?: unknown; model?: unknown } })[
      SERVED_ROUTE
    ];
    if (served && typeof served.provider === 'string') {
      const model =
        typeof served.model === 'string' && served.model ? served.model : requestedModel;
      return { provider: served.provider, model };
    }
    const echoed = (value as { model?: unknown }).model;
    if (typeof echoed === 'string' && echoed) {
      return { provider: providerForModel(echoed), model: echoed };
    }
  }
  return { provider: providerForModel(requestedModel), model: requestedModel };
}

export function buildGenerationProperties(input: {
  ctx: LlmTraceContext;
  model: string;
  /** The provider that served the call. Omitted, the historical Anthropic label. */
  provider?: string;
  latencyMs: number;
  usage?: Usage | null;
  stopReason?: string | null;
  error?: unknown;
  contentEnabled?: boolean;
  request?: { system?: unknown; messages?: unknown } | null;
  response?: { content?: unknown } | null;
  spanId?: string;
}): Record<string, unknown> {
  const { ctx, usage } = input;
  const spanId = input.spanId ?? randomUUID();
  const stage = ctx.stage ?? 'unattributed';
  const env = ctx.env ?? llmDeployEnv();
  const props: Record<string, unknown> = {
    $ai_provider: input.provider ?? 'anthropic',
    $ai_model: input.model,
    $ai_latency: input.latencyMs / 1000,
    $ai_trace_id: ctx.traceId ?? randomUUID(),
    $ai_span_id: spanId,
    $ai_span_name: stage,
    $ai_is_error: input.error !== undefined,
    $ai_cache_reporting_exclusive: true,
    hale_stage: stage,
    env,
    privacy_mode: !(input.contentEnabled ?? false),
  };
  if (usage?.input_tokens != null) props.$ai_input_tokens = usage.input_tokens;
  if (usage?.output_tokens != null) props.$ai_output_tokens = usage.output_tokens;
  if (usage?.cache_read_input_tokens != null) {
    props.$ai_cache_read_input_tokens = usage.cache_read_input_tokens;
  }
  if (usage?.cache_creation_input_tokens != null) {
    props.$ai_cache_creation_input_tokens = usage.cache_creation_input_tokens;
  }
  if (usage?.cache_read_input_tokens != null || usage?.cache_creation_input_tokens != null) {
    const rate = cacheHitRate(usage);
    if (rate != null) props.hale_cache_hit_rate = rate;
  }
  const cost = pricedUsd(input.model, usage);
  if (cost != null) {
    props.$ai_input_cost_usd = cost.input;
    props.$ai_output_cost_usd = cost.output;
    props.$ai_total_cost_usd = cost.total;
  }
  if (input.stopReason) props.$ai_stop_reason = input.stopReason;
  if (ctx.promptVersion) props.prompt_version = ctx.promptVersion;
  if (ctx.channel) props.channel = ctx.channel;
  if (ctx.mode) props.mode = ctx.mode;
  if (ctx.suite) props.hale_eval_suite = ctx.suite;
  if (ctx.caseName) props.hale_eval_case = ctx.caseName;
  if (ctx.cached !== undefined) props.cached = ctx.cached;
  if (ctx.canary === true) props.canary = true;
  if (input.contentEnabled && input.request) {
    props.$ai_input = serializeAiInput(input.request);
  }
  if (input.contentEnabled && input.response) {
    props.$ai_output_choices = serializeAiOutput(input.response);
  }
  if (input.error !== undefined) {
    const err = input.error as { name?: unknown; status?: unknown };
    props.$ai_error = typeof err?.name === 'string' ? err.name : 'Error';
    if (typeof err?.status === 'number') props.$ai_http_status = err.status;
  }
  return props;
}

function pricedUsd(
  model: string,
  usage: Usage | null | undefined,
): { input: number; output: number; total: number } | undefined {
  if (!usage) return undefined;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  const total = tryEstimateCostUsd(model, {
    inputTokens,
    cacheCreationTokens: cacheCreation,
    cacheCreation1hTokens: cacheCreation1hFromUsage(usage),
    cacheReadTokens: cacheRead,
    outputTokens,
  });
  if (total == null) return undefined;
  const output = tryEstimateCostUsd(model, {
    inputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    outputTokens,
  });
  const input = output == null ? total : Math.max(0, total - output);
  return { input, output: output ?? 0, total };
}
