import { isEnabled } from '@hale/flags';

/**
 * VIL-777. A 1:1 iMessage text from an Apple ID email gets a reply. Exactly `true`. Off,
 * the sender is ignored as `email_handle` and nothing is read or written for it.
 */
export const EMAIL_HANDLE_INTAKE_ENV = 'EMAIL_HANDLE_INTAKE_ENABLED';

export function emailHandleIntakeEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('email-handle-intake', undefined, env);
}
