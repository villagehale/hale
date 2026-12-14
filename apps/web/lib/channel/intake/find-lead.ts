/**
 * The first bubble on a find turn.
 *
 * The live search is the slow part. The reply the model already wrote from the
 * parent's message is not. This waits a short budget for a real finder line,
 * and if that line is not in hand, sends the reply that is. The search is not
 * cancelled: its bubbles follow. Nothing here is a holding line. A find bubble
 * is sent only when the finder returned a line, or when an empty search has
 * finished and the model wrote that.
 */

export const FIND_LEAD_BUDGET_MS = 8_000;

export interface FindLeadClock {
  now(): number;
  /** Fire `onFire` after `ms`. The return value cancels it. */
  delay(ms: number, onFire: () => void): () => void;
}

export const systemFindLeadClock: FindLeadClock = {
  now: () => Date.now(),
  delay(ms, onFire) {
    const timer = setTimeout(onFire, ms);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    return () => clearTimeout(timer);
  },
};

export type FindLeadDecision = 'results_first' | 'known_first' | 'empty' | 'known_only';

export interface FindLeadOutcome<T> {
  decision: FindLeadDecision;
  value: T | null;
  knownSent: boolean;
  resultsSent: boolean;
}

function arm(clock: FindLeadClock, ms: number): { promise: Promise<void>; cancel: () => void } {
  let cancel = () => {};
  const promise = new Promise<void>((resolve) => {
    cancel = clock.delay(ms, () => resolve());
  });
  return { promise, cancel };
}

function clean(bubbles: readonly string[]): string[] {
  return bubbles.map((bubble) => bubble.trim()).filter((bubble) => bubble.length > 0);
}

function hasQuestion(bubbles: readonly string[]): boolean {
  return /[?？]/.test(bubbles.join('\n'));
}

/**
 * `known` is called only when the early reply has to go out. A fast find never
 * asks for it, so the caller's own send of that reply is the one that lands.
 *
 * `deferFastPath`: a find that finishes inside the budget is not sent here.
 * The caller already has a send order for that case. A find that misses the
 * budget is sent here, known reply first.
 */
export async function runFindLead<T>(input: {
  find: Promise<T>;
  /** `after_listing` means these bubbles follow a listing, so the ask is not the name. */
  known: (when?: 'after_listing') => Promise<readonly string[]>;
  hasLine: (value: T) => boolean;
  isEmpty: (value: T) => boolean;
  composeResults: (value: T) => Promise<readonly string[]>;
  composeEmpty: (value: T) => Promise<readonly string[]>;
  deliver: (bubbles: readonly string[]) => Promise<void>;
  budgetMs: number;
  clock?: FindLeadClock;
  keepTyping?: () => void;
  deferFastPath?: boolean;
}): Promise<FindLeadOutcome<T>> {
  const clock = input.clock ?? systemFindLeadClock;
  const started = clock.now();
  input.keepTyping?.();
  let findMs: number | null = null;
  const timedFind = input.find.then((value) => {
    findMs = clock.now() - started;
    return value;
  });
  const budget = arm(clock, input.budgetMs);
  const raced = await Promise.race([
    timedFind.then((value) => ({ kind: 'find' as const, value })),
    budget.promise.then(() => ({ kind: 'budget' as const })),
  ]);
  budget.cancel();

  let knownSent = false;
  let resultsSent = false;
  const sendKnown = async (): Promise<boolean> => {
    const bubbles = clean(await input.known());
    if (bubbles.length === 0) return false;
    await input.deliver(bubbles);
    input.keepTyping?.();
    return true;
  };
  const compose = async (
    value: T,
    kind: 'results' | 'empty',
  ): Promise<{ kind: 'results' | 'empty'; bubbles: string[] }> => {
    input.keepTyping?.();
    try {
      const bubbles = clean(
        kind === 'results' ? await input.composeResults(value) : await input.composeEmpty(value),
      );
      return { kind, bubbles };
    } catch (err) {
      console.error(
        { err: err instanceof Error ? err.name : 'unknown' },
        'intake: find lead compose failed',
      );
      return { kind, bubbles: [] };
    }
  };
  const sendComposed = async (ready: {
    kind: 'results' | 'empty';
    bubbles: string[];
  }): Promise<boolean> => {
    let bubbles = ready.bubbles;
    if (bubbles.length === 0) return false;
    if (ready.kind === 'results' && !knownSent && !hasQuestion(bubbles)) {
      const ask = clean(await input.known('after_listing'));
      if (ask.length > 0) bubbles = [...bubbles, ...ask];
    }
    await input.deliver(bubbles);
    return true;
  };

  const finish = (decision: FindLeadDecision, value: T | null): FindLeadOutcome<T> => {
    console.info(
      {
        decision,
        waitedMs: clock.now() - started,
        findMs,
        knownSent,
        resultsSent,
      },
      'intake: find lead',
    );
    return { decision, value, knownSent, resultsSent };
  };

  const deliver = async (value: T, withinBudget: boolean): Promise<FindLeadOutcome<T>> => {
    const lined = input.hasLine(value);
    const empty = !lined && input.isEmpty(value);
    if (withinBudget && input.deferFastPath) {
      return finish(lined ? 'results_first' : empty ? 'empty' : 'known_only', value);
    }
    if (!lined && !empty) {
      if (!knownSent) knownSent = await sendKnown();
      return finish('known_only', value);
    }
    const kind = lined ? ('results' as const) : ('empty' as const);
    const remaining = input.budgetMs - (clock.now() - started);
    if (!withinBudget || remaining <= 0) {
      if (!resultsSent) knownSent = knownSent || (await sendKnown());
      resultsSent = await sendComposed(await compose(value, kind));
      return finish(knownSent ? 'known_first' : lined ? 'results_first' : 'empty', value);
    }
    const pending = compose(value, kind);
    const gate = arm(clock, remaining);
    const composed = await Promise.race([
      pending.then((ready) => ({ kind: 'ready' as const, ready })),
      gate.promise.then(() => ({ kind: 'budget' as const })),
    ]);
    gate.cancel();
    if (composed.kind === 'budget') knownSent = knownSent || (await sendKnown());
    const ready = composed.kind === 'ready' ? composed.ready : await pending;
    resultsSent = await sendComposed(ready);
    if (!resultsSent && !knownSent) knownSent = await sendKnown();
    return finish(
      resultsSent ? (lined ? 'results_first' : 'empty') : knownSent ? 'known_first' : 'known_only',
      value,
    );
  };

  if (raced.kind === 'find') return deliver(raced.value, true);

  knownSent = await sendKnown();
  input.keepTyping?.();
  try {
    const value = await timedFind;
    return deliver(value, false);
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: find lead search failed',
    );
    if (!knownSent) knownSent = await sendKnown();
    return finish('known_only', null);
  }
}
