import { createHash } from 'node:crypto';
import { serializeFriendVoiceContext } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { type FriendVoiceInput, friendVoiceContext } from './friend-voice';

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function blank(over: Partial<FriendVoiceInput> & Pick<FriendVoiceInput, 'step'>): FriendVoiceInput {
  return {
    language: 'en',
    address: 'tu',
    introduce: false,
    parentWords: 'hi',
    recentTurns: [],
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    ...over,
  };
}

function firstDiff(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return a.length === b.length ? -1 : n;
}

describe('friendVoiceContext cache prefix', () => {
  it('keeps the same facts the model was already told', () => {
    const context = friendVoiceContext(
      blank({
        step: 'help',
        parentWords: 'what can you do?',
        recentTurns: [{ role: 'hale', body: 'Hi, I am Hale.' }],
        now: new Date('2026-12-22T17:10:00.000Z'),
        timeZone: 'America/Toronto',
      }),
    ) as Record<string, unknown>;
    expect(context.parentWords).toBe('what can you do?');
    expect(context.recentTurns).toEqual([{ role: 'hale', body: 'Hi, I am Hale.' }]);
    expect((context.facts as { today: { date: string } }).today.date).toBe('2026-12-22');
  });

  it('shares a prefix through recentTurns when only the latest message changes', () => {
    const history = [{ role: 'hale' as const, body: 'Hi, I am Hale.' }];
    const first = serializeFriendVoiceContext(
      friendVoiceContext(
        blank({
          step: 'help',
          parentWords: 'what can you do?',
          recentTurns: history,
          now: new Date('2026-12-22T17:10:00.000Z'),
          timeZone: 'America/Toronto',
        }),
      ),
    );
    const second = serializeFriendVoiceContext(
      friendVoiceContext(
        blank({
          step: 'help',
          parentWords: 'can you watch swim registration?',
          recentTurns: history,
          now: new Date('2026-12-22T17:25:00.000Z'),
          timeZone: 'America/Toronto',
        }),
      ),
    );
    const diffAt = firstDiff(first, second);
    expect(diffAt).toBeGreaterThan(first.indexOf('"recentTurns"'));
    expect(first.slice(0, diffAt)).toContain('Hi, I am Hale.');
    expect(first.indexOf('"parentWords"')).toBeGreaterThan(first.indexOf('"recentTurns"'));
    expect(first.indexOf('"today"')).toBeGreaterThan(first.indexOf('"scheduled"'));
    expect(sha(first.slice(0, first.indexOf('"parentWords"')))).toBe(
      sha(second.slice(0, second.indexOf('"parentWords"'))),
    );
  });

  it('keeps a shared prefix when the onboarding step changes', () => {
    const shared = {
      parentWords: 'M5V 2T6',
      recentTurns: [{ role: 'hale' as const, body: 'What is your postal code?' }],
      placeLabel: 'M5V',
      now: new Date('2026-12-22T17:10:00.000Z'),
      timeZone: 'America/Toronto',
      checklist: {
        postal: true,
        kids: true,
        ages: false,
        name: false,
        gmail: false,
        calendar: false,
        schedule: false,
        coparent: false,
      },
    };
    const first = serializeFriendVoiceContext(
      friendVoiceContext(blank({ ...shared, step: 'place' })),
    );
    const second = serializeFriendVoiceContext(
      friendVoiceContext(blank({ ...shared, step: 'ages' })),
    );
    const diffAt = firstDiff(first, second);
    expect(diffAt).toBeGreaterThan(9);
    expect(first.slice(0, diffAt)).toBe(second.slice(0, diffAt));
    expect(first.slice(0, diffAt)).toContain('"placeLabel":"M5V"');
    expect(first.indexOf('"facts"')).toBeLessThan(first.indexOf('"step"'));
    expect(first.indexOf('"step"')).toBeLessThan(first.indexOf('"known"'));
    expect(JSON.parse(first)).toEqual(friendVoiceContext(blank({ ...shared, step: 'place' })));
    expect(JSON.parse(second)).toEqual(friendVoiceContext(blank({ ...shared, step: 'ages' })));
  });
});
