/**
 * The parent pays on the provider's page. Off unless PAYMENT_HANDOFF_ENABLED is exactly
 * `true`: `true\n`, `TRUE`, `1` and `on` stay off. PostHog never decides it.
 *
 * PAYMENT_HANDOFF_FAMILIES, when set, narrows that to the family ids on it and never turns
 * it on. An empty list is today's global on. A read with no family is off while a list is
 * set: {@link allowlistAdmits} would admit that read, and a handoff with no family must not.
 *
 * This does not arm Hale paying with a saved card (`BROWSER_USE_SIGNUP_PAYMENT_ENABLED`).
 */
import {
  allowlistAdmits,
  getFlag,
  isEnabled,
  parseAllowlist,
  paymentEnvEnabled,
} from '@hale/flags';

export const PAYMENT_HANDOFF_ENABLED_ENV = 'PAYMENT_HANDOFF_ENABLED';
export const PAYMENT_HANDOFF_FAMILIES_ENV = 'PAYMENT_HANDOFF_FAMILIES';
export const BROWSER_USE_PHONE_VIEWPORT_ENV = 'BROWSER_USE_PHONE_VIEWPORT';
export const PAYMENT_RERUN_MODE_ENV = 'PAYMENT_RERUN_MODE';

export type PaymentRerunMode = 'engaged' | 'always' | 'never';

/**
 * Exact `true` on the env, before the family list. A sweep enters on this, then admits each
 * family with {@link paymentHandoffEnabled}. The list never turns this on. A caller that
 * would act for one family and has none uses {@link paymentHandoffEnabled} with `undefined`,
 * which is off while a list is set.
 */
export function paymentHandoffSwitchOn(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('payment-handoff', undefined, env);
}

/** Family ids on PAYMENT_HANDOFF_FAMILIES. Empty means every family. */
export function paymentHandoffFamilyIds(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const name = getFlag('payment-handoff').allowlistEnv;
  return name ? [...parseAllowlist(env, name)] : [];
}

/**
 * On for this family only when the env is exactly `true` and the family list is empty or
 * names them. Same shape as `paymentEnvEnabled`: exact `true`, then {@link allowlistAdmits}.
 * A set list with no family id is off.
 */
export function paymentHandoffEnabled(
  familyId: string | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!paymentHandoffSwitchOn(env)) return false;
  const spec = getFlag('payment-handoff');
  if (paymentHandoffFamilyIds(env).length > 0 && familyId === undefined) return false;
  return allowlistAdmits(spec, familyId, env);
}

export function phoneViewportEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-phone-viewport', undefined, env);
}

/**
 * Keep the provider login session alive while a payment handoff is open.
 * Exact `true` only. Off, the minute pass does not touch the remote browser
 * for this. Does not arm Hale paying with a saved card.
 */
export function paymentSessionKeepAliveEnabled(
  familyId: string | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return paymentEnvEnabled('PAYMENT_SESSION_KEEPALIVE_ENABLED', familyId, env);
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

/** The first browser a handoff can keep. Absent when the flag is off for this family. */
export function withPaymentHandoffBrowser<T extends object>(
  settings: T,
  familyId: string | undefined,
  env: Record<string, string | undefined> = process.env,
): T & { allowResizing?: true } {
  return paymentHandoffEnabled(familyId, env) ? { ...settings, allowResizing: true } : settings;
}
