import { describe, expect, it } from 'vitest';
import { lookupConditionsTool } from './live-conditions';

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
});
