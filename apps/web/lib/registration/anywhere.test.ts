import { describe, expect, it } from 'vitest';
import { answerRegistration, curatedTownHint } from './anywhere';
import type { CityLookupDeps } from './city/lookup';
import type { OfficialSite } from './city/official-site';
import type { LiveRegistrationReading } from './live-reading';
import type { RegistrationReader } from './read';

/**
 * VIL-916. Four places the GTA hint does not list. The date is the one the scripted
 * page printed. The sentence is the one the scripted writer returned. Nothing here
 * calls a network, and nothing falls back to a fixed line.
 */

const NOW = new Date('2026-12-01T15:00:00Z');
const CYCLE = 'Spring 2027';
const OPEN = '2027-03-04';

const row = (fields: {
  country: string;
  city?: string | null;
  postalCode: string;
}) => ({
  country: fields.country,
  province: null,
  city: fields.city ?? null,
  postalCode: fields.postalCode,
  areaCoarse: null,
});

function reading(url: string, timeZone: string): LiveRegistrationReading {
  return {
    sourceUrl: url,
    checkedAt: NOW,
    reader: 'ai',
    status: 'verified',
    timeZone,
    dates: [
      {
        kind: 'general_open',
        date: OPEN,
        time: '07:00',
        evidence: ['Registration opens March 4, 2027 at 7:00 a.m.'],
      },
    ],
    partialDates: [],
  };
}

function lookupFor(host: string, url: string, timeZone: string): CityLookupDeps {
  const site: OfficialSite = {
    status: 'found',
    host,
    website: `https://${host}/`,
    source: 'wikidata:test',
    referenced: true,
  };
  const read: RegistrationReader = async () => reading(url, timeZone);
  return {
    officialSite: async () => site,
    search: async (place) => ({
      outcome: 'pages',
      municipality: place.city,
      urls: [url],
    }),
    read,
    siteSearch: null,
  };
}

const PLACES = [
  {
    name: 'Boise',
    row: row({ country: 'United States', postalCode: '83702' }),
    town: 'Boise',
    region: 'Idaho',
    country: 'United States',
    host: 'cityofboise.org',
    url: 'https://www.cityofboise.org/departments/parks-and-recreation/registration/',
    zone: 'America/Boise',
  },
  {
    name: 'Moncton',
    row: row({ country: 'Canada', postalCode: 'E1C' }),
    town: 'Moncton',
    region: 'New Brunswick',
    country: 'Canada',
    host: 'moncton.ca',
    url: 'https://www.moncton.ca/recreation/registration',
    zone: 'America/Moncton',
  },
  {
    name: 'Kelowna',
    row: row({ country: 'Canada', postalCode: 'V1Y' }),
    town: 'Kelowna',
    region: 'British Columbia',
    country: 'Canada',
    host: 'kelowna.ca',
    url: 'https://www.kelowna.ca/parks-recreation/registration',
    zone: 'America/Vancouver',
  },
  {
    name: 'Halton Hills',
    row: row({ country: 'Canada', city: 'Halton Hills', postalCode: 'L0P' }),
    town: 'Halton Hills',
    region: '',
    country: 'Canada',
    host: 'haltonhills.ca',
    url: 'https://www.haltonhills.ca/recreation/registration',
    zone: 'America/Toronto',
  },
] as const;

describe('answerRegistration — a parent anywhere in the US or Canada', () => {
  it.each(PLACES)(
    'writes $name from the live page, and the GTA hint does not gate it',
    async (place) => {
      const seen: Array<Readonly<Record<string, string>>> = [];
      const answer = await answerRegistration({
        row: place.row,
        cycleLabel: CYCLE,
        now: NOW,
        lookup: lookupFor(place.host, place.url, place.zone),
        write: async (facts) => {
          seen.push(facts);
          return `Spring registration in ${facts.town} opens ${facts.date}.`;
        },
      });

      expect(curatedTownHint(place.row.postalCode)).toBeNull();
      expect(seen).toEqual([
        {
          town: place.town,
          region: place.region,
          country: place.country,
          cycle: CYCLE,
          date: OPEN,
          time: '07:00',
          sourceUrl: place.url,
          lookup: 'open',
          detail: '',
        },
      ]);
      expect(answer).toEqual({
        status: 'written',
        text: `Spring registration in ${place.town} opens ${OPEN}.`,
        facts: seen[0],
      });
      expect(JSON.stringify(answer)).not.toMatch(/not covered/i);
    },
  );

  it('asks the writer when a rural code names no single town, and looks nothing up', async () => {
    let lookedUp = false;
    const answer = await answerRegistration({
      row: row({ country: 'Canada', postalCode: 'L0P' }),
      cycleLabel: CYCLE,
      now: NOW,
      lookup: {
        officialSite: async () => {
          lookedUp = true;
          return { status: 'not_found', reason: 'no_entry' };
        },
        search: async () => {
          lookedUp = true;
          return { outcome: 'none', reason: 'no_results' };
        },
        read: async () => {
          lookedUp = true;
          throw new Error('no page');
        },
        siteSearch: null,
      },
      write: async (facts) => `Which town in ${facts.detail}?`,
    });

    expect(lookedUp).toBe(false);
    expect(answer).toMatchObject({
      status: 'written',
      text: 'Which town in ambiguous?',
      facts: { lookup: 'needs_a_town', detail: 'ambiguous', town: '' },
    });
    expect(JSON.stringify(answer)).not.toMatch(/not covered/i);
  });

  it('sends nothing when the writer returns nothing', async () => {
    const answer = await answerRegistration({
      row: row({ country: 'United States', postalCode: '83702' }),
      cycleLabel: CYCLE,
      now: NOW,
      lookup: lookupFor(
        'cityofboise.org',
        'https://www.cityofboise.org/departments/parks-and-recreation/registration/',
        'America/Boise',
      ),
      write: async () => null,
    });
    expect(answer.status).toBe('unwritten');
    expect(answer).not.toHaveProperty('text');
  });
});
