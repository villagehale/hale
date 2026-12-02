import { CHECKOUT_PROOF_PARAM, CHECKOUT_REF_PARAM } from '@hale/types';
import { type NextRequest, NextResponse } from 'next/server';
import { routing } from '~/i18n/routing';
import {
  type HeldCheckout,
  checkoutProofFrom,
  checkoutRef,
  checkoutSessionIdFrom,
  checkoutSetCookies,
  heldCheckout,
} from './checkout-cookie';
import { openPricingCheckout } from './pricing-checkout-open';

const SUCCESS_PATH = new RegExp(`^(/(${routing.locales.join('|')}))?/checkout/success/?$`);
const SESSION_ID_PARAM = 'session_id';
/** A buyer waits for this at most, and only when the browser shows no proof. */
const STORE_PAYMENT_TIMEOUT_MS = 4_000;

/**
 * Stripe's return. The session id leaves the address before any page script runs: it
 * moves into the cookie, and the page is named by a ref that unlocks nothing. Null when
 * this request is not that return.
 */
export async function checkoutReturnRedirect(request: NextRequest): Promise<Response | null> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const url = request.nextUrl.clone();
  if (!SUCCESS_PATH.test(url.pathname)) return null;
  const sessionId = url.searchParams
    .getAll(SESSION_ID_PARAM)
    .map((value) => checkoutSessionIdFrom(value.trim()))
    .find((id) => id !== null);
  if (!sessionId) return null;

  const ref = await checkoutRef(sessionId);
  const before = heldCheckout(ref, request.headers.get('cookie'));
  const held: HeldCheckout = {
    sessionId,
    created: before?.created ?? null,
    returned:
      checkoutProofFrom(url.searchParams.get(CHECKOUT_PROOF_PARAM)) ?? before?.returned ?? null,
  };
  if (!held.created && !held.returned) await storePayment(sessionId);

  url.searchParams.delete(SESSION_ID_PARAM);
  url.searchParams.delete(CHECKOUT_PROOF_PARAM);
  url.searchParams.set(CHECKOUT_REF_PARAM, ref);
  const response = NextResponse.redirect(url, 307);
  response.headers.set('cache-control', 'no-store');
  for (const cookie of await checkoutSetCookies(held)) {
    response.headers.append('set-cookie', cookie);
  }
  return response;
}

/**
 * A browser that keeps no cookie reaches the page with the ref alone, and hale-web can
 * find only a stored payment by it. Unproven, so this sends no text and reads no phone.
 */
async function storePayment(sessionId: string): Promise<void> {
  await openPricingCheckout({ sessionId, proof: null }, undefined, (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(STORE_PAYMENT_TIMEOUT_MS) }),
  );
}
