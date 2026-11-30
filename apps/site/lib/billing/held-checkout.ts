import { cookieValue } from './ads-context';
import { stripeHostedCheckoutUrl } from './direct-checkout';

/**
 * ONE_OPEN_CHECKOUT_ENABLED on this site. A /pricing buyer has no account, so the browser
 * is the buyer until the code after payment names a family: it holds the session it opened
 * in a cookie, and the next tap gets that session back, or has it expired in Stripe before
 * a new one is made. Two tabs tapped before either answer arrives still open two sessions;
 * the confirmation after payment is what catches the second one (apps/web,
 * lib/billing/one-open-checkout.ts).
 */
export function oneOpenCheckoutEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.ONE_OPEN_CHECKOUT_ENABLED === 'true';
}

const HELD_COOKIE = 'hale_checkout_open';
/** Not `/`: this site proxies /ingest to PostHog with the visitor's cookies. */
const HELD_COOKIE_PATH = '/api/checkout';
/** A Checkout Session lives 24 hours. */
const HELD_COOKIE_SECONDS = 24 * 60 * 60;
const SESSION_ID = /^cs_[A-Za-z0-9_]+$/;
const SESSIONS = 'https://api.stripe.com/v1/checkout/sessions';

/** The webhook's live set, and `incomplete`, whose first payment may yet go through. */
const PAID_OR_PENDING = new Set(['active', 'trialing', 'past_due', 'incomplete']);

export type HeldCheckout =
  | { status: 'none' }
  /** Still payable, at the price this tap asks for. */
  | { status: 'open'; url: string }
  | { status: 'paid'; sessionId: string }
  /** Stripe would not read or expire it, so it may still be payable. */
  | { status: 'unsettled' };

export function heldCheckoutCookie(sessionId: string): string {
  return `${HELD_COOKIE}=${sessionId}; Path=${HELD_COOKIE_PATH}; Max-Age=${HELD_COOKIE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

interface StripeSession {
  status?: unknown;
  url?: unknown;
  metadata?: { source?: unknown } | null;
  line_items?: { data?: Array<{ price?: { id?: unknown } | null }> };
  subscription?: unknown;
}

/** Settles the session this browser holds, so that at most one it knows of can be paid. */
export async function settleHeldCheckout(
  cookieHeader: string | null,
  priceId: string,
  secret: string,
): Promise<HeldCheckout> {
  const sessionId = cookieValue(cookieHeader, HELD_COOKIE);
  if (!sessionId || !SESSION_ID.test(sessionId)) return { status: 'none' };
  try {
    const headers = { authorization: `Bearer ${secret}` };
    const read = await fetch(`${SESSIONS}/${sessionId}?expand[]=line_items`, {
      method: 'GET',
      headers,
    });
    if (read.status === 404) return { status: 'none' };
    if (!read.ok) return unsettled('read', read.status);
    const session = (await read.json()) as StripeSession;
    if (session.metadata?.source !== 'pricing_direct') return { status: 'none' };
    if (session.status === 'complete') {
      return (await subscriptionEnded(session.subscription, headers))
        ? { status: 'none' }
        : { status: 'paid', sessionId };
    }
    if (session.status !== 'open') return { status: 'none' };
    const url = stripeHostedCheckoutUrl(session.url);
    if (url && session.line_items?.data?.[0]?.price?.id === priceId) return { status: 'open', url };
    const expired = await fetch(`${SESSIONS}/${sessionId}/expire`, { method: 'POST', headers });
    return expired.ok ? { status: 'none' } : unsettled('expire', expired.status);
  } catch (err) {
    return unsettled('request', err instanceof Error ? err.name : 'unknown');
  }
}

function unsettled(step: string, detail: string | number): HeldCheckout {
  console.warn({ event: 'pricing_checkout_held_unsettled', step, detail }, 'pricing checkout');
  return { status: 'unsettled' };
}

/** A subscription that cannot be read counts as live. */
async function subscriptionEnded(
  subscriptionId: unknown,
  headers: Record<string, string>,
): Promise<boolean> {
  if (typeof subscriptionId !== 'string') return false;
  const read = await fetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    method: 'GET',
    headers,
  });
  if (!read.ok) return false;
  const { status } = (await read.json()) as { status?: unknown };
  return typeof status === 'string' && !PAID_OR_PENDING.has(status);
}
