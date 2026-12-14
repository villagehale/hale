import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';

/**
 * A parent text that must not leave. Checked on the send seam, after the
 * draft is finished and before any provider fetch.
 *
 * Raw JSON is the experience-card payload leaking as the bubble. A Google
 * connect link is the OAuth URL itself; the connect card is a separate send.
 */
export const PARENT_TEXT_BLOCKED = 'parent_text_blocked';

export type ParentTextBlock = 'json' | 'google_connect';

export function parentTextBlock(body: string): ParentTextBlock | null {
  const tidy = body.trim();
  if (tidy.startsWith('{') || tidy.startsWith('[')) {
    try {
      const parsed = JSON.parse(tidy) as unknown;
      if (parsed !== null && typeof parsed === 'object') return 'json';
    } catch {
      // A sentence that starts with a brace and is not JSON is still prose.
    }
  }
  if (body.includes(GOOGLE_AUTH_ENDPOINT)) return 'google_connect';
  return null;
}
