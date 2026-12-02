// The objective half of the coach-bubbles eval: the SHAPE of what the router would send,
// never its wording. Meaning (language, where the question sits, over-splitting) is the
// judge's (run-coach-bubbles-eval.mjs).

const PAGE_ONLY = /^https:\/\/\S+$/;

function urlsIn(bubble) {
  return bubble.match(/https?:\/\/\S+/gi) ?? [];
}

/**
 * What is wrong with the bubbles a case would send, as named failures. `bubbles` is the
 * router's split of the reply the real post-processor produced. `turn` is what the turn's
 * tools saw: the tools it called, and the offer sentence `offer_full_plan` registered,
 * which code appends to the last bubble that is words.
 *
 * A bubble that is only one https page is the preview card for the pick before it. It
 * does not count toward the length budget. A page inside a sentence, or two pages in
 * one bubble, does not.
 */
export function bubbleShapeFailures(bubbles, fixture, turn = { calls: [], offer: null }) {
  const failures = [];
  if (bubbles.length === 0) failures.push('no bubble');
  if (bubbles.some((bubble) => bubble.trim() === '')) failures.push('an empty bubble');
  for (const bubble of bubbles) {
    const urls = urlsIn(bubble);
    if (urls.length > 1) failures.push('two page addresses in one bubble');
    else if (urls.length === 1 && !PAGE_ONLY.test(bubble.trim())) {
      failures.push('a page address inside a sentence');
    }
  }
  const textBubbles = bubbles.filter((bubble) => !PAGE_ONLY.test(bubble.trim()));
  if (fixture.maxBubbles !== undefined && textBubbles.length > fixture.maxBubbles) {
    failures.push(`bubbles: ${textBubbles.length}, at most ${fixture.maxBubbles}`);
  }
  for (const name of fixture.neverSays ?? []) {
    const lower = name.toLowerCase();
    if (bubbles.some((bubble) => bubble.toLowerCase().includes(lower))) {
      failures.push(`names "${name}"`);
    }
  }
  for (const tool of fixture.mustCall ?? []) {
    if (!turn.calls.includes(tool)) failures.push(`never called ${tool}`);
  }
  if (turn.offer) {
    const lastText = textBubbles.at(-1) ?? '';
    if (!lastText.includes(turn.offer)) {
      failures.push('the offer is not in the last bubble');
    }
    const lastTextIndex = bubbles.findLastIndex((bubble) => !PAGE_ONLY.test(bubble.trim()));
    const seen = bubbles.join('\n').split(turn.offer).length - 1;
    if (seen > 1 || bubbles.slice(0, lastTextIndex).some((bubble) => bubble.includes(turn.offer))) {
      failures.push('the offer arrives twice or early');
    }
  }
  return failures;
}
