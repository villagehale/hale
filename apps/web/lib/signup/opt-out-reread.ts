import {
  type OptOutReader,
  type OptOutReading,
  readReplyOnce,
  sharedOptOutReader,
} from '~/lib/channel/intake/opt-out-reader';

/**
 * Signup's own bound on the one re-read of a text the door could not finish.
 * Longer than the door's 3s burst budget: this turn is already past that hold.
 */
export const SIGNUP_OPT_OUT_REREAD_BUDGET_MS = 8_000;

export type OptOutRereadFail = 'slow' | 'malformed';

export interface OptOutRereadResult {
  reading: OptOutReading | null;
  fail: OptOutRereadFail | null;
  ms: number;
}

/** Intents that clearly are not a stop. Anything else stays fail-closed. */
export function optOutReadingClearsStop(reading: OptOutReading | null): boolean {
  return (
    reading?.intent === 'none' || reading?.intent === 'start' || reading?.intent === 'identity'
  );
}

async function readWithinBudget(
  work: Promise<OptOutReading | null>,
  budgetMs: number,
): Promise<{ reading: OptOutReading | null; fail: OptOutRereadFail | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, budgetMs);
  });
  try {
    const reading = await Promise.race([work, timeout]);
    if (reading) return { reading, fail: null };
    return { reading: null, fail: timedOut ? 'slow' : 'malformed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * One re-read of this inbound with the shared opt-out reader, outside the door's
 * burst budget. A timeout is `slow`. A reader that returns null is `malformed`.
 */
export async function rereadUnreadOptOut(
  text: string,
  reader: OptOutReader = sharedOptOutReader(),
  budgetMs = SIGNUP_OPT_OUT_REREAD_BUDGET_MS,
): Promise<OptOutRereadResult> {
  const started = Date.now();
  if (text.trim().length === 0) {
    return { reading: null, fail: 'malformed', ms: Date.now() - started };
  }
  const result = await readWithinBudget(readReplyOnce(reader, { text, language: null }), budgetMs);
  return { ...result, ms: Date.now() - started };
}
