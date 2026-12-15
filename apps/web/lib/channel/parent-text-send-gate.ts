import { connectLinkPrefix } from '~/lib/channel/connect/connect-link';
import { GOOGLE_BUNDLE_LINK } from '~/lib/channel/connect/text-connect';
import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';

/**
 * A parent text that must not leave. Checked on the send seam, after the
 * draft is finished and before any provider fetch.
 *
 * Raw JSON is the experience-card payload leaking as the bubble. Hale's own
 * Google connect link (`connectUrl` in connect/offer.ts: the connect prefix,
 * then `to` set to the bundle) must not ride inside another text. That same
 * URL as its own bubble is the connect card. The raw Google consent endpoint
 * is never a parent text.
 */
export const PARENT_TEXT_BLOCKED = 'parent_text_blocked';

export type ParentTextBlock = 'json' | 'google_connect';

/** One Hale Google-connect link in `body`, using the same prefix and target the minter writes. */
function haleGoogleConnectSpan(body: string): { start: number; end: number } | null {
  const prefix = connectLinkPrefix();
  let from = 0;
  while (from < body.length) {
    const start = body.indexOf(prefix, from);
    if (start === -1) return null;
    const rest = body.slice(start + prefix.length);
    const boundary = rest.search(/[\s#]/);
    const raw = boundary === -1 ? rest : rest.slice(0, boundary);
    const query = raw.replace(/[),.;]+$/, '');
    if (new URLSearchParams(query).get('to') === GOOGLE_BUNDLE_LINK) {
      return { start, end: start + prefix.length + query.length };
    }
    from = start + prefix.length;
  }
  return null;
}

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
  const span = haleGoogleConnectSpan(body);
  if (!span) return null;
  const around = `${body.slice(0, span.start)}${body.slice(span.end)}`.trim();
  return around.length > 0 ? 'google_connect' : null;
}
