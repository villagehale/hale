import { BURST_MAX_HOLD_MS } from '../router/burst';

/**
 * Under the burst hold, and long enough that an ordinary stop-read finishes.
 * A URL-only bubble never waits on this. A miss is still unread: a stop is not assumed away.
 */
export const OPT_OUT_READ_BUDGET_MS = BURST_MAX_HOLD_MS - 1_000;

export function readOptOutWithinBudget<T>(work: Promise<T | null>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), OPT_OUT_READ_BUDGET_MS);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
