import { isEnabled } from '@hale/flags';
import { liftHttpUrls } from '~/lib/channel/reconcile/sentences';

/**
 * VIL-977 (e). Every http(s) URL goes out as its own bubble, so iMessage can
 * preview it. The model still writes the words. This only moves a URL the text
 * already carries. Default off: `URL_OWN_BUBBLE_ENABLED` exact `true`.
 */
export const URL_OWN_BUBBLE_ENABLED_ENV = 'URL_OWN_BUBBLE_ENABLED';

export function urlOwnBubbleEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('url-own-bubble', undefined, env);
}

/**
 * Bubbles for one parent text. A text with no http(s) URL is returned unchanged,
 * line breaks included. A text that carries a URL yields the words of each line,
 * then each URL on that line, in the order they were read. Trailing `.,;:!?)`
 * stays with the words (`liftHttpUrls`).
 */
export function urlOwnBubbles(body: string): string[] {
  const lifted = body.split('\n').map((line) => liftHttpUrls(line));
  if (lifted.every((line) => line.urls.length === 0)) return body === '' ? [] : [body];
  const bubbles: string[] = [];
  for (const line of lifted) {
    if (line.urls.length === 0) {
      const words = line.words.trim();
      if (words !== '') bubbles.push(words);
      continue;
    }
    const words = line.words
      .replace(/[ \t]+/g, ' ')
      .replace(/ +([.,;:!?。！？])/gu, '$1')
      .trim();
    if (words !== '') bubbles.push(words);
    bubbles.push(...line.urls);
  }
  return bubbles;
}

/** Expand each body when the flag is lit. Dark, the bodies stay as the caller wrote them. */
export function splitUrlBubbles(bodies: readonly string[]): string[] {
  if (!urlOwnBubbleEnabled()) return [...bodies];
  return bodies.flatMap((body) => urlOwnBubbles(body));
}
