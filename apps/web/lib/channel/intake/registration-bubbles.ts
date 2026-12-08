/** Prose bubbles on the intake registration opening. A page-address bubble is not capped. */
export const REGISTRATION_PROSE_BUBBLE_MAX = 80;

const EDGE = new Set([' ', '\t', ':', ',', ';', '(', ')', '[', ']', '<', '>', '"', "'"]);

function trimEdge(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && EDGE.has(text[start] ?? '')) start += 1;
  while (end > start && EDGE.has(text[end - 1] ?? '')) end -= 1;
  return text.slice(start, end);
}

function collapseSpace(text: string): string {
  let out = '';
  let pending = false;
  for (const ch of text) {
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pending = out.length > 0;
      continue;
    }
    if (pending) out += ' ';
    pending = false;
    out += ch;
  }
  return trimEdge(out);
}

/**
 * The registration reply as bubbles. A handed page address is its own bubble,
 * including when the model wrote it on the same line as the sentence. A line
 * that is already only that address stays one bubble.
 */
export function registrationBubbles(text: string, urls: readonly string[]): string[] {
  const handed = [...new Set(urls.filter((url) => url.length > 0))];
  const seen = new Set<string>();
  const bubbles: string[] = [];
  for (const raw of text.split('\n')) {
    let rest = raw.trim();
    if (rest.length === 0) continue;
    const found: string[] = [];
    for (const url of handed) {
      if (!rest.includes(url)) continue;
      found.push(url);
      rest = rest.split(url).join(' ');
    }
    const prose = collapseSpace(rest);
    if (prose.length > 0) bubbles.push(prose);
    for (const url of found) {
      if (seen.has(url)) continue;
      seen.add(url);
      bubbles.push(url);
    }
  }
  return bubbles;
}

/** True when a handed page address shares a bubble with any other character. */
export function registrationUrlSharesProse(
  bubbles: readonly string[],
  urls: readonly string[],
): boolean {
  const handed = urls.filter((url) => url.length > 0);
  return bubbles.some((bubble) =>
    handed.some((url) => bubble.includes(url) && bubble.trim() !== url),
  );
}

/** The longest bubble that is not only a handed page address. */
export function longestRegistrationProse(
  bubbles: readonly string[],
  urls: readonly string[],
): number {
  const handed = new Set(urls.filter((url) => url.length > 0));
  let max = 0;
  for (const bubble of bubbles) {
    if (handed.has(bubble.trim())) continue;
    if (bubble.length > max) max = bubble.length;
  }
  return max;
}
