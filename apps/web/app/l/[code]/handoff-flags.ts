/**
 * Gates for the parent payment page and the phone-sized live view.
 * Both default off. Exact `true` only. PostHog cannot light either one.
 *
 * PAYMENT_HANDOFF_PAGE_ENABLED shows the page. It does not charge and it does
 * not read BROWSER_USE_SIGNUP_PAYMENT_ENABLED.
 */
import { isEnabled, paymentEnvEnabled } from '@hale/flags';

export function paymentHandoffPageEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return paymentEnvEnabled('PAYMENT_HANDOFF_PAGE_ENABLED', undefined, env);
}

export function browserUsePhoneViewport(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-phone-viewport', undefined, env);
}

/**
 * Stub states for Preview review. Off in production even when the page flag is on.
 * A local `next start` passes `VERCEL_ENV=preview` to use the same gate as Preview.
 */
export function paymentPreviewAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!paymentHandoffPageEnabled(env)) return false;
  if (env.VERCEL_ENV === 'production') return false;
  if (env.VERCEL_ENV === 'preview') return true;
  return env.NODE_ENV !== 'production';
}
