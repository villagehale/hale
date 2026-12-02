import {
  CHECKOUT_PROOF_BYTES,
  CHECKOUT_PROOF_PATTERN,
  CHECKOUT_PROOF_SEPARATOR,
  CHECKOUT_REF_LENGTH,
  CHECKOUT_REF_PATTERN,
  CHECKOUT_SESSION_ID_PATTERN,
} from '@hale/types';
import { routing } from '~/i18n/routing';
import { cookieValue } from './ads-context';

/**
 * Which checkout this browser holds, and how it proves it. WebCrypto only: the
 * middleware runs this too.
 *
 * One HttpOnly cookie per checkout, named by its public ref. The value is the session id
 * and up to two nonces: the one minted when this browser started the checkout, and the
 * one a family checkout's return URL carried. They are separate slots because only
 * hale-web can tell a right nonce from a wrong one, so neither may push the other out.
 */
export interface HeldCheckout {
  readonly sessionId: string;
  readonly created: string | null;
  readonly returned: string | null;
}

const COOKIE_PREFIX = 'hale_co_';
const COOKIE_MAX_AGE_SECONDS = 24 * 60 * 60;

/**
 * Not `/`: www proxies /ingest to PostHog with the visitor's cookies, so a site-wide
 * cookie would hand a third party the id and the nonce together.
 */
export const CHECKOUT_COOKIE_PATHS: readonly string[] = [
  '/checkout/success',
  ...routing.locales.map((locale) => `/${locale}/checkout/success`),
  '/api/checkout',
  '/api/checkout-status',
];

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Keeps a tap's nonce apart from anything else this key might sign. */
const TAP_PROOF_CONTEXT = 'hale checkout proof v1\0';

async function tapProofBytes(tapKey: string, secret: string): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const algorithm = { name: 'HMAC', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), algorithm, false, [
    'sign',
  ]);
  const data = encoder.encode(TAP_PROOF_CONTEXT + tapKey);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

/**
 * A tap that is sent again must post Stripe the same form, so its nonce comes from the tap.
 * It is keyed because the tap id is in the page and in Stripe's request log. Whoever posts
 * the tap again gets the same cookie, so the tap id is a bearer value: a POST body only,
 * never a URL, a log or analytics.
 */
export async function mintCheckoutProof(
  tapKey: string | null,
  secret: string,
): Promise<{ nonce: string; hash: string }> {
  const bytes = tapKey
    ? await tapProofBytes(tapKey, secret)
    : crypto.getRandomValues(new Uint8Array(CHECKOUT_PROOF_BYTES));
  const nonce = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
  return { nonce, hash: await sha256Hex(nonce) };
}

export async function checkoutRef(sessionId: string): Promise<string> {
  return (await sha256Hex(sessionId)).slice(0, CHECKOUT_REF_LENGTH);
}

export function checkoutRefFrom(value: unknown): string | null {
  return typeof value === 'string' && CHECKOUT_REF_PATTERN.test(value) ? value : null;
}

export function checkoutSessionIdFrom(value: unknown): string | null {
  return typeof value === 'string' && CHECKOUT_SESSION_ID_PATTERN.test(value) ? value : null;
}

export function checkoutProofFrom(value: unknown): string | null {
  return typeof value === 'string' && CHECKOUT_PROOF_PATTERN.test(value) ? value : null;
}

export function heldCheckout(
  ref: string,
  cookieHeader: string | null | undefined,
): HeldCheckout | null {
  const value = cookieValue(cookieHeader, `${COOKIE_PREFIX}${ref}`);
  const [id, created, returned] = value?.split(CHECKOUT_PROOF_SEPARATOR) ?? [];
  const sessionId = checkoutSessionIdFrom(id);
  if (!sessionId) return null;
  return {
    sessionId,
    created: checkoutProofFrom(created),
    returned: checkoutProofFrom(returned),
  };
}

/** Both nonces, for hale-web to compare. Null when this browser has none. */
export function presentedProof(held: HeldCheckout): string | null {
  const nonces = [held.created, held.returned].filter((nonce) => nonce !== null);
  return nonces.length > 0 ? nonces.join(CHECKOUT_PROOF_SEPARATOR) : null;
}

/** Set-Cookie values, one per path that may read it. */
export async function checkoutSetCookies(held: HeldCheckout): Promise<string[]> {
  const name = `${COOKIE_PREFIX}${await checkoutRef(held.sessionId)}`;
  const value = [held.sessionId, held.created ?? '', held.returned ?? ''].join(
    CHECKOUT_PROOF_SEPARATOR,
  );
  return CHECKOUT_COOKIE_PATHS.map(
    (path) =>
      `${name}=${value}; Path=${path}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
  );
}

/** What a browser request may tell hale-web about its checkout. `ref` alone proves nothing. */
export type CheckoutTarget = { sessionId: string; proof: string | null } | { ref: string };

/**
 * The checkout a page's POST names. A page loaded before this existed still posts the
 * session id; it resolves to the same cookie and is never forwarded on its own.
 */
export async function checkoutTargetFromBody(
  body: { checkoutRef?: unknown; sessionId?: unknown } | null,
  cookieHeader: string | null,
): Promise<CheckoutTarget | null> {
  const posted = checkoutSessionIdFrom(body?.sessionId);
  const ref = checkoutRefFrom(body?.checkoutRef) ?? (posted ? await checkoutRef(posted) : null);
  return ref ? checkoutTarget(ref, cookieHeader) : null;
}

export function checkoutTarget(
  ref: string,
  cookieHeader: string | null | undefined,
): CheckoutTarget {
  const held = heldCheckout(ref, cookieHeader);
  return held ? { sessionId: held.sessionId, proof: presentedProof(held) } : { ref };
}
