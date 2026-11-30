import { stripLocalePrefix } from '~/i18n/navigation';
import { readConsent } from '~/lib/site/consent';
import type { EventProperties } from './events';
import { funnelViewForPath } from './funnel-views';
import { hasAnalyticsOptOut } from './opt-out';

/** The custom event's name in Meta Events Manager. */
export const META_HOMEPAGE_PRICING_CLICK = 'HomepagePricingClick';

export type SinkOutcome = 'sent' | 'no_consent' | 'not_configured' | 'not_loaded' | 'failed';
export type HomepagePricingClickReport = Record<'posthog' | 'google' | 'meta', SinkOutcome>;

type Tag = (...args: unknown[]) => void;

const PRIMARY_BUTTON = 0;
const MIDDLE_BUTTON = 1;

/**
 * The link of a tap through from a homepage to this site's pricing page, in any locale.
 * Null for any other click, and for one the page prevented. The browser sends a middle
 * click, which opens a new tab, as `auxclick`.
 */
export function homepagePricingLink(event: MouseEvent): HTMLAnchorElement | null {
  const opens = event.type === 'auxclick' ? MIDDLE_BUTTON : PRIMARY_BUTTON;
  if (event.defaultPrevented || event.button !== opens) return null;
  if (!(event.target instanceof Element)) return null;
  if (stripLocalePrefix(window.location.pathname) !== '/') return null;
  const link = event.target.closest('a[href]');
  if (!(link instanceof HTMLAnchorElement) || link.origin !== window.location.origin) return null;
  return funnelViewForPath(link.pathname) === 'pricing_viewed' ? link : null;
}

/** The choice is asked again for each sink: a tag can outlive it on a page that did not reload. */
function tell(send: (() => void) | null): SinkOutcome {
  if (readConsent() !== 'granted' || hasAnalyticsOptOut()) return 'no_consent';
  if (!send) return 'not_loaded';
  try {
    send();
    return 'sent';
  } catch {
    // A tag is another company's code. What it throws must not reach the tap.
    return 'failed';
  }
}

/** One tap, to each sink that is loaded. Nothing is awaited. */
export function reportHomepagePricingClick({
  link,
  sendTo,
  capture,
}: {
  link: HTMLAnchorElement;
  /** Null sends nothing to Google (homepage-pricing-click-env.ts says so in the log). */
  sendTo: string | null;
  /** Null until the PostHog client has loaded. */
  capture: ((properties: EventProperties) => void) | null;
}): HomepagePricingClickReport {
  const { gtag, fbq } = window as Window & { gtag?: Tag; fbq?: Tag };
  const placement = link.dataset.ctaPlacement;
  return {
    posthog: tell(capture && (() => capture(placement ? { cta_placement: placement } : {}))),
    google: sendTo
      ? tell(gtag ? () => gtag('event', 'conversion', { send_to: sendTo }) : null)
      : 'not_configured',
    meta: tell(fbq ? () => fbq('trackCustom', META_HOMEPAGE_PRICING_CLICK) : null),
  };
}
