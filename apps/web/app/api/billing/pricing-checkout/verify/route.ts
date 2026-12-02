import { NextResponse } from 'next/server';
import { endDuplicateSubscription } from '~/lib/billing/duplicate-purchase';
import { rememberStripeCustomer, verifyPricingCheckoutCode } from '~/lib/billing/pricing-checkout';
import {
  CHECKOUT_UNCACHED,
  presentedProof,
  pricingSessionFromBody,
  unprovenPhoneTryAllowed,
} from '~/lib/billing/pricing-checkout-request';
import { annotatePricingSubscription } from '~/lib/billing/pricing-checkout-stripe';
import { db } from '~/lib/db';

export const dynamic = 'force-dynamic';

/**
 * Verifies the code for this session. The bound number is the one stored with
 * the code, and without the browser's proof it can only be the one Stripe collected,
 * which the caller has to name before a guess counts. A later invoice can find the family only if the subscription
 * metadata patch lands; a failed patch leaves the bind in place, and a later change
 * or end of the subscription finds the family without it (withBoundFamily).
 * A duplicate's subscription is asked to end after the bind has committed, never before: its
 * end would stamp the unbound purchase, and the code would then bind nothing. An ask that
 * fails is the failure-page cron's (duplicate-purchase.ts).
 */
export async function POST(request: Request): Promise<Response> {
  try {
    const body = await readBody(request);
    const sessionId = await pricingSessionFromBody(body);
    if (!sessionId) {
      return NextResponse.json(
        { status: 'no_payment' },
        { status: 400, headers: CHECKOUT_UNCACHED },
      );
    }
    const code = typeof body?.code === 'string' ? body.code.slice(0, 12) : '';
    if (!code) {
      return NextResponse.json(
        { status: 'wrong_code' },
        { status: 400, headers: CHECKOUT_UNCACHED },
      );
    }
    const result = await verifyPricingCheckoutCode(db(), {
      sessionId,
      code,
      proof: presentedProof(body),
      unprovenPhoneTryAllowed,
      phone: typeof body?.phone === 'string' ? body.phone.slice(0, 24) : null,
      now: new Date(),
    });
    const secret = process.env.STRIPE_SECRET_KEY?.trim() ?? '';
    if (result.status === 'verified' && result.familyId) {
      await rememberStripeCustomer(db(), result.familyId, result.customerId, result.subscriptionId);
      if (secret && result.subscriptionId) {
        try {
          await annotatePricingSubscription(secret, result.subscriptionId, result.familyId);
        } catch (err) {
          console.warn(
            {
              event: 'pricing_checkout_annotate_failed',
              name: err instanceof Error ? err.name : 'unknown',
            },
            'pricing checkout',
          );
        }
      }
    }
    if (result.status === 'already_subscribed' && result.familyId && result.subscriptionId) {
      const { familyId, subscriptionId } = result;
      try {
        await endDuplicateSubscription(db(), { familyId, subscriptionId });
      } catch (err) {
        console.warn(
          {
            event: 'pricing_checkout_cancel_failed',
            name: err instanceof Error ? err.name : 'unknown',
          },
          'pricing checkout',
        );
      }
    }
    return NextResponse.json(
      {
        status: result.status,
        ...(result.attemptsRemaining !== undefined
          ? { attemptsRemaining: result.attemptsRemaining }
          : {}),
      },
      { headers: CHECKOUT_UNCACHED },
    );
  } catch (err) {
    console.warn(
      {
        event: 'pricing_checkout_verify_failed',
        name: err instanceof Error ? err.name : 'unknown',
      },
      'pricing checkout',
    );
    return NextResponse.json({ status: 'no_pending' }, { status: 500, headers: CHECKOUT_UNCACHED });
  }
}

type PricingVerifyBody = {
  sessionId?: unknown;
  ref?: unknown;
  proof?: unknown;
  phone?: unknown;
  code?: unknown;
};

async function readBody(request: Request): Promise<PricingVerifyBody | null> {
  const text = await request.text();
  if (text.length > 2000) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as PricingVerifyBody) : null;
  } catch {
    return null;
  }
}
