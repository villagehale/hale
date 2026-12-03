/**
 * Optional context on the first-bubble path (E7).
 *
 * Owed corrections, provider watches, the stored forecast and the like make a
 * reply better, but the parent's answer does not wait on them. Each one gets a
 * short budget. A read that is slower than that, or that fails, is left out of
 * this turn and the reason is logged by name. The query itself is not
 * cancelled; its result is simply not used.
 *
 * Preview proof (Dec 2): the owed-corrections read hit the 8s pool timeout on
 * every turn, and the coach waited on it before the first model call. A healthy
 * read of this kind is tens of milliseconds, so 400ms only cuts a stall.
 */
export const OPTIONAL_CONTEXT_BUDGET_MS = 400;

export async function withinBudget<T>(
  label: string,
  read: Promise<T> | T,
  fallback: T,
  budgetMs: number = OPTIONAL_CONTEXT_BUDGET_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ late: true }>((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), budgetMs);
  });
  try {
    const outcome = await Promise.race([
      Promise.resolve(read).then((value) => ({ late: false as const, value })),
      late,
    ]);
    if (outcome.late) {
      console.warn({ read: label, budgetMs }, 'coach: optional context over budget, left out');
      Promise.resolve(read).catch(() => {});
      return fallback;
    }
    return outcome.value;
  } catch (err) {
    console.warn(
      { read: label, fault: err instanceof Error ? err.name : typeof err },
      'coach: optional context unavailable, left out',
    );
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
