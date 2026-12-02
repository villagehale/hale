import { createHash, randomUUID } from 'node:crypto';
import { parseAttribution, serializeAttribution } from '@hale/types';
import { localeHref } from '~/i18n/navigation';
import { type Locale, routing } from '~/i18n/routing';
import { type CheckoutIds, readCheckoutIds } from '~/lib/analytics/checkout-ids';
import {
  CHECKOUT_EARLY_FIELD,
  CHECKOUT_IDS_HEADER,
  CHECKOUT_JSON_HEADER,
  CHECKOUT_TAP_FIELD,
} from './checkout-client';
import { isCheckoutPrefetch } from './direct-checkout';

/**
 * A sale button opens Checkout with a tap. A GET of its link does not.
 *
 * VIL-782 put this behind CHECKOUT_NEEDS_TAP_ENABLED, default off, so a link
 * preview still created a session. The env is ignored: the tap path is always
 * on (VIL-903). The argument stays so callers that pass an env keep compiling.
 */
export function checkoutNeedsTapEnabled(
  _env: Record<string, string | undefined> = process.env,
): boolean {
  return true;
}

/** The tap's clock in milliseconds, then 32 random hex characters. */
const TAP_ID = /^(\d{13})[0-9a-f]{32}$/;

export interface CheckoutTap {
  /** Stripe answers every request that carries it with the same session. */
  idempotencyKey: string;
  /** A retry builds the same form as the tap, so nothing in it may read the clock again. */
  atMs: number;
  /** Null unless the visitor allows measurement. */
  ids: CheckoutIds | null;
  /** Sent before the page's scripts were there. */
  early: boolean;
}

/** A browser that sends no fetch metadata is judged by the tap id alone. */
function fromAnotherSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  return site !== null && site !== 'same-origin';
}

/** Null unless the sale button's script sent this POST. */
export async function checkoutTapFromRequest(request: Request): Promise<CheckoutTap | null> {
  if (fromAnotherSite(request)) return null;
  const fields = new URLSearchParams(await request.text());
  const id = fields.get(CHECKOUT_TAP_FIELD);
  const match = id ? TAP_ID.exec(id) : null;
  if (!match) return null;
  return {
    idempotencyKey: `pricing_checkout_${id}`,
    atMs: Number(match[1]),
    ids: readCheckoutIds(fields),
    early: fields.has(CHECKOUT_EARLY_FIELD),
  };
}

/** The ids of the consented fetch, which has no body. An address never carries them. */
export function idsOfConsentedFetch(request: Request): CheckoutIds | null {
  if (request.headers.get(CHECKOUT_JSON_HEADER) !== 'json') return null;
  return readCheckoutIds(new URLSearchParams(request.headers.get(CHECKOUT_IDS_HEADER) ?? ''));
}

/**
 * This server's own name for one checkout, the same for every request of a tap. It is on
 * the Stripe session and on the events of it, so they join without asking the browser.
 */
export function checkoutRefOf(tap: CheckoutTap | null): string {
  return tap
    ? createHash('sha256').update(tap.idempotencyKey).digest('hex').slice(0, 32)
    : randomUUID().replaceAll('-', '');
}

/**
 * The consented fetch of a page drawn before the flag went on. It is a GET, but a
 * link, a preview and a crawler cannot set this header.
 */
export function isOpenTabCheckout(request: Request): boolean {
  return (
    request.headers.get(CHECKOUT_JSON_HEADER) === 'json' &&
    !isCheckoutPrefetch(request) &&
    !fromAnotherSite(request)
  );
}

/** The URL is the only record of a visitor's language, so it is read off the page they left. */
export function localeOfReferer(request: Request, origin: string): Locale {
  const referer = request.headers.get('referer');
  const from = referer && URL.canParse(referer) ? new URL(referer) : null;
  const segment = from?.origin === origin ? from.pathname.split('/')[1] : undefined;
  return routing.locales.find((locale) => locale === segment) ?? routing.defaultLocale;
}

const PREVIEW_OVERRIDES = ['bf', 'bf_now', 'country'];

/** The pricing page, with nothing created. The visitor id and the card code stay off its URL. */
export function redirectToPricing(request: Request): Response {
  const url = new URL(request.url);
  const { source_code, ...attribution } = parseAttribution(url.searchParams);
  void source_code;
  const params = new URLSearchParams(serializeAttribution(attribution));
  if (process.env.VERCEL_ENV !== 'production') {
    for (const key of PREVIEW_OVERRIDES) {
      const value = url.searchParams.get(key);
      if (value) params.set(key, value);
    }
  }
  const path = localeHref(localeOfReferer(request, url.origin), '/pricing');
  const search = params.size > 0 ? `?${params}` : '';
  return new Response(null, {
    status: 303,
    headers: { location: `${url.origin}${path}${search}`, 'cache-control': 'no-store' },
  });
}

/** Stripe still answering this tap's first request. Six tries cover about two seconds. */
const IN_FLIGHT_STATUS = 409;
const IN_FLIGHT_TRIES = 6;
const IN_FLIGHT_WAIT_MS = 400;

export async function createStripeCheckoutSession(
  secret: string,
  form: URLSearchParams,
  tap: CheckoutTap | null,
): Promise<Response> {
  const send = () =>
    fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/x-www-form-urlencoded',
        ...(tap ? { 'idempotency-key': tap.idempotencyKey } : {}),
      },
      body: form.toString(),
    });
  let res = await send();
  for (let tries = 1; tap && res.status === IN_FLIGHT_STATUS && tries < IN_FLIGHT_TRIES; tries++) {
    await new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_WAIT_MS));
    res = await send();
  }
  return res;
}

/** Stripe already holds this tap's session and will not answer this request with it. */
export async function tapAlreadySpent(res: Response): Promise<boolean> {
  if (res.status !== IN_FLIGHT_STATUS && res.status !== 400) return false;
  const body = (await res.json()) as { error?: { type?: unknown } };
  return body.error?.type === 'idempotency_error';
}

/** A replay of a session an earlier request of the same tap created and recorded. */
export function isReplayedSession(res: Response): boolean {
  return res.headers.get('idempotent-replayed') === 'true';
}
