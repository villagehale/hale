/** Publish `stage` and `lane` for the provider log while `fn` runs. Nested calls override only the fields they pass. */
export function withLlmCallContext<T>(
  ctx: { stage?: string | null; lane?: string | null },
  fn: () => T,
): T;

/** The stage on the current call, or null when the caller set none. */
export function currentLlmCallStage(): string | null;

/** The skill task on the current call, or null when the caller set none. */
export function currentLlmCallLane(): string | null;

export function logLlmCall(fields: {
  stage?: string | null;
  lane?: string | null;
  provider?: string | null;
  requestedModel?: string | null;
  servedModel?: string | null;
  usage?: {
    input_tokens: number | null;
    cached_input_tokens: number | null;
    output_tokens: number | null;
  };
  latencyMs?: number | null;
  outcome?: 'success' | 'failure';
}): void;

export function observeLlmClient<T extends { messages: object }>(
  client: T,
  provider: string,
  defaults?: { lane?: string | null },
): T;
