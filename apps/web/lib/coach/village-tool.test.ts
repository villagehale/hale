import { compileToolSchema, invokeTool } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { linkRef } from '~/lib/channel/coach/activity-links';
import type {
  CoachFindSearchTiming,
  SearchVillageMeasure,
} from '~/lib/channel/coach/find-search-timing';
import { createTurnOfferLedger } from '~/lib/channel/coach/tools';
import type { NamedAreaReader } from '~/lib/channel/named-area';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { searchVillageTool } from './tools';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});
afterEach(async () => {
  await db.exec('truncate table families, users cascade');
});

const pick: ActivityPick = {
  name: 'Current swim',
  ageFit: 'ages 2-5',
  when: 'Saturday 10 AM',
  price: null,
  sourceName: 'Current pool',
  source: 'web',
  sourceUrl: 'https://example.org/current',
};

async function household(teen = false, city: string | null = 'Toronto') {
  const { familyId } = await seedFamily(db.database);
  await db.database
    .update(schema.families)
    .set({ city, areaCoarse: city ? 'M5V' : null })
    .where(eq(schema.families.id, familyId));
  await seedChild(db.database, familyId, 'Private child name', teen ? 180 : 36);
  return familyId;
}
async function search(
  familyId: string,
  finder: ActivityFinder,
  recorder?: (rows: readonly unknown[]) => void,
  input: unknown = {},
  areaReader?: NamedAreaReader,
  measure?: SearchVillageMeasure,
  onSearch?: (active: boolean) => void,
) {
  return invokeTool(
    searchVillageTool(
      db.database,
      recorder,
      finder,
      areaReader,
      measure ?? { record: () => {} },
      onSearch,
    ),
    input,
    { familyId, actor: 'test' },
    { writeAudit: async () => {} },
  ) as Promise<{
    candidates: { title: string; when: string; url?: string; ref?: string }[];
    liveRead: string;
    searched?: boolean;
    reason?: string;
  }>;
}

describe('search_village uses this operation’s live evidence', () => {
  it('forwards the requested operator and month rather than defaulting to this year', async () => {
    const familyId = await household(false, 'Toronto');
    await db.database
      .update(schema.families)
      .set({ province: 'ON', country: 'Canada' })
      .where(eq(schema.families.id, familyId));
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({ found: true, picks: [pick] });
    await search(familyId, { find }, undefined, {
      query: 'Toronto Public Library storytimes',
      window: 'October 2026',
    });
    expect(find.mock.calls[0]?.[0]).toMatchObject({
      subject: 'Toronto Public Library storytimes',
      window: 'October 2026',
      town: 'Toronto',
    });
  });

  it('searches the place the parent named instead of the home area (VIL-523)', async () => {
    const familyId = await household(false, 'Toronto');
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({ found: true, picks: [pick] });
    const kingston: NamedAreaReader = {
      read: async () => ({ locality: 'Kingston', region: 'Ontario', granularity: 'locality' }),
    };
    await search(
      familyId,
      { find },
      undefined,
      { query: 'trick or treat', window: 'this weekend', area: 'Kingston' },
      kingston,
    );
    expect(find.mock.calls[0]?.[0]).toMatchObject({
      subject: 'trick or treat',
      window: 'this weekend',
      town: 'Kingston, Ontario',
    });
  });

  it('reports a street as area_unusable with no candidates and no search of home', async () => {
    const familyId = await household(false, 'Toronto');
    const find = vi.fn<ActivityFinder['find']>();
    const street: NamedAreaReader = {
      read: async () => ({ locality: null, region: 'Ontario', granularity: 'street' }),
    };
    const result = await search(
      familyId,
      { find },
      undefined,
      { query: 'story time', area: 'Bayview Drive ON' },
      street,
    );
    expect(result).toMatchObject({ candidates: [], liveRead: 'area_unusable' });
    expect(find).not.toHaveBeenCalled();
  });

  it('takes a blank area as no place named, and searches home instead of refusing', async () => {
    const familyId = await household(false, 'Toronto');
    // Two suitable finds, so the short-radar top-up does not search again.
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({
      found: true,
      picks: [pick, { ...pick, name: 'Current art', sourceUrl: 'https://example.org/art' }],
    });
    const read: string[] = [];
    const areaReader: NamedAreaReader = {
      read: async (text) => {
        read.push(text);
        return { locality: 'Nowhere', region: 'Ontario', granularity: 'locality' };
      },
    };

    await search(familyId, { find }, undefined, { query: 'story time', area: '' }, areaReader);
    await search(
      familyId,
      { find },
      undefined,
      { query: 'swim lessons', area: ' \t ' },
      areaReader,
    );

    expect(read).toEqual([]);
    expect(find.mock.calls.map((call) => call[0])).toMatchObject([
      { subject: 'story time', town: 'Toronto' },
      { subject: 'swim lessons', town: 'Toronto' },
    ]);
  });

  it('keeps the model-facing schema byte-identical to a plain optional area', () => {
    const tool = searchVillageTool(db.database);
    const plain = compileToolSchema(
      z.object({
        query: z.string().optional(),
        window: z.string().optional(),
        area: z.string().min(1).optional(),
        date: z.string().optional(),
      }),
    );
    expect(compileToolSchema(tool.inputSchema)).toEqual(plain);
  });

  it('offers fresh facts and records exactly the offered receipt, never an old schedule', async () => {
    const familyId = await household();
    await db.database.insert(schema.familyActivityHistory).values({
      familyId,
      title: 'Stale October 20',
      kind: 'class',
      summary: 'Old dates',
      source: 'legacy',
      confidence: 1,
    });
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({ found: true, picks: [pick] });
    const offers: unknown[] = [];
    const result = await search(familyId, { find }, (rows) => offers.push(...rows));
    expect(result.candidates.map((row) => row.title)).toEqual(['Current swim']);
    // The model sees the page's ref, never the URL (coach/activity-links.ts).
    expect(result.candidates[0]).not.toHaveProperty('url');
    expect(result.candidates[0]?.ref).toBe(linkRef(pick.sourceUrl as string));
    expect(offers).toEqual([
      expect.objectContaining({
        title: 'Current swim',
        venue: 'Current pool',
        candidateId: expect.any(String),
        url: pick.sourceUrl,
      }),
    ]);
    expect(JSON.stringify(find.mock.calls)).not.toContain('Private child name');
    const receipts = await db.database
      .select()
      .from(schema.familyActivityHistory)
      .where(eq(schema.familyActivityHistory.familyId, familyId));
    expect(receipts.filter((row) => row.offeredAt !== null)).toHaveLength(1);
  });

  it('a failed live read never falls back to saved history', async () => {
    const familyId = await household();
    await db.database.insert(schema.familyActivityHistory).values({
      familyId,
      title: 'Old option',
      kind: 'class',
      summary: 'Old dates',
      source: 'legacy',
      confidence: 1,
    });
    const result = await search(familyId, {
      find: async () => ({ found: false, reason: 'ground_failed' }),
    });
    expect(result.candidates).toEqual([]);
    expect(result.liveRead).toBe('ground_failed');
  });

  it('keeps an unknown clock unknown instead of inventing one', async () => {
    const familyId = await household();
    const result = await search(familyId, {
      find: async () => ({ found: true, picks: [{ ...pick, when: null }] }),
    });
    expect(result.candidates[0]?.when).toBe('Current time could not be verified');
  });

  it('does not search for a teen-only household', async () => {
    const familyId = await household(true);
    const find = vi.fn<ActivityFinder['find']>();
    const result = await search(familyId, { find });
    expect(find).not.toHaveBeenCalled();
    expect(result.candidates).toEqual([]);
    expect(result.liveRead).toBe('no_non_teen_children');
  });

  it('asks for location rather than guessing a city when none is known', async () => {
    const familyId = await household(false, null);
    const find = vi.fn<ActivityFinder['find']>();
    const result = await search(familyId, { find });
    expect(find).not.toHaveBeenCalled();
    expect(result.liveRead).toBe('no_place');
    expect(result.searched).toBe(false);
    expect(result.reason).toBe('no_place');
  });
});

describe('VIL-522 search_village tops up a short radar', () => {
  const fair: ActivityPick = {
    ...pick,
    name: 'Harvest fair',
    sourceName: 'Fairgrounds',
    sourceUrl: 'https://fair.example/harvest',
  };

  it('fires one live search when the radar returns a single suitable find', async () => {
    const familyId = await household();
    let calls = 0;
    const find = vi.fn<ActivityFinder['find']>(async () => {
      calls += 1;
      return calls === 1 ? { found: true, picks: [pick] } : { found: true, picks: [fair] };
    });
    const result = await search(familyId, { find });

    expect(find).toHaveBeenCalledTimes(2);
    expect(find.mock.calls[1]?.[0]).toEqual(find.mock.calls[0]?.[0]);
    expect(JSON.stringify(find.mock.calls)).not.toContain('Private child name');
    expect(result.candidates.map((row) => row.title)).toEqual(['Current swim', 'Harvest fair']);
  });

  it('does not search again when the radar already has two suitable finds', async () => {
    const familyId = await household();
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({
      found: true,
      picks: [pick, fair],
    });
    const result = await search(familyId, { find });

    expect(find).toHaveBeenCalledTimes(1);
    expect(result.candidates.map((row) => row.title)).toEqual(['Current swim', 'Harvest fair']);
  });

  it('drops a Wikipedia page and still tops up from the one real find', async () => {
    const familyId = await household();
    const wiki: ActivityPick = {
      ...pick,
      name: 'Public library',
      sourceName: 'Wikipedia',
      sourceUrl: 'https://en.wikipedia.org/wiki/Public_library',
    };
    let calls = 0;
    const find = vi.fn<ActivityFinder['find']>(async () => {
      calls += 1;
      return calls === 1 ? { found: true, picks: [pick, wiki] } : { found: true, picks: [fair] };
    });
    const result = await search(familyId, { find });

    expect(find).toHaveBeenCalledTimes(2);
    expect(result.candidates.map((row) => row.title)).toEqual(['Current swim', 'Harvest fair']);
    expect(JSON.stringify(result)).not.toContain('wikipedia');
  });

  it('does not spend a top-up when the radar read itself failed', async () => {
    const familyId = await household();
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({
      found: false,
      reason: 'ground_failed',
    });
    const result = await search(familyId, { find });

    expect(find).toHaveBeenCalledTimes(1);
    expect(result.candidates).toEqual([]);
    expect(result.liveRead).toBe('ground_failed');
  });
});

describe('coach_find_search_timing on search_village', () => {
  const second: ActivityPick = {
    ...pick,
    name: 'Harvest fair',
    sourceName: 'Fairgrounds',
    sourceUrl: 'https://fair.example/harvest',
  };
  const turnId = '22222222-2222-4222-8222-222222222222';

  function measured(record: (timing: CoachFindSearchTiming) => void, extra?: SearchVillageMeasure) {
    let t = 5_000;
    return {
      now: () => t,
      advance: (ms: number) => {
        t = ms;
      },
      measure: { turnId, now: () => t, record, ...extra } satisfies SearchVillageMeasure,
    };
  }

  it('records one event from search start through the activity.offered write', async () => {
    const familyId = await household();
    const recorded: CoachFindSearchTiming[] = [];
    const clock = measured((timing) => {
      recorded.push(timing);
    });
    const find = vi.fn<ActivityFinder['find']>(async (_query, options) => {
      options?.observe?.({
        searchWallFired: true,
        model: 'gemini-3.5-flash',
        provider: 'gemini',
      });
      clock.advance(8_000);
      return { found: true, picks: [pick, second] };
    });

    const result = await search(familyId, { find }, undefined, {}, undefined, clock.measure);

    expect(find).toHaveBeenCalledTimes(1);
    expect(result.candidates.map((row) => row.title)).toEqual(['Current swim', 'Harvest fair']);
    expect(result).not.toHaveProperty('search_village_ms');
    expect(recorded).toEqual([
      {
        familyId,
        turnId,
        searchVillageMs: 3_000,
        toOfferMs: 3_000,
        earlySearchUsed: false,
        searchWallFired: true,
        model: 'gemini-3.5-flash',
        provider: 'gemini',
      },
    ]);
  });

  it('counts a search that was already running before the tool', async () => {
    const familyId = await household();
    const recorded: CoachFindSearchTiming[] = [];
    const clock = measured((timing) => recorded.push(timing), { searchStartedAt: 1_000 });
    const find = vi.fn<ActivityFinder['find']>(async () => {
      clock.advance(8_000);
      return { found: true, picks: [pick, second] };
    });

    await search(familyId, { find }, undefined, {}, undefined, clock.measure);

    expect(recorded[0]).toMatchObject({
      searchVillageMs: 3_000,
      toOfferMs: 7_000,
      earlySearchUsed: true,
      searchWallFired: false,
    });
  });

  it('still records when the search offers nothing', async () => {
    const familyId = await household();
    const recorded: CoachFindSearchTiming[] = [];
    const clock = measured((timing) => recorded.push(timing));
    const find = vi.fn<ActivityFinder['find']>(async () => {
      clock.advance(9_000);
      return { found: false, reason: 'ground_failed' };
    });

    const result = await search(familyId, { find }, undefined, {}, undefined, clock.measure);

    expect(result.candidates).toEqual([]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.toOfferMs).toBeNull();
    expect(recorded[0]?.searchVillageMs).toBe(4_000);
  });

  it('emits one timing when the radar tops up', async () => {
    const familyId = await household();
    const recorded: CoachFindSearchTiming[] = [];
    const clock = measured((timing) => recorded.push(timing));
    let calls = 0;
    const find = vi.fn<ActivityFinder['find']>(async (_query, options) => {
      calls += 1;
      if (calls === 2) {
        options?.observe?.({
          searchWallFired: true,
          model: 'gemini-3.5-flash',
          provider: 'gemini',
        });
      }
      clock.advance(9_000);
      return calls === 1 ? { found: true, picks: [pick] } : { found: true, picks: [second] };
    });

    await search(familyId, { find }, undefined, {}, undefined, clock.measure);

    expect(find).toHaveBeenCalledTimes(2);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.searchWallFired).toBe(true);
    expect(recorded[0]?.model).toBe('gemini-3.5-flash');
    expect(recorded[0]?.searchVillageMs).toBe(4_000);
  });

  it('does not record a refusal that never searched', async () => {
    const familyId = await household(true);
    const record = vi.fn();
    const find = vi.fn<ActivityFinder['find']>();

    const result = await search(familyId, { find }, undefined, {}, undefined, {
      record,
      now: () => 1,
    });

    expect(find).not.toHaveBeenCalled();
    expect(result.liveRead).toBe('no_non_teen_children');
    expect(record).not.toHaveBeenCalled();
  });

  it('still returns the candidates when the record throws or never settles', async () => {
    const familyId = await household();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({
      found: true,
      picks: [pick, second],
    });

    const thrown = await search(familyId, { find }, undefined, {}, undefined, {
      record: () => {
        throw new Error('posthog down');
      },
    });
    expect(thrown.candidates).toHaveLength(2);
    expect(warn).toHaveBeenCalled();

    const hung = await search(familyId, { find }, undefined, {}, undefined, {
      record: () => new Promise<void>(() => {}) as unknown as undefined,
    });
    expect(hung.candidates).toHaveLength(2);
    warn.mockRestore();
  });
});

describe('search_village latches the turn live-search mark', () => {
  const second: ActivityPick = {
    ...pick,
    name: 'Harvest fair',
    sourceName: 'Fairgrounds',
    sourceUrl: 'https://fair.example/harvest',
  };

  it('sets liveSearchStarted when the radar finder runs', async () => {
    const familyId = await household();
    const ledger = createTurnOfferLedger();
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({
      found: true,
      picks: [pick, second],
    });

    await search(familyId, { find }, undefined, {}, undefined, { record: () => {} }, (active) => {
      ledger.noteLiveSearch(active);
    });

    expect(find).toHaveBeenCalledTimes(1);
    expect(ledger.liveSearchStarted()).toBe(true);
  });

  it('sets liveSearchStarted when a short radar tops up with a live search', async () => {
    const familyId = await household();
    const ledger = createTurnOfferLedger();
    let calls = 0;
    const marks: boolean[] = [];
    const find = vi.fn<ActivityFinder['find']>(async () => {
      calls += 1;
      expect(ledger.liveSearchStarted()).toBe(true);
      return calls === 1 ? { found: true, picks: [pick] } : { found: true, picks: [second] };
    });

    await search(familyId, { find }, undefined, {}, undefined, { record: () => {} }, (active) => {
      marks.push(active);
      ledger.noteLiveSearch(active);
    });

    expect(find).toHaveBeenCalledTimes(2);
    expect(marks).toEqual([true, false, true, false]);
    expect(ledger.liveSearchStarted()).toBe(true);
  });

  it('does not latch when the family has no place to search', async () => {
    const familyId = await household(false, null);
    const ledger = createTurnOfferLedger();
    const find = vi.fn<ActivityFinder['find']>();

    await search(familyId, { find }, undefined, {}, undefined, { record: () => {} }, (active) => {
      ledger.noteLiveSearch(active);
    });

    expect(find).not.toHaveBeenCalled();
    expect(ledger.liveSearchStarted()).toBe(false);
  });
});

describe('search_village caps live searches per coach turn', () => {
  const second: ActivityPick = {
    ...pick,
    name: 'Harvest fair',
    sourceName: 'Fairgrounds',
    sourceUrl: 'https://fair.example/harvest',
  };
  const third: ActivityPick = {
    ...pick,
    name: 'Beginner swim',
    sourceName: 'Mississauga pool',
    sourceUrl: 'https://example.org/mississauga-swim',
  };

  async function invokeSameTurn(
    familyId: string,
    finder: ActivityFinder,
    input: unknown = { query: 'beginner swim' },
  ) {
    const tool = searchVillageTool(db.database, undefined, finder, undefined, { record: () => {} });
    const guardDeps = { writeAudit: async () => {} };
    const ctx = { familyId, actor: 'test' };
    const first = (await invokeTool(tool, input, ctx, guardDeps)) as {
      candidates: { title: string }[];
      liveRead: string;
      liveSearchAlreadyRan?: boolean;
      note?: string;
    };
    const secondResult = (await invokeTool(tool, input, ctx, guardDeps)) as {
      candidates: { title: string }[];
      liveRead: string;
      liveSearchAlreadyRan?: boolean;
      note?: string;
    };
    return { first, second: secondResult };
  }

  it('does not start a second live search after the first already returned picks', async () => {
    const familyId = await household();
    const find = vi.fn<ActivityFinder['find']>().mockResolvedValue({
      found: true,
      picks: [pick, second, third],
    });

    const { first, second: again } = await invokeSameTurn(familyId, { find });

    expect(find).toHaveBeenCalledTimes(1);
    expect(first.candidates.map((row) => row.title)).toEqual([
      'Current swim',
      'Harvest fair',
      'Beginner swim',
    ]);
    expect(again.candidates.map((row) => row.title)).toEqual([
      'Current swim',
      'Harvest fair',
      'Beginner swim',
    ]);
    expect(again.liveSearchAlreadyRan).toBe(true);
    expect(again.note).toMatch(/already run this turn/i);
    expect(again.liveRead).toBe('verified');
  });

  it('allows a second live search when the first returned no picks, then stops at two', async () => {
    const familyId = await household();
    let calls = 0;
    const find = vi.fn<ActivityFinder['find']>(async () => {
      calls += 1;
      return { found: true, picks: [] };
    });
    const tool = searchVillageTool(db.database, undefined, { find }, undefined, {
      record: () => {},
    });
    const guardDeps = { writeAudit: async () => {} };
    const ctx = { familyId, actor: 'test' };

    await invokeTool(tool, { query: 'beginner swim' }, ctx, guardDeps);
    const afterFirst = find.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    expect(afterFirst).toBeLessThanOrEqual(2);

    await invokeTool(tool, { query: 'beginner swim' }, ctx, guardDeps);
    expect(find.mock.calls.length).toBeLessThanOrEqual(2);

    const thirdCall = (await invokeTool(tool, { query: 'beginner swim' }, ctx, guardDeps)) as {
      liveSearchAlreadyRan?: boolean;
      note?: string;
    };
    expect(find.mock.calls.length).toBeLessThanOrEqual(2);
    expect(thirdCall.liveSearchAlreadyRan).toBe(true);
    expect(thirdCall.note).toMatch(/already run this turn/i);
    expect(calls).toBe(find.mock.calls.length);
  });
});
