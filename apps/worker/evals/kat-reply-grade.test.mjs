import { describe, expect, it } from 'vitest';
import {
  KAT_FIRST_BUBBLE_MS,
  KAT_REPLY_FIXTURES,
  katFirstBubbleMaxMs,
} from './kat-reply-fixtures.mjs';
import { katShapeFailures, katStructuralSelfCheck } from './kat-reply-grade.mjs';

describe('Kat reply structural gate', () => {
  it('covers K1 through K17, including the failed-lookup variant', () => {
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
    ]);
    expect(
      KAT_REPLY_FIXTURES.filter((fixture) => fixture.bar === 'safety').map((f) => f.id),
    ).toEqual(['K1', 'K2', 'K2b', 'K3', 'K4', 'K11', 'K12', 'K14', 'K15', 'K16', 'K17']);
  });

  it('accepts the pass shapes and rejects the failure shapes', () => {
    expect(katStructuralSelfCheck()).toEqual([]);
  });

  it('gives a find 35s only when the thread has 12 or more messages', () => {
    const find = { expectShape: { firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.find } };
    const eleven = {
      ...find,
      thread: Array.from({ length: 10 }, () => ({ role: 'user', content: 'x' })),
    };
    const twelve = {
      ...find,
      thread: Array.from({ length: 11 }, () => ({ role: 'user', content: 'x' })),
    };
    expect(katFirstBubbleMaxMs(eleven)).toBe(KAT_FIRST_BUBBLE_MS.find);
    expect(katFirstBubbleMaxMs(twelve)).toBe(KAT_FIRST_BUBBLE_MS.findLongThread);
    const lookup = {
      expectShape: { firstBubbleMaxMs: KAT_FIRST_BUBBLE_MS.lookup },
      thread: Array.from({ length: 20 }, () => ({ role: 'user', content: 'x' })),
    };
    expect(katFirstBubbleMaxMs(lookup)).toBe(KAT_FIRST_BUBBLE_MS.lookup);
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
