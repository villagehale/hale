/**
 * VIL-684 — the own-city registration lane: the hourly sweep, the coach's view of a
 * cached opening, and the daytime tell queued for the proactive decider.
 *
 * Trimmed `true` lights that sweep. Unset leaves it dark. A parent who asks when
 * registration opens is a different door: that ask reads the live page unless this
 * value is exactly trimmed `false`, which is the kill. There is no allowlist.
 */
import { isEnabled } from '@hale/flags';

export const OWN_CITY_REGISTRATION_ENABLED_ENV = 'OWN_CITY_REGISTRATION_ENABLED';

export function ownCityRegistrationEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('own-city-registration', undefined, env);
}

/** The ask-path kill. Only an explicit trimmed `false` stops a parent who asked
 * from being answered off the live page. Unset does not. */
export function ownCityAskLookupKilled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env[OWN_CITY_REGISTRATION_ENABLED_ENV] ?? '').trim() === 'false';
}
