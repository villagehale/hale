import { NextResponse } from 'next/server';
import { sendPricingCheckoutCode } from '~/lib/billing/pricing-checkout';
import {
  CHECKOUT_UNCACHED,
  presentedProof,
  pricingSessionFromBody,
  unprovenPhoneTryAllowed,
} from '~/lib/billing/pricing-checkout-request';
import { retrievePricingCheckoutSnapshot } from '~/lib/billing/pricing-checkout-stripe';
import { createOtpSender } from '~/lib/channels/otp-sender';
import { db } from '~/lib/db';

export const dynamic = 'force-dynamic';

/**
 * The success page calls this once. With the browser's proof: a live code is not
 * sent again, and the phone in the body is the Stripe number, for the field on that
 * page only. Without it: nothing is sent and no phone is told.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    const body = await readBody(request);
    const sessionId = await pricingSessionFromBody(body);
    if (!sessionId)
      return NextResponse.json(
        { direct: false, status: 'no_payment' },
        { status: 400, headers: CHECKOUT_UNCACHED },
      );
    const result = await sendPricingCheckoutCode(db(), {
      sessionId,
      proof: presentedProof(body),
      unprovenPhoneTryAllowed,
      now: new Date(),
      sender: createOtpSender(),
      retrieve: retriever(),
    });
    return NextResponse.json(result, { headers: CHECKOUT_UNCACHED });
  } catch (err) {
    console.warn(
      { event: 'pricing_checkout_open_failed', name: err instanceof Error ? err.name : 'unknown' },
      'pricing checkout',
    );
    return NextResponse.json(
      { direct: false, status: 'send_failed' },
      { status: 500, headers: CHECKOUT_UNCACHED },
    );
  }
}

function retriever():
  | ((sessionId: string) => ReturnType<typeof retrievePricingCheckoutSnapshot>)
  | undefined {
  const secret = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secret) return undefined;
  return (sessionId) => retrievePricingCheckoutSnapshot(sessionId, secret);
}

type PricingOpenBody = { sessionId?: unknown; ref?: unknown; proof?: unknown };

async function readBody(request: Request): Promise<PricingOpenBody | null> {
  const text = await request.text();
  if (text.length > 2000) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as PricingOpenBody) : null;
  } catch {
    return null;
  }
}
