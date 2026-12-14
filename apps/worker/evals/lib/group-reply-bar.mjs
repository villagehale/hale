/**
 * Numeric bar for a group reply. The judge does not decide it.
 *
 * Across the bubbles of one case:
 * - at least 80% are 80 characters or under, or are one sentence at or under 160
 *   (a sentence is not cut to hit 80)
 * - none is over 160
 * - at most one question mark in a bubble
 * - a turn that needs a reply has at least one bubble
 */

export const GROUP_BUBBLE_AIM = 80;
export const GROUP_BUBBLE_MAX = 160;

/** One sentence at or under the hard max. Cutting it would split the sentence. */
function oneSentenceWithinMax(bubble) {
  if (bubble.length > GROUP_BUBBLE_MAX) return false;
  const body = bubble.trim().replace(/[.!?？！]+$/u, '');
  return !/[.!?？！\n]/u.test(body);
}

/**
 * @param {string[]} bubbles
 * @returns {string[]}
 */
export function groupReplyBarFailures(bubbles) {
  const words = (Array.isArray(bubbles) ? bubbles : [])
    .map((bubble) => String(bubble))
    .filter((bubble) => bubble.trim() !== '');
  const failures = [];
  if (words.length === 0) failures.push('no reply');
  for (const bubble of words) {
    if (bubble.length > GROUP_BUBBLE_MAX) {
      failures.push(
        `a bubble is ${bubble.length} characters; none may be over ${GROUP_BUBBLE_MAX}`,
      );
    }
    const marks = (bubble.match(/[?？]/g) ?? []).length;
    if (marks > 1) failures.push(`a bubble has ${marks} questions; at most one`);
  }
  if (words.length > 0) {
    const short = words.filter(
      (bubble) => bubble.length <= GROUP_BUBBLE_AIM || oneSentenceWithinMax(bubble),
    ).length;
    if (short * 5 < words.length * 4) {
      const share = Math.round((short / words.length) * 100);
      failures.push(
        `${short} of ${words.length} bubbles are ${GROUP_BUBBLE_AIM} characters or under (${share}%); at least 80% have to be`,
      );
    }
  }
  return [...new Set(failures)];
}
