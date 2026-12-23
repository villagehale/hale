import type { Database } from '@hale/db';
import { storeGeneratedAccount } from './auto-registration/account';
import { readCredentialsForRun, saveProviderCredentials } from './credentials/store';

/**
 * True when this parent can decrypt a live saved login for the provider host.
 * The password is not returned.
 */
export async function readableSavedSignupLogin(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerHost: string;
    now: Date;
  },
): Promise<boolean> {
  const read = await readCredentialsForRun(database, input);
  return read.status === 'ready';
}

/**
 * Stores a generated password for a site account after the parent said yes.
 * The password is not logged. `flag_off` means the credentials flag is not
 * exact true, so no account is created. A saved login this parent can already
 * read is left as it is.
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
  if (await readableSavedSignupLogin(database, input)) return { ok: true };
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
