import { isEnabled } from '@hale/flags';

/**
 * VIL-556. Google's unverified app caps who can grant it. A callback error is not
 * always the parent saying no.
 *
 * Off unless GOOGLE_CONNECT_CAP_ENABLED is exactly `true`. Dark, any Google error,
 * and a return with no code, is still a decline. Lit, `access_denied` is the
 * decline. Any other error is unavailable: nothing is recorded as a decline, and
 * the parent is told in the thread. A missing code with no error stays a decline.
 * The 80-user page is the daily ops post, not this flag.
 */
export const GOOGLE_CONNECT_CAP_ENABLED_ENV = 'GOOGLE_CONNECT_CAP_ENABLED';

/** Exact `true`. A trailing newline stays off. */
export function googleConnectCapEnabled(): boolean {
  return isEnabled('google-connect-cap');
}

export type GoogleCallbackKind = 'proceed' | 'declined' | 'unavailable';

/** Google's `error` query value, or `unknown` when it is not a short token. */
export function googleOauthErrorCode(error: string | null): string {
  if (error && /^[a-z0-9_]{1,64}$/.test(error)) return error;
  return 'unknown';
}

/**
 * What this callback is. `error` and `code` are the query values. An empty string
 * is the same as absent.
 */
export function googleCallbackKind(input: {
  error: string | null;
  code: string | null;
}): GoogleCallbackKind {
  const error = input.error && input.error.length > 0 ? input.error : null;
  const code = input.code && input.code.length > 0 ? input.code : null;
  if (!googleConnectCapEnabled()) return error || !code ? 'declined' : 'proceed';
  if (error === 'access_denied') return 'declined';
  if (error) return 'unavailable';
  if (!code) return 'declined';
  return 'proceed';
}
