/**
 * T8 — Browser Use Cloud engine for authorized signup.
 *
 * Off unless BROWSER_USE_SIGNUP_ENABLED is exactly `true`. `true\n`, `TRUE`, `1`
 * and `on` stay off, for the same reason as SIGNUP_SANDBOX_RUNTIME_ENABLED: a
 * piped `echo` into `vercel env add` leaves a trailing newline that would start
 * paid runs nobody armed.
 *
 * This flag does not turn authorized signup on. `AUTHORIZED_SIGNUP_ENABLED`
 * stays a separate exact-`on` gate, and the engine runs only inside
 * `runAuthorizedSignup`, after the parent's explicit yes.
 */
import { isEnabled, paymentEnvEnabled } from '@hale/flags';

export const BROWSER_USE_SIGNUP_ENABLED_ENV = 'BROWSER_USE_SIGNUP_ENABLED';

export function browserUseSignupEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-signup', undefined, env);
}

/**
 * VIL-825 · the signup engines' own refusals. Off unless exactly `true`, env-only in the
 * `@hale/flags` catalog. It starts no run and arms no payment: lit, an engine refuses more.
 * Not read together with {@link browserUseSignupEnabled}, because the plan lane, the only one
 * that can pay, runs without that flag.
 */
export function browserUseSignupHardeningEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-signup-hardening', undefined, env);
}

export const BROWSER_USE_SAVED_SIGNIN_ENABLED_ENV = 'BROWSER_USE_SAVED_SIGNIN_ENABLED';

/**
 * A signup run that holds a saved city login signs in with the username and password
 * aliases only, each into its own field, and stops if the agent types an invented email.
 * Off unless exactly `true`. Env-only: PostHog never decides how a run signs in.
 * Off, the task and the run stay as they are today.
 */
export function browserUseSavedSignInEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-saved-signin', undefined, env);
}

/**
 * Gemini 4 on GCP project hale-499819 for the Browser Use signup worker.
 * Off unless exactly `true`. Env-only: PostHog never chooses the model.
 * Off, the worker stays on hosted deepseek-v4.1-flash.
 */
export function browserUseSignupGeminiGcpEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-signup-gemini-gcp', undefined, env);
}

export const BROWSER_USE_RECORD_ENABLED_ENV = 'BROWSER_USE_RECORD_ENABLED';

/**
 * VIL-977. Browser Use session recording for signup engines. Off unless exactly `true`.
 * Env-only: PostHog never decides whether a run is recorded. Off, runs and seed browsers
 * stay unrecorded, as they are today.
 */
export function browserUseRecordEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('browser-use-record', undefined, env);
}

export const SIGNUP_PATH_SCOPE_ENABLED_ENV = 'SIGNUP_PATH_SCOPE_ENABLED';

/**
 * VIL-877 · a checkout link is kept only on the registration URL's exact host, and under
 * its tenant path when that URL has one. Off, the registrable-domain match is unchanged.
 * Env-only: PostHog never decides which host a parent is handed.
 */
export function signupPathScopeEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('signup-path-scope', undefined, env);
}

export const REGISTRATION_MONTHLY_SPEND_CAP_ENABLED_ENV = 'REGISTRATION_MONTHLY_SPEND_CAP_ENABLED';

/**
 * VIL-870 · registrations spend against a cap for the Toronto month instead of the all-time
 * reserve. Off unless exactly `true`, env-only in the `@hale/flags` catalog. It starts no run:
 * the run's own caps and the family's season allowance apply either way.
 */
export function registrationMonthlySpendCapEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('registration-monthly-spend-cap', undefined, env);
}

export const BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV = 'BROWSER_USE_SIGNUP_PAYMENT_ENABLED';

/**
 * Agent payment through the Stripe Link wallet, and the day-before plan's payment with the
 * card saved on the parent's city account. Off unless exactly `true`; off, a plan stops at
 * checkout and the parent pays on the live browser. VIL-871: also off unless
 * BROWSER_USE_SIGNUP_HARDENING_ENABLED is on, and for a family that
 * BROWSER_USE_SIGNUP_PAYMENT_FAMILIES leaves out when that list is set.
 *
 * ENV-ONLY. Not a PostHog flag. Nothing in PostHog can turn a payment on.
 * Runtime still stops before any payment > $0 (`payment_boundary`) and still
 * caps a signup run at $3 (`SIGNUP_RUN_MAX_COST_USD`).
 */
export function browserUseSignupPaymentEnabled(
  familyId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    paymentEnvEnabled(BROWSER_USE_SIGNUP_PAYMENT_ENABLED_ENV, familyId, env) &&
    browserUseSignupHardeningEnabled(env)
  );
}
