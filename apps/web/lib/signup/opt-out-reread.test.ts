import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OptOutReader } from '~/lib/channel/intake/opt-out-reader';
import { optOutReadingClearsStop, rereadUnreadOptOut } from './opt-out-reread';

afterEach(() => {
  vi.useRealTimers();
});

describe('signup opt-out re-read', () => {
  it('clears only a reading that is clearly not a stop', () => {
    expect(optOutReadingClearsStop({ intent: 'none', confirmation: '', language: null })).toBe(
      true,
    );
    expect(optOutReadingClearsStop({ intent: 'start', confirmation: '', language: null })).toBe(
      true,
    );
    expect(optOutReadingClearsStop({ intent: 'stop', confirmation: '', language: null })).toBe(
      false,
    );
    expect(
      optOutReadingClearsStop({ intent: 'crisis_emergency', confirmation: '', language: null }),
    ).toBe(false);
    expect(
      optOutReadingClearsStop({ intent: 'leave_group', confirmation: '', language: null }),
    ).toBe(false);
    expect(optOutReadingClearsStop(null)).toBe(false);
  });

  it('names a malformed re-read when the reader returns null', async () => {
    const reader: OptOutReader = { read: async () => null };
    const result = await rereadUnreadOptOut(`malformed ${Math.random()}`, reader, 50);
    expect(result.reading).toBeNull();
    expect(result.fail).toBe('malformed');
  });

  it('names a slow re-read when the reader misses the budget', async () => {
    vi.useFakeTimers();
    const reader: OptOutReader = {
      read: () => new Promise(() => {}),
    };
    const pending = rereadUnreadOptOut(`slow ${Math.random()}`, reader, 25);
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;
    expect(result.reading).toBeNull();
    expect(result.fail).toBe('slow');
  });
});
