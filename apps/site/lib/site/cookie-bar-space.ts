/**
 * How much of the viewport the cookie bar occupies, so page CSS can keep
 * buttons and links clear of it. 0 when the bar is hidden.
 */

export const COOKIE_BAR_SPACE_VAR = '--cookie-bar-space';
export const COOKIE_BAR_SHOWING_CLASS = 'cookie-bar-showing';

/** The notice is open when no choice is stored, or when Cookie settings reopens it. */
export function consentBannerVisible(doc: Document): boolean {
  const banner = doc.querySelector('.consent-banner');
  if (!banner) return false;
  if (banner.classList.contains('is-open')) return true;
  if (doc.documentElement.hasAttribute('data-consent')) return false;
  return true;
}

/**
 * Pixels from the top of the bar down to the bottom of the viewport, including
 * any gap under a floating card. A hidden or off-screen bar occupies nothing.
 */
export function cookieBarOccupancy(input: {
  visible: boolean;
  viewportHeight: number;
  bannerTop: number;
  bannerHeight: number;
}): number {
  if (!input.visible) return 0;
  if (input.bannerHeight <= 0) return 0;
  if (input.bannerTop >= input.viewportHeight) return 0;
  return Math.max(0, Math.ceil(input.viewportHeight - input.bannerTop));
}

export function applyCookieBarSpace(doc: Document, occupancy: number): void {
  const root = doc.documentElement;
  root.style.setProperty(COOKIE_BAR_SPACE_VAR, `${occupancy}px`);
  root.classList.toggle(COOKIE_BAR_SHOWING_CLASS, occupancy > 0);
}

export function syncCookieBarSpace(
  doc: Document = document,
  viewportHeight = doc.defaultView?.innerHeight ?? 0,
): number {
  const banner = doc.querySelector('.consent-banner');
  const visible = consentBannerVisible(doc);
  const rect = banner?.getBoundingClientRect();
  const occupancy = cookieBarOccupancy({
    visible,
    viewportHeight,
    bannerTop: rect?.top ?? 0,
    bannerHeight: rect?.height ?? 0,
  });
  applyCookieBarSpace(doc, occupancy);
  return occupancy;
}
