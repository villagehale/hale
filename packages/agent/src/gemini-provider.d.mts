export declare function geminiAttemptCapMs(
  env?: Record<string, string | undefined>,
  taskClass?: string,
): number | null;
export declare function geminiAttemptTimeoutMs(
  callerTimeout: number | undefined,
  env?: Record<string, string | undefined>,
  taskClass?: string,
): number;
export declare function geminiRetrySleepMs(
  env?: Record<string, string | undefined>,
  random?: () => number,
): number;
export declare function geminiRetryBudgetMs(): number;
export declare const DEFAULT_GEMINI_RUNTIME_MODEL: string;
export declare const RETIRED_GEMINI_MODELS: readonly string[];
export declare function liveGeminiModel(model: string): string;
export declare function geminiRuntimeAuth(env?: Record<string, string | undefined>): string;
export declare function geminiRequestBody(
  params: Record<string, unknown>,
  options?: { fetch?: typeof fetch; taskClass?: string },
): Promise<Record<string, unknown>>;
export declare function anthropicMessage(
  input: Record<string, unknown>,
  options?: { fetch?: typeof fetch },
): Promise<Record<string, unknown>>;
export declare function createGeminiClient(options?: {
  env?: Record<string, string | undefined>;
  apiKey?: string;
  model?: string;
  timeout?: number;
  /** Milliseconds of silence after a stream's headers. Default 15000. */
  streamIdleTimeout?: number;
  maxRetries?: number;
  fetch?: typeof fetch;
  taskClass?: string;
}): {
  messages: {
    create: (params: unknown, options?: unknown) => Promise<unknown>;
    stream: (params: unknown, options?: unknown) => unknown;
    countTokens: (params: unknown) => Promise<{ input_tokens: number }>;
  };
};
