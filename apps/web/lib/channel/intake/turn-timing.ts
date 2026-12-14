import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * One `sms-turn-timing` line per intake turn. Stages are codes and milliseconds.
 * The parent's words and the draft stay out of the line.
 */
export interface TurnStage {
  stage: 'model' | 'guard' | 'retry' | 'db.read' | 'db.write' | 'catalog' | 'send' | 'cue';
  ms: number;
  lane?: string;
  model?: string;
  attempt?: number;
  prompt?: 'full' | 'short';
  fast?: boolean;
  /** Skill plus user message, in characters. The text itself stays out of the line. */
  promptChars?: number;
  /** Listing rows on this compose, or nothing when the turn has no find. */
  lines?: number;
  /** Catalog words the find cue returned. The words stay out of the line. */
  keywords?: number;
  outcome?: string;
  verdict?: 'sent' | 'refused' | 'discarded';
  reason?: string;
  judgedAs?: string;
  transport?: string;
}

interface Clock {
  started: number;
  stages: TurnStage[];
  attempt: number;
}

const storage = new AsyncLocalStorage<Clock>();

export function noteTurnStage(stage: TurnStage): void {
  const clock = storage.getStore();
  if (!clock) return;
  const copy: TurnStage = { ...stage, ms: Math.max(0, Math.round(stage.ms)) };
  for (const key of Object.keys(copy) as (keyof TurnStage)[]) {
    if (copy[key] === undefined) delete copy[key];
  }
  clock.stages.push(copy);
}

/** The model calls in this turn, in the order they started. Zero outside a clock. */
export function nextModelAttempt(): number {
  const clock = storage.getStore();
  if (!clock) return 0;
  clock.attempt += 1;
  return clock.attempt;
}

export async function withTurnTiming<T>(kind: string, run: () => Promise<T>): Promise<T> {
  const clock: Clock = { started: performance.now(), stages: [], attempt: 0 };
  try {
    return await storage.run(clock, run);
  } finally {
    console.info(
      { kind, ms: Math.round(performance.now() - clock.started), stages: clock.stages },
      'sms-turn-timing',
    );
  }
}

/**
 * Times the Linq or probe send. A throw is still a stage, and it still throws.
 */
export async function timeSend<T extends { transport?: string }>(
  run: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  let transport = 'linq';
  let outcome = 'error';
  try {
    const sent = await run();
    if (typeof sent.transport === 'string' && sent.transport.length > 0) transport = sent.transport;
    outcome = 'ok';
    return sent;
  } finally {
    noteTurnStage({ stage: 'send', ms: performance.now() - started, transport, outcome });
  }
}

const READS = new Set(['select', 'execute']);
const WRITES = new Set(['insert', 'update', 'delete']);

/**
 * Times a query when it is awaited. Builders stay builders; the stage is the
 * wait, not the chain. A transaction's own queries are timed, not the wrapper.
 */
export function watchDatabase<T extends object>(database: T): T {
  return new Proxy(database, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (prop === 'transaction') {
        return (fn: unknown, ...rest: unknown[]) => {
          if (typeof fn !== 'function') return value.call(target, fn, ...rest);
          return value.call(
            target,
            (tx: object, ...inner: unknown[]) => fn(watchDatabase(tx), ...inner),
            ...rest,
          );
        };
      }
      const kind = READS.has(String(prop))
        ? 'db.read'
        : WRITES.has(String(prop))
          ? 'db.write'
          : null;
      const bound = value.bind(target);
      if (!kind) return bound;
      return (...args: unknown[]) => timeQuery(kind, bound(...args));
    },
  }) as T;
}

function timeQuery(kind: 'db.read' | 'db.write', value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  return new Proxy(value, {
    get(target, prop, receiver) {
      if (prop === 'then') {
        const then = Reflect.get(target, prop, receiver);
        if (typeof then !== 'function') return then;
        return (onOk?: (value: unknown) => unknown, onErr?: (err: unknown) => unknown) => {
          const started = performance.now();
          return then.call(
            target,
            (resolved: unknown) => {
              noteTurnStage({ stage: kind, ms: performance.now() - started });
              return typeof onOk === 'function' ? onOk(resolved) : resolved;
            },
            onErr,
          );
        };
      }
      const got = Reflect.get(target, prop, receiver);
      if (typeof got !== 'function') return got;
      return (...args: unknown[]) => timeQuery(kind, got.apply(target, args));
    },
  });
}
