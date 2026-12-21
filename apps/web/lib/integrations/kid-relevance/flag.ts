import { isEnabled } from '@hale/flags';

/**
 * Gmail and Calendar kid judge: Jev first, then Gemini 4 hydrogen on GCP when the
 * top class is under 0.5. Exact `true`. Env-only, so PostHog cannot light it.
 * Unset, `true\n`, `TRUE` and `1` stay off.
 */
export function firstPassHybridEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('first-pass-hybrid', undefined, env);
}
