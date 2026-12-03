/**
 * VIL-915 — shape a model-written cold-start reply into iMessage bubbles.
 *
 * The words come from the model. This only splits them: one or two short
 * lines, each URL alone so the preview card can show, and at most one question.
 * An empty reply stays empty. Nothing here is a sentence Hale sends on its own.
 */

const URL_IN_TEXT = /https?:\/\/[^\s<>)]+/gi;

function tidy(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function hasQuestion(value: string): boolean {
  return /[?？]/.test(value);
}

export function katThread(input: {
  prose: string;
  url: string | null;
  ask: string | null;
}): string[] {
  const urls: string[] = [];
  const stripped = input.prose.replace(URL_IN_TEXT, (match) => {
    const clean = match.replace(/[.,;:!?)]+$/g, '');
    if (/^https:\/\/\S+$/i.test(clean) && !urls.includes(clean)) urls.push(clean);
    return ' ';
  });
  const bubbles = stripped
    .split(/\n+/)
    .map((line) => tidy(line))
    .filter((line) => line.length > 0);
  if (bubbles.length === 0) return [];
  const extra = input.url?.trim() ?? '';
  if (/^https:\/\/\S+$/i.test(extra) && !urls.includes(extra)) urls.push(extra);
  bubbles.push(...urls);
  const ask = input.ask ? tidy(input.ask) : '';
  if (ask && !bubbles.some(hasQuestion) && !hasQuestion(bubbles.join(' '))) {
    bubbles.push(ask);
  }
  return bubbles;
}
