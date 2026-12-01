import { hasLocale } from 'next-intl';
import { routing } from '~/i18n/routing';
import { siteAgentEndpointEnabled } from '~/lib/agent-search/flag';
import { sitePassages } from '~/lib/agent-search/passages';
import { MAX_QUERY_CHARS, resultsAsMarkdown, searchPassages } from '~/lib/agent-search/search';

/** A price is the one the site shows at this moment. */
export const dynamic = 'force-dynamic';

/**
 * VIL-827 · the search an agent asks instead of scraping (Cloudflare's "Search for Agents",
 * 2026-11-25): `GET /.well-known/search?q=…`, answered with Markdown. `lang` picks a site
 * language. Nothing is stored and nothing of the request is read but those two.
 */
export function GET(request: Request): Response {
  if (!siteAgentEndpointEnabled()) return new Response(null, { status: 404 });
  const params = new URL(request.url).searchParams;
  const query = (params.get('q') ?? '').trim().slice(0, MAX_QUERY_CHARS);
  if (!query) return new Response(null, { status: 400 });
  const lang = params.get('lang');
  const locale = hasLocale(routing.locales, lang) ? lang : routing.defaultLocale;
  const passages = sitePassages(locale, { now: new Date(), env: process.env });
  return new Response(resultsAsMarkdown(query, searchPassages(passages, query)), {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'no-store',
      // The question is written back into the answer.
      'x-content-type-options': 'nosniff',
    },
  });
}
