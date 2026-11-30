import { fireMetaInitiateCheckout } from '~/lib/analytics/meta-browser';

/** Set on the consented click fetch. A plain navigation stays a 303. */
export const CHECKOUT_JSON_HEADER = 'x-hale-checkout';

/** The body field that names one tap. Every request that tap sends carries the same value. */
export const CHECKOUT_TAP_FIELD = 'tap';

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
 * go to Stripe. Without the pixel, the caller follows the link and the server
 * still sends CAPI on that GET. A failed fetch falls back to the same GET.
 */
export async function openDirectCheckout(input: {
  href: string;
  fbq: ((...args: unknown[]) => void) | undefined;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  fetchImpl?: typeof fetch;
  assign: (url: string) => void;
}): Promise<void> {
  try {
    const res = await (input.fetchImpl ?? fetch)(input.href, {
      headers: { accept: 'application/json', [CHECKOUT_JSON_HEADER]: 'json' },
      credentials: 'same-origin',
    });
    const url = fireCheckoutPixel(await res.json(), input.fbq, input.storage);
    if (url) {
      input.assign(url);
      return;
    }
  } catch {
    // The GET below still creates one session.
  }
  input.assign(input.href);
}

/** A second tap this soon is a double tap. A later one is a visitor whose page is stuck. */
const REPEAT_TAP_MS = 2_000;

interface OpenTap {
  plan: string;
  href: string;
  id: string;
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

/** A form post is a navigation, so the server's redirect opens Stripe and its errors show. */
function postTap(tap: OpenTap): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = tap.href;
  form.hidden = true;
  const field = document.createElement('input');
  field.type = 'hidden';
  field.name = CHECKOUT_TAP_FIELD;
  field.value = tap.id;
  form.append(field);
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
      body: new URLSearchParams({ [CHECKOUT_TAP_FIELD]: tap.id }),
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
