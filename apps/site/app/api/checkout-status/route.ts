import { CHECKOUT_REF_PARAM } from '@hale/types';
import { NextResponse } from 'next/server';
import { checkoutRefFrom, heldCheckout, presentedProof } from '~/lib/billing/checkout-cookie';
import {
  checkoutSuccessStatesEnabled,
  fetchCheckoutSessionFacts,
} from '~/lib/billing/checkout-success';

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * GET /api/checkout-status?checkout_ref=…
 *
 * What the pending success page polls; the session id and the proof come from the cookie.
 * Answers only whether the wait is over: the state itself, and any name on it, stay with
 * the page render.
 */
export async function GET(req: Request): Promise<Response> {
  if (!checkoutSuccessStatesEnabled()) {
    return new Response(null, { status: 404 });
  }
  const ref = checkoutRefFrom(new URL(req.url).searchParams.get(CHECKOUT_REF_PARAM));
  const held = ref ? heldCheckout(ref, req.headers.get('cookie')) : null;
  if (!held) {
    return NextResponse.json({ error: 'invalid_session' }, { status: 400, headers: NO_STORE });
  }
  const facts = await fetchCheckoutSessionFacts(held.sessionId, presentedProof(held));
  const settled = facts?.view !== undefined && facts.view.state !== 'pending';
  return NextResponse.json({ settled }, { status: 200, headers: NO_STORE });
}
