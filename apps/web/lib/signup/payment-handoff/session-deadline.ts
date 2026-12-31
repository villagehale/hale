/**
 * Two clocks sit on the payment handoff. Hale's bar and the pay-link text use
 * `holdExpiresAt`: the cart hold the run reported, default 10 minutes, capped
 * at the Browser Use keep-alive window of 15. ActiveNet's login session is a
 * separate idle timer. Toronto's CUI interval is 15 minutes; the stay-signed-in
 * warning fires after about two thirds of that, so about 10 minutes with no
 * API call. Watching the live view does not reset it. Mouse movement does not
 * either. The last Browser Use action is the last refresh unless something
 * later talks to the provider.
 */

/** Toronto ActiveNet `cui_session_maximum_inactive_interval`, in minutes. */
export const ACTIVNET_IDLE_MINUTES = 15;

/**
 * ActiveNet `calculateExtendTimeValues`: the remind window is
 * `min(ceil(timeout / 3), 15 minutes)`. The warning appears when that much
 * idle time remains, which for a 15-minute interval is 10 minutes after the
 * last session refresh.
 */
export function activeNetWarningAfterMs(idleMinutes = ACTIVNET_IDLE_MINUTES): number {
  const timeoutMs = idleMinutes * 60_000;
  const remindMs = Math.min(Math.ceil(timeoutMs / 3), 15 * 60_000);
  return timeoutMs - remindMs;
}

export function idleWarningAt(lastInteraction: Date, idleMinutes = ACTIVNET_IDLE_MINUTES): Date {
  return new Date(lastInteraction.getTime() + activeNetWarningAfterMs(idleMinutes));
}

export function idleLogoutAt(lastInteraction: Date, idleMinutes = ACTIVNET_IDLE_MINUTES): Date {
  return new Date(lastInteraction.getTime() + idleMinutes * 60_000);
}

export interface PaymentTimingGap {
  displayedRemainingMs: number;
  idleWarningDue: boolean;
  idleLogoutDue: boolean;
  displayedStillOpen: boolean;
}

/** True when Hale's hold clock is still open after the provider idle warning is due. */
export function paymentTimingGap(input: {
  lastInteraction: Date;
  holdExpiresAt: Date;
  now: Date;
  idleMinutes?: number;
}): PaymentTimingGap {
  const idleMinutes = input.idleMinutes ?? ACTIVNET_IDLE_MINUTES;
  const displayedRemainingMs = input.holdExpiresAt.getTime() - input.now.getTime();
  return {
    displayedRemainingMs,
    idleWarningDue:
      input.now.getTime() >= idleWarningAt(input.lastInteraction, idleMinutes).getTime(),
    idleLogoutDue:
      input.now.getTime() >= idleLogoutAt(input.lastInteraction, idleMinutes).getTime(),
    displayedStillOpen: displayedRemainingMs > 0,
  };
}
