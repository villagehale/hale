import type { CheckoutIds } from '~/lib/analytics/checkout-ids';
import { writeCheckoutIds } from '~/lib/analytics/checkout-ids';
import { fireMetaInitiateCheckout } from '~/lib/analytics/meta-browser';

/** Set on the consented click fetch. A plain navigation stays a 303. */
export const CHECKOUT_JSON_HEADER = 'x-hale-checkout';

/** The ids of that fetch. A GET has no body, and an address is kept in the browser's history. */
export const CHECKOUT_IDS_HEADER = 'x-hale-checkout-ids';

/** The body field that names one tap. Every request that tap sends carries the same value. */
export const CHECKOUT_TAP_FIELD = 'tap';

/** On a tap sent before the page's scripts were there (early-tap.ts). */
export const CHECKOUT_EARLY_FIELD = 'early';

/** On a sale button whose own click handler is attached. Until then early-tap.ts answers. */
export const TAP_READY_ATTRIBUTE = 'data-tap-ready';

function stripeCheckoutUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com') return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Fires InitiateCheckout for the created session, and returns the Stripe page to open. */
function fireCheckoutPixel(
  body: unknown,
  fbq: ((...args: unknown[]) => void) | undefined,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): string | null {
  const json = body as {
    url?: unknown;
    sessionId?: unknown;
    value?: unknown;
    currency?: unknown;
  };
  const url = stripeCheckoutUrl(json.url);
  const sessionId = typeof json.sessionId === 'string' ? json.sessionId : null;
  const currency = json.currency === 'CAD' || json.currency === 'USD' ? json.currency : null;
  const value = typeof json.value === 'number' ? json.value : null;
  if (url && sessionId && currency && value !== null) {
    fireMetaInitiateCheckout({ eventId: sessionId, value, currency }, fbq, storage);
  }
  return url;
}

/**
 * Consented click: create the session, fire InitiateCheckout with its id, then
 * go to Stripe. A failed fetch follows the link. That GET does not create a
 * session: only a tap, or a click that sent both PostHog ids, does.
 */
export async function openDirectCheckout(input: {
  href: string;
  ids: CheckoutIds | null;
  fbq: ((...args: unknown[]) => void) | undefined;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  fetchImpl?: typeof fetch;
  assign: (url: string) => void;
}): Promise<void> {
  try {
    const res = await (input.fetchImpl ?? fetch)(input.href, {
      headers: {
        accept: 'application/json',
        [CHECKOUT_JSON_HEADER]: 'json',
        ...(input.ids ? { [CHECKOUT_IDS_HEADER]: writeCheckoutIds(input.ids).toString() } : {}),
      },
      credentials: 'same-origin',
    });
    const url = fireCheckoutPixel(await res.json(), input.fbq, input.storage);
    if (url) {
      input.assign(url);
      return;
    }
  } catch {
    // The GET below does not create a session. The caller lands on pricing.
  }
  input.assign(input.href);
}

/** A second tap this soon is a double tap. A later one is a visitor whose page is stuck. */
export const REPEAT_TAP_MS = 2_000;

interface OpenTap {
  plan: string;
  href: string;
  id: string;
  /** Read once, at the tap: a retry must build the form Stripe already holds. */
  ids: CheckoutIds | null;
  at: number;
  request: AbortController;
}

let openTap: OpenTap | null = null;

/** Back from Stripe restores this page with its memory, and the next tap is a new one. */
function forgetOpenTap(): void {
  openTap = null;
}

function newTapId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const random = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${Date.now()}${random}`;
}

/** What every request of one tap sends in its body. */
function tapBody(tap: OpenTap): URLSearchParams {
  const body = tap.ids ? writeCheckoutIds(tap.ids) : new URLSearchParams();
  body.set(CHECKOUT_TAP_FIELD, tap.id);
  return body;
}

/** A form post is a navigation, so the server's redirect opens Stripe and its errors show. */
function postTap(tap: OpenTap): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = tap.href;
  form.hidden = true;
  for (const [name, value] of tapBody(tap)) {
    const field = document.createElement('input');
    field.type = 'hidden';
    field.name = name;
    field.value = value;
    form.append(field);
  }
  document.body.append(form);
  form.submit();
}

/**
 * One tap on a sale button, as a POST. With the pixel, it asks for the session as
 * JSON so InitiateCheckout fires with its id. Without it, or when that answer does
 * not arrive, the same tap id is posted as a form and Stripe answers with the same
 * session. The last plan tapped is the one that opens.
 */
export async function openCheckoutOnTap(input: {
  plan: string;
  href: string;
  /** Null unless the visitor allows measurement. */
  ids: CheckoutIds | null;
  /** Null unless the visitor consented and the pixel is loaded. */
  pixel: {
    fbq: (...args: unknown[]) => void;
    storage: Pick<Storage, 'getItem' | 'setItem'>;
  } | null;
}): Promise<void> {
  const now = Date.now();
  if (openTap?.plan === input.plan) {
    if (now - openTap.at < REPEAT_TAP_MS) return;
    openTap.at = now;
    openTap.request.abort();
    postTap(openTap);
    return;
  }
  openTap?.request.abort();
  const tap: OpenTap = {
    plan: input.plan,
    href: input.href,
    id: newTapId(),
    ids: input.ids,
    at: now,
    request: new AbortController(),
  };
  openTap = tap;
  window.addEventListener('pagehide', forgetOpenTap, { once: true });
  if (!input.pixel) {
    postTap(tap);
    return;
  }
  let url: string | null = null;
  try {
    const res = await fetch(tap.href, {
      method: 'POST',
      headers: { accept: 'application/json', [CHECKOUT_JSON_HEADER]: 'json' },
      body: tapBody(tap),
      credentials: 'same-origin',
      signal: tap.request.signal,
    });
    const body: unknown = await res.json();
    if (tap.request.signal.aborted) return;
    url = fireCheckoutPixel(body, input.pixel.fbq, input.pixel.storage);
  } catch {
    if (tap.request.signal.aborted) return;
    // The form post below carries the same tap, so Stripe answers with the same session.
  }
  if (url) window.location.assign(url);
  else postTap(tap);
}
