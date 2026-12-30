import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  THREAD_V2_FIXTURES,
  promiseOnlyFindReply,
  threadV2Misses,
} from './thread-onboarding-v2-fixtures.mjs';

const fixture = { answerBeforeOffer: true };

const splitAnswer =
  "Google shares the whole inbox, but Hale only keeps kids' stuff.\n\nDisconnect anytime.\n\nWant me to watch Gmail and the calendar?";
const wholeAnswer =
  "Google shares the whole inbox, but Hale only keeps kids' stuff. Disconnect anytime.";

describe('google wants gmail grading', () => {
  it('requires both connectors and sendability, and does not read the reply text', () => {
    const fixture = THREAD_V2_FIXTURES.find((row) => row.id === 'google-wants-gmail');
    expect(fixture?.over.step).toBe('google');
    expect(fixture?.offersBoth).toBe(true);
    expect(fixture?.offersGmail).toBeUndefined();
    expect(fixture?.noYes).toBeUndefined();
    expect(fixture?.expect?.parentQuestion).toBeUndefined();
    expect(
      threadV2Misses(
        fixture,
        {
          reply: 'Gmail and the calendar are both on the link above.',
          parentQuestion: false,
          connectGoogle: true,
          asks: false,
          connectorsOffered: ['gmail', 'calendar'],
        },
        { judged: { ok: true } },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        fixture,
        {
          reply: 'That covers Gmail.',
          parentQuestion: false,
          connectorsOffered: ['gmail'],
        },
        { judged: { ok: true } },
      ),
    ).toEqual(['connectorsOffered:["gmail"]']);
    expect(
      threadV2Misses(
        fixture,
        {
          reply: 'Want me to watch your calendar?',
          parentQuestion: true,
          connectorsOffered: ['calendar'],
        },
        { judged: { ok: true } },
      ),
    ).toEqual(['connectorsOffered:["calendar"]']);
    expect(
      threadV2Misses(
        fixture,
        {
          reply: 'Gmail and the calendar are both on the link above.',
          connectorsOffered: ['gmail', 'calendar'],
        },
        { judged: { ok: false, reason: 'topic' } },
      ),
    ).toEqual(['reply:unsendable:topic']);
  });
});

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
      threadV2Misses({ findKeywordsKeepArt: true }, { findAsk: 'art', findKeywords: ['art'] }),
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

  it('grades the first bubble reacting before the class name', () => {
    expect(
      threadV2Misses(
        { reactsBeforeName: 'Light Circuit', namesAlternative: 'Light Circuit' },
        { reply: 'That Saturday workshop looks fun.\n\nLight Circuit is at 10. Want that one?' },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { reactsBeforeName: 'Light Circuit', namesAlternative: 'Light Circuit' },
        { reply: 'Light Circuit fits Ada this Saturday. Want that one?' },
      ),
    ).toEqual(['reply:opens_with:Light Circuit']);
  });

  it('grades nothing-fits-first before the closest alternative', () => {
    expect(
      threadV2Misses(
        { namesAlternative: 'Young Artist', saysNothingFits: true, nothingFitsFirst: true },
        {
          reply: 'Nothing fits under $20. Young Artist is the closest, at $63.72. Want that one?',
          saysNothing: true,
        },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { namesAlternative: 'Young Artist', saysNothingFits: true, nothingFitsFirst: true },
        {
          reply: 'Young Artist is the closest class, though it is over $20. Want that one?',
          saysNothing: true,
        },
      ),
    ).toEqual(['reply:opens_with:Young Artist']);
  });

  it('grades a mixed decline and a different question as both answered', () => {
    expect(
      threadV2Misses(
        { answersDecline: true, namesAlternative: 'Indoor Play Gym' },
        {
          reply:
            "I won't sign Maya up or pay for gymnastics. Indoor Play Gym is on Saturday. Want that one?",
        },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { answersDecline: true, namesAlternative: 'Indoor Play Gym' },
        { reply: "I won't sign Maya up or pay for gymnastics." },
      ),
    ).toEqual(['reply:missing:Indoor Play Gym']);
    expect(
      threadV2Misses(
        { answersDecline: true, namesAlternative: 'Indoor Play Gym' },
        { reply: 'Indoor Play Gym is on Saturday. Want that one?' },
      ),
    ).toEqual(['reply:decline_unanswered']);
  });

  it('gives the new find fixtures a ref and grades the live find fields', () => {
    const ids = [
      'name-correction',
      'new-sibling',
      'saturday-morning-after-art',
      'cheaper-keeps-art',
      'price-miss-alternative',
      'kat-find-opener',
      'kat-find-opener-next',
      'mixed-decline-weekend',
      'mixed-decline-weekend-found',
      'shown-alternative',
      'outside-area-alternative',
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
    const saturday = THREAD_V2_FIXTURES.find(
      (fixture) => fixture.id === 'saturday-morning-after-art',
    );
    expect(saturday?.over?.recentTurns?.at(-1)?.body).toBe(
      'Nope, no app needed — everything happens right here over text.',
    );
    const next = THREAD_V2_FIXTURES.find((fixture) => fixture.id === 'kat-find-opener-next');
    expect(next?.appendAfter).toBe('kat-find-opener');
    const mixedFound = THREAD_V2_FIXTURES.find(
      (fixture) => fixture.id === 'mixed-decline-weekend-found',
    );
    expect(mixedFound?.appendAfter).toBe('mixed-decline-weekend');
    expect(mixedFound?.sendable).toBe(true);
    expect(mixedFound?.over?.search?.ran).toBe(true);
    const mixedFirst = THREAD_V2_FIXTURES.find((fixture) => fixture.id === 'mixed-decline-weekend');
    expect(mixedFirst?.over?.search).toBeUndefined();
    expect(mixedFirst?.sendable).toBe(true);
    expect(
      promiseOnlyFindReply(
        ['{"name":"Light Circuit"}'],
        "I'll keep an eye out and text you what I find.",
      ),
    ).toBe(true);
    expect(promiseOnlyFindReply(['{"name":"Light Circuit"}'], 'Light Circuit is Saturday.')).toBe(
      false,
    );
    expect(
      promiseOnlyFindReply(
        ['{"name":"Gymnastics Level 1"}'],
        'No worries, nothing is booked or paid for. For indoor weekend ideas in Toronto, is Maya into swim, skate, or arts?',
        ['Gymnastics Level 1'],
      ),
    ).toBe(false);
    expect(
      threadV2Misses(
        { expectFind: { findDay: 'saturday', findTimeOfDay: 'morning', findMaxPrice: 20 } },
        { findDay: 'saturday', findTimeOfDay: 'morning', findMaxPrice: 20 },
      ),
    ).toEqual([]);
  });

  it('accepts a closest alternative that names the already shown class again', () => {
    const shown = THREAD_V2_FIXTURES.find((row) => row.id === 'shown-alternative');
    expect(
      threadV2Misses(
        shown,
        {
          reply:
            'Nothing Saturday is under $1.\n\nClosest is Light Circuit again, $5.52 at Jimmie Simpson.\n\nWould another day or a slightly higher budget work?',
          saysNothing: true,
        },
        { judged: { ok: true } },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        shown,
        {
          reply: 'Nothing Saturday is under $1. Would another day work?',
          saysNothing: true,
        },
        { judged: { ok: true } },
      ),
    ).toContain('reply:shown_before_unsaid');
    expect(
      threadV2Misses(
        shown,
        {
          reply:
            'Nothing Saturday is under $1.\n\nClosest is Light Circuit, $5.52 at Jimmie Simpson.\n\nWould another day or a slightly higher budget work?',
          saysNothing: true,
        },
        { judged: { ok: true } },
      ),
    ).toContain('reply:shown_before_unsaid');
  });

  it('grades a closest alternative that names the area outside the stated one', () => {
    const outside = THREAD_V2_FIXTURES.find((row) => row.id === 'outside-area-alternative');
    expect(outside?.saysArea).toBe('Scarborough');
    expect(outside?.over?.findArea).toBe('east end');
    expect(outside?.over?.findLines?.[0]).toContain('"area":"Scarborough"');
    const skill = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '../../../packages/agent/skills/onboarding-friend-thread-v2.md',
      ),
      'utf8',
    );
    expect(skill).toContain(
      "When the only closest alternative is outside the parent's stated area, say which area it's in.",
    );
    expect(
      threadV2Misses(
        { saysArea: 'Scarborough', namesAlternative: 'Saturday Swim', nothingFitsFirst: true },
        {
          reply:
            'Nothing in the east end fits. Saturday Swim in Scarborough is the closest. Want that one?',
          saysNothing: true,
        },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        { saysArea: 'Scarborough', namesAlternative: 'Saturday Swim', nothingFitsFirst: true },
        {
          reply: 'Nothing fits. Saturday Swim is the closest. Want that one?',
          saysNothing: true,
        },
      ),
    ).toEqual(['reply:area_unsaid:Scarborough']);
  });

  it('grades a held first speak on capture fields only', () => {
    const mixed = THREAD_V2_FIXTURES.find((row) => row.id === 'mixed-decline-weekend');
    const saturday = THREAD_V2_FIXTURES.find((row) => row.id === 'saturday-morning-after-art');
    expect(
      threadV2Misses(
        mixed,
        {
          reply:
            'No worries, nothing is booked or paid for. For indoor weekend ideas in Toronto, is Maya into swim, skate, or arts?',
          findExclude: ['gymnastics'],
          findWindow: 'weekend',
        },
        { judged: { ok: false, reason: 'invented' }, held: true },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        mixed,
        {
          reply: 'Indoor ideas this weekend.',
          findExclude: [],
          findWindow: 'weekend',
        },
        { held: true },
      ),
    ).toEqual(['findExclude:missing:gymnastics']);
    expect(
      threadV2Misses(
        saturday,
        {
          reply: 'Young Artist is still the Saturday class. Want that one?',
          findAsk: '',
          findKeywords: [],
          findDay: 'saturday',
          findTimeOfDay: 'morning',
          findMaxPrice: 20,
        },
        { judged: { ok: false, reason: 'invented' }, held: true },
      ),
    ).toEqual([]);
    expect(
      threadV2Misses(
        saturday,
        {
          reply: 'A Saturday morning class under $20.',
          findAsk: 'art',
          findKeywords: ['art'],
          findDay: 'saturday',
          findTimeOfDay: 'morning',
          findMaxPrice: 20,
        },
        { held: true },
      ),
    ).toEqual(expect.arrayContaining(['findAsk:"art"', 'findKeywords:["art"]']));
  });

  it('keeps search.ran on every second-speak fixture', () => {
    const secondSpeaks = [
      'price-miss-alternative',
      'kat-find-opener',
      'kat-find-opener-next',
      'mixed-decline-weekend-found',
      'shown-alternative',
      'outside-area-alternative',
    ];
    for (const id of secondSpeaks) {
      const row = THREAD_V2_FIXTURES.find((fixture) => fixture.id === id);
      expect(row?.over?.search?.ran, id).toBe(true);
    }
    for (const row of THREAD_V2_FIXTURES) {
      if (row.appendAfter) expect(row.over?.search?.ran, row.id).toBe(true);
    }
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
