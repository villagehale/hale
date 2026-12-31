import { isEnabled } from '@hale/flags';
import { describe, expect, it } from 'vitest';

describe('COACH_KNOWN_FIND_SIGNUP_ENABLED', () => {
  it('stays off unless the value is exactly true', () => {
    expect(isEnabled('coach-known-find-signup', undefined, {})).toBe(false);
    expect(
      isEnabled('coach-known-find-signup', undefined, {
        COACH_KNOWN_FIND_SIGNUP_ENABLED: 'true\n',
      }),
    ).toBe(false);
    expect(
      isEnabled('coach-known-find-signup', undefined, { COACH_KNOWN_FIND_SIGNUP_ENABLED: 'TRUE' }),
    ).toBe(false);
    expect(
      isEnabled('coach-known-find-signup', undefined, { COACH_KNOWN_FIND_SIGNUP_ENABLED: 'true' }),
    ).toBe(true);
  });
});
