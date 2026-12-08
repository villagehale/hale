import type Anthropic from '@anthropic-ai/sdk';

/** `LLM_PROVIDER` / `EVAL_LLM_PROVIDER`. Unset means Anthropic. */
export type LlmProvider = 'anthropic' | 'bedrock';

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

export const BEDROCK_MODELS: {
  readonly 'claude-haiku-5-5': BedrockModelRow;
  readonly 'claude-sonnet-5-5': BedrockModelRow;
  readonly 'claude-opus-5-5': BedrockModelRow;
};

export function resolveLlmProvider(
  env?: Record<string, string | undefined>,
  scope?: LlmScope,
): LlmProvider;

export function inferenceGeo(env?: Record<string, string | undefined>): InferenceGeo;

export const BEDROCK_LEGACY: {
  readonly [lane: string]: {
    readonly kind: 'haiku' | 'sonnet' | 'opus';
    readonly profiles: { readonly us: string; readonly global: string };
  };
};

export function bedrockLegacyTarget(
  model: string,
  geo?: InferenceGeo,
): { id: string; kind: 'haiku' | 'sonnet' | 'opus' } | null;

export function bedrockLegacyParams<P extends Record<string, unknown>>(
  params: P,
  kind: 'haiku' | 'sonnet' | 'opus',
): P;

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
 * Rewrites Hale model ids on a Bedrock client. `stay` handles a server-side tool
 * Bedrock cannot serve. Token counting stays on this client and estimates when
 * the method is missing. Tests pass a fake client.
 */
export function attachModelRouting<C extends RoutedClient>(
  client: C,
  ctx: {
    geo: InferenceGeo;
    /** Send a Hale 5.5 lane to its 4.x stand-in. Runtime failover only. */
    legacy?: boolean;
    stay: (reason: 'server_tool', feature?: string) => RoutedClient;
  },
): C & { messages: RoutedMessages };
