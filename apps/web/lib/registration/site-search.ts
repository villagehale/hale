import { isEnabled } from '@hale/flags';
import { scrubContactTokens, scrubPlaceTokens } from '@hale/types';
import { MAX_PAGE_BYTES } from './fetch';
import { type PublicHttpsFetch, createPublicHttpsFetch, registrationPageUrl } from './page';

/**
 * VIL-826 · ask a site's own search for agents which of its pages answer a question,
 * before Hale reads its pages one by one.
 *
 * The standard is Cloudflare's "Search for Agents" (2026-11-25): a site advertises
 * `agent:endpoint` and `agent:method` as `<meta>` tags on its pages, or as an `agent:`
 * block in the front matter of a page served as Markdown, and answers `GET` or `QUERY`
 * (RFC 10008) at `/.well-known/search?q=…` with Markdown passages, each under a
 * `## <source> (score: n)` heading. Live on developers.cloudflare.com, 2026-12-01: the
 * source is the stored file's key (`docs/…/index.md`), not an address.
 *
 * WHAT COMES BACK IS AN ORDER OF PAGES HALE ALREADY HAD, AND NOTHING ELSE. The caller
 * hands in the pages it was about to read; the answer says which of them the site's own
 * search names, best first. It cannot add a page. The passages are a stranger's words: no
 * model is shown them, nothing stores them, and no date, price or room count is ever
 * taken from them (VIL-423: those are read off the page itself, live).
 * `agent:instructions` is never read at all.
 *
 * THE SITE DOES NOT CHOOSE WHERE HALE SENDS A REQUEST. The endpoint must be https on the
 * very host of the page that advertised it, with no port, login or token in it; every
 * request goes through the one hardened fetcher (page.ts: public addresses only, pinned
 * at the socket, no redirect followed, no cookie); only GET and QUERY are sent; bytes,
 * time and passages are bounded, and what the site wrote is read in one pass with no
 * pattern that can backtrack.
 *
 * Never throws and never rejects: every way an answer cannot be used is a closed word,
 * and the caller goes on as it would have without asking.
 */

export const SITE_AGENT_SEARCH_ENABLED_ENV = 'SITE_AGENT_SEARCH_ENABLED';

/** Default off: only the exact value `true` turns it on. */
export function siteAgentSearchEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnabled('site-agent-search', undefined, env);
}

/** Infra bounds on one ask, not send rules. */
export interface SiteSearchLimits {
  requestTimeoutMs: number;
  /** Every request of one ask shares this: the caller waits no longer. */
  budgetMs: number;
  maxAnswerBytes: number;
  maxPassages: number;
  maxQueryChars: number;
}
export const SITE_SEARCH_LIMITS: SiteSearchLimits = {
  requestTimeoutMs: 4_000,
  budgetMs: 8_000,
  maxAnswerBytes: 262_144,
  /** The standard's own default for results per answer. */
  maxPassages: 10,
  maxQueryChars: 200,
};

const WELL_KNOWN_SEARCH_PATH = '/.well-known/search';
const QUERY_PLACEHOLDER = '{query}';
const QUERY_PARAMETER = 'q';
const PAGE_ACCEPT = 'text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9';
const ANSWER_ACCEPT = 'text/markdown, text/plain;q=0.9';
const ANSWER_TYPES: ReadonlySet<string> = new Set(['text/markdown', 'text/plain']);
/** How far into a page its head is looked for. */
const ADVERT_SCAN_CHARS = 200_000;
const MAX_META_TAGS = 256;
const MAX_META_TAG_CHARS = 2_048;
const FRONT_MATTER_MAX_LINES = 200;
/** A front matter field or a result heading longer than this is not one. */
const MAX_LINE_CHARS = 2_048;
const SEPARATOR = '---';
const HEADING_OPEN = '## ';
const SCORE_OPEN = '(score:';

export type SiteSearchUnusable =
  | 'page_refused'
  | 'query_empty'
  /** Nothing advertised, and the documented path is not there. */
  | 'missing'
  | 'endpoint_malformed'
  | 'endpoint_not_https'
  | 'endpoint_other_host'
  /** A port, a login, a token or an over-long address (page.ts `registrationPageUrl`). */
  | 'endpoint_refused'
  | 'method_unsupported'
  | 'redirected'
  | 'non_public_address'
  | 'http_client_error'
  | 'http_server_error'
  | 'http_other_status'
  | 'wrong_type'
  | 'too_large'
  | 'timeout'
  | 'network_error'
  | 'host_busy'
  /** Markdown, but not a result list. */
  | 'not_results'
  /** Results, none naming a candidate. */
  | 'no_page_named';

export type SiteSearchVia = 'homepage_meta' | 'page_meta' | 'front_matter' | 'well_known';

export type SiteSearchAnswer =
  | { outcome: 'answered'; via: SiteSearchVia; pages: [string, ...string[]] }
  | { outcome: 'unusable'; reason: SiteSearchUnusable };

/**
 * `candidates` are the pages Hale was about to read, the first of them on the site that
 * is asked. `query` holds no family's words: the caller builds it. An answer's `pages` are
 * some of those same candidates, best first.
 */
export type SiteSearch = (
  candidates: readonly string[],
  query: string,
) => Promise<SiteSearchAnswer>;

type Advert = { endpoint: string; method: string | null; form: 'meta' | 'front_matter' };

function unquoted(value: string): string {
  const text = value.trim();
  const quote = text[0];
  return text.length >= 2 && (quote === '"' || quote === "'") && text.endsWith(quote)
    ? text.slice(1, -1)
    : text;
}

/** The `agent:` block of a Markdown page's front matter. Only its endpoint and method
 * are read. */
function frontMatterAdvert(text: string): Advert | null {
  const lines = text.split(/\r?\n/, FRONT_MATTER_MAX_LINES);
  if (lines[0] !== '---') return null;
  const fields: { endpoint?: string; method?: string } = {};
  let inAgent = false;
  for (const line of lines.slice(1)) {
    if (line.length > MAX_LINE_CHARS) continue;
    if (line.trim() === '---') break;
    if (/^agent:\s*$/.test(line)) {
      inAgent = true;
      continue;
    }
    if (!inAgent) continue;
    const field = /^\s+(endpoint|method):(.*)$/.exec(line);
    if (field) fields[field[1] as 'endpoint' | 'method'] = unquoted(field[2]!);
    else if (/^\S/.test(line)) inAgent = false;
  }
  return fields.endpoint
    ? { endpoint: fields.endpoint, method: fields.method ?? null, form: 'front_matter' }
    : null;
}

function isSpace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f';
}

/** A tag's attributes, read in one pass over its text. The first of a name wins. */
function tagAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  let at = 0;
  while (at < tag.length) {
    while (at < tag.length && (isSpace(tag[at]) || tag[at] === '/')) at += 1;
    const nameStart = at;
    while (at < tag.length && !isSpace(tag[at]) && tag[at] !== '=' && tag[at] !== '/') at += 1;
    const name = tag.slice(nameStart, at).toLowerCase();
    while (at < tag.length && isSpace(tag[at])) at += 1;
    if (tag[at] !== '=') continue;
    at += 1;
    while (at < tag.length && isSpace(tag[at])) at += 1;
    const quote = tag[at];
    let value: string;
    if (quote === '"' || quote === "'") {
      const end = tag.indexOf(quote, at + 1);
      value = end === -1 ? tag.slice(at + 1) : tag.slice(at + 1, end);
      at = end === -1 ? tag.length : end + 1;
    } else {
      const valueStart = at;
      while (at < tag.length && !isSpace(tag[at])) at += 1;
      value = tag.slice(valueStart, at);
    }
    if (name !== '' && !attributes.has(name)) attributes.set(name, value);
  }
  return attributes;
}

/**
 * The `agent:endpoint` and `agent:method` meta tags of an HTML page. No other `agent:`
 * tag is read. One pass with no pattern that can backtrack (a stranger wrote the page):
 * the head only, a bounded number of tags, each of bounded length.
 */
function metaAdvert(html: string): Advert | null {
  const head = html.slice(0, ADVERT_SCAN_CHARS);
  const fields: { endpoint?: string; method?: string } = {};
  let from = 0;
  for (let tags = 0; tags < MAX_META_TAGS; ) {
    const open = head.indexOf('<', from);
    if (open === -1) break;
    from = open + 1;
    if (head.slice(open + 1, open + 5).toLowerCase() !== 'meta') continue;
    const close = head.indexOf('>', open);
    if (close === -1) break;
    from = close + 1;
    tags += 1;
    if (close - open + 1 > MAX_META_TAG_CHARS) continue;
    const attributes = tagAttributes(head.slice(open + 5, close));
    const content = attributes.get('content')?.replaceAll('&amp;', '&').trim();
    if (!content) continue;
    const name = attributes.get('name')?.toLowerCase();
    if (name === 'agent:endpoint') fields.endpoint ??= content;
    else if (name === 'agent:method') fields.method ??= content;
  }
  return fields.endpoint
    ? { endpoint: fields.endpoint, method: fields.method ?? null, form: 'meta' }
    : null;
}

function sameHost(a: URL, b: URL): boolean {
  return a.hostname.replace(/\.+$/, '') === b.hostname.replace(/\.+$/, '');
}

type SearchRequest = { url: string; method: 'GET' | 'QUERY'; body: string | null };

/** The request an advert asks for, or why it is never sent. A port, a login or a token in
 * the address is the fetcher's to refuse, as it does for every address. */
function advertisedRequest(
  advert: Advert,
  page: URL,
  query: string,
): SearchRequest | SiteSearchUnusable {
  let endpoint: URL;
  try {
    endpoint = new URL(advert.endpoint, page);
  } catch {
    return 'endpoint_malformed';
  }
  if (endpoint.protocol !== 'https:') return 'endpoint_not_https';
  if (!sameHost(endpoint, page)) return 'endpoint_other_host';
  const method = (advert.method ?? 'GET').trim().toUpperCase();
  if (method !== 'GET' && method !== 'QUERY') return 'method_unsupported';
  const placeholders = [...endpoint.searchParams.entries()]
    .filter(([, value]) => value === QUERY_PLACEHOLDER)
    .map(([key]) => key);
  if (method === 'QUERY') {
    for (const key of placeholders) endpoint.searchParams.delete(key);
  } else {
    for (const key of placeholders.length > 0 ? placeholders : [QUERY_PARAMETER]) {
      endpoint.searchParams.set(key, query);
    }
  }
  endpoint.hash = '';
  return { url: endpoint.href, method, body: method === 'QUERY' ? query : null };
}

function wellKnownRequest(page: URL, query: string): SearchRequest {
  const endpoint = new URL(WELL_KNOWN_SEARCH_PATH, page.origin);
  endpoint.searchParams.set(QUERY_PARAMETER, query);
  return { url: endpoint.href, method: 'GET', body: null };
}

/** What a fetch that did not come back with a body is called. */
function unfetched(
  fetched: Exclude<PublicHttpsFetch, { outcome: 'fetched' }>,
  advertised: boolean,
): SiteSearchUnusable {
  if (fetched.outcome === 'redirected') return 'redirected';
  if (fetched.outcome === 'busy') return 'host_busy';
  if (fetched.outcome === 'failed') return fetched.reason;
  if (fetched.reason === 'redirect_refused') return 'redirected';
  if (fetched.reason === 'non_public_address' || fetched.reason === 'too_large') {
    return fetched.reason;
  }
  if (fetched.reason !== 'http_status') return 'endpoint_refused';
  if (fetched.status >= 500) return 'http_server_error';
  if (fetched.status < 400) return 'http_other_status';
  return !advertised && (fetched.status === 404 || fetched.status === 410)
    ? 'missing'
    : 'http_client_error';
}

/** The source a result heading names, `## <source> (score: n)`, or null. Read from both
 * ends with no pattern that can backtrack, on a line of bounded length. */
function headingSource(line: string): string | null {
  if (line.length > MAX_LINE_CHARS || !line.startsWith(HEADING_OPEN)) return null;
  const text = line.trimEnd();
  const scoreAt = text.lastIndexOf(SCORE_OPEN);
  if (scoreAt === -1 || !text.endsWith(')')) return null;
  if (!/^\d[\d.]{0,11}$/.test(text.slice(scoreAt + SCORE_OPEN.length, -1).trim())) return null;
  const source = text.slice(HEADING_OPEN.length, scoreAt).trim();
  return source === '' ? null : source;
}

/**
 * The source each result names, best first, or null when this is not a result list.
 *
 * A heading counts only where the format puts one: the first line with words on it (after
 * the title), and the first after each `---` separator. A passage is a page's own text
 * and may hold a line shaped like a heading; inside a passage it names nothing.
 */
function resultSources(markdown: string, maxPassages: number): string[] | null {
  const sources: string[] = [];
  let atTop = true;
  let headingDue = true;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    if (line.trimEnd() === SEPARATOR) {
      headingDue = true;
      continue;
    }
    const title = atTop && line.startsWith('# ');
    atTop = false;
    if (title || !headingDue) continue;
    headingDue = false;
    const source = headingSource(line);
    if (source === null) continue;
    sources.push(source);
    if (sources.length === maxPassages) break;
  }
  return sources.length > 0 ? sources : null;
}

/** `[text](target)` as its target; anything else as it is. */
function linkTarget(source: string): string {
  const at = source.lastIndexOf('](');
  return source.startsWith('[') && source.endsWith(')') && at !== -1
    ? source.slice(at + 2, -1)
    : source;
}

const PAGE_FILE_ENDINGS = ['.md', '.mdx', '.html', '.htm'];

/** A path as the page it stands for: its segments, lower-cased, with a page file's
 * extension dropped and an `index` file dropped whole. `a/b/index.intro.md` and `/a/b/`
 * are both `a`, `b`; `a/b.md` is too. */
function pageSegments(path: string): string[] {
  const segments = path
    .toLowerCase()
    .split('/')
    .filter((segment) => segment !== '');
  const file = segments.at(-1);
  if (file !== undefined && PAGE_FILE_ENDINGS.some((ending) => file.endsWith(ending))) {
    const name = file.slice(0, file.indexOf('.'));
    segments.pop();
    if (name !== 'index' && name !== '') segments.push(name);
  }
  return segments;
}

/**
 * The path a result's source stands for. The reference deployment names the stored file
 * (`docs/register/dates/index.md`); an address of the site asked, a Markdown link to one
 * and a path from its root are read the same way. An address of any other host, or not
 * https, stands for no page.
 */
function sourceSegments(source: string, site: URL): string[] {
  const target = linkTarget(source);
  if (!target.includes('://') && !target.startsWith('//')) {
    const cut = target.search(/[?#]/);
    return pageSegments(cut === -1 ? target : target.slice(0, cut));
  }
  let address: URL;
  try {
    address = new URL(target, site);
  } catch {
    return [];
  }
  return address.protocol === 'https:' && sameHost(address, site)
    ? pageSegments(address.pathname)
    : [];
}

function endsWith(path: readonly string[], end: readonly string[]): boolean {
  const from = path.length - end.length;
  return from >= 0 && end.every((part, at) => part === path[from + at]);
}

/**
 * The candidates the results name, in the results' order, each once. A result names a
 * candidate on the host that was asked whose path is the end of the source's path, so a
 * stored file's prefix (`docs/`) does not matter and the site's front page is never
 * named. Nothing but a candidate ever comes out: an answer cannot add a page.
 */
function candidatesNamed(
  sources: readonly string[],
  candidates: readonly string[],
  site: URL,
): string[] {
  const paths = candidates.flatMap((candidate) => {
    const address = new URL(candidate);
    const segments = pageSegments(address.pathname);
    return sameHost(address, site) && segments.length > 0 ? [{ candidate, segments }] : [];
  });
  const named = new Set<string>();
  for (const source of sources) {
    const path = sourceSegments(source, site);
    for (const { candidate, segments } of paths) {
      if (endsWith(path, segments)) named.add(candidate);
    }
  }
  return [...named];
}

function mediaType(contentType: string | null): string {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase();
}

/** The query as it leaves: postal codes, ZIPs, emails and phone numbers out, bounded. */
function outboundQuery(query: string, maxChars: number): string {
  return scrubPlaceTokens(scrubContactTokens(query, ' '), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
    .trim();
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** The one asker. Every request goes through the hardened fetcher (page.ts), built here
 * so no caller can hand in another. */
export function createLiveSiteSearch(limits: SiteSearchLimits = SITE_SEARCH_LIMITS): SiteSearch {
  async function ask(
    asked: string,
    candidates: readonly string[],
    rawQuery: string,
  ): Promise<SiteSearchAnswer> {
    const unusable = (reason: SiteSearchUnusable): SiteSearchAnswer => ({
      outcome: 'unusable',
      reason,
    });
    const checked = registrationPageUrl(asked);
    if (checked.outcome === 'refused') return unusable('page_refused');
    const usable = candidates.filter((url) => registrationPageUrl(url).outcome === 'allowed');
    const page = new URL(checked.url);
    const query = outboundQuery(rawQuery, limits.maxQueryChars);
    if (query === '') return unusable('query_empty');

    const deadline = Date.now() + limits.budgetMs;
    const timeLeft = () => Math.min(limits.requestTimeoutMs, deadline - Date.now());

    let advert: Advert | null = null;
    let via: SiteSearchVia = 'well_known';
    const home = `${page.origin}/`;
    for (const url of new Set([home, checked.url])) {
      const timeoutMs = timeLeft();
      if (timeoutMs <= 0) return unusable('timeout');
      const fetched = await createPublicHttpsFetch({
        method: 'GET',
        accept: PAGE_ACCEPT,
        body: null,
        maxBytes: MAX_PAGE_BYTES,
        timeoutMs,
      })(url);
      // A page that did not load advertises nothing; the next place is still asked.
      if (fetched.outcome !== 'fetched') continue;
      const text = fetched.body.toString('utf8');
      advert = frontMatterAdvert(text) ?? metaAdvert(text);
      if (advert) {
        via =
          advert.form === 'front_matter'
            ? 'front_matter'
            : url === home
              ? 'homepage_meta'
              : 'page_meta';
        break;
      }
    }

    const request = advert ? advertisedRequest(advert, page, query) : wellKnownRequest(page, query);
    if (typeof request === 'string') return unusable(request);
    const timeoutMs = timeLeft();
    if (timeoutMs <= 0) return unusable('timeout');
    const fetched = await createPublicHttpsFetch({
      method: request.method,
      accept: ANSWER_ACCEPT,
      body: request.body,
      maxBytes: limits.maxAnswerBytes,
      timeoutMs,
    })(request.url);
    if (fetched.outcome !== 'fetched') return unusable(unfetched(fetched, advert !== null));
    if (!ANSWER_TYPES.has(mediaType(fetched.contentType))) return unusable('wrong_type');
    const sources = resultSources(fetched.body.toString('utf8'), limits.maxPassages);
    if (sources === null) return unusable('not_results');
    const [first, ...rest] = candidatesNamed(sources, usable, page);
    if (first === undefined) return unusable('no_page_named');
    return { outcome: 'answered', via, pages: [first, ...rest] };
  }

  return async (candidates, query) => {
    const [asked] = candidates;
    const answer: SiteSearchAnswer =
      asked === undefined
        ? { outcome: 'unusable', reason: 'page_refused' }
        : await ask(asked, candidates, query);
    const host = asked === undefined ? null : hostOf(asked);
    // Outcome names, the host and a count only: never the query, a path or the site's words.
    console.info(
      answer.outcome === 'answered'
        ? { outcome: answer.outcome, via: answer.via, host, pages: answer.pages.length }
        : { outcome: answer.outcome, reason: answer.reason, host },
      'site agent search',
    );
    return answer;
  };
}
