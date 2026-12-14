import { describe, expect, it } from 'vitest';
import { catalogForKeywords } from './catalog-keyword';
import artFixture from './fixtures/toronto-activenet-art.json';
import musicFixture from './fixtures/toronto-activenet-music.json';
import swimFixture from './fixtures/toronto-activenet-swim.json';
import skateFixture from './fixtures/toronto-dropin-skate.json';
import { createActivityFinder } from './lane';
import {
  type ActiveNetItem,
  type ActiveNetQuery,
  type DropInLocation,
  type DropInRecord,
  TORONTO_DROP_IN_PAGE,
  TORONTO_DROP_IN_SOURCE,
  type TorontoRecClient,
  activeNetSearchPattern,
  isTorontoTown,
  picksFromTorontoCatalog,
  readTorontoRec,
} from './toronto-rec';

function row(over: Partial<ActiveNetItem> & Pick<ActiveNetItem, 'id' | 'name'>): ActiveNetItem {
  return {
    age_description: '',
    detail_url: `https://ca.apm.activecommunities.com/toronto/Activity_Search/x/${over.id}`,
    fee: { label: 'View fee details' },
    total_open: 4,
    location: { label: 'Toronto' },
    date_range_start: '2027-01-08',
    date_range_end: '2027-03-05',
    ...over,
  };
}

function catalogClient(items: readonly ActiveNetItem[]): TorontoRecClient {
  return {
    async activeNet() {
      return [...items];
    },
    async dropIn() {
      return [];
    },
    async location() {
      return null;
    },
  };
}

const SIX = [72];
const TODAY = '2026-12-08';
const QUERY = {
  subject: 'kids swimming lessons',
  window: null,
  town: 'Toronto',
  stage: 'child' as const,
  today: `${TODAY} (Tuesday)`,
};

describe('City of Toronto recreation catalogs', () => {
  it('keeps Ultra Swim for a six-year-old and drops Guardian Swim', () => {
    const picks = picksFromTorontoCatalog({
      intent: 'swim',
      swim: swimFixture.items as ActiveNetItem[],
      ageMonths: SIX,
      today: TODAY,
    });
    expect(picks.map((pick) => pick.name)).toEqual(['Ultra Swim 1']);
    const ultra = picks[0];
    expect(ultra?.url).toMatch(/^https:\/\/ca\.apm\.activecommunities\.com\/toronto\//);
    expect(ultra?.when).toMatch(/Monday/);
    expect(ultra?.when).toMatch(/2027/);
    expect(ultra?.when).not.toMatch(/Guardian/);
  });

  it('gives Downsview leisure skate its Sunday and its clock', () => {
    const picks = picksFromTorontoCatalog({
      intent: 'skate',
      skate: skateFixture.records as DropInRecord[],
      locations: skateFixture.locations as DropInLocation[],
      ageMonths: SIX,
      today: TODAY,
    });
    expect(picks).toHaveLength(1);
    const skate = picks[0];
    expect(skate?.name).toMatch(/Downsview Arena/);
    expect(skate?.when).toMatch(/Sunday/);
    expect(skate?.when).toMatch(/2:45/);
    expect(skate?.when).toMatch(/3:30/);
    expect(skate?.url).toBe(TORONTO_DROP_IN_PAGE);
    expect(skate?.sourceName).toBe(TORONTO_DROP_IN_SOURCE);
    expect(skate?.access).toBe('drop_in');
  });

  it('marks a catalog program whose name says it is adapted', () => {
    const [item] = swimFixture.items as ActiveNetItem[];
    const picks = picksFromTorontoCatalog({
      intent: 'swim',
      swim: [{ ...item, name: 'Adapted Ultra Swim' }],
      ageMonths: SIX,
      today: TODAY,
    });
    expect(picks[0]?.name).toBe('Adapted Ultra Swim');
    expect(picks[0]?.adapted).toBe(true);
  });

  it('keeps a relative ActiveNet detail path as an absolute https page', () => {
    const [item] = swimFixture.items as ActiveNetItem[];
    const picks = picksFromTorontoCatalog({
      intent: 'swim',
      swim: [{ ...item, detail_url: '/toronto/Activity_Search/ultra-swim-1/200752?locale=en-US' }],
      ageMonths: SIX,
      today: TODAY,
    });
    expect(picks[0]?.url).toBe(
      'https://anc.ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752?locale=en-US',
    );
  });

  it('does not ship a clock when the catalog named no day', () => {
    const [item] = swimFixture.items as ActiveNetItem[];
    const picks = picksFromTorontoCatalog({
      intent: 'swim',
      swim: [{ ...item, days_of_week: '', name: 'Ultra Swim 1' }],
      ageMonths: SIX,
      today: TODAY,
    });
    expect(picks[0]?.when ?? '').not.toMatch(/\d:\d{2}/);
  });

  it('does not send a child age or a name to ActiveNet', async () => {
    const seen: unknown[] = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push(input);
        return swimFixture.items as ActiveNetItem[];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    await readTorontoRec(
      { ...QUERY, subject: 'swim lessons for Nora' },
      { ageMonths: SIX, client, program: 'swim' },
    );
    const body = JSON.stringify(seen);
    expect(body).not.toMatch(/nora/i);
    expect(body).not.toMatch(/min_age/);
    expect(body).not.toMatch(/\b72\b/);
    expect(seen.length).toBeGreaterThan(0);
  });

  it('reads a catalog only when the model named one', async () => {
    expect(isTorontoTown('Halton Hills')).toBe(false);
    expect(isTorontoTown('Toronto')).toBe(true);
    let calls = 0;
    const client: TorontoRecClient = {
      async activeNet() {
        calls += 1;
        return [];
      },
      async dropIn() {
        calls += 1;
        return [];
      },
      async location() {
        return null;
      },
    };
    expect(await readTorontoRec(QUERY, { client, program: 'none' })).toEqual({ status: 'skip' });
    expect(
      await readTorontoRec({ ...QUERY, town: 'Halton Hills' }, { client, program: 'swim' }),
    ).toEqual({
      status: 'skip',
    });
    expect(calls).toBe(0);
    await readTorontoRec(QUERY, { client, program: 'swim' });
    expect(calls).toBeGreaterThan(0);
  });

  it('routes the catalog from the model field, not the subject', async () => {
    const seen: string[] = [];
    let userMessage = '';
    const client: TorontoRecClient = {
      async activeNet() {
        seen.push('swim');
        return [];
      },
      async dropIn() {
        seen.push('skate');
        return skateFixture.records as DropInRecord[];
      },
      async location() {
        return null;
      },
    };
    const finder = createActivityFinder(
      () =>
        ({
          messages: {
            async create(req: { messages?: { content?: unknown }[] }) {
              const content = req.messages?.[0]?.content;
              userMessage = typeof content === 'string' ? content : JSON.stringify(content);
              return {
                content: [{ type: 'text', text: JSON.stringify({ toronto_program: 'skate' }) }],
                usage: { input_tokens: 1, output_tokens: 1 },
                stop_reason: 'end_turn',
              };
            },
          },
        }) as never,
      { torontoClient: client },
    );
    const found = await finder.find(QUERY, { ageMonths: SIX });
    expect(found.found).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((call) => call === 'skate')).toBe(true);
    expect(userMessage).not.toMatch(/\b72\b/);
    expect(userMessage).toMatch(/kids swimming lessons/);
  });

  it('returns official picks without calling the model', async () => {
    let calls = 0;
    const finder = createActivityFinder(
      () => {
        calls += 1;
        throw new Error('model');
      },
      {
        readToronto: async () => ({
          status: 'picks',
          picks: picksFromTorontoCatalog({
            intent: 'swim',
            swim: swimFixture.items as ActiveNetItem[],
            ageMonths: SIX,
            today: TODAY,
          }),
        }),
      },
    );
    const found = await finder.find(QUERY, { ageMonths: SIX });
    expect(calls).toBe(0);
    expect(found.found).toBe(true);
    if (found.found) expect(found.picks[0]?.name).toBe('Ultra Swim 1');
  });

  it('does not ask the model to invent a class when the catalog fit nobody', async () => {
    let calls = 0;
    const finder = createActivityFinder(
      () => {
        calls += 1;
        throw new Error('model');
      },
      { readToronto: async () => ({ status: 'none' }) },
    );
    const found = await finder.find(QUERY);
    expect(calls).toBe(0);
    expect(found).toEqual({ found: false, reason: 'no_picks' });
  });

  it('reads ActiveNet music for a 3-year-old and keeps each section', async () => {
    const seen: {
      keyword: string;
      dateAfter: string | null;
      dateBefore?: string | null;
      daysOfWeek?: string | null;
      page?: number;
    }[] = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push(input);
        return musicFixture.items as ActiveNetItem[];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'music' },
      { ageMonths: [36], client, program: 'keyword', keyword: 'music' },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(seen.map((call) => call.keyword)).toEqual(['music']);
    expect(seen[0]?.page).toBe(1);
    expect(seen[0]?.dateAfter).toBe(TODAY);
    const body = JSON.stringify(seen);
    expect(body).not.toMatch(/nora/i);
    expect(body).not.toMatch(/min_age/);
    expect(body).not.toMatch(/\b36\b/);
    const urls = read.picks.map((pick) => pick.url);
    expect(urls.some((url) => url?.includes('214024'))).toBe(true);
    expect(urls.some((url) => url?.includes('202726'))).toBe(true);
    expect(urls.some((url) => url?.includes('218954'))).toBe(false);
    const making = read.picks.find((pick) => pick.url?.includes('214024'));
    expect(making?.name).toBe('Making Music');
    expect(making?.price).toBe('$63.72');
    expect(making?.openings).toBe(8);
    const feeHidden = read.picks.find((pick) => pick.url?.includes('202726'));
    expect(feeHidden?.price).toBeNull();
  });

  it('does not offer adapted music unless the activity is adapted', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return musicFixture.items as ActiveNetItem[];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: SIX,
      client,
      program: 'keyword',
      keyword: 'music',
    });
    expect(read.status).toBe('none');
    expect(read.picks).toBeUndefined();
  });

  it('drops a full music section and offers the nearest age when nothing fits', async () => {
    const items = musicFixture.items as ActiveNetItem[];
    const full = items.map((item) =>
      item.id === 214024 || item.id === 202726 ? { ...item, total_open: 0 } : item,
    );
    const client: TorontoRecClient = {
      async activeNet() {
        return full;
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const dropped = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'keyword',
      keyword: 'music',
    });
    expect(dropped.status).toBe('none');

    const empty: TorontoRecClient = {
      async activeNet() {
        return [];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    expect(
      await readTorontoRec(QUERY, {
        ageMonths: [36],
        client: empty,
        program: 'keyword',
        keyword: 'music',
      }),
    ).toEqual({ status: 'none' });
  });

  it('returns Young Artist for a 3-year-old when art is searched with its synonym', async () => {
    let inflight = 0;
    let maxInflight = 0;
    const seen: {
      keyword: string;
      dateAfter: string | null;
      dateBefore?: string | null;
      daysOfWeek?: string | null;
      page?: number;
    }[] = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        seen.push(input);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inflight -= 1;
        if (input.keyword === 'young artist') return artFixture.youngArtist as ActiveNetItem[];
        if (input.keyword === 'art') return artFixture.art as ActiveNetItem[];
        return [];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'art' },
      {
        ageMonths: [36],
        client,
        program: 'keyword',
        keywords: ['art', 'young artist', 'painting', 'crafts'],
      },
    );
    expect(maxInflight).toBeGreaterThan(1);
    expect(seen.map((call) => call.keyword).sort()).toEqual(['art', 'painting', 'young artist']);
    const body = JSON.stringify(seen);
    expect(body).not.toMatch(/nora/i);
    expect(body).not.toMatch(/min_age/);
    expect(body).not.toMatch(/\b36\b/);
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks[0]?.name).toBe('Young Artist');
    expect(read.picks[0]?.url).toContain('206912');
    expect(read.picks[0]?.price).toBe('$63.72');
    expect(read.picks[0]?.openings).toBe(8);
    expect(read.picks[0]?.alternative).toBeUndefined();
    expect(read.picks.some((pick) => pick.url?.includes('218951'))).toBe(false);
  });

  it('keeps soccer for a 3-year-old in Scarborough and drops multi-sport and advanced', async () => {
    const client = catalogClient([
      row({
        id: 1,
        name: 'Adapted Multi-Sport',
        category: 'multi-sport',
        age_min_year: 13,
        age_max_year: 30,
        location: { label: 'York Rec Centre' },
      }),
      row({
        id: 2,
        name: 'Soccer',
        category: 'soccer',
        age_min_year: 3,
        age_max_year: 6,
        location: { label: 'Scarborough Cmty Rec Centre' },
      }),
      row({
        id: 3,
        name: 'Advanced Soccer',
        category: 'soccer',
        age_min_year: 6,
        age_max_year: 9,
        location: { label: 'Toronto' },
      }),
    ]);
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'keyword',
      keyword: 'soccer',
      fit: { activity: 'soccer', locality: 'Scarborough', from: null, until: null },
    });
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Soccer']);
    expect(read.picks[0]?.alternative).toBeUndefined();
    expect(read.picks[0]?.price).toBeNull();
  });

  it('drops December CampTO when the window is summer or March break', async () => {
    const rows = [
      row({
        id: 10,
        name: 'CampTO',
        category: 'camp',
        age_min_year: 4,
        age_max_year: 12,
        date_range_start: '2026-12-21',
        date_range_end: '2026-12-31',
      }),
      row({
        id: 11,
        name: 'Summer Camp',
        category: 'camp',
        age_min_year: 4,
        age_max_year: 12,
        date_range_start: '2027-07-06',
        date_range_end: '2027-08-14',
      }),
      row({
        id: 12,
        name: 'March Break Camp',
        category: 'camp',
        age_min_year: 4,
        age_max_year: 12,
        date_range_start: '2027-03-15',
        date_range_end: '2027-03-19',
      }),
    ];
    const summer = await readTorontoRec(QUERY, {
      ageMonths: [60],
      client: catalogClient(rows),
      program: 'keyword',
      keyword: 'camp',
      fit: { activity: 'camp', locality: null, from: '2027-07-01', until: '2027-08-31' },
    });
    const march = await readTorontoRec(QUERY, {
      ageMonths: [60],
      client: catalogClient(rows),
      program: 'keyword',
      keyword: 'camp',
      fit: { activity: 'camp', locality: null, from: '2027-03-01', until: '2027-03-31' },
    });
    expect(summer.status === 'picks' && summer.picks?.map((pick) => pick.name)).toEqual([
      'Summer Camp',
    ]);
    expect(march.status === 'picks' && march.picks?.map((pick) => pick.name)).toEqual([
      'March Break Camp',
    ]);
  });

  it('does not offer an advanced class whose age excludes a 3-year-old', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 20,
          name: 'Advanced Swim',
          category: 'swim',
          age_min_year: 6,
          age_max_year: 9,
          age_description: 'Advanced',
        }),
      ]),
      program: 'keyword',
      keyword: 'swim lessons',
      fit: { activity: 'swim', locality: null, from: null, until: null },
    });
    expect(read.status).toBe('none');
    expect(read.ageEmpty).toBe(true);
    expect(read.picks).toBeUndefined();
  });

  it('does not present hockey skills as skating lessons', async () => {
    const both = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 30,
          name: 'Hockey Skills',
          category: 'hockey',
          age_min_year: 3,
          age_max_year: 6,
        }),
        row({
          id: 31,
          name: 'Learn to Skate',
          category: 'skating',
          age_min_year: 3,
          age_max_year: 6,
        }),
      ]),
      program: 'keyword',
      keyword: 'skating lessons',
      fit: { activity: 'skating', locality: null, from: null, until: null },
    });
    expect(both.status === 'picks' && both.picks?.map((pick) => pick.name)).toEqual([
      'Learn to Skate',
    ]);
    const onlyHockey = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 30,
          name: 'Hockey Skills',
          category: 'hockey',
          age_min_year: 3,
          age_max_year: 6,
        }),
      ]),
      program: 'keyword',
      keyword: 'skating lessons',
      fit: { activity: 'skating', locality: null, from: null, until: null },
    });
    expect(onlyHockey.status).toBe('picks');
    if (onlyHockey.status !== 'picks' || !onlyHockey.picks?.[0])
      throw new Error('expected nearest');
    expect(onlyHockey.picks[0].alternative).toBe('other_activity');
    expect(onlyHockey.picks[0].name).toBe('Hockey Skills');
  });

  it('reads later keyword pages together once the first page has no exact fit', async () => {
    const started = new Map<number, number>();
    const client: TorontoRecClient = {
      async activeNet(input) {
        const page = input.page ?? 1;
        started.set(page, Date.now());
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (page === 1) {
          return Array.from({ length: 20 }, (_, index) =>
            row({
              id: index + 1,
              name: `Older ${index}`,
              age_min_year: 8,
              age_max_year: 12,
            }),
          );
        }
        if (page === 2) {
          return [
            row({
              id: 99,
              name: 'Toddler Soccer',
              category: 'soccer',
              age_min_year: 3,
              age_max_year: 5,
            }),
          ];
        }
        return [];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'keyword',
      keyword: 'soccer',
      fit: { activity: 'soccer', locality: null, from: null, until: null },
    });
    expect(started.has(2)).toBe(true);
    expect(started.has(3)).toBe(true);
    const second = started.get(2) ?? 0;
    const third = started.get(3) ?? 0;
    expect(Math.abs(second - third)).toBeLessThan(30);
    expect(read.status === 'picks' && read.picks?.[0]?.name).toBe('Toddler Soccer');
  });

  it('does not read later pages once the first page already fits', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: { page: number; at: number }[] = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        const page = input.page ?? 1;
        started.push({ page, at: Date.now() });
        if (page === 1) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return [
            row({
              id: 7,
              name: 'Toddler Soccer',
              category: 'soccer',
              age_min_year: 3,
              age_max_year: 5,
            }),
          ];
        }
        await held;
        return [];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const startedAt = Date.now();
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'keyword',
      keyword: 'soccer',
      fit: { activity: 'soccer', locality: null, from: null, until: null },
    });
    const elapsed = Date.now() - startedAt;
    release?.();
    expect(started.map((entry) => entry.page)).toEqual([1]);
    expect(elapsed).toBeLessThan(250);
    expect(read.status === 'picks' && read.picks?.[0]?.name).toBe('Toddler Soccer');
  }, 2_000);

  it('sends the model keyword for art, dance, soccer, gymnastics, and camp', async () => {
    for (const keyword of ['art', 'dance', 'soccer', 'gymnastics', 'camp', 'March break']) {
      const seen: string[] = [];
      const client: TorontoRecClient = {
        async activeNet(input) {
          seen.push(input.keyword);
          return [];
        },
        async dropIn() {
          return [];
        },
        async location() {
          return null;
        },
      };
      await readTorontoRec(QUERY, { ageMonths: [36], client, program: 'keyword', keyword });
      expect(seen).toEqual([keyword]);
    }
  });

  it('reads a named catalog from the finder without a second classify', async () => {
    let calls = 0;
    const seen: string[] = [];
    const finder = createActivityFinder(
      () => {
        calls += 1;
        throw new Error('model');
      },
      {
        torontoClient: {
          async activeNet(input) {
            seen.push(input.keyword);
            return musicFixture.items as ActiveNetItem[];
          },
          async dropIn() {
            return [];
          },
          async location() {
            return null;
          },
        },
      },
    );
    const found = await finder.find(
      { ...QUERY, subject: 'music' },
      { ageMonths: [36], toronto: { catalog: 'keyword', keyword: 'music' } },
    );
    expect(calls).toBe(0);
    expect(seen).toContain('music');
    expect(found.found).toBe(true);
    if (found.found) expect(found.picks.some((pick) => pick.url?.includes('214024'))).toBe(true);
  });

  it('asks the catalog for the day and the dates, and never for an age', () => {
    const body = activeNetSearchPattern({
      keyword: 'soccer',
      dateAfter: '2027-07-01',
      dateBefore: '2027-08-31',
      daysOfWeek: '1000001',
    });
    const pattern = body.activity_search_pattern;
    expect(pattern.days_of_week).toBe('1000001');
    expect(pattern.date_after).toBe('2027-07-01');
    expect(pattern.date_before).toBe('2027-08-31');
    expect(pattern.activity_keyword).toBe('soccer');
    const encoded = JSON.stringify(body);
    expect(encoded).not.toMatch(/min_age|age_min|age_max/);
    expect(encoded).not.toMatch(/\b36\b/);
  });

  it('drops a different activity when the catalog sent no category', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Adapted Multi-Sport',
          age_min_year: 3,
          age_max_year: 6,
          location: { label: 'Humberwood Cmty Centre' },
        }),
        row({
          id: 2,
          name: 'Soccer: Instructional',
          age_min_year: 3,
          age_max_year: 6,
          days_of_week: 'Sat',
          location: { label: 'Scarborough Village Rec Centre' },
        }),
      ]),
      program: 'keyword',
      keyword: 'soccer',
      fit: { activity: null, locality: 'Scarborough', from: null, until: null },
    });
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Soccer: Instructional']);
    expect(read.picks[0]?.alternative).toBeUndefined();
  });

  it('does not present hockey skills as skating when the row has no category', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({ id: 1, name: 'Hockey Skills', age_min_year: 3, age_max_year: 6 }),
        row({ id: 2, name: 'Learn to Skate', age_min_year: 3, age_max_year: 6 }),
      ]),
      program: 'keyword',
      keyword: 'skating lessons',
    });
    expect(read.status === 'picks' && read.picks?.map((pick) => pick.name)).toEqual([
      'Learn to Skate',
    ]);
    expect(read.status === 'picks' && read.picks?.[0]?.alternative).toBeUndefined();
  });

  it('marks a 5-to-16 class in the program name as the wrong age for a 3-year-old', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Ultra Swim - Beginner (ages 5-16)',
          age_description: 'Beginner',
        }),
      ]),
      program: 'keyword',
      keyword: 'swim lessons',
      fit: { activity: 'swim', locality: null, from: null, until: null },
    });
    expect(read.status).toBe('none');
    expect(read.ageEmpty).toBe(true);
    expect(read.picks).toBeUndefined();
  });

  it('keeps an open maximum of 0 as no maximum', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({ id: 1, name: 'Soccer', age_min_year: 3, age_max_year: 0, category: 'soccer' }),
      ]),
      program: 'keyword',
      keyword: 'soccer',
      fit: { activity: 'soccer', locality: null, from: null, until: null },
    });
    expect(read.status === 'picks' && read.picks?.[0]?.alternative).toBeUndefined();
    expect(read.status === 'picks' && read.picks?.[0]?.name).toBe('Soccer');
  });

  it('marks a weekday session when the ask is the weekend, and sends that day mask', async () => {
    const seen: { daysOfWeek?: string | null; dateBefore?: string | null }[] = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push(input);
        return [
          row({
            id: 1,
            name: 'Soccer',
            category: 'soccer',
            age_min_year: 3,
            age_max_year: 6,
            days_of_week: 'Mon',
          }),
          row({
            id: 2,
            name: 'Soccer Saturday',
            category: 'soccer',
            age_min_year: 3,
            age_max_year: 6,
            days_of_week: 'Sat',
          }),
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'weekend',
      keyword: 'soccer',
      fit: { activity: 'soccer', locality: null, from: null, until: null },
    });
    expect(seen[0]?.daysOfWeek).toBe('1000001');
    expect(read.status === 'picks' && read.picks?.map((pick) => pick.name)).toEqual([
      'Soccer Saturday',
    ]);
    expect(read.status === 'picks' && read.picks?.[0]?.alternative).toBeUndefined();
  });

  it('marks soccer in another part of the city when nothing is in the district', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Soccer',
          category: 'soccer',
          age_min_year: 3,
          age_max_year: 6,
          location: { label: 'Humberwood Cmty Centre' },
        }),
      ]),
      program: 'keyword',
      keyword: 'soccer',
      fit: { activity: 'soccer', locality: 'Scarborough', from: null, until: null },
    });
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks?.[0]) throw new Error('expected nearest');
    expect(read.picks[0].name).toBe('Soccer');
    expect(read.picks[0].alternative).toBe('other_area');
  });

  it('does not offer another season when the dated search is empty', async () => {
    const client: TorontoRecClient = {
      async activeNet(input) {
        if (input.dateBefore) return [];
        return [
          row({
            id: 12,
            name: 'March Break Camp',
            category: 'camp',
            age_min_year: 4,
            age_max_year: 12,
            date_range_start: '2027-03-15',
            date_range_end: '2027-03-19',
          }),
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: [60],
      client,
      program: 'keyword',
      keyword: 'camp',
      fit: { activity: 'camp', locality: null, from: '2027-07-01', until: '2027-08-31' },
    });
    expect(read.status).toBe('none');
    expect(read.seasonEmpty).toBe(true);
    expect(read.picks).toBeUndefined();
  });

  it('marks Ultra Swim as the wrong age when it is the only swim row for a 3-year-old', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Ultra Swim - Beginner',
          age_min_year: 5,
          age_max_year: 17,
          age_description: 'Age at least 5 yrs but less than 17 yrs,',
        }),
      ]),
      program: 'swim',
    });
    expect(read.status).toBe('none');
    expect(read.ageEmpty).toBe(true);
    expect(read.picks).toBeUndefined();
  });

  it('does not offer a 6-to-8 class as a fit for a 3-year-old', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Volleyball',
          category: 'volleyball',
          age_min_year: 6,
          age_max_year: 8,
        }),
      ]),
      program: 'keyword',
      keyword: 'volleyball',
      fit: { activity: 'volleyball', locality: null, from: null, until: null },
    });
    expect(read.status).toBe('none');
    expect(read.ageEmpty).toBe(true);
    expect(read.picks).toBeUndefined();
  });

  it('does not offer an adapted swim when the ask is not adapted', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Adapted Ultra Swim - Advanced',
          age_min_year: 5,
          age_max_year: 17,
        }),
      ]),
      program: 'swim',
    });
    expect(read.status).toBe('none');
  });

  it('keeps a North York centre and does not call Agincourt local', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Guardian Swim',
          category: 'swim',
          age_min_year: 3,
          age_max_year: 5,
          location: { label: 'Agincourt Cmty Rec Centre' },
        }),
        row({
          id: 2,
          name: 'Guardian Swim',
          category: 'swim',
          age_min_year: 3,
          age_max_year: 5,
          location: { label: 'Antibes Community Centre' },
        }),
      ]),
      program: 'keyword',
      keyword: 'swim',
      fit: { activity: 'swim', locality: 'North York', from: null, until: null },
    });
    expect(read.status === 'picks' && read.picks?.map((pick) => pick.when)).toEqual([
      expect.stringContaining('Antibes'),
    ]);
    expect(read.status === 'picks' && read.picks?.[0]?.alternative).toBeUndefined();
  });

  it('marks Agincourt as another area for a North York ask when it is the only row', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Guardian Swim',
          category: 'swim',
          age_min_year: 3,
          age_max_year: 5,
          location: { label: 'Agincourt Community Recreation Centre' },
        }),
      ]),
      program: 'keyword',
      keyword: 'swim',
      fit: { activity: 'swim', locality: 'North York', from: null, until: null },
    });
    expect(read.status === 'picks' && read.picks?.[0]?.alternative).toBe('other_area');
  });

  it('keeps Scarborough Village and does not call the Beaches local', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Soccer',
          category: 'soccer',
          age_min_year: 3,
          age_max_year: 6,
          location: { label: 'Beaches Recreation Centre' },
        }),
        row({
          id: 2,
          name: 'Soccer',
          category: 'soccer',
          age_min_year: 3,
          age_max_year: 6,
          location: { label: 'Scarborough Village Recreation Centre' },
        }),
      ]),
      program: 'keyword',
      keyword: 'soccer',
      fit: { activity: 'soccer', locality: 'Scarborough', from: null, until: null },
    });
    expect(read.status === 'picks' && read.picks?.map((pick) => pick.when)).toEqual([
      expect.stringContaining('Scarborough Village'),
    ]);
    expect(read.status === 'picks' && read.picks?.[0]?.alternative).toBeUndefined();
  });

  it('says which child a 6+ class fits when the household is 3 and 6', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36, 72],
      client: catalogClient([
        row({
          id: 1,
          name: 'Young Artist (6+)',
          category: 'art',
        }),
      ]),
      program: 'keyword',
      keyword: 'art',
      fit: { activity: 'art', locality: null, from: null, until: null },
    });
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks?.[0]) throw new Error('expected a row');
    expect(read.picks[0].alternative).toBeUndefined();
    expect(read.picks[0].fitsMonths).toEqual([72]);
    expect(read.picks[0].missesMonths).toEqual([36]);
  });

  it('reads a weekend with no activity word from ActiveNet, not the drop-in map', async () => {
    const seen: ActiveNetQuery[] = [];
    let dropIns = 0;
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push(input);
        return [
          row({
            id: 1,
            name: 'Abstract in a Day',
            category: 'art',
            age_min_year: 3,
            age_max_year: 6,
            days_of_week: 'Sat',
          }),
        ];
      },
      async dropIn() {
        dropIns += 1;
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'weekend',
    });
    expect(dropIns).toBe(0);
    expect(seen[0]?.keyword).toBe('');
    expect(seen[0]?.daysOfWeek).toBe('1000001');
    expect(read.status === 'picks' && read.picks?.[0]?.name).toBe('Abstract in a Day');
  });

  it('asks the catalog for the activity category and not a camp category', async () => {
    const seen: ActiveNetQuery[] = [];
    const dance = row({
      id: 1,
      name: 'Dance Basics',
      category: 'dance',
      age_min_year: 3,
      age_max_year: 6,
    });
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push(input);
        return input.categoryIds?.includes('47') ? [dance] : [dance];
      },
      async activeNetPage(input) {
        seen.push(input);
        return {
          items: input.categoryIds?.includes('47') ? [dance] : [dance],
          categories: [
            { id: '47', desc: 'Arts - Dance' },
            { id: '82', desc: 'CampTO Plus' },
            { id: '56', desc: 'Adapted Activities' },
          ],
          centers: [],
        };
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'keyword',
      keyword: 'dance',
      fit: { activity: 'dance', locality: null, from: null, until: null },
    });
    expect(seen.some((call) => call.categoryIds?.includes('47'))).toBe(true);
    expect(seen.some((call) => call.categoryIds?.includes('82'))).toBe(false);
    expect(read.status === 'picks' && read.picks?.[0]?.name).toBe('Dance Basics');
  });

  it('prefers an entry row over a higher level of another program', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [60],
      client: catalogClient([
        row({
          id: 1,
          name: 'Challenge Swim: Bronze',
          category: 'swim',
          age_min_year: 4,
          age_max_year: 12,
        }),
        row({
          id: 2,
          name: 'Parent and Tot - Beginner',
          category: 'swim',
          age_min_year: 3,
          age_max_year: 6,
        }),
      ]),
      program: 'keyword',
      keyword: 'swim',
      fit: { activity: 'swim', locality: null, from: null, until: null },
    });
    expect(read.status === 'picks' && read.picks?.map((pick) => pick.name)).toEqual([
      'Parent and Tot - Beginner',
    ]);
  });

  it('keeps the entry level when the ask did not name one', async () => {
    const read = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client: catalogClient([
        row({
          id: 1,
          name: 'Learn To Skate - Advanced',
          age_min_year: 3,
          age_max_year: 6,
        }),
        row({
          id: 2,
          name: 'Learn To Skate - Beginner',
          age_min_year: 3,
          age_max_year: 6,
        }),
      ]),
      program: 'keyword',
      keyword: 'skate',
      fit: { activity: 'skate', locality: null, from: null, until: null },
    });
    expect(read.status === 'picks' && read.picks?.map((pick) => pick.name)).toEqual([
      'Learn To Skate - Beginner',
    ]);
  });

  it('sends skating to the class catalog', () => {
    expect(catalogForKeywords(['skating'], null)).toEqual({
      program: 'keyword',
      keywords: ['skating'],
    });
  });

  it('falls through to web search when the catalog cannot be read', async () => {
    let calls = 0;
    const finder = createActivityFinder(
      () => {
        calls += 1;
        throw new Error('model');
      },
      { readToronto: async () => ({ status: 'unavailable', reason: 'activenet' }) },
    );
    const found = await finder.find(QUERY);
    expect(calls).toBeGreaterThan(0);
    expect(found.found).toBe(false);
  });
});
