// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import {
  COOKIE_BAR_SHOWING_CLASS,
  COOKIE_BAR_SPACE_VAR,
  applyCookieBarSpace,
  consentBannerVisible,
  cookieBarOccupancy,
  syncCookieBarSpace,
} from './cookie-bar-space';

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('data-consent');
  document.documentElement.removeAttribute('style');
  document.documentElement.classList.remove(COOKIE_BAR_SHOWING_CLASS);
});

describe('cookieBarOccupancy', () => {
  it('is 0 when the bar is hidden or has no height', () => {
    expect(
      cookieBarOccupancy({ visible: false, viewportHeight: 640, bannerTop: 572, bannerHeight: 68 }),
    ).toBe(0);
    expect(
      cookieBarOccupancy({ visible: true, viewportHeight: 640, bannerTop: 572, bannerHeight: 0 }),
    ).toBe(0);
  });

  it('is the space from the top of the bar to the bottom of the viewport', () => {
    // Phone bar flush with the bottom: 68px tall on a 640px screen.
    expect(
      cookieBarOccupancy({ visible: true, viewportHeight: 640, bannerTop: 572, bannerHeight: 68 }),
    ).toBe(68);
    // A floating card sits 24px above the bottom.
    expect(
      cookieBarOccupancy({
        visible: true,
        viewportHeight: 900,
        bannerTop: 760,
        bannerHeight: 116,
      }),
    ).toBe(140);
  });

  it('is 0 when the bar is off the bottom of the screen', () => {
    expect(
      cookieBarOccupancy({ visible: true, viewportHeight: 640, bannerTop: 640, bannerHeight: 68 }),
    ).toBe(0);
  });
});

describe('consentBannerVisible', () => {
  it('follows a stored choice and Cookie settings reopening the bar', () => {
    document.body.innerHTML = '<section class="consent-banner"></section>';
    expect(consentBannerVisible(document)).toBe(true);
    document.documentElement.setAttribute('data-consent', 'granted');
    expect(consentBannerVisible(document)).toBe(false);
    document.querySelector('.consent-banner')?.classList.add('is-open');
    expect(consentBannerVisible(document)).toBe(true);
  });
});

describe('syncCookieBarSpace', () => {
  it('sets the CSS variable and class only while the bar is showing', () => {
    document.body.innerHTML = '<section class="consent-banner"></section>';
    const banner = document.querySelector('.consent-banner');
    if (!banner) throw new Error('missing banner');
    banner.getBoundingClientRect = () =>
      ({
        top: 572,
        bottom: 640,
        left: 0,
        right: 360,
        width: 360,
        height: 68,
        x: 0,
        y: 572,
        toJSON: () => ({}),
      }) as DOMRect;

    expect(syncCookieBarSpace(document, 640)).toBe(68);
    expect(document.documentElement.style.getPropertyValue(COOKIE_BAR_SPACE_VAR)).toBe('68px');
    expect(document.documentElement.classList.contains(COOKIE_BAR_SHOWING_CLASS)).toBe(true);

    document.documentElement.setAttribute('data-consent', 'granted');
    expect(syncCookieBarSpace(document, 640)).toBe(0);
    expect(document.documentElement.style.getPropertyValue(COOKIE_BAR_SPACE_VAR)).toBe('0px');
    expect(document.documentElement.classList.contains(COOKIE_BAR_SHOWING_CLASS)).toBe(false);
  });

  it('clears the space when applyCookieBarSpace is called with 0', () => {
    applyCookieBarSpace(document, 80);
    expect(document.documentElement.classList.contains(COOKIE_BAR_SHOWING_CLASS)).toBe(true);
    applyCookieBarSpace(document, 0);
    expect(document.documentElement.style.getPropertyValue(COOKIE_BAR_SPACE_VAR)).toBe('0px');
    expect(document.documentElement.classList.contains(COOKIE_BAR_SHOWING_CLASS)).toBe(false);
  });
});
