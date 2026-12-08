import { describe, expect, it } from 'vitest';
import swimFixture from './fixtures/toronto-activenet-swim.json';
import skateFixture from './fixtures/toronto-dropin-skate.json';
import { createActivityFinder } from './lane';
import {
  type ActiveNetItem,
  type DropInLocation,
  type DropInRecord,
  TORONTO_DROP_IN_PAGE,
  TORONTO_DROP_IN_SOURCE,
  type TorontoRecClient,
  isTorontoTown,
  picksFromTorontoCatalog,
  readTorontoRec,
} from './toronto-rec';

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
