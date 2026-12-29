import { describe, expect, it } from 'vitest';
import { THREAD_V2_FIXTURES, threadV2Misses } from './thread-onboarding-v2-fixtures.mjs';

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

  it('grades a name correction, a new sibling, and the art search fields', () => {
    expect(
      threadV2Misses(
        { expectChild: { name: 'Ada', corrects: 'Maya' }, childOnce: true },
        { children: [{ name: 'Ada', corrects: 'Maya' }] },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { expectChild: { name: 'Ada', theirs: true, corrects: null }, childOnce: true },
        { children: [{ name: 'Ada', theirs: true }] },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { findKeywordsExclude: ['art', 'young artist', 'painting'] },
        { findKeywords: [] },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { findKeywordsKeepArt: true },
        { findAsk: 'art', findKeywords: ['art'] },
      ),
    ).toEqual([]);
    expect(threadV2Misses({ findKeywordsKeepArt: true }, { findKeywords: ['swim'] })).toEqual([
      'findKeywords:dropped:art',
      'findAsk:dropped:art:null',
    ]);
    expect(
      threadV2Misses(
        { namesAlternative: 'Young Artist', saysNothingFits: true },
        { reply: 'Young Artist is the closest class.', saysNothing: true },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { namesAlternative: 'Young Artist', saysNothingFits: true },
        { reply: 'Young Artist is the closest class.', saysNothing: false },
      ),
    ).toEqual(['saysNothing:false']);
  });

  it('gives the new find fixtures a ref and grades the live find fields', () => {
    const ids = [
      'name-correction',
      'new-sibling',
      'saturday-morning-after-art',
      'cheaper-keeps-art',
      'price-miss-alternative',
    ];
    for (const id of ids) {
      const row = THREAD_V2_FIXTURES.find((fixture) => fixture.id === id);
      expect(row?.liveFindSchema).toBe(true);
      for (const line of row?.over?.findLines ?? []) {
        const parsed = JSON.parse(line);
        expect(parsed.ref).toMatch(/^link-[0-9a-f]{6}$/);
        expect(parsed.name).toBeTruthy();
      }
    }
    const saturday = THREAD_V2_FIXTURES.find((fixture) => fixture.id === 'saturday-morning-after-art');
    expect(saturday?.over?.recentTurns?.at(-1)?.body).toBe(
      'Nope, no app needed — everything happens right here over text.',
    );
    expect(
      threadV2Misses(
        { expectFind: { findDay: 'saturday', findTimeOfDay: 'morning', findMaxPrice: 20 } },
        { findDay: 'saturday', findTimeOfDay: 'morning', findMaxPrice: 20 },
      ),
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
