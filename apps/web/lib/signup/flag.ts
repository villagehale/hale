/**
 * VIL-375 — parent-authorized signup.
 *
 * Off unless AUTHORIZED_SIGNUP_ENABLED is exactly `on` after trim. `true`,
 * `1`, and `ON` stay off. Unset stays off. AUTHORIZED_SIGNUP_FAMILIES, when set,
 * narrows it to the family ids on it; it never turns the lane on.
 */
import { isEnabled, isEnabledOnList } from '@hale/flags';

export const AUTHORIZED_SIGNUP_ENABLED_ENV = 'AUTHORIZED_SIGNUP_ENABLED';

export function authorizedSignupEnabled(
  familyId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabledOnList('authorized-signup', familyId, env);
}

/**
 * The global switch, before any family allowlist. A cron reads it with no family.
 * Off unless AUTHORIZED_SIGNUP_ENABLED is exactly `on`.
 */
export function authorizedSignupSwitchOn(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('authorized-signup', undefined, env);
}

/**
 * VIL-871 · one PostHog `signup_run_finished` per finished run and the weekly #ops line. Off
 * unless SIGNUP_RUN_RECORD_ENABLED is exactly `true`. Env-only: crons read it with no family.
 */
export const SIGNUP_RUN_RECORD_ENABLED_ENV = 'SIGNUP_RUN_RECORD_ENABLED';

export function signupRunRecordEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('signup-run-record', undefined, env);
}

/**
 * VIL-873. A parent is told they are registered only after the provider's page shows the
 * confirmation. Off unless SIGNUP_VERIFIED_CONFIRMATION_ENABLED is exactly `true`.
 * Env-only. Off, a confirmation number the run reported is still what it was.
 */
export const SIGNUP_VERIFIED_CONFIRMATION_ENABLED_ENV = 'SIGNUP_VERIFIED_CONFIRMATION_ENABLED';

export function signupVerifiedConfirmationEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('signup-verified-confirmation', undefined, env);
}

/**
 * VIL-845. An email to a provider after a plan's options did not match. Off unless
 * SIGNUP_PROVIDER_EMAIL_ENABLED is exactly `true`. Env-only: nothing in PostHog may send
 * from a parent's Gmail. Off, Hale does not offer the address and does not send.
 */
export const SIGNUP_PROVIDER_EMAIL_ENABLED_ENV = 'SIGNUP_PROVIDER_EMAIL_ENABLED';

export function signupProviderEmailEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('signup-provider-email', undefined, env);
}
