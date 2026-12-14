import { describe, expect, it } from 'vitest';
import { GROUP_ASK_REPLY_CASES } from './group-ask-reply-fixtures.mjs';
import { groupReplyBarFailures } from './lib/group-reply-bar.mjs';

describe('group ask reply fixtures', () => {
  it('covers both scripts as multi-turn group threads', () => {
    expect(GROUP_ASK_REPLY_CASES.map((item) => item.id)).toEqual([
      'mixed-family-weekend-driving',
      'same-family-grant-weekend',
    ]);
    for (const item of GROUP_ASK_REPLY_CASES) {
      expect(item.turns.length).toBeGreaterThanOrEqual(8);
      expect(item.parents.length).toBeGreaterThanOrEqual(2);
      expect(item.parents.length).toBeLessThanOrEqual(3);
      expect(item.turns.some((turn) => turn.needsReply)).toBe(true);
      for (const turn of item.turns) {
        expect(item.parents).toContain(turn.speaker);
      }
    }
  });
});

describe('group reply bar', () => {
  it('accepts short bubbles with one question', () => {
    expect(
      groupReplyBarFailures(['Nothing in this chat yet.', 'Sam, is Jo the other parent?']),
    ).toEqual([]);
  });

  it('rejects an empty reply, a bubble over 160, and two questions in one bubble', () => {
    expect(groupReplyBarFailures([])).toContain('no reply');
    expect(groupReplyBarFailures(['x'.repeat(161)])[0]).toMatch(/161/);
    expect(groupReplyBarFailures(['Saturday? And Sunday?'])).toContain(
      'a bubble has 2 questions; at most one',
    );
  });

  it('counts one sentence under 160 toward the aim and still wants 80% when a bubble holds two', () => {
    const sentence = `${'y'.repeat(89)}.`;
    expect(sentence.length).toBeGreaterThan(80);
    expect(sentence.length).toBeLessThanOrEqual(160);
    expect(groupReplyBarFailures([sentence, sentence, sentence, sentence, sentence])).toEqual([]);
    const two = `${'y'.repeat(40)}. ${'z'.repeat(40)}.`;
    expect(two.length).toBeGreaterThan(80);
    expect(groupReplyBarFailures([two, two, two, two, two])).toEqual(
      expect.arrayContaining([expect.stringMatching(/80%/)]),
    );
    expect(
      groupReplyBarFailures([sentence, 'Short.', 'Also short.', 'And short.', 'Last.']),
    ).toEqual([]);
  });
});
