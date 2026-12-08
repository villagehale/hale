import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GroundingEvidence } from './evidence';
import { walledLegs } from './lane';

const evidence = (searchResults: number) =>
  ({ searchResults, notes: searchResults > 0 ? 'notes' : '' }) as unknown as GroundingEvidence;

function resolveAfter(ms: number, value: GroundingEvidence, signal: AbortSignal) {
  return new Promise<GroundingEvidence>((resolve, reject) => {
    const timer = setTimeout(() => resolve(value), ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    });
  });
}

describe('walledLegs', () => {
  afterEach(() => vi.useRealTimers());

  it('writes from the grounded legs back at the wall and aborts the slow one', async () => {
    vi.useFakeTimers();
    const aborted: number[] = [];
    const legs = walledLegs(3, 15_000, (index, signal) => {
      signal.addEventListener('abort', () => aborted.push(index));
      return resolveAfter([8_000, 10_000, 45_000][index] as number, evidence(4), signal);
    });
    await vi.advanceTimersByTimeAsync(15_000);
    const back = await legs;
    expect(back).toHaveLength(2);
    expect(aborted).toEqual([2]);
  });

  it('keeps waiting past the wall until a leg comes back grounded', async () => {
    vi.useFakeTimers();
    const legs = walledLegs(2, 15_000, (index, signal) =>
      resolveAfter(index === 0 ? 5_000 : 20_000, evidence(index === 0 ? 0 : 3), signal),
    );
    await vi.advanceTimersByTimeAsync(16_000);
    let settled = false;
    void legs.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(4_000);
    const back = await legs;
    expect(back).toHaveLength(2);
  });

  it('settles before the wall when every leg is back', async () => {
    vi.useFakeTimers();
    const legs = walledLegs(2, 15_000, (_, signal) => resolveAfter(3_000, evidence(2), signal));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await legs).toHaveLength(2);
  });
});
