/**
 * One reply burst on a find turn.
 *
 * The live search is the slow part. Wait for it, then send one reply. A slow
 * search does not send the known reply first and the results as a second
 * burst, and a later drop-in is not stitched after an onboarding reply.
 * Nothing here is a holding line. A find bubble is sent only when the finder
 * returned a line, or when an empty search has finished and the model wrote
 * that.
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
 * `known` is the reply already written from the parent's message. It goes out
 * in the same burst as the find, after the search has finished.
 *
 * `deferFastPath`: this helper does not send. The caller already has a send
 * order, including when the search was slow.
 */
export async function runFindLead<T>(input: {
  find: Promise<T>;
  known: () => Promise<readonly string[]>;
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
  let knownSent = false;
  let resultsSent = false;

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

  const sendKnown = async (): Promise<boolean> => {
    const bubbles = clean(await input.known());
    if (bubbles.length === 0) return false;
    await input.deliver(bubbles);
    input.keepTyping?.();
    return true;
  };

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
  if (raced.kind === 'budget') input.keepTyping?.();

  let value: T;
  try {
    value = raced.kind === 'find' ? raced.value : await timedFind;
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: find lead search failed',
    );
    if (input.deferFastPath) return finish('known_only', null);
    knownSent = await sendKnown();
    return finish('known_only', null);
  }

  const lined = input.hasLine(value);
  const empty = !lined && input.isEmpty(value);
  if (input.deferFastPath) {
    return finish(lined ? 'results_first' : empty ? 'empty' : 'known_only', value);
  }
  if (!lined && !empty) {
    knownSent = await sendKnown();
    return finish('known_only', value);
  }

  const kind = lined ? ('results' as const) : ('empty' as const);
  input.keepTyping?.();
  let bubbles: string[] = [];
  try {
    bubbles = clean(
      kind === 'results' ? await input.composeResults(value) : await input.composeEmpty(value),
    );
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'intake: find lead compose failed',
    );
  }
  if (bubbles.length > 0 && kind === 'results' && !hasQuestion(bubbles)) {
    const ask = clean(await input.known());
    if (ask.length > 0) {
      bubbles = [...bubbles, ...ask];
      knownSent = true;
    }
  }
  if (bubbles.length > 0) {
    await input.deliver(bubbles);
    resultsSent = true;
    return finish(lined ? 'results_first' : 'empty', value);
  }
  knownSent = await sendKnown();
  return finish('known_only', value);
}
