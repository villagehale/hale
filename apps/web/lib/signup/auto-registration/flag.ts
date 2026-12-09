import { isEnabled, parseAllowlist } from '@hale/flags';

/** Catalog flag. Exact `true`, env-only, default off. */
export const AUTO_REGISTRATION_ENABLED_ENV = 'AUTO_REGISTRATION_ENABLED';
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

/**
 * A provider's "staff will approve the account" mail parks the signup instead of
 * the activation-link timeout. Exact `true`, env-only, default off.
 */
export const SIGNUP_PENDING_APPROVAL_ENABLED_ENV = 'SIGNUP_PENDING_APPROVAL_ENABLED';

export function pendingApprovalEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('signup-pending-approval', undefined, env);
}

export function usRealTownSet(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    [...parseAllowlist(env, AUTO_REGISTRATION_US_TOWNS_ENV)]
      .map(foldTown)
      .filter((town) => town.length > 0),
  );
}

/**
 * On the auto path Hale may use a stored login and may create an account when
 * there is none. `creatingAccount` keeps account creation on after the generated
 * password is stored, so the browser can type it. Payment stays off: the parent
 * taps to pay. Off the auto path the caller's values pass through unchanged.
 */
export function autoRegistrationEngineInput<C>(
  onAutoPath: boolean,
  existing: {
    credentials: C | null;
    paymentEnabled: boolean;
    accountCreate: boolean;
    creatingAccount?: boolean;
  },
): { credentials: C | null; paymentEnabled: boolean; accountCreate: boolean } {
  if (!onAutoPath) return existing;
  return {
    credentials: existing.credentials,
    paymentEnabled: false,
    accountCreate:
      existing.accountCreate &&
      (existing.credentials === null || existing.creatingAccount === true),
  };
}
