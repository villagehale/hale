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
  isTorontoTown,
  omitOfferedPicks,
  picksFromTorontoCatalog,
  readTorontoRec,
} from './toronto-rec';

const SIX = [72];
const TODAY = '2026-12-08';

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
const QUERY = {
  subject: 'kids swimming lessons',
  window: null,
  town: 'Toronto',
  stage: 'child' as const,
  today: `${TODAY} (Tuesday)`,
};

describe('City of Toronto recreation catalogs', () => {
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
