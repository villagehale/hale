import { afterEach, describe, expect, it, vi } from 'vitest';
import { withinBudget } from './optional-read';

describe('withinBudget', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns a read that lands inside the budget', async () => {
    await expect(withinBudget('owed', Promise.resolve([1]), [], 50)).resolves.toEqual([1]);
  });

  it('leaves a slow read out at the budget instead of waiting on it', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const slow = new Promise<number[]>((resolve) => setTimeout(() => resolve([1]), 8_000));
    const result = withinBudget('owed', slow, [] as number[], 1_500);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(result).resolves.toEqual([]);
  });

  it('leaves a failed read out', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(withinBudget('owed', Promise.reject(new Error('x')), [], 50)).resolves.toEqual([]);
  });

  it('does not surface a rejection that comes after the budget', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const slow = new Promise<number[]>((_, reject) =>
      setTimeout(() => reject(new Error('QueryTimeoutError')), 8_000),
    );
    const result = withinBudget('owed', slow, [] as number[], 1_500);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(result).resolves.toEqual([]);
    await vi.advanceTimersByTimeAsync(8_000);
  });
});
