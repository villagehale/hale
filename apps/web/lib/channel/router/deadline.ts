import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CALL_TIMEOUT_MS,
  GATE_TIMEOUT,
  OFF_DOMAIN_TIMEOUT,
  READER_TIMEOUT,
  TURN_CUTOVER_MS,
  TURN_FAST_REPLY_BUDGET_MS,
  TURN_FAST_REPLY_HEADROOM_MS,
  TURN_TIMEOUT,
} from '~/lib/channel/config';

/**
 * A bound fired. `reason` is one of the named outcomes in channel/config.ts.
 * The message is the reason alone — never the parent's text (rule #1).
 */
export class DeadlineError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'DeadlineError';
    this.reason = reason;
  }
}

const TURN_REASONS = new Set([READER_TIMEOUT, GATE_TIMEOUT, OFF_DOMAIN_TIMEOUT]);

/** A reader, gate, or screen that gave up, or a postgres.js query the client
 * abandoned — including a connection it never acquired. A real database error
 * is not one of these. */
export function isCallTimeout(err: unknown): boolean {
  if (err instanceof DeadlineError) return TURN_REASONS.has(err.reason);
  return (
    err instanceof Error &&
    (err.name === 'QueryTimeoutError' || err.name === 'ConnectionAcquireTimeoutError')
  );
}

export function isTurnTimeout(err: unknown): boolean {
  return err instanceof DeadlineError && err.reason === TURN_TIMEOUT;
}

/**
 * Resolve with `work`, or reject with {@link DeadlineError} once `ms` passes.
 * Does not cancel `work`. Callers that must not keep going check the turn
 * signal before they send.
 */
export function withTimeout<T>(work: Promise<T>, ms: number, reason: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError(reason)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const turnScope = new AsyncLocalStorage<AbortSignal>();
const deadlineAt = new WeakMap<AbortSignal, number>();
const tailHoldMs = new WeakMap<AbortSignal, number>();

/** The fast reply's clock. It aborts the slow path only. The turn signal stays open
 * so the fast reply and the send can still finish. */
export interface TurnCutover {
  readonly signal: AbortSignal;
  readonly budgetMs: number;
}

const cutoverOf = new WeakMap<AbortSignal, TurnCutover>();

/**
 * Room for a fast reply before the hard deadline, or null when there is not enough
 * left for the reply and the send. A test deadline shorter than the cutover does not
 * arm one, so a turn that is already out of time still sends nothing.
 */
export function fastReplyBudgetMs(deadlineMs: number, cutoverMs: number): number | null {
  const room = deadlineMs - cutoverMs;
  if (room <= TURN_FAST_REPLY_HEADROOM_MS) return null;
  return Math.min(TURN_FAST_REPLY_BUDGET_MS, room - TURN_FAST_REPLY_HEADROOM_MS);
}

/**
 * How long a claim read and its send may keep going after the turn deadline.
 * A fresh read is 15s and a send is 8s; two bubbles need the rest. The queue
 * still expires the job at 180s, so a tail that itself hangs is still a timeout.
 */
export const TURN_TAIL_MS = 35_000;

/** Let the claim read and the send finish after the deadline. Call it inside the
 * turn, before the await that might cross the deadline. A later call can only
 * lengthen the hold. */
export function holdTurnForTail(ms = TURN_TAIL_MS): void {
  const signal = turnScope.getStore();
  if (!signal || ms <= 0) return;
  const prev = tailHoldMs.get(signal) ?? 0;
  if (ms > prev) tailHoldMs.set(signal, ms);
}

function tailDeadline(signal: AbortSignal): number | undefined {
  const held = tailHoldMs.get(signal);
  const at = deadlineAt.get(signal);
  if (held === undefined || at === undefined) return undefined;
  return at + held;
}

function tailCovers(signal: AbortSignal): boolean {
  const until = tailDeadline(signal);
  return until !== undefined && Date.now() < until;
}

/** The turn's deadline signal, remembering when it fires so a step can ask how much of
 * the turn is left before it starts (VIL-581: a claim read the turn cannot finish is
 * never started). */
export function turnDeadlineSignal(ms: number, cutoverMs = TURN_CUTOVER_MS): AbortSignal {
  const signal = AbortSignal.timeout(ms);
  deadlineAt.set(signal, Date.now() + ms);
  const budgetMs = fastReplyBudgetMs(ms, cutoverMs);
  if (budgetMs !== null) {
    cutoverOf.set(signal, { signal: AbortSignal.timeout(cutoverMs), budgetMs });
  }
  return signal;
}

/** The cutover armed for this turn, or undefined when the deadline left no room. */
export function currentCutover(): TurnCutover | undefined {
  const signal = turnScope.getStore();
  return signal ? cutoverOf.get(signal) : undefined;
}

/** Resolves when `signal` aborts. Already-aborted resolves at once. */
export function whenAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** Milliseconds left in this turn, or undefined outside a turn made by
 * {@link turnDeadlineSignal}. */
export function turnRemainingMs(): number | undefined {
  const signal = turnScope.getStore();
  const at = signal ? deadlineAt.get(signal) : undefined;
  return at === undefined ? undefined : at - Date.now();
}

export function currentTurnSignal(): AbortSignal | undefined {
  return turnScope.getStore();
}

/** Throw when this turn's deadline has already fired, so a late path cannot
 * send after the drain has moved on. A held tail is still live: the claim
 * read and the send it pays for are allowed to finish. */
export function assertTurnLive(): void {
  const signal = turnScope.getStore();
  if (signal?.aborted && !tailCovers(signal)) throw new DeadlineError(TURN_TIMEOUT);
}

export function turnSignalAborted(): boolean {
  const signal = turnScope.getStore();
  return signal?.aborted === true && !tailCovers(signal);
}

/**
 * The signal database queries should watch. It aborts with the turn, unless a
 * tail is held, in which case it stays open until that tail runs out. Queries
 * started under the turn signal itself would die at the deadline and the
 * reply would never be recorded.
 */
export function turnQuerySignal(turn: AbortSignal): AbortSignal {
  const child = new AbortController();
  const arm = () => {
    const until = tailDeadline(turn);
    const wait = until === undefined ? 0 : until - Date.now();
    if (wait > 0) {
      const timer = setTimeout(() => child.abort(), wait);
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
    child.abort();
  };
  if (turn.aborted) arm();
  else turn.addEventListener('abort', arm, { once: true });
  return child.signal;
}

/**
 * Run the turn inside the deadline, then await work the turn scheduled but
 * must not be timed by that deadline.
 *
 * A check-back extraction that is still inside `runTurn` can abort the turn
 * after the reply has already gone out. The abort then logs "nothing sent"
 * and records a deferred re-drive. Trailed work is awaited only after the
 * turn has resolved, and a rejection from it is swallowed: the parent
 * already has the text.
 */
export async function runTurnThen<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
  trailed: readonly Promise<unknown>[],
): Promise<T> {
  const result = await runTurn(signal, work);
  await Promise.all(trailed.map((job) => Promise.resolve(job).catch(() => undefined)));
  return result;
}

/**
 * Run `work` inside the turn's abort scope, and reject when `signal` aborts
 * even if `work` is still going. The rejection is {@link DeadlineError} with
 * {@link TURN_TIMEOUT}. `work` is still attached, so its later rejection is
 * not an unhandled rejection.
 *
 * The abort is what cancels in-flight queries (`withQueryAbort`) and the
 * activity lane. This function does not wait for that work: the re-drive
 * must not sit behind it.
 */
export function runTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return turnScope.run(signal, () => {
    const pending = work();
    const giveUp = () => {
      void pending.catch(() => {});
      return new DeadlineError(TURN_TIMEOUT);
    };
    if (signal.aborted && !tailCovers(signal)) return Promise.reject(giveUp());
    return new Promise((resolve, reject) => {
      let tailTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (tailTimer) clearTimeout(tailTimer);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const until = tailDeadline(signal);
        const wait = until === undefined ? 0 : until - Date.now();
        if (wait > 0) {
          tailTimer = setTimeout(() => reject(giveUp()), wait);
          return;
        }
        reject(giveUp());
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (value) => {
          stop();
          resolve(value);
        },
        (err) => {
          stop();
          reject(err);
        },
      );
    });
  });
}

export { CALL_TIMEOUT_MS };
