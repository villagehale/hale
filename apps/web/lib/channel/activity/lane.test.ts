import type { AgentClient } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import { isStage } from '~/lib/testing/structured-reply';
import type { ActivityQuery } from './deidentify';
import {
  type ActivitySearchObservation,
  MAX_SEARCHES,
  PAGE_READ_CAP_MS,
  SEARCH_WALL_MS,
  composeUserMessage,
  createActivityFinder,
  groundUserMessage,
  preferVenuePage,
  publishedWhen,
  stampReadPageUrl,
  toPicks,
} from './lane';

/**
 * THE LANE'S MECHANICS AND ITS INVARIANTS — not its judgement.
 *
 * Whether the picks it extracts are good ones is decided by a real model and measured in
 * apps/worker/evals/run-activity-finder-eval.mjs against real cached Claude (rule #8).
 * What is proven here is what the eval cannot reach: that an UNGROUNDED find never ships
 * (a venue a model remembered is a parent driving somewhere that is not there), that only
 * the de-identified query is ever searched, that a half-find is dropped rather than passed
 * on, that every pick is stamped `web` whatever the model says, and that a failure comes
 * back NAMED rather than as silence.
 *
 * Every negative assertion is paired with a positive control through the same path.
 */

const QUERY: ActivityQuery = {
  subject: 'toddler gymnastics',
  window: 'this fall',
  town: 'Halton Hills',
  stage: 'toddler',
};

const groundResult = (nResults: number) => ({
  content: [
    { type: 'text', text: 'Read the fall schedule page and the registration page.' },
    {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtu_1',
      content:
        nResults > 0
          ? Array.from({ length: nResults }, (_, i) => ({
              type: 'web_search_result',
              url: `https://venue.example/${i}`,
              title: 'Fall programs',
              encrypted_content: 'x',
              page_age: null,
            }))
          : { type: 'web_search_tool_result_error', error_code: 'unavailable' },
    },
  ],
  usage: { input_tokens: 5, output_tokens: 5 },
  stop_reason: 'end_turn',
});

/** The same turn with the text block missing — real results, no research written. */
const groundResultWithoutNotes = (nResults: number) => ({
  ...groundResult(nResults),
  content: groundResult(nResults).content.filter((block) => block.type !== 'text'),
});

const composeResult = (input: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify(input) }],
  usage: { input_tokens: 5, output_tokens: 5 },
  stop_reason: 'end_turn',
});

const WHOLE_PICK = {
  name: 'Parent & Tot Gymnastics, Halton Hills Gymnastics Centre',
  age_fit: '18 months - 3 years',
  when: 'Saturdays 9:15am, fall session from Sept 13',
  price: '$142 for 12 weeks',
  source_name: 'Halton Hills Gymnastics Centre',
};

interface Seen {
  tools?: Array<{ type?: string; max_uses?: number }>;
  toolChoice?: string;
  userMessage?: string;
  system?: unknown;
}

type PhaseResponse = unknown | (() => unknown) | Error;

function makeClient(
  script: { ground?: PhaseResponse; compose?: PhaseResponse },
  seen: Seen[] = [],
): () => AgentClient {
  return () => {
    const messages = {
      // biome-ignore lint/suspicious/noExplicitAny: a fake driving the request mechanics
      async create(req: any) {
        const isCompose = isStage(req, 'activity_picks', 'picks');
        seen.push({
          tools: req.tools,
          toolChoice: isCompose ? 'activity_picks' : req.tools?.[0]?.name,
          userMessage: req.messages?.[0]?.content,
          system: req.system,
        });
        const pick = isCompose ? script.compose : script.ground;
        const resolved = typeof pick === 'function' ? (pick as () => unknown)() : pick;
        if (resolved instanceof Error) throw resolved;
        if (resolved === undefined) throw new Error('activity test: no script for this phase');
        return resolved;
      },
      // The ground turn streams. Compose still uses create. Delegating keeps the
      // recorded request the same object the eval corpus pins.
      stream(req: unknown) {
        return { finalMessage: () => messages.create(req) };
      },
    };
    return { messages } as unknown as AgentClient;
  };
}

const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('the payloads', () => {
  it('sends the de-identified query and nothing else', () => {
    expect(groundUserMessage(QUERY)).toBe(
      '{"subject":"toddler gymnastics","town":"Halton Hills","stage":"toddler","window":"this fall"}',
    );
  });

  it('carries the family-local day when it is known, and no key when it is not (VIL-435)', () => {
    expect(JSON.parse(groundUserMessage({ ...QUERY, today: '2026-10-12 (Monday)' }))).toEqual({
      subject: 'toddler gymnastics',
      town: 'Halton Hills',
      stage: 'toddler',
      window: 'this fall',
      today: '2026-10-12 (Monday)',
    });
    expect(groundUserMessage(QUERY)).not.toContain('today');
  });

  it('reads the day-check addendum only when the query carries the day (VIL-435)', async () => {
    const addendum = (await loadCronSkill('activity-finder-day')).instructions;
    const systems = async (query: ActivityQuery) => {
      const seen: Seen[] = [];
      await createActivityFinder(
        makeClient(
          { ground: groundResult(2), compose: composeResult({ picks: [WHOLE_PICK] }) },
          seen,
        ),
      ).find(query);
      return seen.map((s) =>
        typeof s.system === 'string'
          ? s.system
          : (s.system as Array<{ text: string }>).map((block) => block.text).join(''),
      );
    };

    const dated = await systems({ ...QUERY, today: '2026-10-12 (Monday)' });
    const plain = await systems(QUERY);

    expect(dated.length).toBeGreaterThan(0);
    for (const system of dated) expect(system).toContain(addendum);
    expect(plain.length).toBeGreaterThan(0);
    for (const system of plain) expect(system).not.toContain(addendum);
  });

  it('keeps the ground tools+system prefix identical across two family-local days', async () => {
    const prefix = async (today: string) => {
      const seen: Seen[] = [];
      await createActivityFinder(
        makeClient(
          { ground: groundResult(2), compose: composeResult({ picks: [WHOLE_PICK] }) },
          seen,
        ),
      ).find({ ...QUERY, today });
      const ground = seen[0];
      return JSON.stringify({ tools: ground?.tools ?? null, system: ground?.system ?? null });
    };
    const a = await prefix('2026-10-12 (Monday)');
    const b = await prefix('2026-03-01 (Sunday)');
    expect(a).toBe(b);
    expect(a).toContain('cache_control');
    expect(a).not.toContain('2026-10-12');
    expect(a).not.toContain('2026-03-01');
  });

  it('omits a stage it does not have rather than sending a placeholder', () => {
    expect(
      groundUserMessage({ subject: 'story time', window: null, town: 'Toronto', stage: null }),
    ).toBe('{"subject":"story time","town":"Toronto"}');
  });

  it('gives the compose stage the research and still no identity', () => {
    const payload = JSON.parse(composeUserMessage(QUERY, 'the notes'));
    expect(payload).toEqual({
      subject: 'toddler gymnastics',
      town: 'Halton Hills',
      stage: 'toddler',
      window: 'this fall',
      research_notes: 'the notes',
    });
  });
});

/**
 * THE WIRE SHAPE ITSELF, pinned as a literal — because a second copy of it lives in
 * apps/worker/evals/run-activity-finder-eval.mjs.
 *
 * That eval REPLICATES this request rather than importing it (the `~/` alias does not
 * resolve under its tsx loader), and a replica that has drifted is worse than no eval: it
 * scores a request production does not send, from a cache keyed on the wrong thing, and
 * reports PASS. The drift is silent by construction — nothing compiles across that seam.
 *
 * So the literals here are deliberate and are not to be replaced with the constants they
 * came from. Changing a budget SHOULD break this test, because changing a budget re-keys
 * the eval corpus and somebody has to go and re-record it.
 */
describe('the grounding request the eval corpus replays', () => {
  const LEGACY_TOOLS = '[{"name":"web_search","type":"web_search_20250305","max_uses":3}]';
  const VENUE_TOOLS = `[{"name":"web_search","type":"web_search_20250305","max_uses":3},{"name":"web_fetch","type":"web_fetch_20260209","max_uses":3}]`;

  async function toolsFor(subject: string): Promise<string> {
    const seen: Seen[] = [];
    await createActivityFinder(
      makeClient(
        { ground: groundResult(2), compose: composeResult({ picks: [WHOLE_PICK] }) },
        seen,
      ),
    ).find({ ...QUERY, subject });
    return JSON.stringify(seen[0]?.tools);
  }

  it('a subject naming a PLACE buys the fetch budget - MAX_INLINE_FETCHES pages', async () => {
    expect(await toolsFor('Cartwheels Gym Centre')).toBe(VENUE_TOOLS);
  });

  it('CORPUS REPLAY - a generic subject gets the byte-identical pre-fetch request', async () => {
    // The other direction, and the one the eval depends on: a question with no one site to
    // open must still send exactly what it sent before `web_fetch` existed, or every
    // cached ground turn in the corpus is a replay of a request that is no longer made.
    expect(await toolsFor('toddler gymnastics')).toBe(LEGACY_TOOLS);
    expect(await toolsFor('indoor swim lessons this fall')).toBe(LEGACY_TOOLS);
  });
});

describe('an ungrounded find never ships', () => {
  it('fails NAMED when the search returned no results, and never composes', async () => {
    const restore = quiet();
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient(
        { ground: groundResult(0), compose: composeResult({ picks: [WHOLE_PICK] }) },
        seen,
      ),
    );

    expect(await finder.find(QUERY)).toEqual({ found: false, reason: 'not_grounded' });
    // The compose stage was never reached — the model was never given a chance to write
    // a venue down from memory.
    expect(seen.some((call) => call.toolChoice === 'activity_picks')).toBe(false);
    restore.mockRestore();
  });

  /**
   * THE SHAPE THE EVAL CAUGHT. `preschool-swim-oakville` came back with 24 real search
   * results and an EMPTY notes string: the grounding turn spent its whole token budget on
   * the results and never wrote the summary. `countSearchResults` is satisfied by that, so
   * the lane composed from "" — and a composer handed no research either invents a venue
   * or shrugs, and shrugging is what a parent got. Search RESULTS are not RESEARCH.
   */
  it('fails NAMED when the search ran but wrote no research to stand on', async () => {
    const restore = quiet();
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient(
        { ground: groundResultWithoutNotes(8), compose: composeResult({ picks: [WHOLE_PICK] }) },
        seen,
      ),
    );

    expect(await finder.find(QUERY)).toEqual({ found: false, reason: 'not_grounded' });
    expect(seen.some((call) => call.toolChoice === 'activity_picks')).toBe(false);
    restore.mockRestore();
  });

  it('POSITIVE CONTROL - one real search result and the same picks ship', async () => {
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(1), compose: composeResult({ picks: [WHOLE_PICK] }) }),
    );

    const result = await finder.find(QUERY);
    expect(result).toMatchObject({ found: true });
    expect(result.found && result.picks).toHaveLength(1);
  });

  /**
   * POSITIVE CONTROL for the other half — and the shape a live probe caught.
   *
   * The grounding turn is handed ONE tool, `web_search`. Asked for Halton Hills drop-ins it
   * searched three times and then called `activity_picks` — a tool it was never given, but
   * which Step 2 of its own instructions describes — putting two real EarlyON finds in the
   * call and writing no prose at all. Reading only `text` blocks threw the whole answer
   * away as `empty_research` and told the parent Hale could not look. Research is what the
   * turn WROTE DOWN, wherever it put it.
   */
  it('reads the research the turn wrote into a tool call it was never given', async () => {
    const seen: Seen[] = [];
    const withToolNotes = {
      ...groundResultWithoutNotes(8),
      content: [
        ...groundResultWithoutNotes(8).content,
        { type: 'text', text: JSON.stringify({ picks: [WHOLE_PICK] }) },
      ],
    };
    const finder = createActivityFinder(
      makeClient({ ground: withToolNotes, compose: composeResult({ picks: [WHOLE_PICK] }) }, seen),
    );

    const result = await finder.find(QUERY);
    expect(result.found && result.picks.map((p) => p.name)).toEqual([WHOLE_PICK.name]);
    const composeCall = seen.find((call) => call.toolChoice === 'activity_picks');
    expect(composeCall?.userMessage).toContain(WHOLE_PICK.name);
  });

  it('bounds the search spend on every attempt', async () => {
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient(
        { ground: groundResult(2), compose: composeResult({ picks: [WHOLE_PICK] }) },
        seen,
      ),
    );
    await finder.find(QUERY);

    expect(seen[0]?.tools?.[0]).toMatchObject({
      type: 'web_search_20250305',
      max_uses: MAX_SEARCHES,
    });
  });

  it('honours a higher per-call search budget when the caller passes one', async () => {
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient(
        { ground: groundResult(2), compose: composeResult({ picks: [WHOLE_PICK] }) },
        seen,
      ),
    );
    await finder.find(QUERY, { maxSearches: 8 });

    expect(seen[0]?.tools?.[0]).toMatchObject({
      type: 'web_search_20250305',
      max_uses: 8,
    });
  });
});

describe('a pick is whole or it is not a pick', () => {
  it.each([
    ['no age fit', { ...WHOLE_PICK, age_fit: null }],
    ['no source', { ...WHOLE_PICK, source_name: '   ' }],
    ['no name', { ...WHOLE_PICK, name: undefined }],
  ])('drops a find with %s', async (_label, broken) => {
    const restore = quiet();
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(1), compose: composeResult({ picks: [broken] }) }),
    );

    // Dropping the only pick empties the list, which is the honest `no_picks` outcome and
    // NOT a retry: the search ran.
    expect(await finder.find(QUERY)).toMatchObject({ found: false, reason: 'no_picks' });
    restore.mockRestore();
  });

  it.each([
    ['PRICE', { ...WHOLE_PICK, price: null }],
    // The Oakville shape: a real program on a real municipal page whose fall class times
    // had not gone up yet. Dropping this is the shrug the lane exists to end.
    ['WHEN', { ...WHOLE_PICK, when: null }],
  ])('POSITIVE CONTROL - an unpublished %s is not a reason to drop a find', async (_l, partial) => {
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(1), compose: composeResult({ picks: [partial] }) }),
    );

    const result = await finder.find(QUERY);
    expect(result.found && result.picks[0]).toMatchObject({ name: WHOLE_PICK.name });
  });

  it('carries the unpublished detail as null rather than as a guess', async () => {
    const finder = createActivityFinder(
      makeClient({
        ground: groundResult(1),
        compose: composeResult({ picks: [{ ...WHOLE_PICK, when: '  ', price: undefined }] }),
      }),
    );

    const result = await finder.find(QUERY);
    expect(result.found && result.picks[0]).toMatchObject({ when: null, price: null });
  });

  it('keeps the whole ones and drops the broken one from the same list', async () => {
    const finder = createActivityFinder(
      makeClient({
        ground: groundResult(1),
        compose: composeResult({
          picks: [WHOLE_PICK, { ...WHOLE_PICK, name: 'Halfling', age_fit: '' }],
        }),
      }),
    );

    const result = await finder.find(QUERY);
    expect(result.found && result.picks.map((p) => p.name)).toEqual([WHOLE_PICK.name]);
  });
});

describe('the model may hand the same picks back in either encoding', () => {
  // The corpus produced this on the incident's own fixture: two whole, grounded, real
  // finds off the gym's own pages, returned as `picks: "{\"picks\":[...]}"` - the envelope
  // JSON-encoded a second time into the field. An array reader sees a string, keeps
  // nothing, and the turn is `no_picks`: the shrug again, from a wire shape rather than a
  // judgement. Collapsed at the PARSE boundary, where both encodings mean one thing.
  it.each([
    ['the envelope, re-encoded', JSON.stringify({ picks: [WHOLE_PICK] })],
    ['the bare array, re-encoded', JSON.stringify([WHOLE_PICK])],
  ])('reads %s', async (_label, encoded) => {
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(1), compose: composeResult({ picks: encoded }) }),
    );

    const result = await finder.find(QUERY);
    expect(result.found && result.picks.map((p) => p.name)).toEqual([WHOLE_PICK.name]);
  });

  it('POSITIVE CONTROL - a string that is not picks at all still fails NAMED', async () => {
    const restore = quiet();
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(1), compose: composeResult({ picks: 'no idea' }) }),
    );

    expect(await finder.find(QUERY)).toEqual({ found: false, reason: 'compose_failed' });
    restore.mockRestore();
  });
});

describe('sourcing is stamped, never claimed', () => {
  it('marks every pick web-sourced even when the model tried to say otherwise', async () => {
    const finder = createActivityFinder(
      makeClient({
        ground: groundResult(1),
        compose: composeResult({
          picks: [{ ...WHOLE_PICK, source: 'radar', verified: true }],
        }),
      }),
    );

    const result = await finder.find(QUERY);
    expect(result.found && result.picks[0]?.source).toBe('web');
  });

  it('drops a pick that still names ActiveTO or eFun as the rec portal', () => {
    const picks = toPicks([
      {
        ...WHOLE_PICK,
        name: 'Parent-and-tot swim, Toronto Community Centre',
        source_name: 'City of Toronto ActiveTO / recreation portal',
      },
      { ...WHOLE_PICK, name: 'eFun family swim', source_name: 'eFun' },
      WHOLE_PICK,
    ]);
    expect(picks.map((p) => p.name)).toEqual([WHOLE_PICK.name]);
  });
});

describe('never a directory', () => {
  it('trims past the ceiling rather than costing the parent the good ones', async () => {
    const restore = quiet();
    const many = Array.from({ length: 5 }, (_, i) => ({ ...WHOLE_PICK, name: `Gym ${i}` }));
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(1), compose: composeResult({ picks: many }) }),
    );

    const result = await finder.find(QUERY);
    expect(result.found && result.picks.map((p) => p.name)).toEqual(['Gym 0', 'Gym 1', 'Gym 2']);
    restore.mockRestore();
  });
});

describe('failure is named, and tried twice', () => {
  it('retries once and then names why', async () => {
    const restore = quiet();
    let calls = 0;
    const finder = createActivityFinder(
      makeClient({
        ground: () => {
          calls += 1;
          throw new Error('provider timeout');
        },
      }),
    );

    expect(await finder.find(QUERY)).toEqual({ found: false, reason: 'ground_failed' });
    expect(calls).toBe(2);
    restore.mockRestore();
  });

  it('POSITIVE CONTROL - a first failure that the retry recovers still answers', async () => {
    const restore = quiet();
    let calls = 0;
    const finder = createActivityFinder(
      makeClient({
        ground: () => {
          calls += 1;
          if (calls === 1) throw new Error('provider timeout');
          return groundResult(1);
        },
        compose: composeResult({ picks: [WHOLE_PICK] }),
      }),
    );

    expect(await finder.find(QUERY)).toMatchObject({ found: true });
    restore.mockRestore();
  });

  it('does NOT retry an honest empty search', async () => {
    const restore = quiet();
    let grounds = 0;
    const finder = createActivityFinder(
      makeClient({
        ground: () => {
          grounds += 1;
          return groundResult(1);
        },
        compose: composeResult({ picks: [] }),
      }),
    );

    expect(await finder.find(QUERY)).toMatchObject({ found: false, reason: 'no_picks' });
    // One grounding plus the one read pass (needsReadPass); the whole attempt is not retried.
    expect(grounds).toBe(2);
    restore.mockRestore();
  });

  it('names a missing key rather than throwing at the caller', async () => {
    const restore = quiet();
    const finder = createActivityFinder(() => {
      throw new Error('ANTHROPIC_API_KEY is not set');
    });

    expect(await finder.find(QUERY)).toEqual({ found: false, reason: 'client_unavailable' });
    restore.mockRestore();
  });

  it('never logs the subject or the window', async () => {
    const logged: unknown[] = [];
    const restore = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => logged.push(args));
    const finder = createActivityFinder(makeClient({ ground: groundResult(0) }));

    await finder.find({ ...QUERY, subject: 'a very distinctive phrase' });
    expect(JSON.stringify(logged)).not.toContain('a very distinctive phrase');
    // POSITIVE CONTROL: it logged SOMETHING, so the assertion above is not vacuous.
    expect(JSON.stringify(logged)).toContain('not_grounded');
    restore.mockRestore();
  });
});

describe('the ground turn does not use the 50s non-stream path', () => {
  it('still returns picks when messages.create would time out on the ground phase', async () => {
    const finder = createActivityFinder(
      () =>
        ({
          messages: {
            async create(req: { tools?: { name?: string }[] }) {
              if (!isStage(req, 'activity_picks', 'picks')) {
                throw new Error('Request timed out.');
              }
              return composeResult({ picks: [WHOLE_PICK] });
            },
            stream() {
              return { finalMessage: async () => groundResult(1) };
            },
          },
        }) as unknown as AgentClient,
    );

    const found = await finder.find(QUERY);
    expect(found.found).toBe(true);
    if (!found.found) return;
    expect(found.picks[0]?.name).toBe(WHOLE_PICK.name);
  });
});

describe('the read pass: real search results never end empty without reading pages', () => {
  const composes = (...outs: unknown[]) => {
    let n = 0;
    return () => composeResult(outs[Math.min(n++, outs.length - 1)]);
  };
  const fetchGranted = (s: Seen) => (s.tools ?? []).some((t) => t.type === 'web_fetch_20260209');
  const grounds = (seen: Seen[]) => seen.filter((s) => s.toolChoice === 'web_search');

  it('re-grounds once with the page budget when snippets alone gave no picks', async () => {
    quiet();
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient(
        { ground: groundResult(30), compose: composes({ picks: [] }, { picks: [WHOLE_PICK] }) },
        seen,
      ),
    );
    const result = await finder.find(QUERY);
    expect(result.found).toBe(true);
    expect(grounds(seen).map(fetchGranted)).toEqual([false, true]);
  });

  it('pays nothing extra when the first pass already found picks (positive control)', async () => {
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(30), compose: composes({ picks: [WHOLE_PICK] }) }, seen),
    );
    expect((await finder.find(QUERY)).found).toBe(true);
    expect(grounds(seen).map(fetchGranted)).toEqual([false]);
  });

  it('ends no_picks only after pages were offered, and reads at most once', async () => {
    quiet();
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(30), compose: composes({ picks: [] }) }, seen),
    );
    expect(await finder.find(QUERY)).toMatchObject({ found: false, reason: 'no_picks' });
    expect(grounds(seen).map(fetchGranted)).toEqual([false, true]);
  });

  it('a named venue already had its page budget, so no second pass', async () => {
    quiet();
    const seen: Seen[] = [];
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(30), compose: composes({ picks: [] }) }, seen),
    );
    await finder.find({ ...QUERY, subject: 'Cartwheels Gym parent and tot' });
    expect(grounds(seen).map(fetchGranted)).toEqual([true]);
  });
});

describe('an empty find says what it searched', () => {
  it('returns the town and the capped research with no_picks', async () => {
    quiet();
    const finder = createActivityFinder(
      makeClient({ ground: groundResult(5), compose: composeResult({ picks: [] }) }),
    );
    const result = await finder.find(QUERY);
    expect(result).toMatchObject({
      found: false,
      reason: 'no_picks',
      searched: { town: 'Halton Hills' },
    });
    expect(result.found === false && result.searched?.notes.length).toBeGreaterThan(0);
  });
});

describe('VIL-499 · source_url stamped from pages read this turn', () => {
  const studio = {
    name: 'Fall Art Classes',
    age_fit: 'ages 5-12',
    source_name: 'The Danforth Art Studio',
  };
  const page = {
    url: 'https://example-studio.test/fall-classes',
    text: 'The Danforth Art Studio — Fall Art Classes, 6-week session, ages 5 to 12.',
  };

  it('stamps the one read https page that names the pick when compose omits source_url', () => {
    const [pick] = toPicks([studio], [page]);
    expect(pick?.url).toBe(page.url);
  });

  it('keeps the model url when compose supplied one', () => {
    const [pick] = toPicks([{ ...studio, source_url: 'https://other.test/x' }], [page]);
    expect(pick?.url).toBe('https://other.test/x');
  });

  it('stamps a registration platform URL from 27 search hits when compose omitted source_url', () => {
    const gym = {
      name: 'Winter Gymnastics',
      age_fit: 'ages 3-5',
      source_name: 'Halton Hills Recreation',
    };
    const hits = Array.from({ length: 26 }, (_, i) => ({
      url: `https://directory.example/listing-${i}`,
      title: 'Winter gymnastics Halton Hills',
    }));
    hits.push({
      url: 'https://haltonhills.perfectmind.com/signup/winter-gymnastics',
      title: 'Winter gymnastics registration',
    });
    const [pick] = toPicks([gym], [], hits);
    expect(pick?.url).toBe('https://haltonhills.perfectmind.com/signup/winter-gymnastics');
  });

  it('does not stamp a registration platform URL onto a pick the hit does not name', () => {
    const [pick] = toPicks(
      [studio],
      [],
      [
        {
          url: 'https://haltonhills.perfectmind.com/signup/winter-gymnastics',
          title: 'Winter gymnastics registration',
        },
      ],
    );
    expect(pick?.url).toBeUndefined();
  });

  it('no page read, no https, or no page naming the pick: still no url', () => {
    expect(toPicks([studio], [])[0]?.url).toBeUndefined();
    expect(
      toPicks([studio], [{ ...page, url: 'http://example-studio.test/x' }])[0]?.url,
    ).toBeUndefined();
    expect(
      toPicks([studio], [{ url: 'https://unrelated.test/', text: 'Library storytime hours.' }])[0]
        ?.url,
    ).toBeUndefined();
  });

  it('two different pages naming the pick: no guess', () => {
    const second = { ...page, url: 'https://aggregator.test/danforth' };
    expect(
      stampReadPageUrl({ name: studio.name, sourceName: studio.source_name }, [page, second]),
    ).toBeNull();
  });

  it('punctuation and a leading "The" do not block the match', () => {
    const [pick] = toPicks(
      [{ ...studio, name: 'Fall Art Classes - 6-Week Session' }],
      [{ url: page.url, text: 'Danforth Art Studio: Fall Art Classes 6 Week Session' }],
    );
    expect(pick?.url).toBe(page.url);
  });

  it('no page text names it: falls back to the one web_search result that does', () => {
    const [pick] = toPicks(
      [studio],
      [],
      [
        { url: 'https://danforthartstudio.example/fall', title: 'Fall classes' },
        { url: 'https://library.example/storytime', title: 'Storytime' },
      ],
    );
    expect(pick?.url).toBe('https://danforthartstudio.example/fall');
  });

  it('search results that do not name the pick stamp nothing', () => {
    const [pick] = toPicks(
      [studio],
      [],
      [{ url: 'https://library.example/x', title: 'Storytime' }],
    );
    expect(pick?.url).toBeUndefined();
  });

  it('several matching pages on one host (the venue site): the first opened page is used', () => {
    const second = { ...page, url: 'https://example-studio.test/drawing' };
    expect(
      stampReadPageUrl({ name: studio.name, sourceName: studio.source_name }, [page, second]),
    ).toBe(page.url);
  });

  it('opened pages win over search results when both match', () => {
    const [pick] = toPicks(
      [studio],
      [page],
      [{ url: 'https://other.test/danforth-art-studio', title: 'The Danforth Art Studio' }],
    );
    expect(pick?.url).toBe(page.url);
  });

  it('several hosts: the one whose hostname carries the venue name wins', () => {
    const [pick] = toPicks(
      [studio],
      [],
      [
        { url: 'https://listings.example/toronto-art', title: 'The Danforth Art Studio — kids' },
        { url: 'https://thedanforthartstudio.example/collections/kids', title: 'Kids classes' },
        { url: 'https://thedanforthartstudio.example/drawing', title: 'Drawing' },
      ],
    );
    expect(pick?.url).toBe('https://thedanforthartstudio.example/collections/kids');
  });

  it('several hosts and none carries the venue name: nothing', () => {
    const [pick] = toPicks(
      [studio],
      [],
      [
        { url: 'https://listings.example/a', title: 'The Danforth Art Studio' },
        { url: 'https://other.example/b', title: 'Danforth Art Studio fall' },
      ],
    );
    expect(pick?.url).toBeUndefined();
  });
});

describe('a clock with no day is not a schedule', () => {
  it('drops a time that names no weekday and no date, and keeps one that does', () => {
    expect(publishedWhen('2:45-3:30 PM')).toBeNull();
    expect(publishedWhen('Sundays 2:45-3:30 PM')).toBe('Sundays 2:45-3:30 PM');
    expect(publishedWhen('Saturdays 9:15am, fall session from Sept 13')).toBe(
      'Saturdays 9:15am, fall session from Sept 13',
    );
    expect(toPicks([{ ...WHOLE_PICK, when: '2:45-3:30 PM' }])[0]?.when).toBeNull();
    expect(toPicks([{ ...WHOLE_PICK, when: 'Sundays 2:45-3:30 PM' }])[0]?.when).toBe(
      'Sundays 2:45-3:30 PM',
    );
  });
});

describe('VIL-510 · Wikipedia is never stamped as a pick url', () => {
  it('drops a Wikipedia compose source_url', () => {
    const wiki = {
      name: 'Halton Hills Public Library storytime',
      age_fit: 'all ages',
      source_name: 'Halton Hills Public Library',
      source_url: 'https://en.wikipedia.org/wiki/Halton_Hills_Public_Library',
    };
    const [pick] = toPicks([wiki], []);
    expect(pick?.url).toBeUndefined();
  });

  it('does not stamp Wikipedia from search hits that name the venue', () => {
    const hit = {
      url: 'https://en.wikipedia.org/wiki/Halton_Hills_Public_Library',
      title: 'Halton Hills Public Library - Wikipedia',
    };
    expect(
      stampReadPageUrl(
        { name: 'Halton Hills Public Library', sourceName: 'Halton Hills Public Library' },
        [],
        [hit],
      ),
    ).toBeNull();
  });
});

describe('VIL-510 preferVenuePage', () => {
  it('prefers the venue own page over a listing aggregator', () => {
    expect(
      preferVenuePage(
        'https://torontonicity.com/halloween-events',
        'https://blackcreek.ca/halloween',
        'Black Creek',
      ),
    ).toBe('https://blackcreek.ca/halloween');
  });
  it('keeps the composed url when no own-host page was read', () => {
    expect(preferVenuePage('https://haltonhillstoday.ca/x', null, 'Living Hope Church')).toBe(
      'https://haltonhillstoday.ca/x',
    );
    expect(preferVenuePage(null, 'https://livinghope.ca/trunk', 'Living Hope')).toBe(
      'https://livinghope.ca/trunk',
    );
  });
  it('keeps a composed own-host page', () => {
    expect(
      preferVenuePage('https://blackcreek.ca/a', 'https://torontonicity.com/b', 'Black Creek'),
    ).toBe('https://blackcreek.ca/a');
  });
});

describe('a turn budget caps the live search (VIL-936)', () => {
  it('asks for one search and one page when the budget fits one search', async () => {
    const seen: Seen[] = [];
    await createActivityFinder(
      makeClient(
        { ground: groundResult(2), compose: composeResult({ picks: [WHOLE_PICK] }) },
        seen,
      ),
    ).find({ ...QUERY, subject: 'Cartwheels Gym Centre' }, { budgetMs: 30_000 });
    expect(JSON.stringify(seen[0]?.tools)).toBe(
      '[{"name":"web_search","type":"web_search_20250305","max_uses":1},{"name":"web_fetch","type":"web_fetch_20260209","max_uses":1}]',
    );
  });

  it('skips the page pass when the budget cannot fund a second ground', async () => {
    quiet();
    let grounds = 0;
    const finder = createActivityFinder(
      makeClient({
        ground: () => {
          grounds += 1;
          return groundResult(1);
        },
        compose: composeResult({ picks: [] }),
      }),
    );
    expect(await finder.find(QUERY, { budgetMs: 30_000 })).toMatchObject({
      found: false,
      reason: 'no_picks',
    });
    expect(grounds).toBe(1);
  });

  it('returns over_budget when the budget aborts the search, and does not retry', async () => {
    quiet();
    let streams = 0;
    const finder = createActivityFinder(
      () =>
        ({
          messages: {
            stream(_req: unknown, opts?: { signal?: AbortSignal }) {
              streams += 1;
              return {
                finalMessage: () =>
                  new Promise((_resolve, reject) => {
                    const signal = opts?.signal;
                    const abort = () => {
                      const err = new Error('aborted');
                      err.name = 'APIUserAbortError';
                      reject(err);
                    };
                    if (!signal) {
                      reject(new Error('no signal'));
                      return;
                    }
                    if (signal.aborted) abort();
                    else signal.addEventListener('abort', abort, { once: true });
                  }),
              };
            },
            async create() {
              throw new Error('compose should not run');
            },
          },
        }) as unknown as AgentClient,
    );
    const turn = new AbortController();
    expect(await finder.find(QUERY, { budgetMs: 40, signal: turn.signal })).toEqual({
      found: false,
      reason: 'over_budget',
    });
    expect(streams).toBe(1);
    expect(turn.signal.aborted).toBe(false);
  });

  it('cuts a venue page read at the page cap and does not open a second round', async () => {
    quiet();
    let streams = 0;
    const seen: { tools?: unknown }[] = [];
    const finder = createActivityFinder(
      () =>
        ({
          messages: {
            stream(req: { tools?: unknown }, opts?: { signal?: AbortSignal }) {
              streams += 1;
              seen.push({ tools: req.tools });
              return {
                finalMessage: () =>
                  new Promise((_resolve, reject) => {
                    const signal = opts?.signal;
                    const abort = () => {
                      const err = new Error('aborted');
                      err.name = 'APIUserAbortError';
                      reject(err);
                    };
                    if (!signal) {
                      reject(new Error('no signal'));
                      return;
                    }
                    if (signal.aborted) abort();
                    else signal.addEventListener('abort', abort, { once: true });
                  }),
              };
            },
            async create() {
              throw new Error('compose should not run');
            },
          },
        }) as unknown as AgentClient,
    );
    const started = Date.now();
    expect(
      await finder.find(
        { ...QUERY, subject: 'Halton Hills Gymnastics' },
        { reads: 'parallel', budgetMs: 60_000 },
      ),
    ).toEqual({ found: false, reason: 'over_budget' });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(PAGE_READ_CAP_MS - 500);
    expect(elapsed).toBeLessThan(PAGE_READ_CAP_MS + 2_000);
    expect(streams).toBe(2);
    expect(JSON.stringify(seen[0]?.tools)).toContain('web_fetch_20260209');
    expect(JSON.stringify(seen[0]?.tools)).toContain('"max_uses":1');
  }, 15_000);
});

describe('parallel search reads', () => {
  it('waits for the slowest read and logs the serial sum beside it', async () => {
    const delays = [40, 80, 20];
    let n = 0;
    const seen: Seen[] = [];
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const found = await createActivityFinder(
        makeClient(
          {
            ground: () =>
              new Promise((resolve) => {
                const ms = delays[n] ?? 20;
                n += 1;
                setTimeout(() => resolve(groundResult(1)), ms);
              }),
            compose: composeResult({ picks: [WHOLE_PICK] }),
          },
          seen,
        ),
      ).find(QUERY, { reads: 'parallel' });
      expect(found.found).toBe(true);
      const grounds = seen.filter((call) => call.toolChoice !== 'activity_picks');
      expect(grounds).toHaveLength(3);
      expect(grounds.every((call) => call.tools?.[0]?.max_uses === 1)).toBe(true);
      const focuses = grounds.map((call) => JSON.parse(String(call.userMessage)).focus);
      expect(focuses).toEqual(['programme', 'schedule', 'registration']);
      const logged = info.mock.calls.find((args) => args[1] === 'activity lane: search reads');
      expect(logged).toBeTruthy();
      const timing = logged?.[0] as {
        reads: number;
        perReadMs: number[];
        serialMs: number;
        parallelMs: number;
      };
      expect(timing.reads).toBe(3);
      expect(timing.perReadMs).toHaveLength(3);
      expect(timing.serialMs).toBeGreaterThanOrEqual(
        timing.perReadMs.reduce((sum, ms) => sum + ms, 0),
      );
      expect(timing.parallelMs).toBeLessThan(timing.serialMs);
      expect(timing.parallelMs).toBeLessThan(140);
    } finally {
      info.mockRestore();
    }
  });

  it('reports the served model and leaves the 15s wall unset when the legs finish', async () => {
    const seen: ActivitySearchObservation[] = [];
    const found = await createActivityFinder(
      makeClient({
        ground: () => groundResult(1),
        compose: composeResult({ picks: [WHOLE_PICK] }),
      }),
    ).find(QUERY, {
      reads: 'parallel',
      observe: (observation) => {
        seen.push({ ...observation });
      },
    });
    expect(found.found).toBe(true);
    expect(seen).toEqual([
      { searchWallFired: false, model: 'claude-sonnet-5-5', provider: 'anthropic' },
    ]);
  });

  it('marks the 15s search wall and still returns the picks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const seen: ActivitySearchObservation[] = [];
    let started = 0;
    try {
      const pending = createActivityFinder(
        makeClient({
          ground: () =>
            new Promise((resolve) => {
              started += 1;
              setTimeout(() => resolve(groundResult(1)), SEARCH_WALL_MS + 5_000);
            }),
          compose: composeResult({ picks: [WHOLE_PICK] }),
        }),
      ).find(QUERY, {
        reads: 'parallel',
        observe: (observation) => {
          seen.push({ ...observation });
        },
      });
      let settled = false;
      const done = pending.then((value) => {
        settled = true;
        return value;
      });
      for (let i = 0; i < 50 && started < 3; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(started).toBe(3);
      await vi.advanceTimersByTimeAsync(SEARCH_WALL_MS);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      const found = await done;
      expect(found.found).toBe(true);
      expect(seen).toEqual([
        { searchWallFired: true, model: 'claude-sonnet-5-5', provider: 'anthropic' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fail the find when the observation throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const found = await createActivityFinder(
        makeClient({
          ground: () => groundResult(1),
          compose: composeResult({ picks: [WHOLE_PICK] }),
        }),
      ).find(QUERY, {
        reads: 'parallel',
        observe: () => {
          throw new Error('sink down');
        },
      });
      expect(found.found).toBe(true);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
