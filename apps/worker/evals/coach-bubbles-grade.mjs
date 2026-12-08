// The objective half of the coach-bubbles eval: the SHAPE of what the router would send,
// never its wording. Meaning (language, where the question sits, over-splitting) is the
// judge's (run-coach-bubbles-eval.mjs).

/** The longest bubble of words the Kat bar allows (friend-voice KAT_BUBBLE_MAX). */
export const KAT_BUBBLE_MAX = 160;
/** The Kat bar's short bubble: two lines on a phone. */
export const KAT_SHORT_BUBBLE = 80;

/** The Kat bar's share of bubbles of words at or under {@link KAT_SHORT_BUBBLE}. */
export const KAT_SHORT_SHARE_MIN = 0.8;

/** Share of bubbles of words at or under {@link KAT_SHORT_BUBBLE}; the bar is {@link KAT_SHORT_SHARE_MIN}. */
export function katShortShare(bubbleSets) {
  const words = bubbleSets.flat().filter((bubble) => !isPageBubble(bubble));
  if (words.length === 0) return null;
  return words.filter(isKatShort).length / words.length;
}

/** Barton's Kat threads: about 80 English characters, or 40 Chinese, is two phone lines. */
export function isKatShort(bubble) {
  const text = bubble.trim();
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  return han > text.length / 3
    ? text.length <= KAT_SHORT_BUBBLE / 2
    : text.length <= KAT_SHORT_BUBBLE;
}

function urlsIn(bubble) {
  return bubble.match(/https?:\/\/\S+/gi) ?? [];
}

function isPageBubble(bubble) {
  return /^https?:\/\/\S+$/i.test(bubble.trim());
}

/**
 * What is wrong with the bubbles a case would send, as named failures. `bubbles` is the
 * router's split of the reply the real post-processor produced. `turn` is what the turn's
 * tools saw: the tools it called, and the offer sentence `offer_full_plan` registered,
 * which code appends to the last bubble.
 *
 * A page address is a bubble of its own (E6): iMessage previews a link only when the
 * message is just the link. A bubble that mixes words and an address fails, and so does
 * one with two addresses. The count limit is on bubbles of words; a page bubble is not
 * one of them.
 */
export function bubbleShapeFailures(bubbles, fixture, turn = { calls: [], offer: null }) {
  const failures = [];
  if (bubbles.length === 0) failures.push('no bubble');
  if (bubbles.some((bubble) => bubble.trim() === '')) failures.push('an empty bubble');
  for (const bubble of bubbles) {
    if (urlsIn(bubble).length > 1) failures.push('two page addresses in one bubble');
    else if (urlsIn(bubble).length === 1 && !isPageBubble(bubble)) {
      failures.push('a page address shares a bubble with words');
    }
  }
  // The Kat bar (VIL-952): no bubble of words past 160 characters, one question at most.
  for (const bubble of bubbles.filter((b) => !isPageBubble(b))) {
    if (bubble.trim().length > KAT_BUBBLE_MAX)
      failures.push(`a bubble over ${KAT_BUBBLE_MAX} characters`);
    if ((bubble.match(/[?？]/g) ?? []).length > 1) failures.push('two questions in one bubble');
  }
  if (fixture.maxPicks !== undefined) {
    const named = (fixture.village ?? []).filter((pick) =>
      bubbles.some((bubble) => bubble.toLowerCase().includes(pick.title.toLowerCase())),
    ).length;
    if (named > fixture.maxPicks)
      failures.push(`picks named: ${named}, at most ${fixture.maxPicks}`);
  }
  const wordBubbles = bubbles.filter((bubble) => !isPageBubble(bubble)).length;
  if (fixture.maxBubbles !== undefined && wordBubbles > fixture.maxBubbles) {
    failures.push(`bubbles: ${wordBubbles}, at most ${fixture.maxBubbles}`);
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
    const last = bubbles.at(-1) ?? '';
    if (!last.includes(turn.offer)) {
      failures.push('the offer is not in the last bubble');
    }
    const seen = bubbles.join('\n').split(turn.offer).length - 1;
    if (seen > 1 || bubbles.slice(0, -1).some((bubble) => bubble.includes(turn.offer))) {
      failures.push('the offer arrives twice or early');
    }
  }
  return failures;
}
