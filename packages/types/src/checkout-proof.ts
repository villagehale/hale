/**
 * What apps/site and apps/web share about a checkout's proof. A Checkout Session id is
 * not a secret: it is the purchase id Google and Meta receive. The browser that started
 * or returned from the checkout also holds a random nonce, and Stripe's session metadata
 * holds that nonce's SHA-256 (lowercase hex, over its UTF-8 bytes).
 */
export const CHECKOUT_PROOF_METADATA_KEY = 'checkout_proof_sha256';

/** Carries the nonces from the site's server to hale-web. Never a URL. */
export const CHECKOUT_PROOF_HEADER = 'x-hale-checkout-proof';

/** In a family checkout's return URL only, until the site's middleware takes it out. */
export const CHECKOUT_PROOF_PARAM = 'checkout_proof';

/** 32 random bytes, base64url. */
export const CHECKOUT_PROOF_BYTES = 32;
export const CHECKOUT_PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A browser can hold two nonces for one session: from its start and from its return URL. */
export const CHECKOUT_PROOF_SEPARATOR = '.';

/**
 * The first 32 hex characters of the session id's SHA-256. The only checkout identifier a
 * page URL, rendered HTML or a client prop may carry. It unlocks nothing by itself.
 */
export const CHECKOUT_REF_PARAM = 'checkout_ref';
export const CHECKOUT_REF_LENGTH = 32;
export const CHECKOUT_REF_PATTERN = /^[0-9a-f]{32}$/;

/** Bounded: the site puts a matching id from the address into a cookie. */
export const CHECKOUT_SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]{1,250}$/;
