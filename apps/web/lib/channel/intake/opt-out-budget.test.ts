import { afterEach, describe, expect, it, vi } from 'vitest';
import { BURST_MAX_HOLD_MS } from '../router/burst';
import { OPT_OUT_READ_BUDGET_MS, readOptOutWithinBudget } from './opt-out-budget';

describe('the stop-read budget', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sits under the burst hold and past an ordinary four second read', () => {
    expect(OPT_OUT_READ_BUDGET_MS).toBeGreaterThan(4_000);
    expect(OPT_OUT_READ_BUDGET_MS).toBeLessThan(BURST_MAX_HOLD_MS);
  });

  it('does not call a four second stop-read unread', async () => {
    vi.useFakeTimers();
    const read = readOptOutWithinBudget(
      new Promise<string>((resolve) => {
        setTimeout(() => resolve('read'), 4_000);
      }),
    );
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(read).resolves.toBe('read');
  });

  it('still leaves a stop-read that outlives the budget unread', async () => {
    vi.useFakeTimers();
    let finish: (value: string) => void = () => {};
    const read = readOptOutWithinBudget(
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
    );
    await vi.advanceTimersByTimeAsync(OPT_OUT_READ_BUDGET_MS);
    await expect(read).resolves.toBeNull();
    finish('late');
  });
});
