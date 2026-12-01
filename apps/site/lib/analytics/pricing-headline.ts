import {
  PRICING_HEADLINES,
  PRICING_HEADLINE_PROPERTY,
  type PricingHeadline,
  pricingHeadline,
} from '@hale/types';

/** Where the headline this tab was shown is kept, as the card code is (source-code.ts). */
export const PRICING_HEADLINE_STORAGE_KEY = 'hale.pricing_headline';

/** Set once this tab's exposure has been sent. */
export const PRICING_HEADLINE_EXPOSED_KEY = 'hale.pricing_headline_exposed';

/** On the headline while the test runs: which one it is. */
export const PRICING_HEADLINE_ATTRIBUTE = 'data-pricing-headline';

/**
 * A visitor who comes back to /pricing in the same tab reads the headline they read before,
 * whatever this drawing of the page picked. Inline and right behind the hero, so the page is
 * not painted before it. Storage the browser refuses leaves the one on the page.
 */
export function pricingHeadlineScript(lines: Record<PricingHeadline, string>): string {
  const data = JSON.stringify(lines).replace(/</g, '\\u003c');
  return `(function (lines) {
  var heading = document.querySelector('[${PRICING_HEADLINE_ATTRIBUTE}]');
  if (!heading) return;
  try {
    var kept = sessionStorage.getItem('${PRICING_HEADLINE_STORAGE_KEY}');
    if (${JSON.stringify(PRICING_HEADLINES)}.indexOf(kept) < 0) {
      sessionStorage.setItem('${PRICING_HEADLINE_STORAGE_KEY}', heading.getAttribute('${PRICING_HEADLINE_ATTRIBUTE}'));
    } else {
      heading.textContent = lines[kept];
      heading.setAttribute('${PRICING_HEADLINE_ATTRIBUTE}', kept);
    }
  } catch (refused) {}
})(${data});`;
}

/** The same for a page React draws again, such as one it could not hydrate. */
export function keepPricingHeadline(drew: PricingHeadline): PricingHeadline {
  try {
    const kept = pricingHeadline(window.sessionStorage.getItem(PRICING_HEADLINE_STORAGE_KEY));
    if (kept) return kept;
    window.sessionStorage.setItem(PRICING_HEADLINE_STORAGE_KEY, drew);
  } catch {
    return drew;
  }
  return drew;
}

/** The headline this visitor was shown: the one on this page, or else the one this tab keeps. */
export function shownPricingHeadline(): PricingHeadline | null {
  if (typeof document === 'undefined') return null;
  const heading = document.querySelector(`[${PRICING_HEADLINE_ATTRIBUTE}]`);
  if (heading) return pricingHeadline(heading.getAttribute(PRICING_HEADLINE_ATTRIBUTE));
  try {
    return pricingHeadline(window.sessionStorage.getItem(PRICING_HEADLINE_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * Whether this tab's exposure is still to be sent, marking it sent. A browser that refuses
 * storage keeps no headline either, so each page it draws is its own assignment.
 */
export function claimPricingHeadlineExposure(): boolean {
  try {
    if (window.sessionStorage.getItem(PRICING_HEADLINE_EXPOSED_KEY)) return false;
    window.sessionStorage.setItem(PRICING_HEADLINE_EXPOSED_KEY, '1');
  } catch {
    return true;
  }
  return true;
}

/**
 * The headline this visitor was shown, on every event they send, and nothing else under that
 * name. The browser's client evaluates the flag too, for an id that dies with the page, and
 * writes that answer on each event: it is not what the visitor read.
 */
export function withShownPricingHeadline<T extends { properties?: unknown } | null>(event: T): T {
  if (!event) return event;
  const { [PRICING_HEADLINE_PROPERTY]: evaluated, ...properties } = (event.properties ??
    {}) as Record<string, unknown>;
  void evaluated;
  const shown = shownPricingHeadline();
  return {
    ...event,
    properties: shown ? { ...properties, [PRICING_HEADLINE_PROPERTY]: shown } : properties,
  };
}
