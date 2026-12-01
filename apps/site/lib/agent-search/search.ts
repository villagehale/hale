import type { Passage } from './passages';

/** The standard's own default for results per answer. */
export const MAX_RESULTS = 10;
export const MAX_QUERY_CHARS = 200;

const TITLE_WEIGHT = 2;
const STEM_CHARS = 4;

/** Words by their first letters, so "price" finds "Pricing". Han is written without spaces: one character is one word. */
function stems(text: string): Set<string> {
  const found = text.toLowerCase().match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu);
  return new Set(found?.map((word) => word.slice(0, STEM_CHARS)));
}

/**
 * The passages that hold words of the question, best first. A word counts by how few passages
 * hold it, so "what does it cost" is about the cost, and double in a title.
 */
export function searchPassages(
  passages: readonly Passage[],
  query: string,
): { passage: Passage; score: number }[] {
  const pages = passages.map((passage) => ({
    passage,
    title: stems(passage.title),
    text: stems(passage.text),
  }));
  const asked = [...stems(query)].flatMap((stem) => {
    const holders = pages.filter(({ title, text }) => title.has(stem) || text.has(stem)).length;
    return holders > 0 ? [{ stem, weight: 1 / holders }] : [];
  });
  const most = TITLE_WEIGHT * asked.reduce((sum, { weight }) => sum + weight, 0);
  return pages
    .map(({ passage, title, text }) => {
      const points = asked.reduce(
        (sum, { stem, weight }) =>
          sum + weight * (title.has(stem) ? TITLE_WEIGHT : text.has(stem) ? 1 : 0),
        0,
      );
      return { passage, score: points / most };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESULTS);
}

/** The answer in the standard's form: a heading per result, its source, and its words. */
export function resultsAsMarkdown(
  query: string,
  results: readonly { passage: Passage; score: number }[],
): string {
  return [
    `# Search results for: ${JSON.stringify(query)}\n`,
    ...results.map(
      ({ passage, score }) =>
        `## ${passage.url} (score: ${score.toFixed(3)})\n\n# ${passage.title}\n\n${passage.text}\n`,
    ),
  ].join('\n');
}
