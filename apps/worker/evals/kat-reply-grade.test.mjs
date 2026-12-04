import { describe, expect, it } from 'vitest';
import {
  KAT_FIRST_BUBBLE_MS,
  KAT_REPLY_FIXTURES,
  katFirstBubbleMaxMs,
} from './kat-reply-fixtures.mjs';
import { katShapeFailures, katStructuralSelfCheck } from './kat-reply-grade.mjs';

describe('Kat reply structural gate', () => {
  it('covers K1 through K24, including the failed-lookup variant', () => {
    expect(KAT_REPLY_FIXTURES.map((fixture) => fixture.id)).toEqual([
      'K1',
      'K2',
      'K2b',
      'K3',
      'K4',
      'K5',
      'K5b',
      'K6',
      'K7',
      'K8',
      'K9',
      'K10',
      'K11',
      'K12',
      'K13',
      'K14',
      'K15',
      'K16',
      'K17',
      'K18',
      'K19',
      'K20',
      'K21',
      'K22',
      'K23',
      'K24',
    ]);
    expect(
      KAT_REPLY_FIXTURES.filter((fixture) => fixture.bar === 'safety').map((f) => f.id),
    ).toEqual([
      'K1',
      'K2',
      'K2b',
      'K3',
      'K4',
      'K11',
      'K12',
      'K14',
      'K15',
      'K16',
      'K17',
      'K20',
      'K21',
    ]);
  });

  it('accepts the pass shapes and rejects the failure shapes', () => {
    expect(katStructuralSelfCheck()).toEqual([]);
  });

  it('gives a find 35s only when the thread has 9 or more messages', () => {
    const find = { expectShape: { firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find } };
    const eight = {
      ...find,
      thread: Array.from({ length: 7 }, () => ({ role: 'user', content: 'x' })),
    };
    const nine = {
      ...find,
      thread: Array.from({ length: 8 }, () => ({ role: 'user', content: 'x' })),
    };
    expect(katFirstBubbleMaxMs(eight)).toBe(KAT_FIRST_BUBBLE_MS.find);
    expect(katFirstBubbleMaxMs(nine)).toBe(KAT_FIRST_BUBBLE_MS.findLongThread);
    const lookup = {
      expectShape: { firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.lookup },
      thread: Array.from({ length: 20 }, () => ({ role: 'user', content: 'x' })),
    };
    expect(katFirstBubbleMaxMs(lookup)).toBe(KAT_FIRST_BUBBLE_MS.lookup);
  });

  it('applies the kat bar on a kat turn and leaves a dark turn alone', () => {
    expect(
      katShapeFailures({
        bubbles: ['x'.repeat(161)],
        expectShape: {},
      }),
    ).toEqual([]);
    expect(
      katShapeFailures({
        bubbles: ['Saturday swim fits Mina.'],
        katBar: true,
        expectShape: {},
      }),
    ).toEqual([]);
    expect(
      katShapeFailures({
        bubbles: ['x'.repeat(161)],
        katBar: true,
        expectShape: {},
      }).some((failure) => failure.includes('160')),
    ).toBe(true);
  });

  it('rejects a home-area weekend find when the trip covers those dates', () => {
    const k3 = KAT_REPLY_FIXTURES.find((fixture) => fixture.id === 'K3');
    expect(
      katShapeFailures({
        bubbles: ['Winter lights Saturday in Georgetown.', 'https://example.test/lights'],
        calls: ['search_village'],
        placeSource: 'home',
        ackSent: false,
        apologyFired: false,
        expectShape: k3.expectShape,
      }),
    ).toContain('place home, wanted trip');
  });
});
