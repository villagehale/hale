import { type GuardDeps, invokeTool } from '@hale/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TURN_DEADLINE_MS } from '~/lib/channel/config';
import type { NamedArea, NamedAreaReader } from '~/lib/channel/named-area';
import { runTurn, turnDeadlineSignal } from '~/lib/channel/router/deadline';
import type { ActivityPromise } from './commitment';
import type { ActivityFinder, ActivityPick } from './lane';
import type { BoundActivityReader } from './reader';
import {
  LIVE_SEARCH_TAIL_MS,
  MIN_INLINE_SEARCH_MS,
  findActivitiesTool,
  promiseActivityFollowUpTool,
} from './tools';

/**
 * THE TWO VERBS AT THEIR BOUNDARY — what the model may make happen, and what it may not.
 *
 * The lane's own invariants are proven in lane.test.ts. What is proven here is the seam:
 * that the town and the age band come off the DATABASE and never off the model's
 * arguments (rule #1), that a query naming a child is refused with a sentence the model
 * can act on rather than quietly stripped, that the per-turn web spend is bounded, and
 * that a promise is de-identified BEFORE it is stored — because the sweep will hand that
 * stored string to a search a day later with no model in between.
 */

const FAMILY = 'fam-1';
const PARENT = 'parent-1';
const CHILD = 'child-1';

const PICK: ActivityPick = {
  name: 'Halton Hills Gymnastics',
  ageFit: '18 months - 3 years',
  when: 'Saturdays 9:15am',
  price: null,
  sourceName: 'Halton Hills Gymnastics Centre',
  source: 'web',
};

function guardDeps(): GuardDeps {
  return {
    async writeAudit() {},
    async checkChildContentAccess() {
      return { ok: true, reason: 'ok' };
    },
  };
}

function reader(overrides: Partial<BoundActivityReader> = {}): BoundActivityReader {
  return {
    place: async () => ({ status: 'known', town: 'Halton Hills' }),
    stage: async () => 'toddler',
    householdNames: async () => ['Noah'],
    ...overrides,
  };
}

function fakeFinder(seen: unknown[]): ActivityFinder {
  return {
    async find(query) {
      seen.push(query);
      return { found: true, picks: [PICK] };
    },
  };
}

const call = (tool: ReturnType<typeof findActivitiesTool>, input: unknown) =>
  invokeTool(tool, input, { familyId: FAMILY, actor: PARENT }, guardDeps());

describe('find_activities', () => {
  it('attaches the town and the age band from the record, never from the model', async () => {
    const seen: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });

    // The model supplies only the activity and the window. No argument names an age, and
    // a place enters only as `area`, read and gated first (below).
    await call(tool, { subject: 'toddler gymnastics', window: 'this fall' });

    expect(seen[0]).toEqual({
      subject: 'toddler gymnastics',
      window: 'this fall',
      town: 'Halton Hills',
      stage: 'toddler',
    });
  });

  it('adds the family-local day from the record when it is known (VIL-435)', async () => {
    const seen: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader({ today: async () => '2026-10-12 (Monday)' }),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });

    await call(tool, { subject: 'drop-in playgroup', window: 'today' });
    await call(
      findActivitiesTool({
        reader: reader({ today: async () => null }),
        finder: fakeFinder(seen),
        onPromise: () => {},
      }),
      { subject: 'drop-in playgroup', window: 'today' },
    );

    expect(seen[0]).toEqual({
      subject: 'drop-in playgroup',
      window: 'today',
      town: 'Halton Hills',
      stage: 'toddler',
      today: '2026-10-12 (Monday)',
    });
    expect(seen[1]).not.toHaveProperty('today');
  });

  describe('a place the parent named (VIL-523)', () => {
    function areaReader(named: NamedArea | null, read: string[] = []): NamedAreaReader {
      return {
        async read(text) {
          read.push(text);
          return named;
        },
      };
    }
    const TERRACE: NamedArea = {
      locality: 'Terrace',
      region: 'British Columbia',
      granularity: 'locality',
    };

    it('ranks from the neighbourhood the parent named, not the city on the record', async () => {
      const options: { near?: string | null }[] = [];
      const tool = findActivitiesTool({
        reader: reader({
          place: async () => ({ status: 'known', town: 'Toronto' }),
          familyFit: async () => ({
            children: [],
            homeArea: 'Toronto',
            homeNear: 'Toronto',
            preferences: [],
            recheck: [],
          }),
        }),
        finder: {
          async find(_query, findOptions) {
            options.push(findOptions ?? {});
            return { found: true, picks: [PICK] };
          },
        },
        areaReader: areaReader({
          locality: 'Toronto',
          region: 'Ontario',
          granularity: 'neighbourhood',
        }),
        onPromise: () => {},
      });

      await call(tool, { subject: 'dance', area: 'east end' });

      expect(options[0]?.near).toBe('east end');
    });

    it('searches the place the model read instead of the home town', async () => {
      const seen: unknown[] = [];
      const read: string[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        areaReader: areaReader(TERRACE, read),
        onPromise: () => {},
      });

      await call(tool, { subject: 'trick or treat', window: 'this weekend', area: 'Terrace BC' });

      expect(read).toEqual(['Terrace BC']);
      expect(seen).toEqual([
        {
          subject: 'trick or treat',
          window: 'this weekend',
          town: 'Terrace, British Columbia',
          stage: 'toddler',
        },
      ]);
    });

    it('does not read a place when the model names none, and searches home', async () => {
      const seen: unknown[] = [];
      const read: string[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        areaReader: areaReader(TERRACE, read),
        onPromise: () => {},
      });

      await call(tool, { subject: 'story time' });

      expect(read).toEqual([]);
      expect(seen).toMatchObject([{ town: 'Halton Hills' }]);
    });

    it('takes a blank area as no place named, and searches home instead of refusing', async () => {
      const seen: unknown[] = [];
      const read: string[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        areaReader: areaReader(TERRACE, read),
        onPromise: () => {},
      });

      await call(tool, { subject: 'story time', area: '' });
      await call(tool, { subject: 'swim lessons', area: ' \t ' });

      expect(read).toEqual([]);
      expect(seen).toMatchObject([
        { subject: 'story time', town: 'Halton Hills' },
        { subject: 'swim lessons', town: 'Halton Hills' },
      ]);
    });

    it('says no search ran when the family has no place', async () => {
      const seen: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader({ place: async () => ({ status: 'unknown', reason: 'no_country' }) }),
        finder: fakeFinder(seen),
        onPromise: () => {},
      });

      const result = await call(tool, { subject: 'story time' });

      expect(result).toEqual({ found: false, reason: 'no_place', searched: false });
      expect(seen).toHaveLength(0);
    });

    it('searches a named place even when the family has no home town on file', async () => {
      const seen: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader({ place: async () => ({ status: 'unknown', reason: 'no_postal' }) }),
        finder: fakeFinder(seen),
        areaReader: areaReader(TERRACE),
        onPromise: () => {},
      });

      await call(tool, { subject: 'story time', area: 'Terrace BC' });

      expect(seen).toMatchObject([{ town: 'Terrace, British Columbia' }]);
    });

    it('refuses a street and does not search home instead', async () => {
      const seen: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        areaReader: areaReader({
          locality: null,
          region: 'British Columbia',
          granularity: 'street',
        }),
        onPromise: () => {},
      });

      await expect(call(tool, { subject: 'story time', area: 'Wallace St BC' })).rejects.toThrow(
        /no street, no postal code/,
      );
      expect(seen).toHaveLength(0);
    });

    it('refuses a place that names someone in the household without repeating the name', async () => {
      const seen: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        areaReader: areaReader({ locality: 'Noah', region: null, granularity: 'locality' }),
        onPromise: () => {},
      });

      const refused = call(tool, { subject: 'story time', area: 'Noah' });
      await expect(refused).rejects.toThrow(/names somebody in the family/);
      await expect(refused).rejects.not.toThrow(/Noah/);
      expect(seen).toHaveLength(0);
    });

    it('says the place could not be read when the read fails, and searches nothing', async () => {
      const seen: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        areaReader: areaReader(null),
        onPromise: () => {},
      });

      const result = await call(tool, { subject: 'story time', area: 'Terrace BC' });

      expect(result).toEqual({ found: false, reason: 'area_unread' });
      expect(seen).toHaveLength(0);
    });
  });

  it('refuses a subject naming a child with a sentence the model can act on, and searches nothing', async () => {
    const seen: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });

    await expect(call(tool, { subject: 'gymnastics for Noah' })).rejects.toThrow(
      /names somebody in the family/,
    );
    expect(seen).toHaveLength(0);
    // And the refusal never repeats the offending text back — that is the whole reason it
    // was refused (rule #1).
    await expect(call(tool, { subject: 'gymnastics for Noah' })).rejects.not.toThrow(/Noah/);
  });

  it('POSITIVE CONTROL - the same tool answers a subject that names nobody', async () => {
    const seen: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });

    const result = (await call(tool, { subject: 'gymnastics' })) as { found: boolean };
    expect(result.found).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it('bounds the web spend at two searches per turn, and says so rather than no-opping', async () => {
    const seen: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });

    await call(tool, { subject: 'gymnastics' });
    await call(tool, { subject: 'swimming' });
    await expect(call(tool, { subject: 'music class' })).rejects.toThrow(/already searched/);
    expect(seen).toHaveLength(2);
  });

  it('is a fresh budget per tool set - a turn cannot spend the last one’s', async () => {
    const seen: unknown[] = [];
    const first = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });
    await call(first, { subject: 'gymnastics' });
    await call(first, { subject: 'swimming' });

    const second = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });
    await expect(call(second, { subject: 'music class' })).resolves.toMatchObject({ found: true });
  });

  describe('MAX_ENTITLEMENTS_ENABLED search budgets', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('keeps two calls per turn for Plus when the flag is on', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
      const seen: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        onPromise: () => {},
        planTier: 'plus',
      });

      await call(tool, { subject: 'gymnastics' });
      await call(tool, { subject: 'swimming' });
      await expect(call(tool, { subject: 'music class' })).rejects.toThrow(/already searched/);
      expect(seen).toHaveLength(2);
    });

    it('lets Max search four times per turn when the flag is on', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'true');
      const seen: unknown[] = [];
      const options: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: {
          async find(query, findOptions) {
            seen.push(query);
            options.push(findOptions);
            return { found: true, picks: [PICK] };
          },
        },
        onPromise: () => {},
        planTier: 'family',
      });

      await call(tool, { subject: 'gymnastics' });
      await call(tool, { subject: 'swimming' });
      await call(tool, { subject: 'music class' });
      await call(tool, { subject: 'pottery' });
      await expect(call(tool, { subject: 'soccer' })).rejects.toThrow(/already searched the web 4/);
      expect(seen).toHaveLength(4);
      expect(options[0]).toMatchObject({ maxSearches: 8, reads: 'parallel' });
    });

    it('does not raise Max above two calls while the flag is off', async () => {
      vi.stubEnv('MAX_ENTITLEMENTS_ENABLED', 'false');
      const seen: unknown[] = [];
      const tool = findActivitiesTool({
        reader: reader(),
        finder: fakeFinder(seen),
        onPromise: () => {},
        planTier: 'family',
      });

      await call(tool, { subject: 'gymnastics' });
      await call(tool, { subject: 'swimming' });
      await expect(call(tool, { subject: 'music class' })).rejects.toThrow(
        /already searched the web 2/,
      );
      expect(seen).toHaveLength(2);
    });
  });

  it('carries a named failure through rather than pretending nothing was asked', async () => {
    const tool = findActivitiesTool({
      onPromise: () => {},
      reader: reader(),
      finder: {
        async find() {
          return { found: false, reason: 'no_picks' };
        },
      },
    });

    expect(await call(tool, { subject: 'gymnastics' })).toEqual({
      found: false,
      reason: 'no_picks',
    });
  });

  it('is refused for a teenager by the guarded invoker, before the handler runs', async () => {
    const seen: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });
    const teenGuard: GuardDeps = {
      async writeAudit() {},
      async checkChildContentAccess(_familyId, _toolName, input) {
        return (input as { childId?: string }).childId === CHILD
          ? { ok: false, reason: 'teen content is redacted (rule #1)' }
          : { ok: true, reason: 'ok' };
      },
    };

    await expect(
      invokeTool(
        tool,
        { subject: 'gymnastics', childId: CHILD },
        { familyId: FAMILY, actor: PARENT },
        teenGuard,
      ),
    ).rejects.toThrow(/child_content/);
    expect(seen).toHaveLength(0);

    // POSITIVE CONTROL through the SAME guard: a household-wide search names no child,
    // so it is not gated and the search runs.
    await invokeTool(
      tool,
      { subject: 'gymnastics' },
      { familyId: FAMILY, actor: PARENT },
      teenGuard,
    );
    expect(seen).toHaveLength(1);
  });
});

describe('find_activities auto-registers the rest', () => {
  /**
   * THE PARENT SHOULD NOT HAVE TO ASK FOR THE REST.
   *
   * An inline answer that hands over a real find with no day or no price has told the
   * parent something true and left the useful half unsaid. Until now the only way that
   * gap ever closed was the model choosing to say "I'll come back to you" AND remembering
   * to call the promise verb. So the gap itself registers the debt, and the deep pass goes
   * and reads the pages the inline turn could not afford to open. CASL is already
   * satisfied - this is a reply inside a conversation the parent started, and STOP still
   * works on every message.
   */
  const gapped: ActivityPick = { ...PICK, when: 'Saturdays 9:15am', price: null };
  const whole: ActivityPick = { ...PICK, when: 'Saturdays 9:15am', price: '$142 per term' };

  function toolWith(picks: ActivityPick[], promises: ActivityPromise[]) {
    return findActivitiesTool({
      reader: reader(),
      finder: {
        async find() {
          return { found: true, picks };
        },
      },
      onPromise: (promise) => promises.push(promise),
    });
  }

  it('registers a follow-up when a find ships with no price', async () => {
    const promises: ActivityPromise[] = [];

    await call(toolWith([gapped], promises), { subject: 'toddler gymnastics' });

    expect(promises).toEqual([{ subject: 'toddler gymnastics', childId: null }]);
  });

  it('registers a follow-up when a find ships with no day', async () => {
    const promises: ActivityPromise[] = [];

    await call(toolWith([{ ...whole, when: null }], promises), { subject: 'toddler gymnastics' });

    expect(promises).toHaveLength(1);
  });

  it('registers NOTHING when every find is whole - a complete answer needs no follow-up', async () => {
    const promises: ActivityPromise[] = [];

    await call(toolWith([{ ...whole, url: 'https://gym.example/winter' }], promises), {
      subject: 'toddler gymnastics',
    });

    expect(promises).toEqual([]);
  });

  it('registers a follow-up when a find ships with no registration page', async () => {
    const promises: ActivityPromise[] = [];

    await call(toolWith([{ ...whole, url: undefined }], promises), {
      subject: 'toddler gymnastics',
    });

    expect(promises).toHaveLength(1);
  });

  it('registers nothing when the search found nothing - there is no gap to close', async () => {
    const promises: ActivityPromise[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: {
        async find() {
          return { found: false, reason: 'no_picks' };
        },
      },
      onPromise: (promise) => promises.push(promise),
    });

    await call(tool, { subject: 'toddler gymnastics' });

    expect(promises).toEqual([]);
  });

  it('carries the DE-IDENTIFIED subject and the child, so the sweep searches the same thing', async () => {
    const promises: ActivityPromise[] = [];

    await call(toolWith([gapped], promises), {
      subject: 'toddler gymnastics at 42 Wallace St',
      childId: CHILD,
    });

    expect(promises[0]?.childId).toBe(CHILD);
    // The address is scrubbed on the way in (deidentify.ts) and it is the scrubbed
    // string that is stored - the sweep hands it straight to a search a day later.
    expect(promises[0]?.subject).not.toContain('42 Wallace');
  });
});

describe('promise_activity_followup', () => {
  it('de-identifies the subject BEFORE it is stored, because the sweep will search it', async () => {
    const promises: ActivityPromise[] = [];
    const tool = promiseActivityFollowUpTool({
      reader: reader(),
      onPromise: (promise) => promises.push(promise),
    });

    await expect(
      invokeTool(
        tool,
        { subject: 'gymnastics for Noah this fall' },
        { familyId: FAMILY, actor: PARENT },
        guardDeps(),
      ),
    ).rejects.toThrow(/names somebody in the family/);
    expect(promises).toEqual([]);
  });

  it('POSITIVE CONTROL - registers a clean subject, scrubbed, for the sweep to re-run', async () => {
    const promises: ActivityPromise[] = [];
    const tool = promiseActivityFollowUpTool({
      reader: reader(),
      onPromise: (promise) => promises.push(promise),
    });

    await invokeTool(
      tool,
      { subject: 'toddler gymnastics, 18 months, this fall' },
      { familyId: FAMILY, actor: PARENT },
      guardDeps(),
    );

    expect(promises).toHaveLength(1);
    expect(promises[0]?.subject).toContain('toddler gymnastics');
    expect(promises[0]?.subject).not.toContain('18 months');
  });

  it('does not accept a follow-up when the family has no resolvable place', async () => {
    const promises: ActivityPromise[] = [];
    const tool = promiseActivityFollowUpTool({
      reader: reader({ place: async () => ({ status: 'unknown', reason: 'no_country' }) }),
      onPromise: (promise) => promises.push(promise),
    });

    await expect(
      invokeTool(
        tool,
        { subject: 'toddler gymnastics this fall' },
        { familyId: FAMILY, actor: PARENT },
        guardDeps(),
      ),
    ).rejects.toThrow(/no town on file/);
    expect(promises).toEqual([]);
  });
});

describe('find_activities family slice (VIL-518)', () => {
  const FIT = {
    children: [{ childId: CHILD, name: 'Zephyrina', stage: 'toddler' as const, ageYears: 3 }],
    homeArea: 'halton_hills' as const,
    preferences: [
      {
        childId: CHILD,
        key: 'indoor',
        value: { prefers: 'indoor' },
        source: 'parent_message' as const,
        seenOn: '2026-10-01',
      },
    ],
    recheck: [],
  };

  it('hands the family slice back beside the picks, and never sends it to the search', async () => {
    const seen: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader({ familyFit: async () => FIT }),
      finder: fakeFinder(seen),
      onPromise: () => {},
    });
    const result = (await call(tool, { subject: 'toddler gymnastics' })) as unknown as {
      found: boolean;
      family?: unknown;
    };
    expect(JSON.stringify(result)).toContain('Zephyrina');
    expect(JSON.stringify(seen)).not.toContain('Zephyrina');
    expect(JSON.stringify(seen)).not.toContain('indoor');
  });

  it('still finds when there is no slice or the read fails', async () => {
    for (const familyFit of [undefined, async () => Promise.reject(new Error('db'))]) {
      const tool = findActivitiesTool({
        reader: reader(familyFit ? { familyFit } : {}),
        finder: fakeFinder([]),
        onPromise: () => {},
      });
      const result = JSON.stringify(await call(tool, { subject: 'toddler gymnastics' }));
      expect(result).toContain('Halton Hills Gymnastics');
      expect(result).not.toContain('"family"');
    }
  });
});

describe('find_activities description: record over thread history (VIL-519, Design lock)', () => {
  const description = findActivitiesTool({
    reader: reader({}),
    finder: fakeFinder([]),
    onPromise: () => {},
  }).description;

  it('makes the family record win over older thread mentions of place and age', () => {
    expect(description).toContain('the record wins');
    expect(description).toContain('not from the old mention');
  });

  it('forbids profile / memory meta to the parent', () => {
    expect(description).toContain(
      'Never tell the parent about a record, profile, memory or mismatch',
    );
  });

  it('keeps recheck to one question the model writes, and never a reason to pick', () => {
    expect(description).toContain('must not choose the subject you search');
    expect(description).toContain('no set sentence');
    expect(description).not.toContain('if it would change this pick');
    expect(description).not.toContain('loves_swimming');
  });
});

describe('a live search leaves a tail for the reply (VIL-936)', () => {
  it('does not search when the turn cannot fund one, and still owes the follow-up', async () => {
    const seen: unknown[] = [];
    const promised: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: (promise) => {
        promised.push(promise);
      },
    });
    const result = await runTurn(turnDeadlineSignal(1_000), () =>
      call(tool, { subject: 'toddler gymnastics' }),
    );
    expect(result).toEqual({ found: false, reason: 'over_budget' });
    expect(seen).toEqual([]);
    expect(promised).toEqual([{ subject: 'toddler gymnastics', childId: null }]);
  });

  it('still searches when a Gemini find has already spent ~40s of the turn deadline', async () => {
    // Prod turn ea210c8b, 2026-12-21: nine Gemini calls had used ~40s, so ~50s
    // remained. The old tail (reply + claim read + send) plus the minimum search
    // was 52s, so the search was skipped and the turn had nothing to answer with.
    const options: unknown[] = [];
    const marks: boolean[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: {
        async find(_query, findOptions) {
          options.push(findOptions);
          return { found: true, picks: [PICK] };
        },
      },
      onPromise: () => {},
      onSearch: (active) => {
        marks.push(active);
      },
    });
    await runTurn(turnDeadlineSignal(50_000), () => call(tool, { subject: 'beginner skating' }));
    const passed = options[0] as { budgetMs?: number };
    expect(options).toHaveLength(1);
    expect(passed.budgetMs).toBeGreaterThanOrEqual(MIN_INLINE_SEARCH_MS);
    expect(passed.budgetMs).toBeLessThanOrEqual(50_000 - LIVE_SEARCH_TAIL_MS);
    expect(marks).toEqual([true, false]);
  });

  it('does not start a search the turn cannot finish and still answer', async () => {
    const seen: unknown[] = [];
    const marks: boolean[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: fakeFinder(seen),
      onPromise: () => {},
      onSearch: (active) => {
        marks.push(active);
      },
    });
    const tooShort = LIVE_SEARCH_TAIL_MS + MIN_INLINE_SEARCH_MS - 1;
    const result = await runTurn(turnDeadlineSignal(tooShort), () =>
      call(tool, { subject: 'toddler gymnastics' }),
    );
    expect(result).toEqual({ found: false, reason: 'over_budget' });
    expect(seen).toEqual([]);
    expect(marks).toEqual([]);
  });

  it('passes the search the time left after the reply tail', async () => {
    const options: unknown[] = [];
    const tool = findActivitiesTool({
      reader: reader(),
      finder: {
        async find(_query, findOptions) {
          options.push(findOptions);
          return { found: true, picks: [PICK] };
        },
      },
      onPromise: () => {},
    });
    await runTurn(turnDeadlineSignal(TURN_DEADLINE_MS), () =>
      call(tool, { subject: 'toddler gymnastics' }),
    );
    const passed = options[0] as { maxSearches: number; budgetMs: number; signal?: AbortSignal };
    expect(passed.maxSearches).toBe(3);
    expect(passed.budgetMs).toBeGreaterThan(TURN_DEADLINE_MS - LIVE_SEARCH_TAIL_MS - 5_000);
    expect(passed.budgetMs).toBeLessThanOrEqual(TURN_DEADLINE_MS - LIVE_SEARCH_TAIL_MS);
    expect(passed.signal).toBeDefined();
  });

  it('marks a catalog pick with no openings as full and names its ref as the page a watch can use', async () => {
    const tool = findActivitiesTool({
      reader: reader(),
      finder: {
        async find() {
          return {
            found: true,
            picks: [
              { ...PICK, openings: 0, url: 'https://example.test/full-class' },
              { ...PICK, name: 'Open class', openings: 4, url: 'https://example.test/open-class' },
            ],
          };
        },
      },
      onPromise: () => {},
    });
    const result = (await call(tool, { subject: 'toddler gymnastics' })) as {
      picks: Array<{ name: string; openings?: number; full?: boolean; ref?: string }>;
      availability?: string;
      watch?: string;
    };
    expect(result.picks[0]).toMatchObject({ openings: 0, full: true });
    expect(result.picks[0]?.ref).toMatch(/^link-/);
    expect(result.picks[1]?.full).toBeUndefined();
    expect(result.picks[1]?.openings).toBe(4);
    expect(result.availability).toContain('full');
    expect(result.watch).toContain('watch_for_opening');
    expect(result.watch).toContain('ref');
  });
});
