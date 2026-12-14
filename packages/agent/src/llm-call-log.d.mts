/** Publish `stage` for the provider log while `fn` runs. Nested calls override. */
export function withLlmCallContext<T>(ctx: { stage?: string | null }, fn: () => T): T;

/** The stage on the current call, or null when the caller set none. */
export function currentLlmCallStage(): string | null;

export function logLlmCall(fields: {
  stage?: string | null;
  provider?: string | null;
  requestedModel?: string | null;
  servedModel?: string | null;
  latencyMs?: number | null;
  outcome?: 'success' | 'failure';
}): void;

export function observeLlmClient<T extends { messages: object }>(client: T, provider: string): T;
