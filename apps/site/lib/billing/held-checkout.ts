import { createHmac, timingSafeEqual } from 'node:crypto';
import { cookieValue } from './ads-context';
import { stripeHostedCheckoutUrl } from './direct-checkout';

/**
 * ONE_OPEN_CHECKOUT_ENABLED on this site. A /pricing buyer has no account, so the browser
 * is the buyer until the code after payment names a family: it holds the session it opened
 * in a cookie, and the next tap gets that session back, or has it expired in Stripe before
 * a new one is made. A session id is public (Meta receives it), so the cookie is signed
 * and only the browser it was set on can name that session here. Two tabs tapped before
 * either answer arrives still open two sessions; the confirmation after payment is what
 * catches the second one (apps/web, lib/billing/one-open-checkout.ts).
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
const SESSIONS = 'https://api.stripe.com/v1/checkout/sessions';

/** The webhook's live set, and `incomplete`, whose first payment may yet go through. */
const PAID_OR_PENDING = new Set(['active', 'trialing', 'past_due', 'incomplete']);

export type HeldCheckout =
  | { status: 'none' }
  /** Still payable, at this tap's price, in its language, and carrying nothing it would not send. */
  | { status: 'open'; url: string }
  | { status: 'paid'; sessionId: string }
  /** Stripe would not read or expire it, so it may still be payable. */
  | { status: 'unsettled' };

/** The label keeps this from being a signature for any other use of the Stripe key. */
function signature(sessionId: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${HELD_COOKIE}:${sessionId}`).digest();
}

export function heldCheckoutCookie(sessionId: string, secret: string): string {
  const signed = `${sessionId}.${signature(sessionId, secret).toString('base64url')}`;
  return `${HELD_COOKIE}=${signed}; Path=${HELD_COOKIE_PATH}; Max-Age=${HELD_COOKIE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

function heldSessionId(cookieHeader: string | null, secret: string): string | null {
  const [sessionId, given] = cookieValue(cookieHeader, HELD_COOKIE)?.split('.') ?? [];
  if (!sessionId || !given) return null;
  const expected = signature(sessionId, secret);
  const provided = Buffer.from(given, 'base64url');
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return null;
  return sessionId;
}

interface StripeSession {
  status?: unknown;
  url?: unknown;
  metadata?: Record<string, unknown> | null;
  line_items?: { data?: Array<{ price?: { id?: unknown } | null }> };
  subscription?: unknown;
  custom_text?: { submit?: { message?: unknown } | null };
}

/** Settles the session this browser holds, so that at most one it knows of can be paid. */
export async function settleHeldCheckout(
  cookieHeader: string | null,
  /** What this tap would create. */
  form: URLSearchParams,
  secret: string,
): Promise<HeldCheckout> {
  const sessionId = heldSessionId(cookieHeader, secret);
  if (!sessionId) return { status: 'none' };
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
    const samePrice = session.line_items?.data?.[0]?.price?.id === form.get('line_items[0][price]');
    // The only text on the session that Stripe does not translate.
    const sameLanguage =
      session.custom_text?.submit?.message === form.get('custom_text[submit][message]');
    // A visitor who has refused measurement since sends none of its ids, and Stripe would
    // hand the ones on this session to Meta and PostHog when it is paid. ph_fallback_id
    // is this server's person key for a click with no browser id. It is not one of those.
    const carriesMore = Object.keys(session.metadata).some(
      (key) => key !== 'ph_fallback_id' && !form.has(`metadata[${key}]`),
    );
    if (url && samePrice && sameLanguage && !carriesMore) return { status: 'open', url };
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
