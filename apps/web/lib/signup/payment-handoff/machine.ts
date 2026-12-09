/**
 * The payment handoff's states. `paying` here is the parent on the provider's page.
 * The plan resume phase `paying` is Hale paying with a saved card and is not this.
 */

export const PAYMENT_STATUSES = ['ready', 'paying', 'paid', 'expired', 'full', 'failed'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_STOP_DETAILS = ['payment_off', 'no_saved_card', 'security_code'] as const;
export type PaymentStopDetail = (typeof PAYMENT_STOP_DETAILS)[number];

export const DETECTION_OUTCOMES = [
  'paying',
  'paid',
  'declined',
  'sold_out',
  'expired',
  'unknown',
] as const;
export type DetectionOutcome = (typeof DETECTION_OUTCOMES)[number];

const TERMINAL = new Set<PaymentStatus>(['paid', 'expired', 'full', 'failed']);

export function isPaymentStopDetail(detail: string): detail is PaymentStopDetail {
  return (PAYMENT_STOP_DETAILS as readonly string[]).includes(detail);
}

export function isTerminalStatus(status: PaymentStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * The next status, or null when the reading does not move the row.
 * A hold that has elapsed expires unless the provider already confirmed.
 */
export function nextPaymentStatus(
  current: PaymentStatus,
  detection: DetectionOutcome | null,
  now: Date,
  holdExpiresAt: Date,
): PaymentStatus | null {
  if (TERMINAL.has(current)) return null;
  if (detection === 'paid') return 'paid';
  if (detection === 'declined') return 'failed';
  if (detection === 'sold_out') return 'full';
  if (detection === 'expired') return 'expired';
  if (now.getTime() >= holdExpiresAt.getTime()) return 'expired';
  if (detection === 'paying' && current === 'ready') return 'paying';
  return null;
}

/** The parent opened the live view or tapped start. */
export function statusAfterStart(current: PaymentStatus): PaymentStatus {
  return current === 'ready' ? 'paying' : current;
}

export const MAIL_OFFSETS_MS = [0, 3 * 60_000, 10 * 60_000] as const;
/** The nudge goes out only while this much time is left on the hold. */
export const NUDGE_LEAD_MIN_MS = 3 * 60_000;
export const NUDGE_LEAD_MAX_MS = 5 * 60_000;
/** How many times the poller tries to book and tell a paid row before it pages. */
export const PAID_FINISH_LIMIT = 3;
export const DEFAULT_HOLD_MS = 15 * 60_000;
export const MAIL_CHECKS = MAIL_OFFSETS_MS.length;

/**
 * Minutes to say for a hold. Under ten, the whole minutes left. At ten or more,
 * a five-minute step, and never more than the minutes actually left. Fourteen
 * minutes is ten, not fifteen. Nine is nine, not five.
 */
export function statedHoldMinutes(now: Date, holdExpiresAt: Date): number {
  const whole = Math.floor((holdExpiresAt.getTime() - now.getTime()) / 60_000);
  if (whole < 10) return Math.max(0, whole);
  return Math.floor(whole / 5) * 5;
}

/** Whole minutes left, never rounded up. Null once the hold is over. */
export function statedMinutesLeft(now: Date, holdExpiresAt: Date): number | null {
  const whole = Math.floor((holdExpiresAt.getTime() - now.getTime()) / 60_000);
  return whole > 0 ? whole : null;
}

/** The next mail slot after `completed` checks, or null when the three slots are done. */
export function nextMailDue(createdAt: Date, completed: number): Date | null {
  const offset = MAIL_OFFSETS_MS[completed];
  if (offset === undefined) return null;
  return new Date(createdAt.getTime() + offset);
}

export function nudgeDue(input: {
  status: PaymentStatus;
  holdExpiresAt: Date;
  openedAt: Date | null;
  nudgeSentAt: Date | null;
  now: Date;
}): boolean {
  if (input.status !== 'ready' && input.status !== 'paying') return false;
  if (input.openedAt || input.nudgeSentAt) return false;
  const left = input.holdExpiresAt.getTime() - input.now.getTime();
  return left >= NUDGE_LEAD_MIN_MS && left <= NUDGE_LEAD_MAX_MS;
}
