import { randomBytes } from 'node:crypto';
import { providerCredentialsEnabled } from '../credentials/flag';

/**
 * A site that requires mixed classes accepts this. The value is handed to the
 * credentials store and is not logged.
 */
export function generateSignupPassword(random: (n: number) => Buffer = randomBytes): string {
  return `A1!${random(24).toString('base64url')}`;
}

/**
 * The registration yes is the consent to create the account. A password is
 * generated only when it can be stored. `flag_off` means the credentials flag
 * is not exact true, so nothing is created.
 */
export async function storeGeneratedAccount(input: {
  parentSaidYes: boolean;
  credentialsEnabled?: boolean;
  save: (password: string) => Promise<{ ok: true } | { ok: false; reason: 'flag_off' | 'totp' }>;
  random?: (n: number) => Buffer;
}): Promise<{ ok: true } | { ok: false; reason: 'needs_yes' | 'flag_off' | 'totp' }> {
  if (!input.parentSaidYes) return { ok: false, reason: 'needs_yes' };
  const enabled = input.credentialsEnabled ?? providerCredentialsEnabled();
  if (!enabled) return { ok: false, reason: 'flag_off' };
  const password = generateSignupPassword(input.random);
  return input.save(password);
}
