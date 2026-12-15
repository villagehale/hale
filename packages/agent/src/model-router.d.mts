export const TASK_CLASSES: readonly [
  'parent_reply',
  'background_classify_extract',
  'hard_reasoning_rules',
  'vision_photos_flyers',
  'browser_signup_agent',
  'eval_grader',
  'triage_relevance',
];

export interface ProviderModel {
  provider: 'anthropic' | 'bedrock' | 'gemini' | 'gateway' | 'openai';
  model: string | null;
}

export interface TaskRoute extends ProviderModel {
  source: string;
}

/** Parent-reply Bedrock peer. Other classes stay on the Opus failover. */
export const PARENT_REPLY_FAILOVER_MODEL: 'us.anthropic.claude-sonnet-4-6';
export const PARENT_REPLY_FAILOVER_TIMEOUT_MS: 25000;
export const PARENT_REPLY_FAILOVER_THINKING_TOKENS: 2048;

export function parseProviderModel(spec: string, label: string): ProviderModel;

export function resolveTaskRoute(
  taskClass: string,
  env?: Record<string, string | undefined>,
  scope?: 'runtime' | 'eval',
): TaskRoute;

export function resolveTaskFallback(
  taskClass: string,
  env?: Record<string, string | undefined>,
): ProviderModel | null;

export function triageEscalation(
  confidence: number | null | undefined,
  env?: Record<string, string | undefined>,
): {
  escalate: boolean;
  reason: string;
  route?: ProviderModel | null;
  threshold?: number;
};

export function openAiCompatibleTarget(env?: Record<string, string | undefined>): {
  endpoint: string | null;
  model: string | null;
};

export function isFailoverError(err: unknown): boolean;

export function prepareParentReply<T extends { system?: unknown }>(
  params: T,
  taskClass: string,
  provider: string,
  model: string,
): T;

/** Test hook. Production state lives for the process. */
export function resetProviderCircuits(): void;

export interface FailoverStream {
  finalMessage: () => Promise<unknown>;
  on: (event: string, listener: (...args: unknown[]) => void) => FailoverStream;
  [Symbol.asyncIterator]: () => AsyncIterator<unknown>;
}

export interface FailoverClient {
  messages: {
    create: (params: unknown, ...rest: unknown[]) => Promise<unknown>;
    stream?: (params: unknown, ...rest: unknown[]) => unknown;
  };
}

export interface RoutedFailoverClient {
  messages: {
    create: (params: unknown, ...rest: unknown[]) => Promise<unknown>;
    stream: (params: unknown, ...rest: unknown[]) => FailoverStream;
  };
}

export function withProviderFailover(
  primary: FailoverClient,
  options: {
    taskClass: string;
    from: string;
    fallback: ProviderModel;
    primaryModel?: string | null;
    log?: (line: string) => void;
    /** Closed env for the circuit threshold. Omitted, the process env is read. */
    env?: Record<string, string | undefined>;
    /** Milliseconds. Tests pin the cooldown. */
    now?: () => number;
    /** Tests pin the hedge wait. Production uses a real timer. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
    /** Turn budget for a throttled Bedrock backoff. The request timeout. */
    timeout?: number;
    /** Tests pin jitter. Production uses Math.random. */
    random?: () => number;
    buildFallback: () => FailoverClient;
  },
): RoutedFailoverClient;

export function createRoutedClient(options?: {
  taskClass?: string;
  apiKey?: string;
  timeout?: number;
  /** Milliseconds of silence after a stream's headers. Default 15000. */
  streamIdleTimeout?: number;
  maxRetries?: number;
  fetch?: typeof fetch;
  baseURL?: string;
  scope?: 'runtime' | 'eval';
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  /** Milliseconds. Tests pin the circuit cooldown. */
  now?: () => number;
  /** Tests pin the hedge wait. Production uses a real timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  /** Tests pin Bedrock throttle jitter. Production uses Math.random. */
  random?: () => number;
  /** False skips the cross-provider peer. The caller owns the next step. */
  failover?: boolean;
  /** Coach turns ask Gemini to cache the static system after the first call. */
  contextCache?: boolean;
}): import('@anthropic-ai/sdk').default;

/**
 * Milliseconds before a parent-reply hedge starts, or null when the hedge is off.
 * `MODEL_HEDGE_ENABLED` must be the exact string `true`. An unset
 * `MODEL_HEDGE_MS_PARENT_REPLY` is off.
 */
export function hedgeDelayMs(options?: {
  taskClass?: string;
  env?: Record<string, string | undefined>;
}): number | null;
