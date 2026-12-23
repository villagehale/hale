import { isEnabled } from '@hale/flags';
import { describe, expect, it } from 'vitest';

describe('COACH_FINDS_IN_HAND_ENABLED', () => {
  it('stays off unless the value is exactly true', () => {
    expect(isEnabled('coach-finds-in-hand', undefined, {})).toBe(false);
    expect(
      isEnabled('coach-finds-in-hand', undefined, { COACH_FINDS_IN_HAND_ENABLED: 'true\n' }),
    ).toBe(false);
    expect(
      isEnabled('coach-finds-in-hand', undefined, { COACH_FINDS_IN_HAND_ENABLED: 'TRUE' }),
    ).toBe(false);
    expect(
      isEnabled('coach-finds-in-hand', undefined, { COACH_FINDS_IN_HAND_ENABLED: 'true' }),
    ).toBe(true);
  });
});
