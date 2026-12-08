import { CHECKOUT_PROOF_PARAM, CHECKOUT_REF_PARAM, isPartnerSourceCode } from '@hale/types';
import type { CaptureResult } from 'posthog-js';
import { SOURCE_CODE_STORAGE_KEY } from './source-code';

/**
 * Query and hash values that act as a key: the Stripe Checkout Session id on the success
 * page, and the app's texted-link tokens a referrer can carry. Same list as apps/web's
 * PostHog provider. A page whose URL holds one does not load PostHog at all (a first load
 * sends the URL in the flags request, past `before_send`); a later event that still names
 * one goes out with a placeholder.
 */
const SECRET_PARAMS = [
  'session_id',
  CHECKOUT_PROOF_PARAM,
  't',
  'token',
  'sig',
  'u',
  'code',
  'state',
  'email',
];
/**
 * The clean success address. It unlocks nothing, so Google and Meta may see it and report
 * the purchase. PostHog stays off: that page can show the buyer's phone, and PostHog
 * records pages.
 */
const POSTHOG_SECRET_PARAMS = [...SECRET_PARAMS, CHECKOUT_REF_PARAM];
const SECRET_QUERY = new RegExp(
  `([?&#]|%3F|%26|%23)(${POSTHOG_SECRET_PARAMS.join('|')})(=|%3D)[^&#"'\\\\\\s]*`,
  'gi',
);

/**
 * A co-parent join tag (`/text?s=join-…`, apps/web lib/channel/join/code.ts): whoever
 * redeems it is seated on the family. It travels where a card code does, so it is known by
 * its shape and not by the name of its parameter.
 */
const JOIN_TAG = '(join(?:-|%2D))[0-9a-f]{32}';
const HAS_JOIN_TAG = new RegExp(JOIN_TAG, 'i');
const EVERY_JOIN_TAG = new RegExp(JOIN_TAG, 'gi');

/**
 * `code` is an OAuth secret and also the partner flip-pack's source param.
 * It is not a secret only when every value, folded to lowercase, is a partner
 * code in `SOURCE_VENUES`. A short authorization code still is.
 */
function paramIsSecret(name: string, params: URLSearchParams): boolean {
  const values = params.getAll(name);
  if (values.length === 0) return false;
  if (name !== 'code') return true;
  return values.some((value) => !isPartnerSourceCode(value.toLowerCase()));
}

/** True when a query string or hash (with or without its leading `?` or `#`) holds a secret. */
export function hasSecretQuery(search: string): boolean {
  const params = new URLSearchParams(search.replace(/^[?#]/, ''));
  return (
    SECRET_PARAMS.some((name) => paramIsSecret(name, params)) ||
    HAS_JOIN_TAG.test(params.toString())
  );
}

/**
 * Every "Text Hale" link of a tab that a join link opened carries its tag, on later pages
 * too, and Meta's pixel reports where a clicked link goes.
 */
function tabHoldsJoinTag(): boolean {
  try {
    return HAS_JOIN_TAG.test(window.sessionStorage.getItem(SOURCE_CODE_STORAGE_KEY) ?? '');
  } catch {
    // A browser that refuses storage remembers no tag, so no later link carries one.
    return false;
  }
}

/**
 * True when a tag on this page could report a key: in its address, in the address of the
 * page of this site it was reached from, or in its links. Another site's address is not
 * ours to judge, and an ad network's redirect uses these parameter names.
 */
export function pageHoldsSecret(): boolean {
  if (typeof window === 'undefined') return false;
  const { search, hash, origin } = window.location;
  if (hasSecretQuery(search) || hasSecretQuery(hash) || tabHoldsJoinTag()) return true;
  if (!URL.canParse(document.referrer)) return false;
  const from = new URL(document.referrer);
  return from.origin === origin && hasSecretQuery(from.search);
}

/** What PostHog refuses to load on: every secret, and the clean success address. */
export function hasPosthogSecretQuery(search: string): boolean {
  const params = new URLSearchParams(search.replace(/^[?#]/, ''));
  return POSTHOG_SECRET_PARAMS.some((name) => paramIsSecret(name, params));
}

function redact<T>(value: T): T {
  if (typeof value === 'string') {
    return value
      .replace(SECRET_QUERY, '$1$2$3[redacted]')
      .replace(EVERY_JOIN_TAG, '$1[redacted]') as T;
  }
  if (Array.isArray(value)) return value.map(redact) as T;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [redact(key), redact(inner)]),
    ) as T;
  }
  return value;
}

export function redactSecretEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event) return null;
  return {
    ...event,
    properties: redact(event.properties),
    ...(event.$set ? { $set: redact(event.$set) } : {}),
    ...(event.$set_once ? { $set_once: redact(event.$set_once) } : {}),
  };
}
