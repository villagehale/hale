import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CHECKOUT_PROOF_BYTES,
  CHECKOUT_PROOF_METADATA_KEY,
  CHECKOUT_PROOF_PATTERN,
  CHECKOUT_PROOF_SEPARATOR,
  CHECKOUT_REF_LENGTH,
} from '@hale/types';

const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function mintCheckoutProof(): { nonce: string; hash: string } {
  const nonce = randomBytes(CHECKOUT_PROOF_BYTES).toString('base64url');
  return { nonce, hash: sha256(nonce).toString('hex') };
}

export function checkoutRefForSession(sessionId: string): string {
  return sha256(sessionId).toString('hex').slice(0, CHECKOUT_REF_LENGTH);
}

/** The hash a Stripe session was created with. Null for a session older than proofs. */
export function checkoutProofHashFromMetadata(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const value = (metadata as Record<string, unknown>)[CHECKOUT_PROOF_METADATA_KEY];
  return typeof value === 'string' && SHA256_HEX.test(value) ? value : null;
}

/**
 * Whether the request holds the nonce this session was created with. A session with no
 * stored hash is never proven. Up to two nonces are presented together; either may match.
 */
export function checkoutProofMatches(storedHash: string | null, presented: string | null): boolean {
  if (!presented) return false;
  const stored = storedHash ? Buffer.from(storedHash, 'hex') : null;
  const proven =
    stored !== null &&
    presented
      .split(CHECKOUT_PROOF_SEPARATOR, 2)
      .some(
        (nonce) => CHECKOUT_PROOF_PATTERN.test(nonce) && timingSafeEqual(sha256(nonce), stored),
      );
  if (!proven) console.warn({ event: 'checkout_proof_mismatch' }, 'pricing checkout');
  return proven;
}
