import { isEnabled, parseAllowlist } from '@hale/flags';

import type { DetectedPlatform, Platform } from './types';

/** Catalog flag. Exact `true`, env-only, default off. */
export const AUTO_REGISTRATION_ENABLED_ENV = 'AUTO_REGISTRATION_ENABLED';
/** Comma-separated platform keys. Not a catalog flag. Empty means the lane is not armed. */
export const AUTO_REGISTRATION_PLATFORMS_ENV = 'AUTO_REGISTRATION_PLATFORMS';
/**
 * Towns that count as a real US dry-run town. Operator config, not a list of
 * towns Hale serves, and not read from source.
 */
export const AUTO_REGISTRATION_US_TOWNS_ENV = 'AUTO_REGISTRATION_US_TOWNS';

export function foldTown(town: string): string {
  return town.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function autoRegistrationEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('auto-registration', undefined, env);
}

export function registrationPlatforms(
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  return new Set(
    [...parseAllowlist(env, AUTO_REGISTRATION_PLATFORMS_ENV)].map((id) => id.trim().toLowerCase()),
  );
}

/**
 * The master switch alone leaves today's signup path, including when every
 * catalog flag is forced on. A platform list is what arms the lane.
 */
export function autoRegistrationArmed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return autoRegistrationEnabled(env) && registrationPlatforms(env).size > 0;
}

export function usRealTownSet(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    [...parseAllowlist(env, AUTO_REGISTRATION_US_TOWNS_ENV)]
      .map(foldTown)
      .filter((town) => town.length > 0),
  );
}

export function platformAutoEnabled(
  platform: DetectedPlatform,
  env: Record<string, string | undefined> = process.env,
): platform is Platform {
  if (platform === 'unknown') return false;
  if (!autoRegistrationArmed(env)) return false;
  return registrationPlatforms(env).has(platform);
}

/**
 * On the auto path the engine gets no stored login and cannot pay or open an
 * account. Off, the caller's values pass through unchanged.
 */
export function autoRegistrationEngineInput<C>(
  onAutoPath: boolean,
  existing: { credentials: C | null; paymentEnabled: boolean; accountCreate: boolean },
): { credentials: C | null; paymentEnabled: boolean; accountCreate: boolean } {
  if (!onAutoPath) return existing;
  return { credentials: null, paymentEnabled: false, accountCreate: false };
}
