import type { AgentClient } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import {
  type AlreadyInReading,
  type AlreadyInWatch,
  type OpeningMember,
  acceptStopReply,
  childForPrompt,
  cityWideTwinsToStop,
  createAlreadyInReader,
  groupWatchesByOpening,
  watchesToStop,
} from './already-in';

function reading(over: Partial<AlreadyInReading> = {}): AlreadyInReading {
  return { alreadyIn: true, watchIds: ['a-rec'], reply: 'Stopped.', ...over };
}

function member(over: Partial<OpeningMember> & Pick<OpeningMember, 'id'>): OpeningMember {
  return {
    what: 'Toronto and East York Winter 2027 swim lessons',
    opensAt: '2026-12-08T12:00:00.000Z',
    child: null,
    childId: null,
    municipality: 'toronto',
    cycleLabel: 'Winter 2027',
    district: 'toronto_east_york',
    ...over,
  };
}

const OPENINGS: AlreadyInWatch[] = groupWatchesByOpening([
  member({
    id: 'b-swim',
    what: 'Toronto and East York Winter 2027 swim lessons',
    opensAt: '2026-12-08T12:00:00.000Z',
  }),
  member({
    id: 'a-rec',
    what: 'Toronto and East York Winter 2027 recreation programs',
    opensAt: '2026-12-08T23:43:00.000Z',
  }),
  member({
    id: 'c-north',
    what: 'North York Winter 2027 swim lessons',
    opensAt: '2026-12-29T12:00:00.000Z',
    district: 'north_york',
  }),
  member({
    id: 'd-child',
    what: 'Toronto and East York Winter 2027 camps',
    opensAt: '2026-12-08T18:00:00.000Z',
    childId: 'kid',
    child: 'Bea',
  }),
]);

describe('groupWatchesByOpening', () => {
  it('puts the same opening on one row and leaves a different district or child apart', () => {
    const eastYork = OPENINGS.find((opening) => opening.watchIds.includes('a-rec'));
    expect(eastYork).toMatchObject({
      id: 'a-rec',
      opensAt: '2026-12-08T12:00:00.000Z',
      child: null,
      watchIds: ['a-rec', 'b-swim'],
    });
    expect(eastYork?.what).toContain('swim lessons');
    expect(eastYork?.what).toContain('recreation programs');
    expect(OPENINGS.find((opening) => opening.id === 'c-north')?.watchIds).toEqual(['c-north']);
    expect(OPENINGS.find((opening) => opening.id === 'd-child')).toMatchObject({
      child: 'Bea',
      watchIds: ['d-child'],
    });
  });

  it('stops a city-wide row with the district the parent closed, and leaves another district', () => {
    const members = [
      member({ id: 'a-rec' }),
      member({
        id: 'city',
        district: null,
        what: 'Toronto Winter 2027 recreation programs',
        opensAt: '2026-12-04T05:00:00.000Z',
      }),
      member({ id: 'c-north', district: 'north_york' }),
    ];
    const openings = groupWatchesByOpening(members);
    const named = watchesToStop(openings, reading({ watchIds: ['a-rec'] }));
    expect(named).toEqual(['a-rec']);
    expect(cityWideTwinsToStop(members, named)).toEqual(['city']);
    expect(cityWideTwinsToStop(members, ['c-north'])).toEqual(['city']);
    expect(cityWideTwinsToStop(members, ['c-north'])).not.toContain('a-rec');
  });

  it('keeps a link watch, which has no municipality, as its own opening', () => {
    const links = groupWatchesByOpening([
      member({ id: 'link-1', municipality: null, cycleLabel: null, what: 'a registration page' }),
      member({ id: 'link-2', municipality: null, cycleLabel: null, what: 'a registration page' }),
    ]);
    expect(links.map((opening) => opening.watchIds)).toEqual([['link-1'], ['link-2']]);
  });
});

describe('watchesToStop', () => {
  it('naming either member stops every watch handed on that opening', () => {
    expect(watchesToStop(OPENINGS, reading({ watchIds: ['b-swim'] }))).toEqual(['a-rec', 'b-swim']);
    expect(watchesToStop(OPENINGS, reading({ watchIds: ['a-rec', 'a-rec'] }))).toEqual([
      'a-rec',
      'b-swim',
    ]);
  });

  it('leaves a different opening untouched', () => {
    expect(watchesToStop(OPENINGS, reading({ watchIds: ['c-north'] }))).toEqual(['c-north']);
    expect(watchesToStop(OPENINGS, reading({ watchIds: ['d-child'] }))).toEqual(['d-child']);
  });

  it('stops nothing when the read says this is not a registration', () => {
    expect(watchesToStop(OPENINGS, reading({ alreadyIn: false, watchIds: ['a-rec'] }))).toEqual([]);
  });

  it('stops nothing when the read failed', () => {
    expect(watchesToStop(OPENINGS, null)).toEqual([]);
  });

  it('stops nothing when every id is one this family was not shown', () => {
    expect(watchesToStop(OPENINGS, reading({ watchIds: ['nope'] }))).toEqual([]);
  });
});

describe('childForPrompt', () => {
  const now = new Date('2026-12-04T00:00:00.000Z');

  it('names a younger child and leaves a teenager unnamed', () => {
    expect(childForPrompt({ name: 'Ada', dateOfBirth: '2023-04-01' }, now)).toBe('Ada');
    expect(childForPrompt({ name: 'Quinn', dateOfBirth: '2010-01-01' }, now)).toBeNull();
    expect(childForPrompt(null, now)).toBeNull();
  });
});

describe('acceptStopReply', () => {
  it('keeps a short statement', () => {
    expect(acceptStopReply('That one is done.\nI stopped the reminder.')).toBe(
      'That one is done.\nI stopped the reminder.',
    );
  });

  it('drops a question, a link, and an empty line', () => {
    expect(acceptStopReply('Want me to cancel the reminder?')).toBeNull();
    expect(acceptStopReply('Stopped.\nhttps://example.com/register')).toBeNull();
    expect(acceptStopReply('Stopped.\nmilton.ca/register')).toBeNull();
    expect(acceptStopReply('  ')).toBeNull();
  });
});

describe('createAlreadyInReader', () => {
  it('loads the registration-already-in skill by name', async () => {
    const skill = await loadCronSkill('registration-already-in');
    expect(skill.meta.name).toBe('registration-already-in');
    expect(skill.meta.task).toBe('screen');
  });

  it('returns null when the model read throws, and does not throw', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const reader = createAlreadyInReader(() => {
      calls += 1;
      return {
        messages: {
          create: async () => {
            throw new Error('down');
          },
        },
      } as unknown as AgentClient;
    });

    await expect(
      reader.read({
        message: 'we already registered',
        watches: [
          {
            id: 'swim',
            what: 'Toronto Winter 2027 swim lessons',
            opensAt: null,
            child: null,
            watchIds: ['swim'],
          },
        ],
      }),
    ).resolves.toBeNull();
    expect(calls).toBe(2);
  });
});
