/**
 * Pages a find reply cites, placed the way a friend texts: the pick, then the
 * page, then at most one question. Markers are removed. A space left in front
 * of punctuation is closed, and a bubble that is only punctuation is dropped.
 */

import { absoluteHttpsUrl } from '~/lib/format/http-url';

const REF_MARKER = /\[\s*(link-[0-9a-f]{6})\s*\]/gi;
const BLANK_LINE = /\n[^\S\n]*\n\s*/u;
const PUNCTUATION_ONLY = /^[.,;:!?]+$/u;

export function attachCitedFindPages(
  voiced: string,
  pages: readonly { ref: string; url: string }[],
): string {
  const byRef = new Map(pages.map((page) => [page.ref.toLowerCase(), page.url]));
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
      const split = splitTrailingQuestion(body);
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

  return closeWithQuestion(bubbles).join('\n\n');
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
