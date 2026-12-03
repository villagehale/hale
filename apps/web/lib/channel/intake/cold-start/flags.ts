/**
 * VIL-392 — cold-start ladder flags.
 *
 * Each one is off unless the value is exactly `true`. No trim: `TRUE` and
 * `true\n` stay off. FIRST_TOUCH_LADDER_ENABLED is a different flag and still
 * means exactly `on` after trim.
 */
import { isEnabled } from '@hale/flags';

export const COLD_START_LADDER_ENABLED_ENV = 'COLD_START_LADDER_ENABLED';

export function coldStartLadderEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('cold-start-ladder', undefined, env);
}

/**
 * VIL-915 — the plan_v2 cold start. Off unless the value is exactly `true`.
 *
 * PLAN_V2_ENABLED is the master switch VIL-912 is adding to the flags catalog.
 * It is not registered there yet, and `isEnabled` throws on an unknown key, so
 * this reads the env itself. Unset, `TRUE`, and `true\n` stay off: today's
 * postal-only first text does not change until the Dec 15 flip.
 */
export const PLAN_V2_ENABLED_ENV = 'PLAN_V2_ENABLED';

export function planV2Enabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PLAN_V2_ENABLED === 'true';
}
