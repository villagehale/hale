import { describe, expect, it } from 'vitest';
import { DEFAULT_CART_HOLD_MINUTES } from '../browser-use/engine';
import { CHECKOUT_KEEP_ALIVE_SECONDS } from '../browser-use/keep-alive';
import { statedHoldMinutes } from './machine';
import {
  ACTIVNET_IDLE_MINUTES,
  activeNetWarningAfterMs,
  idleLogoutAt,
  idleWarningAt,
  paymentTimingGap,
} from './session-deadline';

/** Live Prod, 30 Dec 2026. HST is UTC-10. */
const LAST_AGENT_ACTION = new Date('2026-12-30T21:23:00.000Z');
const PAY_LINK_TEXTED = new Date('2026-12-30T21:26:37.000Z');
const PARENT_SAW_DIALOG = new Date('2026-12-30T21:35:00.000Z');

describe('payment hold clock versus ActiveNet idle timeout', () => {
  it('warns after ten idle minutes on a fifteen-minute ActiveNet interval', () => {
    expect(ACTIVNET_IDLE_MINUTES).toBe(15);
    expect(activeNetWarningAfterMs()).toBe(10 * 60_000);
    expect(idleWarningAt(LAST_AGENT_ACTION).toISOString()).toBe('2026-12-30T21:33:00.000Z');
    expect(idleLogoutAt(LAST_AGENT_ACTION).toISOString()).toBe('2026-12-30T21:38:00.000Z');
  });

  it('the displayed hold can still show minutes left after the idle warning is due', () => {
    // holdExpiresAt is the cart hold, capped at Browser Use keep-alive (15 min),
    // not the provider idle timer. A 15-minute hold from the pay-link text ends
    // at 21:41:37, which at 21:35 still has about 6 minutes on Hale's bar.
    const holdExpiresAt = new Date(PAY_LINK_TEXTED.getTime() + 15 * 60_000);
    const gap = paymentTimingGap({
      lastInteraction: LAST_AGENT_ACTION,
      holdExpiresAt,
      now: PARENT_SAW_DIALOG,
    });
    expect(gap.idleWarningDue).toBe(true);
    expect(gap.idleLogoutDue).toBe(false);
    expect(gap.displayedStillOpen).toBe(true);
    expect(gap.displayedRemainingMs).toBeGreaterThan(6 * 60_000);
    expect(idleWarningAt(LAST_AGENT_ACTION).getTime()).toBeLessThan(holdExpiresAt.getTime());
  });

  it('the default cart hold and the spoken ten minutes are not the idle deadline', () => {
    expect(DEFAULT_CART_HOLD_MINUTES).toBe(10);
    expect(CHECKOUT_KEEP_ALIVE_SECONDS).toBe(900);
    const holdFromCheckout = new Date(
      LAST_AGENT_ACTION.getTime() +
        Math.min(DEFAULT_CART_HOLD_MINUTES, CHECKOUT_KEEP_ALIVE_SECONDS / 60) * 60_000,
    );
    expect(holdFromCheckout.toISOString()).toBe('2026-12-30T21:33:00.000Z');
    // Fourteen minutes left is said as ten. That wording is the hold clock.
    expect(
      statedHoldMinutes(PAY_LINK_TEXTED, new Date(PAY_LINK_TEXTED.getTime() + 14 * 60_000)),
    ).toBe(10);
    expect(idleLogoutAt(LAST_AGENT_ACTION).getTime()).not.toBe(holdFromCheckout.getTime());
  });

  it('a session refresh after the last agent action moves the idle warning later', () => {
    const refreshed = new Date('2026-12-30T21:27:00.000Z');
    const holdExpiresAt = new Date(PAY_LINK_TEXTED.getTime() + 15 * 60_000);
    const gap = paymentTimingGap({
      lastInteraction: refreshed,
      holdExpiresAt,
      now: PARENT_SAW_DIALOG,
    });
    expect(gap.idleWarningDue).toBe(false);
    expect(gap.displayedStillOpen).toBe(true);
    expect(idleWarningAt(refreshed).toISOString()).toBe('2026-12-30T21:37:00.000Z');
  });
});
