/**
 * The parent pays on the provider's page. Off unless PAYMENT_HANDOFF_ENABLED is exactly
 * `true`: `true\n`, `TRUE`, `1` and `on` stay off. PostHog never decides it.
 *
 * This does not arm Hale paying with a saved card (`BROWSER_USE_SIGNUP_PAYMENT_ENABLED`).
 */
import { isEnabled } from '@hale/flags';

export const PAYMENT_HANDOFF_ENABLED_ENV = 'PAYMENT_HANDOFF_ENABLED';
export const BROWSER_USE_PHONE_VIEWPORT_ENV = 'BROWSER_USE_PHONE_VIEWPORT';
export const PAYMENT_RERUN_MODE_ENV = 'PAYMENT_RERUN_MODE';

export type PaymentRerunMode = 'engaged' | 'always' | 'never';

export function paymentHandoffEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('payment-handoff', undefined, env);
}

export function phoneViewportEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-phone-viewport', undefined, env);
}

/**
 * Re-run after the hold expires. Exact `always`, `never` or `engaged`. Anything else,
 * including a trailing newline, stays `engaged`: re-run only if the parent opened the
 * link or answered it.
 */
export function paymentRerunMode(
  env: Record<string, string | undefined> = process.env,
): PaymentRerunMode {
  const value = env[PAYMENT_RERUN_MODE_ENV];
  if (value === 'always' || value === 'never' || value === 'engaged') return value;
  return 'engaged';
}

export function rerunAllowed(mode: PaymentRerunMode, engaged: boolean): boolean {
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  return engaged;
}

/** The first browser a handoff can keep. Absent when the flag is off, so the body is unchanged. */
export function withPaymentHandoffBrowser<T extends object>(
  settings: T,
  env: Record<string, string | undefined> = process.env,
): T & { allowResizing?: true } {
  return paymentHandoffEnabled(env) ? { ...settings, allowResizing: true } : settings;
}
