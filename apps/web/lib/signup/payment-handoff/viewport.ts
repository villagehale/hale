import { liveViewUrl } from '../browser-use/live-view';
import { phoneViewportEnabled } from './flag';

/**
 * The live view the page embeds. `fit=1` and `ui=false` only when
 * BROWSER_USE_PHONE_VIEWPORT is exact `true`. Setting them again is the same URL.
 * Anything that is not Browser Use's live-view host is refused.
 */
export function phoneLiveViewUrl(
  value: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const pinned = liveViewUrl(value);
  if (!pinned) return null;
  if (!phoneViewportEnabled(env)) return pinned;
  const url = new URL(pinned);
  url.searchParams.set('fit', '1');
  url.searchParams.set('ui', 'false');
  return url.href;
}
