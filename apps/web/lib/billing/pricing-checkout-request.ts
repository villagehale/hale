import { db } from '~/lib/db';
import { enforceRateLimit } from '~/lib/rate-limit/apply';
import { checkoutRefForSession } from './checkout-proof';
import { pricingCheckoutSessionId, pricingSessionIdForRef } from './pricing-checkout';

export const CHECKOUT_UNCACHED = { 'cache-control': 'private, no-store' };

/** Two 43-character nonces and their separator. */
const MAX_PRESENTED_PROOF = 87;

/**
 * Which payment the request is about: the session id, or the clean address's ref from a
 * browser that could not keep the cookie. Neither one is a proof.
 */
export async function pricingSessionFromBody(
  body: { sessionId?: unknown; ref?: unknown } | null,
): Promise<string | null> {
  return pricingCheckoutSessionId(body?.sessionId) ?? pricingSessionIdForRef(db(), body?.ref);
}

export function presentedProof(body: { proof?: unknown } | null): string | null {
  return typeof body?.proof === 'string' && body.proof.length <= MAX_PRESENTED_PROOF
    ? body.proof
    : null;
}

/** One try at naming the Stripe number without the proof. Refused when the limiter is down. */
export async function unprovenPhoneTryAllowed(sessionId: string): Promise<boolean> {
  const key = checkoutRefForSession(sessionId);
  return (await enforceRateLimit('checkout-unproven-phone', key, true)) === null;
}
