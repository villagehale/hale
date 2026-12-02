import { createHash } from 'node:crypto';
import type { Database } from '@hale/db';
import { sendPricingCheckoutCode, verifyPricingCheckoutCode } from '~/lib/billing/pricing-checkout';

/**
 * The browser that started a /pricing checkout, for tests that are about something else:
 * its proof matches the hash stored with the session, so the routes' unproven-caller path
 * (a phone the caller has to name) stays in the routes' own tests.
 */
export const BUYER_PROOF = 'p'.repeat(43);
export const BUYER_PROOF_HASH = createHash('sha256').update(BUYER_PROOF).digest('hex');

const buyer = {
  proof: BUYER_PROOF,
  unprovenPhoneTryAllowed: async (): Promise<boolean> => {
    throw new Error('a proven request named no phone');
  },
};

type BuyerInput<T> = Omit<T, keyof typeof buyer>;

export function sendAsBuyer(
  database: Database,
  input: BuyerInput<Parameters<typeof sendPricingCheckoutCode>[1]>,
) {
  return sendPricingCheckoutCode(database, { ...buyer, ...input });
}

export function verifyAsBuyer(
  database: Database,
  input: BuyerInput<Parameters<typeof verifyPricingCheckoutCode>[1]>,
  deps?: Parameters<typeof verifyPricingCheckoutCode>[2],
) {
  return verifyPricingCheckoutCode(database, { ...buyer, ...input }, deps);
}
