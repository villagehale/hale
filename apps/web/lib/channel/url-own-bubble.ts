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

/** Words left after a URL is lifted: only the gap the URL occupied is closed. */
function tidyLiftedWords(words: string): string {
  return words
    .replace(/[ \t]+/g, ' ')
    .replace(/ +([.,;:!?。！？])/gu, '$1')
    .trim();
}

/** A line that was only a URL, plus the punctuation `liftHttpUrls` left behind. */
function leftoverPunctuation(words: string): boolean {
  return words !== '' && /^[.,;:!?。！？]+$/u.test(words);
}

/**
 * Bubbles for one parent text. A text with no http(s) URL is returned unchanged,
 * line breaks included. A text that carries a URL keeps its other lines together
 * and lifts each URL into its own bubble, in the order it was read. Trailing
 * `.,;:!?)` stays with the words (`liftHttpUrls`).
 */
export function urlOwnBubbles(body: string): string[] {
  if (body === '') return [];
  const lifted = body.split('\n').map((line) => liftHttpUrls(line));
  if (lifted.every((line) => line.urls.length === 0)) return [body];
  const bubbles: string[] = [];
  const pending: string[] = [];
  const flush = () => {
    const words = pending.join('\n').trim();
    pending.length = 0;
    if (words !== '' && !leftoverPunctuation(words)) bubbles.push(words);
  };
  for (const line of lifted) {
    if (line.urls.length === 0) {
      pending.push(line.words);
      continue;
    }
    const words = tidyLiftedWords(line.words);
    if (words !== '' && !leftoverPunctuation(words)) pending.push(words);
    flush();
    bubbles.push(...line.urls);
  }
  flush();
  return bubbles.length > 0 ? bubbles : [body];
}

/** Expand each body when the flag is lit. Dark, the bodies stay as the caller wrote them. */
export function splitUrlBubbles(bodies: readonly string[]): string[] {
  if (!urlOwnBubbleEnabled()) return [...bodies];
  return bodies.flatMap((body) => urlOwnBubbles(body));
}

/** Bodies one send should put on the wire. Dark, the caller's text stays one body. */
export function urlOwnBubbleBodies(body: string): string[] {
  if (!urlOwnBubbleEnabled()) return [body];
  const pieces = urlOwnBubbles(body);
  return pieces.length > 0 ? pieces : [body];
}

/** The first bubble keeps `base`. A lifted URL uses `base:url`, then `base:url:n`. */
export function liftedUrlSendKey(base: string | undefined, index: number): string | undefined {
  if (!base) return undefined;
  if (index === 0) return base;
  return `${base}:url${index === 1 ? '' : `:${index}`}`;
}
