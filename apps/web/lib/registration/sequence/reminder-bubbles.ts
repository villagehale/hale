import { segmentSentences } from '~/lib/channel/reconcile/sentences';

/**
 * VIL-951 · a registration reminder as the short texts a friend would send.
 *
 * Each sentence is its own bubble. A link is its own bubble, in the order it was
 * read, and the words around it stay. Nothing is shortened and nothing is dropped:
 * a long sentence goes out whole, and every letter of the draft is in some bubble.
 */
const URL = /https?:\/\/[^\s]+/g;

export function reminderBubbles(body: string, locale?: string): string[] {
  const sentences = segmentSentences(body, locale).map((segment) => segment.text);
  const parts = sentences.length > 0 ? sentences : [body.trim()].filter((part) => part !== '');
  const bubbles: string[] = [];
  for (const sentence of parts) {
    const urls: string[] = [];
    const words = sentence.replace(URL, (raw) => {
      const url = raw.replace(/[.,;:!?)]+$/u, '');
      urls.push(url);
      return raw.slice(url.length);
    });
    const cleaned = words
      .replace(/\s+/g, ' ')
      .replace(/\s+([.,;:!?。！？])/gu, '$1')
      .trim();
    if (/[\p{L}\p{N}]/u.test(cleaned)) bubbles.push(cleaned);
    bubbles.push(...urls);
  }
  return bubbles;
}
