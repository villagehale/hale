export declare const GEMINI_ATTEMPT_CAP_MS: 8000;
export declare const PAGE_TEXT_LIMIT: 8000;
export declare function flushGeminiStaticCache(): Promise<void>;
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
  /** After a successful generateContent, store system+tools for the next call. */
  contextCache?: boolean;
}): {
  messages: {
    create: (params: unknown, options?: unknown) => Promise<unknown>;
    stream: (params: unknown, options?: unknown) => unknown;
    countTokens: (params: unknown) => Promise<{ input_tokens: number }>;
  };
};
