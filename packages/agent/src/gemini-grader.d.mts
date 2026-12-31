export const DEFAULT_GEMINI_MODEL: 'gemini-4-hydrogen';
export const DEFAULT_GEMINI_PRO_MODEL: 'gemini-pro-latest';
export const GEMINI_LIVE_MODELS: readonly string[];

export function geminiModelId(env?: Record<string, string | undefined>): string;
export function geminiProModelId(env?: Record<string, string | undefined>): string;
export function geminiModelForJudge(
  judgeModel: string | undefined,
  env?: Record<string, string | undefined>,
): string;

export function geminiAuth(env?: Record<string, string | undefined>): {
  kind: 'api';
  apiKey: string;
};

export function geminiGenerateBody(request: {
  system?: unknown;
  messages?: unknown[];
  max_tokens?: number;
  tools?: unknown[];
  output_config?: { format?: { schema?: unknown } };
}): Record<string, unknown>;

export function anthropicMessageFromGemini(
  request: { model?: string; tools?: Array<{ name?: string; input_schema?: unknown }> },
  payload: unknown,
): {
  content: unknown[];
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number };
};

export function createGeminiGraderClient(options?: {
  env?: Record<string, string | undefined>;
  model?: string;
  fetch?: typeof fetch;
  auth?: { kind: 'api'; apiKey: string };
}): {
  messages: {
    create: (request: unknown) => Promise<{
      content: Array<{ type: string; text?: string; name?: string; input?: unknown }>;
      stop_reason: string;
      usage: { input_tokens: number; output_tokens: number };
      model?: string;
    }>;
  };
};
