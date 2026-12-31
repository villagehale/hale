import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { httpsPagesIn } from '~/lib/format/link-shape';

/**
 * Shared checks for parent SMS. Tests run these on the bodies that actually
 * left a send door. Product code does not rewrite parent text from this file.
 *
 * Encodes the Dec 30 2026 bugs:
 * - a `[link-…]` find-ref placeholder in an outbound bubble
 * - a 24-hour clock like 18:45 with no AM/PM
 * - a `/l/` payment-handoff URL sharing a bubble, when URL own-bubble is lit
 * - a reply that says it is sending a link ("here's the link", "link below")
 *   with no URL in that bubble or the next one
 */

/** Same shape as `REF_MARKER` in activity-links.ts: `[link-` plus six hex digits. */
export const UNRESOLVED_FIND_REF = /\[\s*link-[0-9a-f]{6}\s*\]/i;

/**
 * Hours 13–23 are 24-hour clocks. 12-hour SMS uses 1–12 plus AM/PM.
 * Skip ISO instants (`T23:45`) so a stored timestamp is not read as a spoken time.
 */
const TWENTY_FOUR_HOUR = /(?<![\dT:])(?:1[3-9]|2[0-3]):[0-5]\d(?!\d)/g;

/** Hale payment-handoff and login cards use the `/l/<code>` path. */
const PAYMENT_HANDOFF_PATH = /^\/l\/[A-Za-z0-9_-]+$/;

/**
 * The reply claims a link is being sent now. "link above" points at a link
 * already in the thread, so it is not this claim.
 */
const SENDING_A_PAGE =
  /\b(?:here(?:'s| is) (?:the |a |your )?link|link (?:is )?below|the link if you want)\b/i;
const POINTS_AT_PRIOR_PAGE = /\blink above\b/i;

export function linkPlaceholdersIn(text: string): string[] {
  return text.match(new RegExp(UNRESOLVED_FIND_REF.source, 'gi')) ?? [];
}

export function twentyFourHourTimesIn(text: string): string[] {
  return text.match(TWENTY_FOUR_HOUR) ?? [];
}

export function paymentHandoffUrlIn(text: string): string | null {
  for (const token of text.split(/\s+/)) {
    const candidate = token.replace(/[.,;:!?)]+$/u, '');
    const href = absoluteHttpsUrl(candidate);
    if (!href) continue;
    try {
      if (PAYMENT_HANDOFF_PATH.test(new URL(href).pathname)) return href;
    } catch {
      // absoluteHttpsUrl already parsed it; a second parse failure is not a handoff URL.
    }
  }
  return null;
}

/** True when a `/l/` URL shares its bubble with any other text. */
export function paymentHandoffSharesBubble(bubble: string): boolean {
  const url = paymentHandoffUrlIn(bubble);
  if (!url) return false;
  return bubble.trim() !== url;
}

export function promisesLinkWithoutUrl(bubbles: readonly string[]): boolean {
  for (let i = 0; i < bubbles.length; i += 1) {
    const bubble = bubbles[i] ?? '';
    if (POINTS_AT_PRIOR_PAGE.test(bubble) || !SENDING_A_PAGE.test(bubble)) continue;
    const next = bubbles[i + 1] ?? '';
    if (httpsPagesIn(bubble).length === 0 && httpsPagesIn(next).length === 0) return true;
  }
  return false;
}

export interface ParentSmsGuardOptions {
  /**
   * Current `URL_OWN_BUBBLE_ENABLED` contract. Lit: a `/l/` URL is its own
   * bubble. Dark: a URL joined to its sentence by a line break stays one text.
   */
  urlOwnBubble: boolean;
}

export function parentSmsOutboundViolations(
  bubbles: readonly string[],
  options: ParentSmsGuardOptions,
): string[] {
  const problems: string[] = [];
  for (const bubble of bubbles) {
    for (const marker of linkPlaceholdersIn(bubble)) {
      problems.push(`link placeholder ${marker}`);
    }
    for (const clock of twentyFourHourTimesIn(bubble)) {
      problems.push(`24-hour time ${clock}`);
    }
    if (options.urlOwnBubble && paymentHandoffSharesBubble(bubble)) {
      problems.push('payment-handoff /l/ URL shares a bubble');
    }
  }
  if (promisesLinkWithoutUrl(bubbles)) {
    problems.push('link promised without a URL');
  }
  return problems;
}

/** Bodies Linq posted, from a fetch spy that recorded partner message POSTs. */
export function linqPostedBodies(
  calls: ReadonlyArray<readonly [unknown, RequestInit | undefined]>,
): string[] {
  const bodies: string[] = [];
  for (const [, init] of calls) {
    if (!init?.body) continue;
    try {
      const payload = JSON.parse(String(init.body)) as {
        message?: { parts?: Array<{ value?: string }>; text?: string };
        text?: string;
      };
      const part = payload.message?.parts?.[0]?.value;
      if (typeof part === 'string') bodies.push(part);
      else if (typeof payload.message?.text === 'string') bodies.push(payload.message.text);
      else if (typeof payload.text === 'string') bodies.push(payload.text);
    } catch {
      // A non-JSON body is not a parent text.
    }
  }
  return bodies;
}
