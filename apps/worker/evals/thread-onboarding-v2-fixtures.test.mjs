import { describe, expect, it } from 'vitest';
import { threadV2Misses } from './thread-onboarding-v2-fixtures.mjs';

const fixture = { answerBeforeOffer: true };

const splitAnswer =
  "Google shares the whole inbox, but Hale only keeps kids' stuff.\n\nDisconnect anytime.\n\nWant me to watch Gmail and the calendar?";
const wholeAnswer =
  "Google shares the whole inbox, but Hale only keeps kids' stuff. Disconnect anytime.";

describe('google answer grading', () => {
  it('accepts an answer that is first and split across short bubbles', () => {
    expect(splitAnswer.split('\n\n')[0]?.includes(wholeAnswer)).toBe(false);
    expect(
      threadV2Misses(fixture, {
        reply: splitAnswer,
        questionAnswer: wholeAnswer,
        parentQuestion: true,
      }),
    ).toEqual([]);
  });

  it('fails a reply that asks before it answers', () => {
    expect(
      threadV2Misses(fixture, {
        reply:
          'Want me to watch Gmail and the calendar?\n\nGoogle shares the whole inbox and calendar.',
        questionAnswer: 'Google shares the whole inbox and calendar.',
        parentQuestion: true,
      }),
    ).toEqual(expect.arrayContaining(['answer:not_first', 'offer:not_after_answer']));
  });
});
