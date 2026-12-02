import { describe, expect, it } from 'vitest';
import { ACK_TEXT_AFTER_MS } from '~/lib/channel/ack-eta/window';
import {
  LIVE_CONDITIONS_MAX_USES,
  WEATHER_NAMED_AREA_STUB_MS,
  WEATHER_SEARCH_STUB_MS,
  conditionsReading,
  lookupConditionsTool,
  plainTown,
  weatherFirstBubbleMs,
} from './live-conditions';

function acceptTown(text: string) {
  return {
    ok: true as const,
    area: { locality: text, region: null },
    label: text,
  };
}

const TRAP = 'mainly cloudy with a high of 8, wind from the south at about 20 km/h';

describe('lookup_conditions', () => {
  it('returns this turn’s reading and no stored forecast', async () => {
    const links: { title: string; url: string }[] = [];
    const withLinks = lookupConditionsTool({
      familyId: 'family-1',
      now: new Date('2026-12-02T13:36:00Z'),
      whereOn: async () => ({ town: 'Georgetown', source: 'home' }),
      householdNames: async () => [],
      today: async () => '2026-12-02',
      onLinks: (pages) => links.push(...pages),
      search: async () => ({
        ok: true,
        reading: 'Georgetown now 1 C, feels like -1, few clouds. High around 8.',
        sources: ['https://weather.example/georgetown'],
      }),
    });

    const result = await withLinks.handler({ what: 'current weather' }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);

    expect(result).toMatchObject({
      lookedUp: true,
      place: { town: 'Georgetown', source: 'home' },
      dates: ['2026-12-02'],
    });
    expect(result).toMatchObject({
      reading: expect.stringContaining('<untrusted source="web" field="reading">'),
    });
    expect(JSON.stringify(result)).not.toContain(TRAP);
    expect(links).toEqual([{ title: 'Georgetown', url: 'https://weather.example/georgetown' }]);
    expect(result).toMatchObject({ sources: [expect.stringMatching(/^link-/)] });
    expect(JSON.stringify(result)).not.toContain('https://');
  });

  it('gives no figure when the live search finds nothing', async () => {
    const tool = lookupConditionsTool({
      familyId: 'family-1',
      now: new Date('2026-12-02T13:36:00Z'),
      whereOn: async () => ({ town: 'Honolulu', source: 'trip' }),
      householdNames: async () => [],
      today: async () => '2026-12-02',
      areaCheck: async (text) => acceptTown(text),
      search: async () => ({ ok: false, reason: 'no_current_source' }),
    });

    const result = await tool.handler({ what: 'weather', dates: ['2026-12-05'] }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);

    expect(result).toEqual({
      lookedUp: false,
      reason: 'no_current_source',
      place: { town: 'Honolulu', source: 'trip' },
    });
    expect(result).not.toHaveProperty('reading');
    expect(JSON.stringify(result)).not.toContain(TRAP);
  });

  it('refuses a subject that names someone in the household', async () => {
    const tool = lookupConditionsTool({
      familyId: 'family-1',
      now: new Date('2026-12-02T13:36:00Z'),
      whereOn: async () => ({ town: 'Georgetown', source: 'home' }),
      householdNames: async () => ['Sebby'],
      today: async () => '2026-12-02',
      search: async () => {
        throw new Error('search must not run');
      },
    });

    const result = await tool.handler({ what: 'weather for Sebby' }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);

    expect(result).toEqual({ lookedUp: false, reason: 'names_a_person' });
  });

  it('skips the named-area read when their own town resolves to where they are', async () => {
    const checked: string[] = [];
    const seenNamed: (string | null | undefined)[] = [];
    const tool = lookupConditionsTool({
      familyId: 'family-1',
      now: new Date('2026-12-02T13:36:00Z'),
      whereOn: async (_family, input) => {
        seenNamed.push(input.named);
        return { town: 'Georgetown', source: 'active_area' };
      },
      householdNames: async () => [],
      today: async () => '2026-12-02',
      areaCheck: async (text) => {
        checked.push(text);
        return acceptTown(text);
      },
      search: async () => ({ ok: true, reading: 'Georgetown now 1 C.', sources: [] }),
    });

    const result = await tool.handler({ what: 'weather', area: 'Georgetown, Ontario' }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);

    expect(result).toMatchObject({ lookedUp: true, place: { source: 'active_area' } });
    expect(seenNamed).toEqual(['Georgetown, Ontario']);
    expect(checked).toEqual([]);
  });

  it('still checks a named place before it is searched', async () => {
    const searched: string[] = [];
    const tool = lookupConditionsTool({
      familyId: 'family-1',
      now: new Date('2026-12-02T13:36:00Z'),
      whereOn: async (_family, input) => ({ town: input.named ?? '', source: 'named' }),
      householdNames: async () => [],
      today: async () => '2026-12-02',
      areaCheck: async (text) =>
        text === 'Kingston'
          ? acceptTown('Kingston, Ontario')
          : { ok: false, refusal: 'area_unusable' },
      search: async (input) => {
        searched.push(input.place);
        return { ok: false, reason: 'no_current_source' };
      },
    });

    const street = await tool.handler({ what: 'weather', area: '15 Wright Ave' }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);
    await tool.handler({ what: 'weather', area: 'Kingston' }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);

    expect(street).toEqual({ lookedUp: false, reason: 'area_unusable' });
    expect(searched).toEqual(['Kingston, Ontario']);
  });

  it('searches a plain trip town as written, without the named-area read', async () => {
    const checked: string[] = [];
    const searched: string[] = [];
    const tool = lookupConditionsTool({
      familyId: 'family-1',
      now: new Date('2026-12-02T13:36:00Z'),
      whereOn: async () => ({ town: 'Honolulu', source: 'trip' }),
      householdNames: async () => ['Sebby'],
      today: async () => '2026-12-02',
      areaCheck: async (text) => {
        checked.push(text);
        return acceptTown(text);
      },
      search: async (input) => {
        searched.push(input.place);
        return { ok: false, reason: 'no_current_source' };
      },
    });
    await tool.handler({ what: 'weather', dates: ['2026-12-05'] }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);
    expect(checked).toEqual([]);
    expect(searched).toEqual(['Honolulu']);
  });

  it('only calls a town plain when it has no digit, few words and no household name', () => {
    expect(plainTown('Honolulu', [])).toBe(true);
    expect(plainTown('Saint-Jean-sur-Richelieu', [])).toBe(true);
    expect(plainTown('Honolulu, HI', [])).toBe(true);
    expect(plainTown('15 Wright Ave', [])).toBe(false);
    expect(plainTown('L7G 2V2', [])).toBe(false);
    expect(plainTown('Sebby Grandma House Lane', [])).toBe(false);
    expect(plainTown('Sebby', ['Sebby Dong'])).toBe(false);
  });

  it('refuses a street or a trip town the named-area check will not search', async () => {
    const searched: string[] = [];
    const tool = lookupConditionsTool({
      familyId: 'family-1',
      now: new Date('2026-12-02T13:36:00Z'),
      whereOn: async () => ({ town: '15 Wright Ave', source: 'trip' }),
      householdNames: async () => [],
      today: async () => '2026-12-02',
      areaCheck: async () => ({ ok: false, refusal: 'area_unusable' }),
      search: async (input) => {
        searched.push(input.place);
        return { ok: false, reason: 'no_current_source' };
      },
    });

    const named = await tool.handler({ what: 'weather', area: 'L7G 2V2' }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);
    const trip = await tool.handler({ what: 'weather', dates: ['2026-12-05'] }, {
      familyId: 'family-1',
      actor: 'primary_parent',
    } as never);

    expect(named).toEqual({ lookedUp: false, reason: 'area_unusable' });
    expect(trip).toEqual({ lookedUp: false, reason: 'area_unusable' });
    expect(searched).toEqual([]);
  });

  it('refuses a titles-only reading', () => {
    expect(conditionsReading('')).toBeNull();
    expect(conditionsReading('   ')).toBeNull();
    expect(conditionsReading('Mainly clear, about 8 C.')).toContain('8 C');
  });

  it('keeps a stubbed weather first bubble under 12s, with one search and no ack', () => {
    expect(LIVE_CONDITIONS_MAX_USES).toBe(1);
    const home = weatherFirstBubbleMs({ namedAreaMs: 0, searchMs: WEATHER_SEARCH_STUB_MS });
    const trip = weatherFirstBubbleMs({
      namedAreaMs: WEATHER_NAMED_AREA_STUB_MS,
      searchMs: WEATHER_SEARCH_STUB_MS,
    });
    expect(home).toBe(6_000);
    expect(trip).toBe(8_000);
    expect(trip).toBeLessThan(12_000);
    expect(trip).toBeLessThan(ACK_TEXT_AFTER_MS);
  });
});
