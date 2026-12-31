/**
 * VIL-558 · the day-before-plan lane's own kill switch. Off unless
 * REGISTRATION_PLAN_RUN_ENABLED is exactly `true`: `true\n` (a piped `echo` into
 * `vercel env add`), `TRUE`, `1` and `on` stay off, so no paid run starts that
 * nobody armed. It is separate from AUTHORIZED_SIGNUP_ENABLED and
 * BROWSER_USE_SIGNUP_ENABLED: turning this lane off touches nothing else.
 *
 * VIL-871 · REGISTRATION_PLAN_RUN_FAMILIES, when set, narrows it to the family ids on it, and
 * a family off it has the lane off. `undefined` asks for the whole process: the cron's gate.
 */
import { getFlag, isEnabled, isEnabledOnList, parseAllowlist } from '@hale/flags';

export const REGISTRATION_PLAN_RUN_ENABLED_ENV = 'REGISTRATION_PLAN_RUN_ENABLED';

export function registrationPlanRunEnabled(
  familyId: string | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabledOnList('registration-plan-run', familyId, env);
}

/** The families the sweep may claim plans for, from the same list. Empty: every family. */
export function registrationPlanRunFamilies(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const list = getFlag('registration-plan-run').allowlistEnv;
  return list ? [...parseAllowlist(env, list)] : [];
}

/**
 * The ops stop of every running plan (`pnpm signup:stop-plans`). Env-only, and read only by
 * the script: off unless PLAN_OPS_STOP_ENABLED is exactly `true` in the shell that runs it,
 * and off, `--apply` refuses. The sweep never reads this flag. It honours any stop row, and
 * only `--apply` writes one, so a deployment without the flag cannot misread a stop.
 */
export const PLAN_OPS_STOP_ENABLED_ENV = 'PLAN_OPS_STOP_ENABLED';

export function planOpsStopEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return isEnabled('plan-ops-stop', undefined, env);
}

/**
 * A parent's take-back whose run may have left something at the provider is recorded with an
 * unknown charge, told to the parent and paged to #ops. Env-only, on only for exact `true`.
 */
export const REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED_ENV =
  'REGISTRATION_TAKE_BACK_UNVERIFIED_ENABLED';

export function registrationTakeBackUnverifiedEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('registration-take-back-unverified', undefined, env);
}

/**
 * VIL-558 step 6 · the assisted mode's own switch, for ActiveNet towns: Hale joins the open,
 * fills the registration and hands the parent the live browser to submit and pay. Off unless
 * REGISTRATION_ASSISTED_RUN_ENABLED is exactly `true`. It only adds hosts to the plan lane, so
 * the lane's own switch must be on as well.
 */
export const REGISTRATION_ASSISTED_RUN_ENABLED_ENV = 'REGISTRATION_ASSISTED_RUN_ENABLED';

export function registrationAssistedRunEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('registration-assisted-run', undefined, env);
}

/**
 * VIL-704 · claim and start a plan only once registration is open.
 * Env-only, off unless REGISTRATION_PLAN_AT_OPEN_ENABLED is exactly `true`.
 * Nothing in PostHog may turn this on. While off, the sweep still joins up to
 * three minutes early.
 */
export const REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV = 'REGISTRATION_PLAN_AT_OPEN_ENABLED';

export function registrationPlanAtOpenEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[REGISTRATION_PLAN_AT_OPEN_ENABLED_ENV] === 'true';
}

/**
 * A login-save ask on a pending offer is read before the plan reader can claim
 * it as unclear, and a plan reply the writer cannot write is left for the coach.
 * Off unless SIGNUP_PENDING_TURN_RECOVERY_ENABLED is exactly `true`. Env-only.
 */
export const SIGNUP_PENDING_TURN_RECOVERY_ENABLED_ENV = 'SIGNUP_PENDING_TURN_RECOVERY_ENABLED';

export function signupPendingTurnRecoveryEnabled(
  familyId: string | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('signup-pending-turn-recovery', familyId, env);
}

/**
 * VIL-977 (k). Each plan attempt gets its own parent-notice slot. Off unless
 * SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED is exactly `true`. Env-only. Off, one
 * notice slot per offer, as today. A retry of the same attempt still sends once.
 */
export const SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED_ENV = 'SIGNUP_PLAN_NOTICE_PER_ATTEMPT_ENABLED';

export function signupPlanNoticePerAttemptEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('signup-plan-notice-per-attempt', undefined, env);
}
