import { defineTool, invokeTool } from '@hale/agent';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

/**
 * VIL-952 · the early search. A miss (a wrong find guess, or the model searching with
 * other arguments) writes nothing and sends nothing, and the early read never reaches the
 * model. A hit runs the normal side effects exactly once.
 */

const writes = vi.hoisted(() => ({ offers: 0, finds: 0 }));

vi.mock('~/lib/village/live', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/village/live')>()),
  findFamilyActivities: vi.fn(
    async (_db: unknown, _family: string, options: { subject?: string }) => {
      writes.finds += 1;
      return {
        picks: [
          {
            name: `Early ${options.subject ?? 'any'}`,
            sourceName: 'Library',
            when: 'Sat 10am',
            sourceUrl: 'https://example.test/a',
            url: 'https://example.test/a',
          },
          {
            name: `Early ${options.subject ?? 'any'} two`,
            sourceName: 'Pool',
            when: 'Sat 11am',
            sourceUrl: 'https://example.test/b',
            url: 'https://example.test/b',
          },
        ],
        reason: null,
      };
    },
  ),
  recordActivityOffers: vi.fn(async (_db: unknown, _family: string, picks: { name: string }[]) => {
    writes.offers += 1;
    return picks.map((pick, i) => ({
      id: `row-${i}`,
      title: pick.name,
      venueName: 'Library',
      placeId: null,
      civicVenueId: null,
      sourceUrl: 'https://example.test/a',
    }));
  }),
}));
vi.mock('~/lib/channel/activity/reader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/channel/activity/reader')>()),
  readFamilyToday: vi.fn(async () => '2026-12-02 (Wednesday)'),
}));
vi.mock('~/lib/reviews/household-bias', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/reviews/household-bias')>()),
  readHouseholdFindBias: vi.fn(async () => new Map()),
}));

const { searchVillageTool } = await import('~/lib/coach/tools');
const { EARLY_SEARCH, earlySearchOf, sameArgs, startEarlySearch } = await import('./early-search');

/** A database that refuses every query, so any read the test did not mock, or any write, throws. */
const noDatabase = new Proxy(
  {},
  {
    get() {
      throw new Error('database touched');
    },
  },
) as never;

const CTX = { familyId: 'fam-1', actor: 'parent-1' };
const GUARD = { async writeAudit() {} };
const finder = {
  find: vi.fn(async () => ({ found: false as const, reason: 'no_picks' as const })),
};

beforeEach(() => {
  writes.offers = 0;
  writes.finds = 0;
});

describe('search_village early read (production tool)', () => {
  it('the early read records no offer, touches no ledger and writes nothing', async () => {
    const offered = vi.fn();
    const tool = searchVillageTool(noDatabase, offered, finder);
    const early = earlySearchOf(tool);
    expect(early).toBeDefined();
    const read = await early!.read({ query: 'swim' }, CTX);
    expect(writes.finds).toBe(1);
    expect(writes.offers).toBe(0);
    expect(offered).not.toHaveBeenCalled();
    expect(read).toHaveProperty('picks');
  });
});

describe('startEarlySearch', () => {
  function spyTool() {
    const calls = { read: 0, commit: 0, handler: 0, sent: 0 };
    const tool = defineTool({
      name: 'search_village',
      description: 'x',
      inputSchema: z.object({ query: z.string().optional(), window: z.string().optional() }),
      readOnly: true,
      monetary: false,
      touchesChildContent: false,
      handler: async (input: { query?: string }) => {
        calls.handler += 1;
        return { candidates: [`normal ${input.query ?? ''}`] };
      },
    });
    Object.assign(tool, {
      [EARLY_SEARCH]: {
        read: async (input: { query?: string }) => {
          calls.read += 1;
          return { picks: [`early ${input.query ?? ''}`] };
        },
        commit: async (found: { picks: string[] }) => {
          calls.commit += 1;
          return { candidates: found.picks };
        },
      },
    });
    return { tool, calls };
  }

  it('miss on other arguments: no commit, and the model gets the normal search, not the early read', async () => {
    const { tool, calls } = spyTool();
    const started = startEarlySearch(tool, { query: 'swim' }, CTX)!;
    const out = await invokeTool(started.tool, { query: 'story time' }, CTX, GUARD);
    expect(out).toEqual({ candidates: ['normal story time'] });
    expect(JSON.stringify(out)).not.toContain('early');
    expect(calls).toEqual({ read: 1, commit: 0, handler: 1, sent: 0 });
    expect(started.used()).toBe(false);
  });

  it('miss on a wrong find guess: the model never searches, nothing is committed', async () => {
    const { tool, calls } = spyTool();
    const started = startEarlySearch(tool, { query: 'swim' }, CTX)!;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual({ read: 1, commit: 0, handler: 0, sent: 0 });
    expect(started.used()).toBe(false);
  });

  it('hit: the same arguments take the early read and commit exactly once', async () => {
    const { tool, calls } = spyTool();
    const started = startEarlySearch(tool, { window: 'Saturday', query: 'swim' }, CTX)!;
    const out = await invokeTool(started.tool, { query: 'swim', window: 'Saturday' }, CTX, GUARD);
    expect(out).toEqual({ candidates: ['early swim'] });
    expect(calls).toEqual({ read: 1, commit: 1, handler: 0, sent: 0 });
    expect(started.used()).toBe(true);
    // A second identical call is a new search through the normal handler.
    await invokeTool(started.tool, { query: 'swim', window: 'Saturday' }, CTX, GUARD);
    expect(calls).toEqual({ read: 1, commit: 1, handler: 1, sent: 0 });
  });

  it('a failed early read is a miss: the call searches normally', async () => {
    const { tool, calls } = spyTool();
    Object.assign(tool, {
      [EARLY_SEARCH]: {
        read: async () => {
          throw new Error('radar down');
        },
        commit: async () => {
          calls.commit += 1;
          return {};
        },
      },
    });
    const started = startEarlySearch(tool, { query: 'swim' }, CTX)!;
    const out = await invokeTool(started.tool, { query: 'swim' }, CTX, GUARD);
    expect(out).toEqual({ candidates: ['normal swim'] });
    expect(calls.commit).toBe(0);
  });

  it('guessed arguments that do not parse start nothing', () => {
    const { tool, calls } = spyTool();
    expect(startEarlySearch(tool, { query: 7 }, CTX)).toBeNull();
    expect(calls.read).toBe(0);
  });

  it('compares parsed values, not key order', () => {
    expect(sameArgs({ a: '1', b: '2' }, { b: '2', a: '1', c: undefined })).toBe(true);
    expect(sameArgs({ a: '1' }, { a: '1', b: '2' })).toBe(false);
  });
});

describe('search_village through the early path (production tool)', () => {
  it('hit: the side effects happen exactly once (one offer write, one ledger call)', async () => {
    const offered = vi.fn();
    const tool = searchVillageTool(noDatabase, offered, finder);
    const started = startEarlySearch(tool, { query: 'swim' }, CTX)!;
    const out = (await invokeTool(started.tool, { query: 'swim' }, CTX, GUARD)) as {
      candidates: { title: string }[];
    };
    expect(writes.finds).toBe(1);
    expect(writes.offers).toBe(1);
    expect(offered).toHaveBeenCalledTimes(1);
    expect(out.candidates.map((c) => c.title)).toEqual(['Early swim', 'Early swim two']);
  });

  it('miss on other arguments: only the normal search writes, and the model sees only it', async () => {
    const offered = vi.fn();
    const tool = searchVillageTool(noDatabase, offered, finder);
    const started = startEarlySearch(tool, { query: 'swim' }, CTX)!;
    const out = (await invokeTool(started.tool, { query: 'story time' }, CTX, GUARD)) as {
      candidates: { title: string }[];
    };
    expect(writes.finds).toBe(2);
    expect(writes.offers).toBe(1);
    expect(offered).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out)).not.toContain('Early swim');
  });

  it('miss on a wrong find guess: the early read alone writes nothing and tells no ledger', async () => {
    const offered = vi.fn();
    const tool = searchVillageTool(noDatabase, offered, finder);
    startEarlySearch(tool, { query: 'swim' }, CTX);
    await vi.waitFor(() => expect(writes.finds).toBe(1));
    expect(writes.offers).toBe(0);
    expect(offered).not.toHaveBeenCalled();
  });
});
