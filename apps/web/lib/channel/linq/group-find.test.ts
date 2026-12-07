import type { Database } from '@hale/db';
import { describe, expect, it, vi } from 'vitest';
import type { ActivityFinder } from '~/lib/channel/activity/lane';
import { groupAskLookup } from './group-find';

const database = {} as Database;
const known = async () => ({ status: 'known' as const, town: 'Guelph, ON' });
const sunday = async () => '2026-12-06 (Sunday)';

function finderReturning(result: Awaited<ReturnType<ActivityFinder['find']>>) {
  return { find: vi.fn(async () => result) } as unknown as ActivityFinder & {
    find: ReturnType<typeof vi.fn>;
  };
}

describe('groupAskLookup (VIL-952)', () => {
  it('searches the ask with the town and the family day, and hands back one public pick', async () => {
    const finder = finderReturning({
      found: true,
      picks: [
        {
          name: 'Parent and tot swim',
          ageFit: '6 months - 3 years',
          when: 'Saturdays 9:15am',
          price: '$80',
          sourceName: 'Victoria Road Rec Centre',
          source: 'web',
        } as never,
      ],
    });
    const lookup = await groupAskLookup(database, {
      familyId: 'f1',
      words: 'anyone know a toddler swim class nearby?',
      finder,
      readPlace: known,
      readToday: sunday,
    });
    expect(lookup).toEqual({
      title: 'Parent and tot swim',
      when: 'Saturdays 9:15am',
      place: 'Victoria Road Rec Centre',
    });
    const [query, options] = finder.find.mock.calls[0]!;
    expect(JSON.stringify(query)).toContain('Guelph');
    expect(JSON.stringify(query)).toContain('2026-12-06 (Sunday)');
    expect(options).toMatchObject({ reads: 'parallel' });
  });

  it('writes the line without a pick when nothing is found, there is no place, or no model', async () => {
    const empty = finderReturning({ found: false, reason: 'ground_failed' });
    expect(
      await groupAskLookup(database, {
        familyId: 'f1',
        words: 'swim?',
        finder: empty,
        readPlace: known,
        readToday: sunday,
      }),
    ).toBeNull();
    const unused = finderReturning({ found: true, picks: [] });
    expect(
      await groupAskLookup(database, {
        familyId: 'f1',
        words: 'swim?',
        finder: unused,
        readPlace: async () => ({ status: 'unknown', reason: 'no_country' }) as never,
        readToday: sunday,
      }),
    ).toBeNull();
    expect(unused.find).not.toHaveBeenCalled();
    expect(
      await groupAskLookup(database, { familyId: 'f1', words: 'swim?', finder: null }),
    ).toBeNull();
  });

  it('gives up at the budget instead of holding the group line', async () => {
    const slow = {
      find: (_q: unknown, o: { signal?: AbortSignal }) =>
        new Promise((_, reject) =>
          o.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    } as unknown as ActivityFinder;
    expect(
      await groupAskLookup(database, {
        familyId: 'f1',
        words: 'swim?',
        finder: slow,
        budgetMs: 20,
        readPlace: known,
        readToday: sunday,
      }),
    ).toBeNull();
  });
});
