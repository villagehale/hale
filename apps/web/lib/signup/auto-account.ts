import type { Database } from '@hale/db';
import { storeGeneratedAccount } from './auto-registration/account';
import { saveProviderCredentials } from './credentials/store';

/**
 * Stores a generated password for a site account after the parent said yes.
 * The password is not logged. `flag_off` means the credentials flag is not
 * exact true, so no account is created.
 */
export async function saveGeneratedSignupAccount(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    username: string;
    parentSaidYes: boolean;
    now: Date;
  },
): Promise<
  { ok: true } | { ok: false; reason: 'needs_yes' | 'flag_off' | 'totp' | 'needs_email' }
> {
  const username = input.username.trim();
  if (!username) return { ok: false, reason: 'needs_email' };
  return storeGeneratedAccount({
    parentSaidYes: input.parentSaidYes,
    save: (password) =>
      saveProviderCredentials(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        providerHost: input.providerHost,
        username,
        password,
        now: input.now,
      }),
  });
}
