import type Anthropic from '@anthropic-ai/sdk';

/** `LLM_PROVIDER` / `EVAL_LLM_PROVIDER`. Unset and `anthropic` throw `anthropic_retired`. */
export type LlmProvider = 'bedrock';

/** Runtime reads `LLM_PROVIDER` only. Eval reads `EVAL_LLM_PROVIDER`, then `LLM_PROVIDER`. */
export type LlmScope = 'runtime' | 'eval';

/**
 * Cross-region inference profile prefix. `bedrock-runtime` has no in-region id for
 * the Claude 5.5 models Hale uses, so every Bedrock call sends one of these.
 */
export type InferenceGeo = 'us' | 'ca' | 'eu' | 'au' | 'jp' | 'global';

export interface ClaudeClientOptions {
  apiKey?: string;
  timeout?: number;
  /**
   * Milliseconds of silence allowed after a stream's headers. The SDK clears
   * its request timeout once those headers arrive. Default 15000.
   */
  streamIdleTimeout?: number;
  maxRetries?: number;
  /** Forces the Anthropic SDK, including the Vercel AI Gateway. Never Bedrock. */
  baseURL?: string;
  fetch?: typeof fetch;
  scope?: LlmScope;
  /** Closed env for tests. Omitted, the process env is read. */
  env?: Record<string, string | undefined>;
}

export interface BedrockModelRow {
  readonly modelId: string;
  readonly profiles: Readonly<Partial<Record<InferenceGeo, string>>>;
}

export class LlmProviderError extends Error {
  readonly code: string;
  constructor(message: string, code: string);
}

/** Us geo profile of Opus 4.6. `BEDROCK_FAILOVER_MODEL` in the env overrides it. */
export const BEDROCK_FAILOVER_MODEL: 'us.anthropic.claude-opus-4-6-v1';

export function resolveBedrockFailoverModel(env?: Record<string, string | undefined>): string;

export function isClaudeModel(model: unknown): boolean;

export const BEDROCK_MODELS: {
  readonly 'claude-haiku-4-5': BedrockModelRow;
  readonly 'claude-opus-4-6': BedrockModelRow;
  readonly 'claude-sonnet-4-6': BedrockModelRow;
  readonly 'claude-opus-4-5': BedrockModelRow;
  readonly 'claude-haiku-5-5': BedrockModelRow;
  readonly 'claude-sonnet-5-5': BedrockModelRow;
  readonly 'claude-opus-5-5': BedrockModelRow;
};

/** Drop effort and unsupported thinking. Keep output_config.format. */
export function shapeBedrockRequest(
  model: string,
  params: Record<string, unknown>,
): Record<string, unknown>;

export function resolveLlmProvider(
  env?: Record<string, string | undefined>,
  scope?: LlmScope,
): LlmProvider;

export function inferenceGeo(env?: Record<string, string | undefined>): InferenceGeo;

export function bedrockModelId(model: string, geo?: InferenceGeo): string;

export function bedrockCredentials(env?: Record<string, string | undefined>): {
  region: string | undefined;
  accessKey: string | undefined;
  secretKey: string | undefined;
  sessionToken: string | null;
  source: 'BEDROCK_AWS' | 'AWS';
};

/** Symbol in model.ts. `EVAL_GRADER_MODEL` wins; otherwise `'sonnet'` is `JUDGE_MODEL`. */
export function graderSymbol(
  tier: string | undefined,
  env?: Record<string, string | undefined>,
): 'HAIKU_MODEL' | 'SONNET_MODEL' | 'OPUS_MODEL' | 'JUDGE_MODEL';

/** Bytes/3 estimate used when a client cannot count tokens. Not a bound. */
export function estimateInputTokens(request?: object): number;

export function createClaudeClient(options?: ClaudeClientOptions): Anthropic;

export interface RoutedMessages {
  create: (params: unknown, ...rest: unknown[]) => Promise<unknown>;
  stream?: (params: unknown, ...rest: unknown[]) => unknown;
  countTokens?: (params: unknown, ...rest: unknown[]) => Promise<unknown>;
}

export interface RoutedClient {
  messages: RoutedMessages;
}

/**
 * Rewrites Hale model ids on a Bedrock client. A server-side tool throws,
 * because Bedrock cannot serve it. Token counting stays on this client and
 * estimates when the method is missing. Tests pass a fake client.
 */
export function attachModelRouting<C extends RoutedClient>(
  client: C,
  ctx: {
    geo: InferenceGeo;
  },
): C & { messages: RoutedMessages };
