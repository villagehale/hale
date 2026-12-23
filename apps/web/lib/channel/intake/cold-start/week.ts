/**
 * VIL-915 — shape a model-written cold-start reply into iMessage bubbles.
 *
 * The words come from the model. This only splits them: one or two short
 * lines, each https page alone so the preview card can show, and at most one
 * question. An empty reply stays empty. Nothing here is a sentence Hale sends
 * on its own.
 */

import { absoluteHttpsUrl, safeHttpUrl } from '~/lib/format/http-url';
import { wordSpans } from '~/lib/format/link-shape';

function tidy(value: string): string {
  return value
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasQuestion(value: string): boolean {
  return /[?？]/.test(value);
}

const TRAILING_PUNCTUATION = /^[.,;:!?)\]}>"'”’]+/u;

/** Scheme pages leave the prose. Only https is its own bubble. */
function cutPages(text: string): { prose: string; urls: string[] } {
  const urls: string[] = [];
  let prose = '';
  let at = 0;
  for (const span of wordSpans(text)) {
    const https = absoluteHttpsUrl(span.word);
    if (https === null && safeHttpUrl(span.word) === null) continue;
    prose += text.slice(at, span.from);
    let end = span.to;
    const rest = text.slice(end);
    const trailing = rest.match(TRAILING_PUNCTUATION);
    if (trailing?.[0]) end += trailing[0].length;
    at = end;
    if (https && !urls.includes(https)) urls.push(https);
  }
  prose += text.slice(at);
  return { prose, urls };
}

export function katThread(input: {
  prose: string;
  url: string | null;
  ask: string | null;
}): string[] {
  const cut = cutPages(input.prose);
  const bubbles = cut.prose
    .split(/\n+/)
    .map((line) => tidy(line))
    .filter((line) => line.length > 0 && !/^[.,;:!?]+$/u.test(line));
  if (bubbles.length === 0) return [];
  const urls = cut.urls;
  const extra = absoluteHttpsUrl(input.url);
  if (extra && !urls.includes(extra)) urls.push(extra);
  const questionAt = bubbles.findLastIndex(hasQuestion);
  if (urls.length > 0) {
    if (questionAt >= 0) bubbles.splice(questionAt, 0, ...urls);
    else bubbles.push(...urls);
  }
  const ask = input.ask ? tidy(input.ask) : '';
  if (ask && !bubbles.some(hasQuestion) && !hasQuestion(bubbles.join(' '))) {
    bubbles.push(ask);
  }
  return bubbles;
}
