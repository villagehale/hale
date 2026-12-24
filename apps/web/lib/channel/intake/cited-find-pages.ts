/**
 * Pages a find reply cites, placed the way a friend texts: the pick, then the
 * page, then at most one question. Markers are removed. A space left in front
 * of punctuation is closed, and a bubble that is only punctuation is dropped.
 */

import { absoluteHttpsUrl } from '~/lib/format/http-url';

const REF_MARKER = /\[\s*(link-[0-9a-f]{6})\s*\]/gi;
const BLANK_LINE = /\n[^\S\n]*\n\s*/u;
const PUNCTUATION_ONLY = /^[.,;:!?]+$/u;

/**
 * When the reply names one find, only that find's page may attach. A cited ref
 * for a different class is dropped. A reply that names no find title keeps the
 * pages it cited.
 */
export function pagesForNamedFind(
  voiced: string,
  pages: readonly { ref: string; url: string; title: string }[],
  titles: readonly string[],
): { ref: string; url: string; title: string }[] {
  const lower = voiced.toLowerCase();
  const named = titles
    .map((title) => title.trim())
    .filter((title) => title.length >= 2 && lower.includes(title.toLowerCase()));
  if (named.length === 0) return [...pages];
  const allowed = new Set(named.map((title) => title.toLowerCase()));
  return pages.filter((page) => allowed.has(page.title.trim().toLowerCase()));
}

/**
 * An unpriced answer that asks nothing still needs that find's class page.
 * The model's sentence stays. Only the known URL is added, and only for the
 * class the reply named, or for the current find when it named none.
 */
export function attachUnpricedFindPage(
  voiced: string,
  pages: readonly { ref: string; url: string; title: string }[],
  titles: readonly string[],
  previouslySent: readonly string[] = [],
): string {
  if (/[?\uFF1F\u061F]/u.test(voiced)) return voiced;
  if (pages.some((page) => page.url && voiced.includes(page.url))) return voiced;
  const allowed = pagesForUnpricedAttach(voiced, pages, titles, previouslySent);
  const urls = allowed
    .map((page) => absoluteHttpsUrl(page.url))
    .filter((url): url is string => Boolean(url));
  if (urls.length === 0) return voiced;
  return [voiced.trim(), ...urls].join('\n\n');
}

/**
 * A named reply keeps only that find's page. A reply that cites one ref keeps
 * only that page. A reply that names no camp and cites no ref gets the class
 * page Hale already sent for the camp just offered. When that page has not
 * gone out yet and the find has one page, that page is the next step. Several
 * current finds with no page already sent stay without a page.
 */
function pagesForUnpricedAttach(
  voiced: string,
  pages: readonly { ref: string; url: string; title: string }[],
  titles: readonly string[],
  previouslySent: readonly string[],
): { ref: string; url: string; title: string }[] {
  const lower = voiced.toLowerCase();
  const named = titles
    .map((title) => title.trim())
    .filter((title) => title.length >= 2 && lower.includes(title.toLowerCase()));
  if (named.length > 0) return pagesForNamedFind(voiced, pages, titles);
  const cited = [...voiced.matchAll(REF_MARKER)]
    .map((match) => match[1]?.toLowerCase() ?? '')
    .filter((ref) => ref.length > 0);
  if (cited.length > 0) {
    const wanted = new Set(cited);
    return pages.filter((page) => wanted.has(page.ref.toLowerCase()));
  }
  const offered = previouslyOfferedPages(pages, previouslySent);
  if (offered.length > 0) return offered;
  return pages.length === 1 ? [...pages] : [];
}

function previouslyOfferedPages(
  pages: readonly { ref: string; url: string; title: string }[],
  previouslySent: readonly string[],
): { ref: string; url: string; title: string }[] {
  for (let index = previouslySent.length - 1; index >= 0; index -= 1) {
    const body = previouslySent[index] ?? '';
    const hits = pages
      .map((page) => ({ page, at: body.lastIndexOf(page.url) }))
      .filter((hit) => hit.page.url.length > 0 && hit.at >= 0)
      .sort((left, right) => left.at - right.at);
    const offered = hits.at(-1)?.page;
    if (offered) return [offered];
  }
  return [];
}

/** Cite a named class, then place only the pages that belong to the class named. */
export function attachFindPages(
  voiced: string,
  pages: readonly { ref: string; url: string; title: string }[],
  titles: readonly string[] = pages.map((page) => page.title),
): string {
  const allowed = pagesForNamedFind(voiced, pages, titles);
  return attachCitedFindPages(citeNamedFindPages(voiced, allowed), allowed);
}

export function citeNamedFindPages(
  voiced: string,
  pages: readonly { ref: string; url: string; title: string }[],
): string {
  let next = voiced;
  const lower = () => next.toLowerCase();
  for (const page of pages) {
    const title = page.title.trim();
    const ref = page.ref.trim();
    if (title.length < 2 || !/^link-[0-9a-f]{6}$/i.test(ref)) continue;
    if (lower().includes(`[${ref.toLowerCase()}]`)) continue;
    if (!lower().includes(title.toLowerCase())) continue;
    const paragraphs = next.split(BLANK_LINE);
    const at = paragraphs.findIndex((paragraph) =>
      paragraph.toLowerCase().includes(title.toLowerCase()),
    );
    if (at < 0) continue;
    paragraphs[at] = `${paragraphs[at]?.trimEnd() ?? ''} [${ref}]`;
    next = paragraphs.join('\n\n');
  }
  return next;
}

export function attachCitedFindPages(
  voiced: string,
  pages: readonly { ref: string; url: string }[],
): string {
  const byRef = new Map(pages.map((page) => [page.ref.toLowerCase(), page.url]));
  const markers = [...voiced.matchAll(REF_MARKER)];
  // A reply that cites no known find page is left as written, aside from
  // dropping a marker that matches no page. Tidying it would close a French
  // space before "?" and rejoin paragraphs the send path already shaped.
  if (!markers.some((match) => byRef.has(match[1]?.toLowerCase() ?? ''))) {
    if (markers.length === 0) return voiced;
    return voiced.replace(REF_MARKER, '').replace(/[ \t]{2,}/g, ' ');
  }
  const paragraphs = voiced.split(BLANK_LINE);
  const bubbles: string[] = [];
  const seen = new Set<string>();

  for (const paragraph of paragraphs) {
    const cited: string[] = [];
    const stripped = paragraph.replace(REF_MARKER, (_marker, ref: string) => {
      const url = absoluteHttpsUrl(byRef.get(ref.toLowerCase()));
      if (url && !seen.has(url) && !cited.includes(url)) cited.push(url);
      return '';
    });
    const body = tidyCited(stripped);
    if (body && !PUNCTUATION_ONLY.test(body)) {
      // Split the closing question only when a page is going between the pick
      // and that question. A reply with no cited page stays the sentences the
      // model wrote.
      const split = cited.length > 0 ? splitTrailingQuestion(body) : { lead: body, question: null };
      if (split.lead) bubbles.push(split.lead);
      for (const url of cited) {
        seen.add(url);
        bubbles.push(url);
      }
      if (split.question) bubbles.push(split.question);
    } else {
      for (const url of cited) {
        seen.add(url);
        bubbles.push(url);
      }
    }
  }

  const placed = seen.size > 0;
  return (placed ? closeWithQuestion(bubbles) : bubbles).join('\n\n');
}

function tidyCited(value: string): string {
  return value
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +\n/g, '\n')
    .replace(/\n +/g, '\n')
    .trim();
}

function splitTrailingQuestion(body: string): { lead: string; question: string | null } {
  const match = /^(.*?[.!])\s+([^.!?]*[?？])\s*$/u.exec(body);
  if (!match?.[1] || !match[2]) return { lead: body, question: null };
  const lead = match[1].trim();
  const question = match[2].trim();
  if (!lead || !question) return { lead: body, question: null };
  return { lead, question };
}

/** A page that landed after the closing question moves back in front of it. */
export function closeWithQuestion(bubbles: readonly string[]): string[] {
  const questionAt = bubbles.findLastIndex(
    (bubble) => /[?？]/.test(bubble) && !bubble.startsWith('https://'),
  );
  if (questionAt < 0 || questionAt === bubbles.length - 1) return [...bubbles];
  const question = bubbles[questionAt] as string;
  const rest = bubbles.filter((_, index) => index !== questionAt);
  return [...rest, question];
}
