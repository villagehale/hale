import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import artFixture from './fixtures/toronto-activenet-art.json';
import musicFixture from './fixtures/toronto-activenet-music.json';
import registeredSkateFixture from './fixtures/toronto-activenet-skate.json';
import swimFixture from './fixtures/toronto-activenet-swim.json';
import skateFixture from './fixtures/toronto-dropin-skate.json';
import { createActivityFinder } from './lane';
import { resetTorontoPlaceCache } from './toronto-place';
import {
  type ActiveNetItem,
  type DropInLocation,
  type DropInRecord,
  TORONTO_DROP_IN_PAGE,
  TORONTO_DROP_IN_SOURCE,
  type TorontoRecClient,
  feeLabelFromEstimate,
  isTorontoTown,
  omitOfferedPicks,
  picksFromTorontoCatalog,
  readTorontoRec,
} from './toronto-rec';

const SIX = [72];
const TODAY = '2026-12-08';

function guardianSwimItem(input: {
  id: number;
  venue: string;
  day?: string;
  time?: string;
}): ActiveNetItem {
  return {
    id: input.id,
    name: 'Guardian Swim 1',
    age_description: 'Age at least 6m but less than 6 yrs,',
    days_of_week: input.day ?? 'Sun',
    time_range: input.time ?? '9:30 AM - 10:00 AM',
    date_range: 'January 10, 2027 to March 7, 2027',
    date_range_end: '2027-03-07',
    detail_url: `https://ca.apm.activecommunities.com/toronto/Activity_Search/guardian-swim-1/${input.id}?locale=en-US`,
    fee: { label: '$56.43' },
    location: { label: input.venue },
    total_open: 10,
  };
}

beforeEach(() => {
  resetTorontoPlaceCache();
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    json: async () => ({ features: [] }),
  }));
});

afterEach(() => {
  resetTorontoPlaceCache();
  vi.unstubAllGlobals();
});

function danceItem(input: {
  id: number;
  name: string;
  venue: string;
  fee: string;
}): ActiveNetItem {
  return {
    id: input.id,
    name: input.name,
    age_description: 'Age at least 3 yrs but less than 6 yrs',
    days_of_week: 'Sat',
    time_range: '10:00 AM - 10:45 AM',
    date_range: 'January 9, 2027 to March 6, 2027',
    date_range_end: '2027-03-06',
    detail_url: `https://ca.apm.activecommunities.com/toronto/Activity_Search/dance/${input.id}?locale=en-US`,
    fee: { label: input.fee },
    location: { label: input.venue },
    total_open: 8,
  };
}
function catalogRow(input: {
  id: number;
  name: string;
  day: string;
  time: string;
  age: string;
  fee: string;
  open: number;
  enrolled: number;
  venue?: string;
}): ActiveNetItem {
  return {
    id: input.id,
    name: input.name,
    age_description: input.age,
    days_of_week: input.day,
    time_range: input.time,
    date_range: 'January 9, 2027 to March 6, 2027',
    date_range_end: '2027-03-06',
    detail_url: `https://ca.apm.activecommunities.com/toronto/Activity_Search/class/${input.id}?locale=en-US`,
    fee: { label: input.fee },
    location: { label: input.venue ?? 'East York Cmty Centre' },
    total_open: input.open + input.enrolled,
    already_enrolled: input.enrolled,
  };
}

function textureArt(): ActiveNetItem {
  return catalogRow({
    id: 223435,
    name: 'Workshop: Winter Texture Art with Caregiver',
    day: 'Sat',
    time: '11:00 AM - Noon',
    age: 'Age at least 3 yrs but less than 5 yrs,',
    fee: '$7.36',
    open: 0,
    enrolled: 12,
    venue: 'Edithvale Cmty Centre',
  });
}

function lightCircuit(): ActiveNetItem {
  return catalogRow({
    id: 205724,
    name: 'Workshop: Light Circuit (Lewis Latimer)',
    day: 'Sat',
    time: '10:30 AM - 11:15 AM',
    age: 'Age at least 6 yrs but less than 9 yrs,',
    fee: '$5.52',
    open: 6,
    enrolled: 2,
    venue: 'Toronto Pan Am Sports Centre',
  });
}

function youngArtistOverBudget(): ActiveNetItem {
  return catalogRow({
    id: 204604,
    name: 'Young Artist',
    day: 'Sat',
    time: '9:30 AM - 10:30 AM',
    age: 'Age at least 6 yrs but less than 13 yrs,',
    fee: '$63.72',
    open: 7,
    enrolled: 3,
    venue: 'Gord and Irene Risk Cmty Rec Centre',
  });
}

/** Pages of 20. A Saturday mask returns only Saturday rows, matching ActiveNet. */
function pagedCatalogClient(rows: readonly ActiveNetItem[]): TorontoRecClient {
  return {
    async activeNet(input) {
      const days = (input as { daysOfWeek?: string | null }).daysOfWeek;
      const source =
        days === '0000001'
          ? rows.filter((row) => (row.days_of_week ?? '').toLowerCase().includes('sat'))
          : [...rows];
      const page = input.page ?? 1;
      return source.slice((page - 1) * 20, page * 20);
    },
    async dropIn() {
      return [];
    },
    async location() {
      return null;
    },
  };
}

const QUERY = {
  subject: 'kids swimming lessons',
  window: null,
  town: 'Toronto',
  stage: 'child' as const,
  today: `${TODAY} (Tuesday)`,
};

const DROP_IN_RESOURCE = 'c99ec04f-4540-482c-9ee4-efb38774eab4';
const LOCATION_RESOURCE = 'f23ac1ad-6f46-4b59-811f-eb34be9b1f7a';

function leisureSkateRow(locationId: number, lastDate = '2027-01-03'): DropInRecord {
  return {
    'Location ID': locationId,
    'Course Title': 'Leisure Skate',
    'Age Min': '0',
    'Age Max': 'None',
    'Start Hour': 14,
    'Start Minute': 0,
    'End Hour': 15,
    'End Min': 0,
    'First Date': '2026-12-12',
    'Last Date': lastDate,
    DayOftheWeek: 'Saturday',
  };
}

describe('City of Toronto recreation catalogs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('drops a caregiver class whose band ends before a four-year-old', () => {
    const underFour = {
      ...(swimFixture.items as ActiveNetItem[])[0],
      id: 4401,
      name: 'Creative Movement with Caregiver',
      age_description: 'Age at least 1y 6m but less than 4 yrs,',
      detail_url:
        'https://ca.apm.activecommunities.com/toronto/Activity_Search/creative-movement/4401?locale=en-US',
    };
    const picks = picksFromTorontoCatalog({
      intent: 'swim',
      swim: [underFour],
      ageMonths: [48],
      today: TODAY,
    });
    expect(picks).toEqual([]);
  });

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
    expect(skate?.venue).toBe('Downsview Arena');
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

  it('keeps Saturday Guardian Swim for a weekend ask and drops Monday Ultra Swim', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return swimFixture.items as ActiveNetItem[];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const weekend = await readTorontoRec(
      { ...QUERY, window: 'weekend' },
      { ageMonths: [60], client, program: 'swim', days: 'weekend' },
    );
    expect(weekend.status).toBe('picks');
    expect(weekend.picks?.map((pick) => pick.name)).toEqual(['Guardian Swim 1']);
    const declined = await readTorontoRec(QUERY, {
      ageMonths: [60],
      client,
      program: 'swim',
      exclude: ['Guardian Swim 1'],
    });
    expect(declined.picks?.map((pick) => pick.name) ?? []).not.toContain('Guardian Swim 1');
  });

  it('keeps a nearer Sunday Guardian Swim at another venue and ranks it first', async () => {
    const client: TorontoRecClient = {
      async activeNet(input) {
        if (input.keyword !== 'Guardian Swim') return [];
        return [
          guardianSwimItem({ id: 201060, venue: 'Agincourt Cmty Rec Centre' }),
          guardianSwimItem({ id: 203075, venue: 'Main Square Cmty Rec Centre' }),
          guardianSwimItem({ id: 203076, venue: 'Main Square Cmty Rec Centre' }),
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, window: 'weekend' },
      {
        ageMonths: [60],
        client,
        program: 'swim',
        days: 'weekend',
        near: 'Leslieville',
        locate: async (label) => {
          if (label === 'Leslieville') return { lat: 43.66, lng: -79.33 };
          if (label === 'Main Square Cmty Rec Centre') return { lat: 43.689, lng: -79.301 };
          if (label === 'Agincourt Cmty Rec Centre') return { lat: 43.787, lng: -79.276 };
          return null;
        },
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.length).toBeLessThanOrEqual(3);
    expect(read.picks[0]?.venue).toBe('Main Square Cmty Rec Centre');
    expect(read.picks[0]?.name).toBe('Guardian Swim 1');
    expect(read.picks[0]?.when).toMatch(/Sunday/);
    expect(
      read.picks.some((pick) => pick.url?.includes('203075') || pick.url?.includes('203076')),
    ).toBe(true);
    expect(read.picks.some((pick) => pick.venue === 'Agincourt Cmty Rec Centre')).toBe(true);
    expect(
      read.picks.findIndex((pick) => pick.venue === 'Main Square Cmty Rec Centre'),
    ).toBeLessThan(read.picks.findIndex((pick) => pick.venue === 'Agincourt Cmty Rec Centre'));
  });

  it('reads a later swim page when the first ActiveNet page is full', async () => {
    const pages: number[] = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        const page = input.page ?? 1;
        pages.push(page);
        if (input.keyword !== 'Guardian Swim') return [];
        if (page === 1) {
          return Array.from({ length: 20 }, (_, index) =>
            guardianSwimItem({
              id: 201000 + index,
              venue: 'Agincourt Cmty Rec Centre',
            }),
          );
        }
        if (page === 2) {
          return [guardianSwimItem({ id: 203075, venue: 'Main Square Cmty Rec Centre' })];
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
    const read = await readTorontoRec(
      { ...QUERY, window: 'weekend' },
      {
        ageMonths: [60],
        client,
        program: 'swim',
        days: 'weekend',
        near: 'Leslieville',
        locate: async (label) => {
          if (label === 'Leslieville') return { lat: 43.66, lng: -79.33 };
          if (label === 'Main Square Cmty Rec Centre') return { lat: 43.689, lng: -79.301 };
          if (label === 'Agincourt Cmty Rec Centre') return { lat: 43.787, lng: -79.276 };
          return null;
        },
      },
    );
    expect(pages).toContain(2);
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.length).toBeLessThanOrEqual(3);
    expect(read.picks[0]?.venue).toBe('Main Square Cmty Rec Centre');
    expect(read.picks.some((pick) => pick.url?.includes('203075'))).toBe(true);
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
    const seen: { keyword: string; dateAfter: string | null; page?: number }[] = [];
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

  it('ranks catalog picks by distance from the family area', async () => {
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
    const read = await readTorontoRec(
      { ...QUERY, subject: 'music' },
      {
        ageMonths: [36],
        client,
        program: 'keyword',
        keyword: 'music',
        near: 'east end',
        locate: async (label) => {
          if (label === 'east end') return { lat: 43.7, lng: -79.3 };
          if (label === 'Stephen Leacock Cmty Rec Centre') return { lat: 43.74, lng: -79.23 };
          if (label === 'Hilltop Cmty School') return { lat: 43.65, lng: -79.45 };
          return null;
        },
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks[0]?.url).toContain('202726');
    expect(read.picks[0]?.openings).toBe(8);
    expect(read.picks[0]?.venue).toBe('Stephen Leacock Cmty Rec Centre');
    expect(read.picks[0]?.distanceKm).toEqual(expect.any(Number));
  });

  it('keeps adapted music for a 6-year-old and drops the under-6 section', async () => {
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
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.url)).toEqual([
      'https://ca.apm.activecommunities.com/toronto/Activity_Search/adapted-making-music/218954?locale=en-US',
    ]);
  });

  it('keeps a full music section with its registration page when that age fits', async () => {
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
    const kept = await readTorontoRec(QUERY, {
      ageMonths: [36],
      client,
      program: 'keyword',
      keyword: 'music',
    });
    expect(kept.status).toBe('picks');
    if (kept.status !== 'picks' || !kept.picks) throw new Error('expected picks');
    expect(kept.picks.some((pick) => pick.url?.includes('214024'))).toBe(true);
    expect(kept.picks.every((pick) => pick.openings === 0)).toBe(true);
    expect(kept.picks[0]?.alternative).toBeUndefined();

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
    const seen: { keyword: string; dateAfter: string | null; page?: number }[] = [];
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

  it('reads registered Learn to Skate classes, not Sunday drop-in leisure skate', async () => {
    const seen: { activeNet: string[]; dropIn: string[] } = { activeNet: [], dropIn: [] };
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.activeNet.push(input.keyword);
        return registeredSkateFixture.items as ActiveNetItem[];
      },
      async dropIn(title) {
        seen.dropIn.push(title);
        return skateFixture.records as DropInRecord[];
      },
      async location() {
        return skateFixture.locations[0] as DropInLocation;
      },
    };
    const finder = createActivityFinder(
      () =>
        ({
          messages: {
            async create() {
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      toronto_program: 'keyword',
                      keyword: 'Learn to Skate',
                      keywords: ['Learn to Skate', 'Learn to Skate Beginner'],
                      days: 'weekday',
                      level: 'beginner',
                      access: 'registered',
                    }),
                  },
                ],
                usage: { input_tokens: 1, output_tokens: 1 },
                stop_reason: 'end_turn',
              };
            },
          },
        }) as never,
      { torontoClient: client },
    );
    const found = await finder.find(
      {
        ...QUERY,
        subject: 'beginner skating class',
        window: 'weekday after school this winter',
      },
      { ageMonths: [60] },
    );
    expect(seen.dropIn).toEqual([]);
    expect(seen.activeNet.length).toBeGreaterThan(0);
    expect(found.found).toBe(true);
    if (!found.found) throw new Error('expected picks');
    expect(found.picks.every((pick) => pick.access !== 'drop_in')).toBe(true);
    expect(
      found.picks.every((pick) => !/Sunday|Downsview/i.test(`${pick.name} ${pick.when}`)),
    ).toBe(true);
    expect(found.picks.every((pick) => /Learn To Skate - Beginner/i.test(pick.name))).toBe(true);
    expect(found.picks.every((pick) => /Monday|Tuesday/i.test(pick.when ?? ''))).toBe(true);
    expect(found.picks.some((pick) => pick.url?.includes('213285'))).toBe(true);
    expect(found.picks.some((pick) => pick.url?.includes('213317'))).toBe(true);
  });

  it('surfaces full weekday Learn to Skate classes with a registration link', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return registeredSkateFixture.items as ActiveNetItem[];
      },
      async dropIn() {
        return skateFixture.records as DropInRecord[];
      },
      async location() {
        return skateFixture.locations[0] as DropInLocation;
      },
    };
    const read = await readTorontoRec(
      {
        ...QUERY,
        subject: 'Learn to Skate',
        window: 'weekday after school',
      },
      {
        ageMonths: [60],
        client,
        program: 'keyword',
        keywords: ['Learn to Skate', 'Learn to Skate Beginner'],
        days: 'weekday',
        level: 'beginner',
        access: 'registered',
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.url)).toEqual([
      'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate---beginner/213285?locale=en-US',
      'https://ca.apm.activecommunities.com/toronto/Activity_Search/learn-to-skate---beginner/213317?locale=en-US',
    ]);
    expect(read.picks.every((pick) => pick.openings === 0)).toBe(true);
    expect(read.picks.every((pick) => /Don Mills Civitan Arena/.test(pick.when ?? ''))).toBe(true);
    expect(read.picks.every((pick) => /Monday|Tuesday/.test(pick.when ?? ''))).toBe(true);
  });

  it('drops ballet, prefers the cheaper short session, when those constraints are set', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            id: 1,
            name: 'Dance: Ballet',
            age_description: 'Age at least 3 yrs but less than 6 yrs',
            days_of_week: 'Sat',
            time_range: '9:00 AM - 10:00 AM',
            date_range: 'January 4, 2027 to June 30, 2027',
            date_range_end: '2027-06-30',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/ballet/1?locale=en-US',
            fee: { label: '$180.00' },
            location: { label: 'Fairmount Park' },
            total_open: 2,
          },
          {
            id: 2,
            name: 'Acro Dance',
            age_description: 'Age at least 3 yrs but less than 6 yrs',
            days_of_week: 'Tue',
            time_range: '4:30 PM - 5:15 PM',
            date_range: 'January 6, 2027 to March 10, 2027',
            date_range_end: '2027-03-10',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/acro/2?locale=en-US',
            fee: { label: '$62.00' },
            location: { label: 'East York' },
            total_open: 4,
          },
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'dance' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'dance',
        exclude: ['ballet'],
        preferCheap: true,
        shortCommitment: true,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Acro Dance']);
  });

  it('reads past the first eight keyword pages so a later class can be offered', async () => {
    const pages: number[] = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        const page = input.page ?? 1;
        pages.push(page);
        if (page < 9) {
          return Array.from({ length: 20 }, (_, index) =>
            danceItem({
              id: page * 100 + index,
              name: 'Dance: Ballet',
              venue: 'Ellesmere Cmty Rec Centre',
              fee: '$63.72',
            }),
          );
        }
        if (page === 9) {
          return [
            danceItem({
              id: 900,
              name: 'Dance: Creative Movement',
              venue: 'Jimmie Simpson Rec Centre',
              fee: '$63.72',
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
    const read = await readTorontoRec(
      { ...QUERY, subject: 'dance' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'dance',
        exclude: ['ballet'],
        preferCheap: true,
        shortCommitment: true,
        near: 'east end',
        locate: async (label) => {
          if (label === 'east end') return { lat: 43.66, lng: -79.33 };
          if (label === 'Jimmie Simpson Rec Centre') return { lat: 43.66, lng: -79.34 };
          if (label === 'Ellesmere Cmty Rec Centre') return { lat: 43.77, lng: -79.28 };
          return null;
        },
      },
    );
    expect(pages).toContain(9);
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Dance: Creative Movement']);
    expect(read.picks[0]?.venue).toBe('Jimmie Simpson Rec Centre');
  });

  it('keeps a nearer class ahead of a cheaper far one when the family named an area', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          danceItem({
            id: 1,
            name: 'Dance: Acro',
            venue: 'Ellesmere Cmty Rec Centre',
            fee: '$50.00',
          }),
          danceItem({
            id: 2,
            name: 'Dance: Creative Movement',
            venue: 'Jimmie Simpson Rec Centre',
            fee: '$63.72',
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
    const read = await readTorontoRec(
      { ...QUERY, subject: 'dance' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'dance',
        preferCheap: true,
        near: 'east end',
        locate: async (label) => {
          if (label === 'east end') return { lat: 43.66, lng: -79.33 };
          if (label === 'Jimmie Simpson Rec Centre') return { lat: 43.66, lng: -79.34 };
          if (label === 'Ellesmere Cmty Rec Centre') return { lat: 43.77, lng: -79.28 };
          return null;
        },
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks[0]?.venue).toBe('Jimmie Simpson Rec Centre');
    expect(read.picks[0]?.name).toBe('Dance: Creative Movement');
    expect(read.picks[0]?.distanceKm).toEqual(expect.any(Number));
  });

  it('leaves out the offered class at that venue and keeps the same name at another venue', () => {
    const beaches = {
      name: 'Making Music',
      ageFit: 'ages 3-5',
      when: 'Saturdays 9:30 AM',
      price: '$63.72',
      venue: 'Beaches Rec Centre',
      sourceName: 'City of Toronto',
      source: 'web' as const,
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/215455?locale=en-US',
    };
    const parkway = {
      ...beaches,
      venue: 'Parkway Forest Cmty Centre',
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214445?locale=en-US',
    };
    const ellesmere = {
      name: 'Dance: Acro',
      ageFit: 'ages 4-5',
      when: 'Thursdays 5:30 PM',
      price: '$63.72',
      venue: 'Ellesmere Cmty Rec Centre',
      sourceName: 'City of Toronto',
      source: 'web' as const,
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/dance-acro/202600?locale=en-US',
    };
    const marcellus = {
      ...ellesmere,
      venue: 'St. Marcellus Cmty School',
      url: 'https://ca.apm.activecommunities.com/toronto/Activity_Search/dance-acro/217438?locale=en-US',
    };

    expect(
      omitOfferedPicks(
        [beaches, parkway],
        ['Making Music @ Beaches Rec Centre', 'link-d70627'],
      ).map((pick) => pick.venue),
    ).toEqual(['Parkway Forest Cmty Centre']);
    expect(
      omitOfferedPicks([ellesmere, marcellus], ['Dance: Acro @ Ellesmere Cmty Rec Centre']).map(
        (pick) => pick.venue,
      ),
    ).toEqual(['St. Marcellus Cmty School']);
    expect(
      omitOfferedPicks([beaches, parkway], ['Making Music']).map((pick) => pick.venue),
    ).toEqual(['Beaches Rec Centre', 'Parkway Forest Cmty Centre']);
  });

  it('leaves out a class already offered and keeps a later unused one', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          danceItem({
            id: 1,
            name: 'Dance: Ballet',
            venue: 'Fairmount Park',
            fee: '$63.72',
          }),
          danceItem({
            id: 2,
            name: 'Dance: Acro',
            venue: 'Jimmie Simpson Rec Centre',
            fee: '$62.00',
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
    const read = await readTorontoRec(
      { ...QUERY, subject: 'dance' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'dance',
        offered: ['Dance: Ballet @ Fairmount Park'],
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Dance: Acro']);
  });

  it('keeps a late-afternoon class and drops a midday one when that time was named', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            ...danceItem({
              id: 1,
              name: 'Piano Midday',
              venue: 'East York',
              fee: '$60.00',
            }),
            time_range: '12:00 PM - 12:45 PM',
          },
          {
            ...danceItem({
              id: 2,
              name: 'Piano Late',
              venue: 'East York',
              fee: '$60.00',
            }),
            time_range: '4:30 PM - 5:15 PM',
          },
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const late = await readTorontoRec(
      { ...QUERY, subject: 'piano' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'piano',
        time: 'late_afternoon',
      },
    );
    expect(late.status).toBe('picks');
    if (late.status !== 'picks' || !late.picks) throw new Error('expected picks');
    expect(late.picks.map((pick) => pick.name)).toEqual(['Piano Late']);

    const noMidday = await readTorontoRec(
      { ...QUERY, subject: 'piano' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'piano',
        avoidMidday: true,
      },
    );
    expect(noMidday.status).toBe('picks');
    if (noMidday.status !== 'picks' || !noMidday.picks) throw new Error('expected picks');
    expect(noMidday.picks.map((pick) => pick.name)).toEqual(['Piano Late']);
  });

  it('prefers a class whose name matches the catalog word', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          danceItem({
            id: 1,
            name: 'Making Music',
            venue: 'Hilltop Cmty School',
            fee: '$63.72',
          }),
          danceItem({
            id: 2,
            name: 'Piano Lessons',
            venue: 'East York',
            fee: '$70.00',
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
    const read = await readTorontoRec(
      { ...QUERY, subject: 'piano' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'piano',
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Piano Lessons']);
  });

  it('does not offer Making Music as the drum or piano result', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          danceItem({
            id: 1,
            name: 'Making Music',
            venue: 'Hilltop Cmty School',
            fee: '$63.72',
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
    const drum = await readTorontoRec(
      { ...QUERY, subject: 'drum' },
      {
        ageMonths: [72],
        client,
        program: 'keyword',
        keyword: 'drum',
      },
    );
    expect(drum.status).toBe('none');
    const piano = await readTorontoRec(
      { ...QUERY, subject: 'piano' },
      {
        ageMonths: [72],
        client,
        program: 'keyword',
        keyword: 'piano',
      },
    );
    expect(piano.status).toBe('none');
  });

  it('ranks weekend drop-in halls by distance before keeping three', async () => {
    const records: DropInRecord[] = [1, 2, 3, 4].map((id) => ({
      'Location ID': id,
      'Course Title': 'Leisure Skate: Child with Caregiver',
      'Age Min': '6',
      'Age Max': '12',
      'Start Hour': 14,
      'Start Minute': 0,
      'End Hour': 15,
      'End Min': 0,
      'First Date': '2026-12-12',
      'Last Date': '2026-12-12',
      DayOftheWeek: 'Saturday',
    }));
    const halls: Record<number, string> = {
      1: 'Downsview Arena',
      2: 'Scarborough Arena',
      3: 'Jimmie Simpson Rec Centre',
      4: 'Centennial Recreation Centre',
    };
    const client: TorontoRecClient = {
      async activeNet() {
        return [];
      },
      async dropIn() {
        return records;
      },
      async location(id) {
        const name = halls[id];
        return name ? { 'Location Name': name } : null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: SIX,
      client,
      program: 'weekend',
      window: 'saturday',
      near: 'Leslieville',
      locate: async (label) => {
        if (label === 'Leslieville') return { lat: 43.66, lng: -79.33 };
        if (label === 'Jimmie Simpson Rec Centre') return { lat: 43.66, lng: -79.34 };
        if (label === 'Downsview Arena') return { lat: 43.74, lng: -79.48 };
        if (label === 'Scarborough Arena') return { lat: 43.77, lng: -79.25 };
        if (label === 'Centennial Recreation Centre') return { lat: 43.78, lng: -79.15 };
        return null;
      },
    });
    expect(read.status).toBe('picks');
    expect(read.picks?.map((pick) => pick.venue)).toEqual([
      'Jimmie Simpson Rec Centre',
      'Scarborough Arena',
      'Downsview Arena',
    ]);
  });

  it('keeps a Sunday drop-in for a Sunday ask and marks a Saturday-only hall', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [];
      },
      async dropIn() {
        return [
          {
            'Location ID': 1,
            'Course Title': 'Leisure Skate: Child with Caregiver',
            'Age Min': '6',
            'Age Max': '12',
            'Start Hour': 10,
            'Start Minute': 0,
            'End Hour': 11,
            'End Min': 0,
            'First Date': '2026-12-12',
            'Last Date': '2026-12-12',
            DayOftheWeek: 'Saturday',
          },
          {
            'Location ID': 2,
            'Course Title': 'Leisure Skate: Child with Caregiver',
            'Age Min': '6',
            'Age Max': '12',
            'Start Hour': 14,
            'Start Minute': 0,
            'End Hour': 15,
            'End Min': 0,
            'First Date': '2026-12-13',
            'Last Date': '2026-12-13',
            DayOftheWeek: 'Sunday',
          },
        ];
      },
      async location(id) {
        if (id === 1) return { 'Location Name': 'Saturday Hall' };
        if (id === 2) return { 'Location Name': 'Sunday Hall' };
        return null;
      },
    };
    const read = await readTorontoRec(QUERY, {
      ageMonths: SIX,
      client,
      program: 'weekend',
      window: 'sunday',
    });
    expect(read.status).toBe('picks');
    expect(read.picks?.map((pick) => pick.venue)).toEqual(['Sunday Hall']);
    expect(read.picks?.[0]?.when).toMatch(/Sunday/);
  });

  it('drops a December camp when the window is July', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            id: 11,
            name: 'Winter STEM Camp',
            age_description: 'Age at least 5 yrs but less than 12 yrs',
            days_of_week: 'Mon',
            time_range: '9:00 AM - 4:00 PM',
            date_range: 'December 21, 2026 to December 24, 2026',
            date_range_end: '2026-12-24',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/winter-stem/11?locale=en-US',
            fee: { label: '$619.05' },
            location: { label: 'Kitsilano Hall' },
            total_open: 6,
          },
          {
            id: 12,
            name: 'July Day Camp',
            age_description: 'Age at least 5 yrs but less than 12 yrs',
            days_of_week: 'Mon',
            time_range: '9:00 AM - 4:00 PM',
            date_range: 'July 5, 2027 to July 30, 2027',
            date_range_end: '2027-07-30',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/july-camp/12?locale=en-US',
            fee: { label: '$240.00' },
            location: { label: 'Riverdale Hall' },
            total_open: 8,
          },
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'camp' },
      { ageMonths: SIX, client, program: 'keyword', keyword: 'camp', window: 'july' },
    );
    expect(read.status).toBe('picks');
    expect(read.picks?.map((pick) => pick.name)).toEqual(['July Day Camp']);
  });

  it('keeps a downtown rink that sits past the first 80 Leisure Skate rows', async () => {
    const farHalls = [568, 3493, 2155, 537];
    const firstPage = Array.from({ length: 80 }, (_, index) =>
      leisureSkateRow(farHalls[index % farHalls.length] ?? 568),
    );
    const laterHall = leisureSkateRow(1089);
    const leisureSkate = [...firstPage, laterHall];
    const hallNames: Record<number, string> = {
      568: 'Downsview Arena',
      3493: 'Scarborough Arena Gardens',
      2155: 'Albert Campbell Square',
      537: 'Centennial Recreation Centre',
      1089: 'Nathan Phillips Square',
    };
    const offsets: number[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const href =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(href);
      const resource = url.searchParams.get('resource_id');
      const filters = JSON.parse(url.searchParams.get('filters') ?? '{}') as Record<
        string,
        unknown
      >;
      if (resource === DROP_IN_RESOURCE) {
        const title = String(filters['Course Title'] ?? '');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 80);
        if (title === 'Leisure Skate') offsets.push(offset);
        const rows = title === 'Leisure Skate' ? leisureSkate : [];
        return {
          ok: true,
          json: async () => ({
            result: { records: rows.slice(offset, offset + limit), total: rows.length },
          }),
        };
      }
      if (resource === LOCATION_RESOURCE) {
        const id = Number(filters['Location ID']);
        const name = hallNames[id];
        return {
          ok: true,
          json: async () => ({
            result: { records: name ? [{ 'Location ID': id, 'Location Name': name }] : [] },
          }),
        };
      }
      throw new Error(`unexpected toronto rec fetch ${url.pathname}`);
    });
    const read = await readTorontoRec(
      { ...QUERY, subject: 'leisure skate', today: `${TODAY} (Tuesday)` },
      {
        ageMonths: SIX,
        program: 'skate',
        near: 'downtown',
        locate: async (label) => {
          if (label === 'downtown') return { lat: 43.653, lng: -79.383 };
          if (label === 'Nathan Phillips Square') return { lat: 43.6525, lng: -79.3834 };
          if (label === 'Downsview Arena') return { lat: 43.742, lng: -79.478 };
          if (label === 'Scarborough Arena Gardens') return { lat: 43.715, lng: -79.257 };
          if (label === 'Albert Campbell Square') return { lat: 43.773, lng: -79.257 };
          if (label === 'Centennial Recreation Centre') return { lat: 43.782, lng: -79.15 };
          return null;
        },
      },
    );
    expect(offsets.some((offset) => offset >= 80)).toBe(true);
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.length).toBeLessThanOrEqual(3);
    expect(read.picks.map((pick) => pick.venue)).toContain('Nathan Phillips Square');
    expect(read.picks[0]?.venue).toBe('Nathan Phillips Square');
  });

  it('keeps a Saturday morning swim under $20 for a seven-year-old and drops Monday over-budget rows', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            id: 1,
            name: 'Guardian Swim 1',
            age_description: 'Age at least 6m but less than 6 yrs',
            days_of_week: 'Mon',
            time_range: '4:30 PM - 5:00 PM',
            date_range: 'January 4, 2027 to March 8, 2027',
            date_range_end: '2027-03-08',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/guardian-swim-1/1?locale=en-US',
            fee: { label: '$56.43' },
            location: { label: 'Agincourt Cmty Rec Centre' },
          },
          {
            id: 2,
            name: 'Adapted Ultra Swim Beginner',
            age_description: 'Age at least 5 yrs but less than 17 yrs',
            days_of_week: 'Mon',
            time_range: '5:00 PM - 5:30 PM',
            date_range: 'January 4, 2027 to March 8, 2027',
            date_range_end: '2027-03-08',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/adapted-ultra-swim/2?locale=en-US',
            fee: { label: '$117.32' },
            location: { label: 'Agincourt Cmty Rec Centre' },
          },
          {
            id: 3,
            name: 'Ultra Swim 1',
            age_description: 'Age at least 5 yrs but less than 17 yrs',
            days_of_week: 'Sat',
            time_range: '9:00 AM - 9:30 AM',
            date_range: 'January 9, 2027 to March 6, 2027',
            date_range_end: '2027-03-06',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/3?locale=en-US',
            fee: { label: '$18.00' },
            location: { label: 'East York Cmty Centre' },
          },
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
      ageMonths: [84],
      client,
      program: 'swim',
      day: 'saturday',
      time: 'morning',
      maxPrice: 20,
    });
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Ultra Swim 1']);
    expect(read.picks[0]?.misses).toBeUndefined();
    expect(read.picks[0]?.when).toMatch(/Saturday/);
    expect(read.picks[0]?.price).toBe('$18.00');
  });

  it('keeps an already-shown closer swim alternative when Saturday under $1 fits nothing', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            id: 11,
            name: 'Ultra Swim 1',
            age_description: 'Age at least 5 yrs but less than 17 yrs',
            days_of_week: 'Sat',
            time_range: '9:00 AM - 9:30 AM',
            date_range: 'January 9, 2027 to March 6, 2027',
            date_range_end: '2027-03-06',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/11?locale=en-US',
            fee: { label: '$18.00' },
            location: { label: 'East York Cmty Centre' },
          },
          {
            id: 12,
            name: 'Guardian Swim 1',
            age_description: 'Age at least 5 yrs but less than 17 yrs',
            days_of_week: 'Sat',
            time_range: '10:00 AM - 10:30 AM',
            date_range: 'January 9, 2027 to March 6, 2027',
            date_range_end: '2027-03-06',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/guardian-swim-1/12?locale=en-US',
            fee: { label: '$53.76' },
            location: { label: 'St. Lawrence Cmty Rec Centre' },
          },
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
      ageMonths: [84],
      client,
      program: 'swim',
      day: 'saturday',
      time: 'morning',
      maxPrice: 1,
      offered: ['Ultra Swim 1 @ East York Cmty Centre'],
    });
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('Ultra Swim 1');
    expect(read.picks[0]?.price).toBe('$18.00');
    expect(read.picks[0]?.misses).toEqual(['price']);
    expect(read.picks[0]?.alreadyShown).toBe(true);
    expect(read.picks.some((pick) => pick.name === 'Guardian Swim 1')).toBe(false);
  });

  it('resolves a View fee details row before ranking against a max price', async () => {
    const seen: number[] = [];
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            id: 215119,
            name: 'Cartooning',
            age_description: 'Age at least 6 yrs but less than 10 yrs,',
            days_of_week: 'Sat',
            time_range: '10:00 AM - 11:00 AM',
            date_range: 'January 9, 2027 to March 6, 2027',
            date_range_end: '2027-03-06',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/cartooning/215119?locale=en-US',
            fee: { label: 'View fee details' },
            location: { label: 'Oakridge Cmty Rec Centre' },
            total_open: 20,
            already_enrolled: 6,
          },
        ];
      },
      async feeDetails(activityId) {
        seen.push(activityId);
        return '$63.72';
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'cartooning' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'cartooning',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(seen).toEqual([215119]);
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.price).toBe('$63.72');
    expect(read.picks[0]?.misses).toEqual(['price']);
  });

  it('keeps a known under-cap Saturday class and does not offer an unresolved fee as a fit', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            id: 1,
            name: 'Cartooning',
            age_description: 'Age at least 6 yrs but less than 10 yrs,',
            days_of_week: 'Sat',
            time_range: '10:00 AM - 11:00 AM',
            date_range: 'January 9, 2027 to March 6, 2027',
            date_range_end: '2027-03-06',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/cartooning/1?locale=en-US',
            fee: { label: 'View fee details' },
            location: { label: 'Oakridge Cmty Rec Centre' },
            total_open: 8,
          },
          {
            id: 2,
            name: 'Saturday studio',
            age_description: 'Age at least 6 yrs but less than 10 yrs,',
            days_of_week: 'Sat',
            time_range: '10:00 AM - 11:00 AM',
            date_range: 'January 9, 2027 to March 6, 2027',
            date_range_end: '2027-03-06',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/saturday-studio/2?locale=en-US',
            fee: { label: '$18.00' },
            location: { label: 'East York Cmty Centre' },
            total_open: 4,
          },
        ];
      },
      async feeDetails() {
        return null;
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'cartooning' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'cartooning',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Saturday studio']);
    expect(read.picks[0]?.misses).toBeUndefined();
    expect(read.picks[0]?.price).toBe('$18.00');
  });

  it('uses remaining openings, not list capacity, when the catalog names both', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            id: 215119,
            name: 'Cartooning',
            age_description: 'Age at least 6 yrs but less than 10 yrs,',
            days_of_week: 'Sat',
            time_range: '10:00 AM - 11:00 AM',
            date_range: 'January 9, 2027 to March 6, 2027',
            date_range_end: '2027-03-06',
            detail_url:
              'https://ca.apm.activecommunities.com/toronto/Activity_Search/cartooning/215119?locale=en-US',
            fee: { label: '$63.72' },
            location: { label: 'Oakridge Cmty Rec Centre' },
            total_open: 20,
            already_enrolled: 6,
          },
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'cartooning' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'cartooning',
        day: 'saturday',
        time: 'morning',
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks[0]?.openings).toBe(14);
  });

  it('reads the standard charge off a fee-details document and ignores a percent discount', () => {
    expect(
      feeLabelFromEstimate({
        body: {
          estimateprice: {
            estimate_price: '',
            free: false,
            prices: [
              {
                details: [
                  { price: '$63.72', description: 'Standard charge' },
                  {
                    price: '100.00%',
                    description: 'Activity Free Centre Resident Discount 100%',
                  },
                ],
              },
            ],
          },
        },
      }),
    ).toBe('$63.72');
  });

  it('picks an open Saturday morning class under $20 for a seven-year-old before a full wrong-age near miss', async () => {
    const client = pagedCatalogClient([textureArt(), lightCircuit(), youngArtistOverBudget()]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual([
      'Workshop: Light Circuit (Lewis Latimer)',
    ]);
    expect(read.picks[0]?.openings).toBe(6);
    expect(read.picks[0]?.misses).toBeUndefined();
    expect(read.picks[0]?.price).toBe('$5.52');
    expect(read.picks.some((pick) => pick.name.includes('Winter Texture Art'))).toBe(false);
  });

  it('asks ActiveNet for Saturday before the page cap, so a later fitting class is not cut', async () => {
    const fillers = Array.from({ length: 400 * 20 }, (_, index) =>
      catalogRow({
        id: 10_000 + index,
        name: `Adapted Cooking ${String(index).padStart(4, '0')}`,
        day: 'Mon',
        time: '4:00 PM - 5:00 PM',
        age: 'Age at least 6 yrs but less than 12 yrs,',
        fee: '$12.00',
        open: 4,
        enrolled: 0,
      }),
    );
    const client = pagedCatalogClient([...fillers, textureArt(), lightCircuit()]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks[0]?.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
    expect(read.picks[0]?.openings).toBe(6);
    expect(read.picks.some((pick) => /Winter Texture Art/.test(pick.name))).toBe(false);
  });

  it('offers the unnamed Saturday class closest above a $1 max when a cheaper later row is in the walk', async () => {
    const badminton = catalogRow({
      id: 210001,
      name: 'Badminton',
      day: 'Sat',
      time: '10:00 AM - 11:00 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$63.72',
      open: 5,
      enrolled: 1,
      venue: 'East York Cmty Centre',
    });
    const client = pagedCatalogClient([badminton, lightCircuit()]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'kids week drop-ins', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keywords: [],
        day: 'saturday',
        time: 'morning',
        maxPrice: 1,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
    expect(read.picks[0]?.price).toBe('$5.52');
    expect(read.picks[0]?.misses).toEqual(['price']);
  });

  it('prefers a pricier in-area Saturday alternative over a cheaper one outside the stated area', async () => {
    const east = catalogRow({
      id: 210101,
      name: 'East Studio',
      day: 'Sat',
      time: '10:00 AM - 11:00 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$63.72',
      open: 4,
      enrolled: 1,
      venue: 'Beaches Rec Centre',
    });
    const west = catalogRow({
      id: 210102,
      name: 'West Studio',
      day: 'Sat',
      time: '10:30 AM - 11:30 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$5.52',
      open: 6,
      enrolled: 1,
      venue: 'Weston Lions Arena',
    });
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client: pagedCatalogClient([west, east]),
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 1,
        near: 'east end',
        locate: async (label) => {
          if (label === 'east end') return { lat: 43.67, lng: -79.3 };
          if (label === 'Beaches Rec Centre') return { lat: 43.67, lng: -79.3 };
          if (label === 'Weston Lions Arena') return { lat: 43.7, lng: -79.52 };
          return null;
        },
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('East Studio');
    expect(read.picks[0]?.price).toBe('$63.72');
    expect(read.picks[0]?.misses).toEqual(['price']);
  });

  it('keeps the out-of-area alternative venue when only far Saturday classes miss the max', async () => {
    const west = catalogRow({
      id: 210102,
      name: 'West Studio',
      day: 'Sat',
      time: '10:30 AM - 11:30 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$5.52',
      open: 6,
      enrolled: 1,
      venue: 'Weston Lions Arena',
    });
    const farther = catalogRow({
      id: 210103,
      name: 'Farther West Studio',
      day: 'Sat',
      time: '11:00 AM - 12:00 PM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$8.10',
      open: 3,
      enrolled: 1,
      venue: 'Etobicoke Olympium',
    });
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client: pagedCatalogClient([west, farther]),
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 1,
        near: 'east end',
        locate: async (label) => {
          if (label === 'east end') return { lat: 43.67, lng: -79.3 };
          if (label === 'Weston Lions Arena') return { lat: 43.7, lng: -79.52 };
          if (label === 'Etobicoke Olympium') return { lat: 43.65, lng: -79.57 };
          return null;
        },
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('West Studio');
    expect(read.picks[0]?.misses).toEqual(['price']);
    expect(Boolean(read.picks[0]?.area?.trim() || read.picks[0]?.venue?.trim())).toBe(true);
    expect(read.picks[0]?.venue).toBe('Weston Lions Arena');
  });

  it('keeps the cheapest Saturday alternative when the named area is only the town', async () => {
    const east = catalogRow({
      id: 210101,
      name: 'East Studio',
      day: 'Sat',
      time: '10:00 AM - 11:00 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$63.72',
      open: 4,
      enrolled: 1,
      venue: 'Beaches Rec Centre',
    });
    const west = catalogRow({
      id: 210102,
      name: 'West Studio',
      day: 'Sat',
      time: '10:30 AM - 11:30 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$5.52',
      open: 6,
      enrolled: 1,
      venue: 'Weston Lions Arena',
    });
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client: pagedCatalogClient([west, east]),
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 1,
        near: 'Toronto',
        locate: async (label) => {
          if (label === 'Toronto') return { lat: 43.65, lng: -79.38 };
          if (label === 'Beaches Rec Centre') return { lat: 43.67, lng: -79.3 };
          if (label === 'Weston Lions Arena') return { lat: 43.7, lng: -79.52 };
          return null;
        },
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('West Studio');
    expect(read.picks[0]?.price).toBe('$5.52');
  });

  it('keeps an already-shown closer alternative when Saturday under $1 fits nothing', async () => {
    const basketball = catalogRow({
      id: 208197,
      name: 'Basketball',
      day: 'Sat',
      time: '10:00 AM - 11:00 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$27.78',
      open: 5,
      enrolled: 1,
      venue: 'East York Cmty Centre',
    });
    const client = pagedCatalogClient([basketball, lightCircuit()]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'kids week drop-ins', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keywords: [],
        day: 'saturday',
        time: 'morning',
        maxPrice: 1,
        offered: ['Workshop: Light Circuit (Lewis Latimer) @ Toronto Pan Am Sports Centre'],
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
    expect(read.picks[0]?.price).toBe('$5.52');
    expect(read.picks[0]?.misses).toEqual(['price']);
    expect(read.picks[0]?.alreadyShown).toBe(true);
    expect(read.picks.some((pick) => pick.name === 'Basketball')).toBe(false);
  });

  it('still skips an already-shown class when an unused Saturday class fits', async () => {
    const drawing = catalogRow({
      id: 204611,
      name: 'Art Studio Drawing',
      day: 'Sat',
      time: '10:00 AM - 11:00 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$12.00',
      open: 4,
      enrolled: 1,
      venue: 'East York Cmty Centre',
    });
    const client = pagedCatalogClient([lightCircuit(), drawing]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
        offered: ['Workshop: Light Circuit (Lewis Latimer) @ Toronto Pan Am Sports Centre'],
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Art Studio Drawing']);
    expect(read.picks[0]?.alreadyShown).toBeUndefined();
  });

  it('returns one open age-fit alternative when no Saturday morning class fits the budget', async () => {
    const client = pagedCatalogClient([textureArt(), youngArtistOverBudget()]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'art', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'art',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('Young Artist');
    expect(read.picks[0]?.openings).toBe(7);
    expect(read.picks[0]?.misses).toEqual(['price']);
    expect(read.picks[0]?.price).toBe('$63.72');
  });

  it('does not offer Adapted Young Artist as the Saturday art alternative when Young Artist is open', async () => {
    const adapted = catalogRow({
      id: 221916,
      name: 'Adapted Young Artist',
      day: 'Sat',
      time: '10:00 AM - 11:00 AM',
      age: 'Age at least 6 yrs but less than 13 yrs,',
      fee: '$63.72',
      open: 6,
      enrolled: 2,
      venue: 'Centennial Park Cmty Rec Centre',
    });
    const client = pagedCatalogClient([adapted, textureArt(), youngArtistOverBudget()]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'art', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'art',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('Young Artist');
    expect(read.picks[0]?.adapted).toBeUndefined();
    expect(read.picks[0]?.misses).toEqual(['price']);
  });

  it('keeps open-first keyword order when the search has an age and no day, time, or price', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            ...danceItem({
              id: 3,
              name: 'Full Dance',
              venue: 'East York',
              fee: '$40.00',
            }),
            total_open: 8,
            already_enrolled: 8,
          },
          {
            ...danceItem({
              id: 1,
              name: 'Zebra Dance',
              venue: 'East York',
              fee: '$40.00',
            }),
            total_open: 8,
            already_enrolled: 0,
          },
          {
            ...danceItem({
              id: 2,
              name: 'Alpha Dance',
              venue: 'East York',
              fee: '$40.00',
            }),
            total_open: 8,
            already_enrolled: 0,
          },
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'dance' },
      { ageMonths: [48], client, program: 'keyword', keyword: 'dance' },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Alpha Dance', 'Zebra Dance']);
    expect(read.picks[0]?.alternative).toBeUndefined();
    expect(read.picks[0]?.misses).toBeUndefined();
  });

  it('keeps weekend keyword preference and nearby-age marks when no day, time, or price was set', async () => {
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          {
            ...danceItem({
              id: 1,
              name: 'Monday Dance',
              venue: 'East York',
              fee: '$40.00',
            }),
            days_of_week: 'Mon',
          },
          danceItem({
            id: 2,
            name: 'Saturday Dance',
            venue: 'East York',
            fee: '$40.00',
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
    const weekend = await readTorontoRec(
      { ...QUERY, subject: 'dance', window: 'weekend' },
      {
        ageMonths: [48],
        client,
        program: 'keyword',
        keyword: 'dance',
        window: 'weekend',
      },
    );
    expect(weekend.status).toBe('picks');
    if (weekend.status !== 'picks' || !weekend.picks) throw new Error('expected picks');
    expect(weekend.picks.map((pick) => pick.name)).toEqual(['Saturday Dance']);

    const nearAge: TorontoRecClient = {
      async activeNet() {
        return [
          {
            ...danceItem({
              id: 3,
              name: 'Older Dance',
              venue: 'East York',
              fee: '$40.00',
            }),
            age_description: 'Age at least 8 yrs but less than 11 yrs',
          },
        ];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const nearby = await readTorontoRec(
      { ...QUERY, subject: 'dance' },
      { ageMonths: [48], client: nearAge, program: 'keyword', keyword: 'dance' },
    );
    expect(nearby.status).toBe('picks');
    if (nearby.status !== 'picks' || !nearby.picks) throw new Error('expected picks');
    expect(nearby.picks[0]?.name).toBe('Older Dance');
    expect(nearby.picks[0]?.alternative).toBe('nearby_age');
  });

  it('sorts constrained fits by name after keeping open rows first', async () => {
    const client = pagedCatalogClient([
      catalogRow({
        id: 1,
        name: 'Zebra Studio',
        day: 'Sat',
        time: '10:00 AM - 11:00 AM',
        age: 'Age at least 6 yrs but less than 10 yrs,',
        fee: '$12.00',
        open: 4,
        enrolled: 0,
      }),
      catalogRow({
        id: 2,
        name: 'Alpha Studio',
        day: 'Sat',
        time: '10:30 AM - 11:15 AM',
        age: 'Age at least 6 yrs but less than 10 yrs,',
        fee: '$10.00',
        open: 3,
        enrolled: 0,
      }),
    ]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks.map((pick) => pick.name)).toEqual(['Alpha Studio', 'Zebra Studio']);
  });

  it('offers another unoffered alternative when the closest one was already offered', async () => {
    const client = pagedCatalogClient([
      youngArtistOverBudget(),
      catalogRow({
        id: 204605,
        name: 'Art Club',
        day: 'Sat',
        time: '10:00 AM - 11:00 AM',
        age: 'Age at least 6 yrs but less than 13 yrs,',
        fee: '$48.00',
        open: 5,
        enrolled: 1,
        venue: 'East York Cmty Centre',
      }),
    ]);
    const read = await readTorontoRec(
      { ...QUERY, subject: 'art', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'art',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
        offered: ['Young Artist @ Gord and Irene Risk Cmty Rec Centre'],
      },
    );
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks).toHaveLength(1);
    expect(read.picks[0]?.name).toBe('Art Club');
    expect(read.picks[0]?.price).toBe('$48.00');
    expect(read.picks[0]?.misses).toEqual(['price']);
    expect(read.picks[0]?.alreadyShown).toBeUndefined();
  });

  it('resolves unknown fees only for open age-fit rows, a few at a time', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const seen: number[] = [];
    const rows = [
      catalogRow({
        id: 1,
        name: 'Wrong Age Studio',
        day: 'Sat',
        time: '10:00 AM - 11:00 AM',
        age: 'Age at least 3 yrs but less than 5 yrs,',
        fee: 'View fee details',
        open: 4,
        enrolled: 0,
      }),
      catalogRow({
        id: 2,
        name: 'Full Studio',
        day: 'Sat',
        time: '10:00 AM - 11:00 AM',
        age: 'Age at least 6 yrs but less than 10 yrs,',
        fee: 'View fee details',
        open: 0,
        enrolled: 8,
      }),
      ...Array.from({ length: 6 }, (_, index) =>
        catalogRow({
          id: 10 + index,
          name: `Open Studio ${index}`,
          day: 'Sat',
          time: '10:00 AM - 11:00 AM',
          age: 'Age at least 6 yrs but less than 10 yrs,',
          fee: 'View fee details',
          open: 4,
          enrolled: 0,
        }),
      ),
    ];
    const client: TorontoRecClient = {
      ...pagedCatalogClient(rows),
      async feeDetails(activityId) {
        seen.push(activityId);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return '$12.00';
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(seen.sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(read.status).toBe('picks');
  });

  it('sends age and open spots on an empty-keyword search, and stops at the unnamed page cap', async () => {
    const seen: Array<{
      keyword: string;
      page?: number;
      minAge?: number | null;
      maxAge?: number | null;
      openSpots?: number | null;
    }> = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push({
          keyword: input.keyword,
          page: input.page,
          minAge: input.minAge,
          maxAge: input.maxAge,
          openSpots: input.openSpots,
        });
        return Array.from({ length: 20 }, (_, index) =>
          catalogRow({
            id: (input.page ?? 1) * 100 + index,
            name: `Saturday Studio ${index}`,
            day: 'Sat',
            time: '10:00 AM - 11:00 AM',
            age: 'Age at least 6 yrs but less than 10 yrs,',
            fee: '$12.00',
            open: 4,
            enrolled: 0,
          }),
        );
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    await readTorontoRec(
      { ...QUERY, subject: 'kids week drop-ins', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keywords: [],
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(seen.length).toBe(80);
    expect(seen.every((call) => call.keyword === '')).toBe(true);
    expect(seen.every((call) => call.minAge === 5 && call.maxAge === 12)).toBe(true);
    expect(seen.every((call) => call.minAge !== 7 && call.maxAge !== 7)).toBe(true);
    expect(seen.every((call) => call.openSpots === 1)).toBe(true);
  });

  it('sends one 0-4 band for a newborn, toddler, or preschool age', async () => {
    const seen: Array<{ minAge?: number | null; maxAge?: number | null }> = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push({ minAge: input.minAge, maxAge: input.maxAge });
        return [
          catalogRow({
            id: 1,
            name: 'Saturday Studio',
            day: 'Sat',
            time: '10:00 AM - 11:00 AM',
            age: 'Age at least 1 yrs but less than 5 yrs,',
            fee: '$12.00',
            open: 4,
            enrolled: 0,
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
    for (const ageMonths of [6, 36, 54]) {
      seen.length = 0;
      await readTorontoRec(
        { ...QUERY, subject: 'kids week drop-ins', today: '2026-12-29 (Tuesday)' },
        {
          ageMonths: [ageMonths],
          client,
          program: 'keyword',
          keywords: [],
          day: 'saturday',
          time: 'morning',
          maxPrice: 20,
        },
      );
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((call) => call.minAge === 0 && call.maxAge === 4)).toBe(true);
    }
  });

  it('widens the ActiveNet age band to cover every household child', async () => {
    const seen: Array<{ minAge?: number | null; maxAge?: number | null }> = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push({ minAge: input.minAge, maxAge: input.maxAge });
        return [
          catalogRow({
            id: 1,
            name: 'Saturday Studio',
            day: 'Sat',
            time: '10:00 AM - 11:00 AM',
            age: 'Age at least 3 yrs but less than 13 yrs,',
            fee: '$12.00',
            open: 4,
            enrolled: 0,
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
    await readTorontoRec(
      { ...QUERY, subject: 'kids week drop-ins', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [36, 84],
        client,
        program: 'keyword',
        keywords: [],
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((call) => call.minAge === 0 && call.maxAge === 12)).toBe(true);
    expect(seen.every((call) => call.minAge !== 3 && call.maxAge !== 7)).toBe(true);
  });

  it('skips fee details for a class that was already offered', async () => {
    const seen: number[] = [];
    const client: TorontoRecClient = {
      ...pagedCatalogClient([
        catalogRow({
          id: 10,
          name: 'Open Studio 0',
          day: 'Sat',
          time: '10:00 AM - 11:00 AM',
          age: 'Age at least 6 yrs but less than 10 yrs,',
          fee: 'View fee details',
          open: 4,
          enrolled: 0,
        }),
        catalogRow({
          id: 11,
          name: 'Open Studio 1',
          day: 'Sat',
          time: '10:00 AM - 11:00 AM',
          age: 'Age at least 6 yrs but less than 10 yrs,',
          fee: 'View fee details',
          open: 4,
          enrolled: 0,
        }),
      ]),
      async feeDetails(activityId) {
        seen.push(activityId);
        return '$12.00';
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
        offered: ['Open Studio 0 @ East York Cmty Centre'],
      },
    );
    expect(seen).toEqual([11]);
    expect(read.status).toBe('picks');
  });

  it('does not send age or open spots on a named keyword search', async () => {
    const seen: Array<{ minAge?: number | null; openSpots?: number | null }> = [];
    const client: TorontoRecClient = {
      async activeNet(input) {
        seen.push({ minAge: input.minAge, openSpots: input.openSpots });
        return [youngArtistOverBudget()];
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    await readTorontoRec(
      { ...QUERY, subject: 'art', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'art',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((call) => call.minAge == null && call.openSpots == null)).toBe(true);
  });

  it('does not read fee details when a priced fit is already in hand', async () => {
    const seen: number[] = [];
    const client: TorontoRecClient = {
      async activeNet() {
        return [
          catalogRow({
            id: 1,
            name: 'Unknown Fee Studio',
            day: 'Sat',
            time: '10:00 AM - 11:00 AM',
            age: 'Age at least 6 yrs but less than 10 yrs,',
            fee: 'View fee details',
            open: 4,
            enrolled: 0,
          }),
          lightCircuit(),
        ];
      },
      async feeDetails(activityId) {
        seen.push(activityId);
        return '$12.00';
      },
      async dropIn() {
        return [];
      },
      async location() {
        return null;
      },
    };
    const read = await readTorontoRec(
      { ...QUERY, subject: 'class', today: '2026-12-29 (Tuesday)' },
      {
        ageMonths: [84],
        client,
        program: 'keyword',
        keyword: 'class',
        day: 'saturday',
        time: 'morning',
        maxPrice: 20,
      },
    );
    expect(seen).toEqual([]);
    expect(read.status).toBe('picks');
    if (read.status !== 'picks' || !read.picks) throw new Error('expected picks');
    expect(read.picks[0]?.name).toBe('Workshop: Light Circuit (Lewis Latimer)');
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
