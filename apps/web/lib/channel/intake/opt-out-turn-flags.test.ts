import { afterEach, describe, expect, it } from 'vitest';
import {
  OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENV,
  optOutHoldUntilStopCommitsEnabled,
} from './opt-out-turn-flags';

afterEach(() => {
  delete process.env[OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENV];
});

describe('opt-out turn flags', () => {
  it('holds a stop until it is recorded only for the exact string true', () => {
    expect(optOutHoldUntilStopCommitsEnabled({})).toBe(false);
    expect(
      optOutHoldUntilStopCommitsEnabled({ OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENABLED: 'true' }),
    ).toBe(true);
    expect(
      optOutHoldUntilStopCommitsEnabled({ OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENABLED: 'true\n' }),
    ).toBe(false);
    expect(
      optOutHoldUntilStopCommitsEnabled({ OPT_OUT_HOLD_UNTIL_STOP_COMMITS_ENABLED: 'TRUE' }),
    ).toBe(false);
  });
});
