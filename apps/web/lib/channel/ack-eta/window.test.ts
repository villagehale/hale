import { describe, expect, it } from 'vitest';
import { ACTIVITY_CLIENT_OPTIONS } from '~/lib/pipeline/client';
import {
  ACK_TEXT_AFTER_MS,
  IN_TURN_SEARCH_MS,
  ackWorkMinutes,
  remainingWorkMinutes,
  retryCeilingMs,
} from './window';

/**
 * VIL-717 · the times an ack and a late note may state are computed from the queue's own
 * settings. These pin the arithmetic, so a change to the turn deadline or the retry policy
 * moves the stated window with it instead of leaving a promise Hale can no longer keep.
 */

describe('the ack for the work still running', () => {
  it('states the search budget that is left, one minute, not five', () => {
    expect(IN_TURN_SEARCH_MS).toBe(ACTIVITY_CLIENT_OPTIONS.timeout);
    expect(ackWorkMinutes(0)).toBe(1);
    expect(ackWorkMinutes(ACK_TEXT_AFTER_MS)).toBe(1);
    expect(ackWorkMinutes(0)).not.toBe(5);
  });
});

describe('the retry ceiling', () => {
  it('adds every retry’s longest backoff to a turn and a pickup per attempt', () => {
    // 15·(2+4+…+256) = 7650s of backoff, and nine attempts of 90s + 60s.
    expect(retryCeilingMs()).toBe(7_650_000 + 9 * 150_000);
  });
});

describe('the late note’s remaining work', () => {
  const asked = new Date('2026-11-20T15:00:00.000Z');

  it('is the real minutes left of the retry ceiling', () => {
    const now = new Date(asked.getTime() + 6 * 60_000);
    const left = asked.getTime() + retryCeilingMs() - now.getTime();
    expect(remainingWorkMinutes(asked, now)).toBe(144);
    expect(remainingWorkMinutes(asked, now) * 60_000).toBeGreaterThanOrEqual(left);
  });

  it('states nothing once the ceiling has passed', () => {
    const now = new Date(asked.getTime() + retryCeilingMs() + 60_000);
    expect(remainingWorkMinutes(asked, now)).toBe(0);
  });
});
