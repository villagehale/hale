/**
 * When a payment hold expires, ask the parent before another Browser Use run.
 * Off unless PAYMENT_HOLD_EXPIRY_ASK_ENABLED is exactly `true`. PostHog never decides it.
 * Opening the pay link is not a yes. This does not arm Hale paying with a saved card.
 */
import { isEnabled } from '@hale/flags';

export const PAYMENT_HOLD_EXPIRY_ASK_ENABLED_ENV = 'PAYMENT_HOLD_EXPIRY_ASK_ENABLED';

export function paymentHoldExpiryAskEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('payment-hold-expiry-ask', undefined, env);
}
