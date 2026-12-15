/** Gemini used when a route names no model. */
export declare const DEFAULT_GEMINI_RUNTIME_MODEL: 'gemini-4-hydrogen';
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
