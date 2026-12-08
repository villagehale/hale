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

const OPENING_RUN = 6;

function isPageLine(line: string, urls: readonly string[]): boolean {
  const trimmed = line.trim();
  if (urls.includes(trimmed)) return true;
  return trimmed.includes('://') && !trimmed.includes(' ');
}

function token(raw: string): string {
  let text = raw;
  while (
    text.endsWith('.') ||
    text.endsWith(',') ||
    text.endsWith(':') ||
    text.endsWith(';') ||
    text.endsWith('!') ||
    text.endsWith('?')
  ) {
    text = text.slice(0, -1);
  }
  return text.toLowerCase();
}

function tokens(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of text) {
    if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') {
      if (cur) out.push(token(cur));
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(token(cur));
  return out.filter((part) => part.length > 0);
}

function runAt(hay: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || hay.length < needle.length) return false;
  for (let start = 0; start + needle.length <= hay.length; start += 1) {
    let same = true;
    for (let at = 0; at < needle.length; at += 1) {
      if (hay[start + at] !== needle[at]) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}

function lineRepeats(prose: readonly string[], line: string): boolean {
  const needle = tokens(line);
  if (needle.length === 0) return false;
  const width = Math.min(OPENING_RUN, needle.length);
  for (const bubble of prose) {
    const hay = tokens(bubble);
    if (needle.length < OPENING_RUN) {
      if (runAt(hay, needle)) return true;
      continue;
    }
    for (let start = 0; start + width <= needle.length; start += 1) {
      if (runAt(hay, needle.slice(start, start + width))) return true;
    }
  }
  return false;
}

/**
 * The opening was already sent. A draft restates it when its prose still carries
 * that line, or a run of it, including the sentence the page handed the writer.
 * A bubble that is only the page address does not restate anything.
 */
export function restatesRegistrationOpening(
  bubbles: readonly string[],
  alreadySent: string,
  sentence: string,
  urls: readonly string[],
): boolean {
  const prose = bubbles
    .map((bubble) => bubble.trim())
    .filter((bubble) => bubble.length > 0 && !isPageLine(bubble, urls));
  if (prose.length === 0) return false;
  const forbidden = [...alreadySent.split('\n'), ...sentence.split('\n')]
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isPageLine(line, urls));
  return forbidden.some((line) => lineRepeats(prose, line));
}

/** Registration bubbles already in this chat. The hello and later asks are not these. */
export function registrationLinesAlreadySent(
  lines: readonly { direction: 'in' | 'out'; body: string; registration?: boolean }[],
): string | undefined {
  const kept = lines.flatMap((line) => {
    if (line.direction !== 'out' || line.registration !== true) return [];
    const body = line.body.trim();
    return body.length > 0 ? [body] : [];
  });
  return kept.length > 0 ? kept.join('\n') : undefined;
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
