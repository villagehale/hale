import { describe, expect, it } from 'vitest';
import {
  CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
  TURN_CUTOVER_MS,
  TURN_DEADLINE_MS,
} from './config';

/**
 * A 2-pass live search measured ~95–115s on production. The hard deadline and
 * the inbound queue expiry have to sit above that envelope, with headroom so a
 * live turn is not reaped while it is still inside its own budget.
 */
describe('inbound turn budgets', () => {
  it('gives a 2-pass live search at least 180s before the hard deadline', () => {
    expect(TURN_DEADLINE_MS).toBeGreaterThanOrEqual(180_000);
  });

  it('keeps queue expiry more than 60s above the turn deadline', () => {
    expect(CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS * 1000).toBeGreaterThan(
      TURN_DEADLINE_MS + 60_000,
    );
  });

  it('keeps the 68s cutover for turns that are not in a live search', () => {
    expect(TURN_CUTOVER_MS).toBe(68_000);
    expect(TURN_CUTOVER_MS).toBeLessThan(TURN_DEADLINE_MS);
  });
});
