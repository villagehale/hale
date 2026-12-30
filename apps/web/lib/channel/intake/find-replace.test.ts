import { describe, expect, it, vi } from 'vitest';
import { findReplacesFirstSpeak } from './find-replace';
import { EMPTY_ONBOARDING_CAPTURE } from './onboarding-turn';

describe('findReplacesFirstSpeak', () => {
  it('replaces the first speak when this turn starts a weekend find', () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    expect(
      findReplacesFirstSpeak({
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findExclude: ['gymnastics'],
          findWindow: 'weekend',
        },
        activityOffer: false,
        retryStoredFind: false,
        findTown: 'Toronto',
        findAges: [72],
        storedFind: true,
      }),
    ).toBe(true);
  });

  it('does not replace the first speak when an activity offer already took the turn', () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    expect(
      findReplacesFirstSpeak({
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          findExclude: ['gymnastics'],
          findWindow: 'weekend',
        },
        activityOffer: true,
        retryStoredFind: false,
        findTown: 'Toronto',
        findAges: [72],
        storedFind: true,
      }),
    ).toBe(false);
  });

  it('does not replace the first speak on a Google yes', () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    expect(
      findReplacesFirstSpeak({
        capture: {
          ...EMPTY_ONBOARDING_CAPTURE,
          connectGoogle: true,
          findWindow: 'weekend',
        },
        activityOffer: false,
        retryStoredFind: false,
        findTown: 'Toronto',
        findAges: [72],
        storedFind: true,
      }),
    ).toBe(false);
  });
});
