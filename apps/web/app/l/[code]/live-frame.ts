import { liveViewUrl } from '~/lib/signup/browser-use/live-view';

/**
 * What the iframe is allowed to do. `payment` is for Apple Pay inside the
 * provider page. `publickey-credentials-get` is for a passkey prompt.
 * Clipboard stays off: the live view is credential-grade (hard rule #1).
 */
export const PHONE_FRAME_ALLOW = 'autoplay; payment; publickey-credentials-get';

const PREVIEW_STAND_IN_PATH = '/l/preview/stand-in';

/**
 * Browser Use's phone fit: the remote browser is phone-sized and its own
 * chrome stays hidden. Null unless the URL is an accepted live-view link.
 */
export function phoneLiveViewSrc(value: string): string | null {
  const accepted = liveViewUrl(value);
  if (!accepted) return null;
  const url = new URL(accepted);
  url.searchParams.set('fit', '1');
  url.searchParams.set('ui', 'false');
  return url.href;
}

/** The layout stand-in. Same-origin, and only that path. */
export function previewStandInSrc(): string {
  return `${PREVIEW_STAND_IN_PATH}?fit=1&ui=false`;
}

export function isPreviewStandInSrc(value: string): boolean {
  if (value.includes('\\') || value.includes('//')) return false;
  const query = value.indexOf('?');
  const path = query === -1 ? value : value.slice(0, query);
  return path === PREVIEW_STAND_IN_PATH;
}

/**
 * The iframe source. With the phone flag off, the URL is unchanged.
 * With it on, only an accepted live-view link is rewritten. A preview stand-in
 * is embedded only when the caller opts in.
 */
export function liveFrameSrc(
  liveUrl: string,
  phoneViewport: boolean,
  allowPreviewSrc = false,
): string | null {
  if (!phoneViewport) return liveUrl;
  const phone = phoneLiveViewSrc(liveUrl);
  if (phone) return phone;
  if (allowPreviewSrc && isPreviewStandInSrc(liveUrl)) return liveUrl;
  return null;
}
