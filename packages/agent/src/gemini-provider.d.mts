export declare const DEFAULT_GEMINI_RUNTIME_MODEL: string;
export declare function geminiRuntimeAuth(env?: Record<string, string | undefined>): string;
export declare function geminiRequestBody(
  params: Record<string, unknown>,
  options?: { fetch?: typeof fetch; writeStepTools?: readonly string[] },
): Promise<Record<string, unknown>>;
/** Tools whose write-up step thinks low on Gemini (VIL-952). */
export declare const WRITE_STEP_TOOLS: readonly string[];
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
}): {
  messages: {
    create: (params: unknown, options?: unknown) => Promise<unknown>;
    stream: (params: unknown, options?: unknown) => unknown;
    countTokens: (params: unknown) => Promise<{ input_tokens: number }>;
  };
};

/** Restores a line break Gemini typed out as `\\n` in a function-call string. */
export function unescapedArgs<T>(value: T): T;

/** The search-only turn's transport line (geminiRequestBody). */
export const SEARCH_FIRST: string;
