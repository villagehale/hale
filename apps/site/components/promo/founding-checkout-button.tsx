'use client';

import {
  type Attribution,
  mergeFirstTouch,
  parseAttribution,
  serializeAttribution,
} from '@hale/types';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ATTRIBUTION_STORAGE_KEY } from '~/lib/analytics/attribution';
import { useAnalytics, useConsentedIds } from '~/lib/analytics/posthog-provider';
import { readFirstTouchSourceCode } from '~/lib/analytics/source-code';
import {
  TAP_READY_ATTRIBUTE,
  openCheckoutOnTap,
  openDirectCheckout,
} from '~/lib/billing/checkout-client';
import { familyCheckoutPath } from '~/lib/billing/family-checkout';
import type { PromoPhase, PromoTier } from '~/lib/promo/holiday';
import { openingCheckoutLabel } from '~/lib/promo/promo-copy';
import { readConsent } from '~/lib/site/consent';

/**
 * Plus and Max go straight to Stripe Checkout on this site. The tier is in the
 * query. On tap, first-touch UTMs / gclid / fbclid / msclkid ride along, plus the
 * validated card code (the attribution reader drops `source_code` from the URL).
 * A consented PostHog distinct id and session id ride only when that client is
 * loaded, in the request's body or header: an address is kept in the browser's
 * history. No cookie is written here.
 */
export function pricingCheckoutPath(
  plan: PromoTier,
  interval: 'annual' | 'monthly' = 'annual',
): string {
  const base = `/api/checkout?tier=${plan}`;
  return interval === 'monthly' ? `${base}&interval=monthly` : base;
}

/**
 * Query string for /api/checkout, with no leading `?`. `source_code` comes only
 * from the validated card code, never from a `source_code` param on the landing
 * URL or in stored attribution.
 */
export function pricingCheckoutQuery(input: {
  stored: string | null;
  search?: string | null;
  sourceCode: string | null;
}): string {
  const remembered = dropSourceCode(parseAttribution(input.stored ?? undefined));
  const fromUrl = dropSourceCode(parseAttribution(input.search ?? undefined));
  const attribution = dropSourceCode(mergeFirstTouch(remembered, fromUrl));
  const code = parseAttribution({ source_code: input.sourceCode ?? undefined }).source_code;
  if (code) attribution.source_code = code;
  return serializeAttribution(attribution);
}

/** Card codes are not taken from a landing URL or from stored attribution under this name. */
function dropSourceCode(attribution: Attribution): Attribution {
  const { source_code, ...rest } = attribution;
  void source_code;
  return rest;
}

/** The checkout path, plus a query string that has no leading `?`. */
export function pricingCheckoutTarget(
  plan: PromoTier,
  query = '',
  interval: 'annual' | 'monthly' = 'annual',
): string {
  const href = pricingCheckoutPath(plan, interval);
  return query ? `${href}&${query}` : href;
}

/** Outside production the route honors `country`, so a Preview tap can open either price. */
function previewCountry(search: string): string {
  const country = new URLSearchParams(search).get('country');
  return country ? new URLSearchParams({ country }).toString() : '';
}

/** A second press this soon is a double tap. The same window the checkout call uses. */
const PRESS_GUARD_MS = 2_000;
/** If Stripe never takes the page, the spinner must not stay up. */
const OPEN_RESET_MS = 8_000;

function pageLocale(): 'en' | 'fr' | 'zh' {
  if (typeof document === 'undefined') return 'en';
  const lang = document.documentElement.lang;
  if (lang.startsWith('fr')) return 'fr';
  if (lang.startsWith('zh')) return 'zh';
  return 'en';
}

/** React calls this in the commit that attaches the click handler. */
function markTapReady(link: HTMLAnchorElement | null): void {
  link?.setAttribute(TAP_READY_ATTRIBUTE, '');
}

export interface FoundingCheckoutLinkProps {
  placement: string;
  phase: PromoPhase;
  currency: 'CAD' | 'USD';
  /** Which paid tier the visitor picked. It is the checkout query, and the analytics event. */
  plan: PromoTier;
  className?: string;
  /** Extra checkout query, such as a non-production clock. No leading `?`. */
  query?: string;
  /** Annual is the sale. Monthly uses the v2 monthly price. */
  interval?: 'annual' | 'monthly';
  /** After the cutoff, the Family checkout link. */
  family?: boolean;
  children: ReactNode;
}

/**
 * The sale button. A click is a POST. Following the link creates nothing.
 * Nothing on this site asks for a phone or an account first.
 */
export function FoundingCheckoutButton({
  placement,
  phase,
  currency,
  plan,
  className,
  query = '',
  interval = 'annual',
  family = false,
  children,
  needsTap,
}: FoundingCheckoutLinkProps & { needsTap: boolean }) {
  const capture = useAnalytics();
  const consentedIds = useConsentedIds();
  const familyHref = familyCheckoutPath(interval);
  const href = family
    ? query
      ? `${familyHref}&${query}`
      : familyHref
    : pricingCheckoutTarget(plan, query, interval);
  const tapPlan = family
    ? interval === 'monthly'
      ? 'family:monthly'
      : 'family'
    : interval === 'monthly'
      ? `${plan}:monthly`
      : plan;
  const openedAt = useRef(0);
  const resetTimer = useRef(0);
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    const onPageHide = () => {
      openedAt.current = 0;
    };
    const onPageShow = (event: Event) => {
      if (!('persisted' in event) || event.persisted !== true) return;
      window.clearTimeout(resetTimer.current);
      openedAt.current = 0;
      setOpening(false);
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.clearTimeout(resetTimer.current);
    };
  }, []);
  return (
    <a
      ref={needsTap ? markTapReady : undefined}
      href={href}
      rel="nofollow"
      className={className}
      data-cta="promo_cta_click"
      data-cta-placement={placement}
      data-opening={opening ? 'true' : undefined}
      aria-busy={opening ? true : undefined}
      onClick={(event) => {
        const now = Date.now();
        if (now - openedAt.current < PRESS_GUARD_MS) {
          event.preventDefault();
          return;
        }
        openedAt.current = now;
        setOpening(true);
        window.clearTimeout(resetTimer.current);
        resetTimer.current = window.setTimeout(() => {
          openedAt.current = 0;
          setOpening(false);
        }, OPEN_RESET_MS);
        capture('promo_cta_click', {
          cta_placement: placement,
          promo_phase: phase,
          currency,
          plan: family ? 'family' : plan,
        });
        let stored: string | null = null;
        let sourceCode: string | null = null;
        let search = '';
        try {
          stored = window.sessionStorage.getItem(ATTRIBUTION_STORAGE_KEY);
          search = window.location.search;
          sourceCode = readFirstTouchSourceCode(search, window.sessionStorage);
        } catch {
          stored = null;
          sourceCode = null;
        }
        const ids = consentedIds();
        const attributionQuery = pricingCheckoutQuery({ stored, search, sourceCode });
        const merged = [query, attributionQuery].filter(Boolean).join('&');
        const familyHrefNow = familyCheckoutPath(interval);
        const target = family
          ? merged
            ? `${familyHrefNow}&${merged}`
            : familyHrefNow
          : pricingCheckoutTarget(plan, merged, interval);
        const fbq = (window as Window & { fbq?: (...args: unknown[]) => void }).fbq;
        if (needsTap) {
          event.preventDefault();
          const country = previewCountry(window.location.search);
          const pixel =
            readConsent() === 'granted' && typeof fbq === 'function'
              ? { fbq, storage: window.sessionStorage }
              : null;
          void openCheckoutOnTap({
            plan: tapPlan,
            href: country ? `${target}&${country}` : target,
            ids,
            pixel,
          });
          return;
        }
        if (readConsent() === 'granted' && typeof fbq === 'function') {
          event.preventDefault();
          void openDirectCheckout({
            href: target,
            ids,
            fbq,
            storage: window.sessionStorage,
            assign: (url) => window.location.assign(url),
          });
          return;
        }
        if (attributionQuery) {
          event.preventDefault();
          window.location.assign(target);
        }
      }}
    >
      {opening ? (
        <span className="checkout-opening">
          <span className="checkout-spin" aria-hidden="true" />
          {openingCheckoutLabel(pageLocale())}
        </span>
      ) : (
        children
      )}
    </a>
  );
}
