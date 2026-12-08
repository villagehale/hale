import { describe, expect, it } from 'vitest';
import { watchedRegistrationPages } from '../discovery-targets';
import type { LiveRegistrationReading } from '../live-reading';
import type { RegistrationReader, RegistrationTarget } from '../read';
import type { SiteSearch, SiteSearchAnswer } from '../site-search';
import {
  type CityLookupDeps,
  lookupCityRegistration,
  readCycleLabel,
  readWatchedCityPages,
} from './lookup';
import type { OfficialSite } from './official-site';
import type { OwnCity } from './place';
import type { PageSearch } from './search';

/**
 * The lookup's own decisions: which page's reading wins, and which "no" a city gets. The
 * reader is a scripted port here; what it reads off a real page is the reader's tests
 * and the registration evals (hard rule #8).
 */

const NOW = new Date('2026-11-12T15:00:00Z');
const NORTH_YORK: OwnCity = {
  city: 'Toronto',
  provinceOrState: 'Ontario',
  country: 'Canada',
  district: 'north_york',
  residencyKnown: true,
};
const A = 'https://www.toronto.ca/explore-enjoy/parks-recreation/register/';
const B = 'https://www.toronto.ca/news/winter-registration/';

const source = (url: string) => ({ sourceUrl: url, checkedAt: NOW, reader: 'ai' as const });

const verified = (url: string, kinds: Array<'preview' | 'unclassified_open'>) =>
  ({
    ...source(url),
    status: 'verified',
    timeZone: 'America/Toronto',
    dates: kinds.map((kind) => ({
      kind,
      date: kind === 'preview' ? '2026-11-17' : '2026-12-09',
      time: kind === 'preview' ? null : '07:00',
      evidence: [
        'Wednesday, December 9, 7 a.m.',
        'Winter Recreation: North York and Scarborough Wednesday, December 9, 7 a.m.',
      ],
    })),
    partialDates: [],
  }) satisfies LiveRegistrationReading;

const TORONTO_SITE: OfficialSite = {
  status: 'found',
  host: 'toronto.ca',
  website: 'https://www.toronto.ca/',
  source: 'wikidata:Q172',
  referenced: true,
};

function deps(
  search: PageSearch,
  readings: Record<string, LiveRegistrationReading>,
  asked: RegistrationTarget[] = [],
  site: OfficialSite = TORONTO_SITE,
  searched: string[] = [],
  siteSearch: SiteSearch | null = null,
  portals?: CityLookupDeps['portals'],
): CityLookupDeps {
  const read: RegistrationReader = async (target) => {
    asked.push(target);
    const reading = readings[target.sourceUrl];
    if (!reading) throw new Error(`no scripted reading for ${target.sourceUrl}`);
    return reading;
  };
  return {
    officialSite: async () => site,
    search: async (place) => {
      searched.push(place.city);
      return search;
    },
    read,
    siteSearch,
    ...(portals ? { portals } : {}),
  };
}

const pages = (urls: string[]): PageSearch => ({
  outcome: 'pages',
  municipality: 'City of Toronto',
  urls,
});

describe('lookupCityRegistration', () => {
  it("asks the reader for the family's own district morning, on the city's own page", async () => {
    const asked: RegistrationTarget[] = [];
    const found = await lookupCityRegistration(
      deps(pages([A]), { [A]: verified(A, ['unclassified_open']) }, asked),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({
      status: 'verified',
      municipality: 'City of Toronto',
      sourceUrl: A,
    });
    expect(asked).toEqual([
      {
        municipality: 'City of Toronto',
        programDomain: 'rec_program',
        cycleLabel: 'Winter 2027 (north york)',
        sourceUrl: A,
      },
    ]);
  });

  it('takes the first page that verifies an opening; a preview alone is not one', async () => {
    const found = await lookupCityRegistration(
      deps(pages([A, B]), {
        [A]: verified(A, ['preview']),
        [B]: verified(B, ['preview', 'unclassified_open']),
      }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found.status === 'verified' && found.sourceUrl).toBe(B);
  });

  it('says not published when a page answered that the season is not out', async () => {
    const found = await lookupCityRegistration(
      deps(pages([A, B]), {
        [A]: { ...source(A), status: 'unverified', reason: 'announced_later', partialDates: [] },
        [B]: { ...source(B), status: 'unreadable', reason: 'http_status' },
      }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toEqual({
      status: 'not_found',
      reason: 'not_published',
      municipality: 'City of Toronto',
      tried: [
        { url: A, outcome: 'unverified:announced_later' },
        { url: B, outcome: 'unreadable:http_status' },
      ],
    });
  });

  it('names a page that prints the opening without its year, never a guessed year', async () => {
    const found = await lookupCityRegistration(
      deps(pages([A, B]), {
        [A]: {
          ...source(A),
          status: 'unverified',
          reason: 'incomplete_date',
          partialDates: [{ kind: 'unclassified_open', quote: 'Wednesday, December 9, 7 a.m.' }],
        },
        [B]: { ...source(B), status: 'unverified', reason: 'announced_later', partialDates: [] },
      }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'not_found', reason: 'date_without_year' });
  });

  it('says unreadable when no page could be read or verified, never "not published"', async () => {
    const found = await lookupCityRegistration(
      deps(pages([A]), {
        [A]: { ...source(A), status: 'unverified', reason: 'uncorroborated', partialDates: [] },
      }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'not_found', reason: 'unreadable' });
  });

  it('names pages that answered with no opening for this family apart from "not published"', async () => {
    const found = await lookupCityRegistration(
      deps(pages([A, B]), {
        [A]: verified(A, ['preview']),
        [B]: {
          ...source(B),
          status: 'unverified',
          reason: 'different_cycle_only',
          partialDates: [],
        },
      }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'not_found', reason: 'no_opening_for_family' });
  });

  it('asks again later when the search or the reader did not finish', async () => {
    const failed = await lookupCityRegistration(
      deps({ outcome: 'failed', reason: 'search_failed:APIError' }, {}),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(failed).toEqual({ status: 'retry', reason: 'search_failed:APIError' });

    const busy = await lookupCityRegistration(
      deps(pages([A]), { [A]: { ...source(A), status: 'busy', reason: 'host_busy' } }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(busy).toEqual({ status: 'retry', reason: 'reader_busy' });
  });

  it('reads the watched register page when the site is unreferenced and the search names nothing', async () => {
    const asked: RegistrationTarget[] = [];
    const [register] = watchedRegistrationPages('toronto', 'Winter 2027');
    if (!register) throw new Error('toronto winter watch');
    const unreferenced: OfficialSite = { ...TORONTO_SITE, referenced: false };
    const found = await lookupCityRegistration(
      deps(
        { outcome: 'none', reason: 'not_this_place' },
        { [register]: verified(register, ['unclassified_open']) },
        asked,
        unreferenced,
      ),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'verified', sourceUrl: register });
    expect(asked.map((target) => target.sourceUrl)).toEqual([register]);
  });

  it('re-reads the watched register page without asking Wikidata whether the site is referenced', async () => {
    const asked: RegistrationTarget[] = [];
    const [register] = watchedRegistrationPages('toronto', 'Winter 2027');
    if (!register) throw new Error('toronto winter watch');
    const found = await readWatchedCityPages(
      deps(
        { outcome: 'none', reason: 'not_this_place' },
        { [register]: verified(register, ['unclassified_open']) },
        asked,
        { ...TORONTO_SITE, referenced: false },
      ),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'verified', sourceUrl: register });
    expect(asked.map((target) => target.sourceUrl)).toEqual([register]);
  });

  it('reads the watched register page when the search names no official page', async () => {
    const asked: RegistrationTarget[] = [];
    const [register] = watchedRegistrationPages('toronto', 'Winter 2027');
    if (!register) throw new Error('toronto winter watch');
    const found = await lookupCityRegistration(
      deps(
        { outcome: 'none', reason: 'not_this_place' },
        { [register]: verified(register, ['unclassified_open']) },
        asked,
      ),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'verified', sourceUrl: register });
    expect(asked.map((target) => target.sourceUrl)).toEqual([register]);
  });
});

describe("a page with no opening for this family's district", () => {
  it('is read past, so the page that names the district wins', async () => {
    const early = {
      ...verified(A, ['unclassified_open']),
      dates: [
        {
          kind: 'resident_open' as const,
          date: '2026-12-01',
          time: '07:00',
          evidence: [
            'Early registration begins Tuesday, December 1, at 7 a.m. for eligible residents',
          ],
        },
      ],
    };
    const district = {
      ...verified(B, ['unclassified_open']),
      dates: [
        {
          kind: 'unclassified_open' as const,
          date: '2026-12-09',
          time: '07:00',
          evidence: ['Winter Recreation: North York and Scarborough Wednesday, December 9, 7 a.m.'],
        },
      ],
    };
    const found = await lookupCityRegistration(
      deps(pages([A, B]), { [A]: early, [B]: district }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'verified', sourceUrl: B });
  });
});

describe('a page read that did not finish', () => {
  it('a timeout, network error, server error or failed extraction is asked again, never "not found"', async () => {
    for (const reason of [
      'timeout',
      'network_error',
      'http_server_error',
      'extract_failed',
    ] as const) {
      const found = await lookupCityRegistration(
        deps(pages([A, B]), {
          [A]: { ...source(A), status: 'unreadable', reason },
          [B]: { ...source(B), status: 'unverified', reason: 'announced_later', partialDates: [] },
        }),
        NORTH_YORK,
        'Winter 2027',
        NOW,
      );
      expect({ reason, found }).toEqual({
        reason,
        found: { status: 'retry', reason: `page_unread:${reason}` },
      });
    }
  });

  it('a page that refuses for good (a 4xx) is still a named "not found"', async () => {
    const found = await lookupCityRegistration(
      deps(pages([A]), { [A]: { ...source(A), status: 'unreadable', reason: 'http_status' } }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'not_found', reason: 'unreadable' });
  });
});

describe("the city's official site", () => {
  const NEWS =
    'https://nowtoronto.com/news/torontonians-can-now-register-for-winter-recreation-and-march-break-programs-including-swimming-skating-and-camps/';
  const COUNCILLOR = 'https://www.councillorpaulafletcher.ca/fall-and-winter-recreation-programs';
  const AGGREGATOR = 'https://sporting.ca/toronto/registration-dates';
  const MAYOR =
    'https://www.mayoroliviachow.ca/city_of_toronto_announces_early_registration_for_older_adult_winter_programs_opens_tomorrow';

  it('reads only the pages on it, and names the ones it refused', async () => {
    const asked: RegistrationTarget[] = [];
    const found = await lookupCityRegistration(
      deps(pages([NEWS, AGGREGATOR, A]), { [A]: verified(A, ['unclassified_open']) }, asked),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'verified', sourceUrl: A });
    expect(asked.map((target) => target.sourceUrl)).toEqual([A]);
  });

  it('a search that named only pages off the site still reads the watched register page', async () => {
    const asked: RegistrationTarget[] = [];
    const [register] = watchedRegistrationPages('toronto', 'Winter 2027');
    if (!register) throw new Error('toronto winter watch');
    const found = await lookupCityRegistration(
      deps(
        pages([NEWS, COUNCILLOR, AGGREGATOR, MAYOR]),
        { [register]: verified(register, ['unclassified_open']) },
        asked,
      ),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'verified', sourceUrl: register });
    expect(asked.map((target) => target.sourceUrl)).toEqual([register]);
  });

  it('a city whose official site cannot be established is not searched', async () => {
    const searched: string[] = [];
    const found = await lookupCityRegistration(
      deps(pages([A]), {}, [], { status: 'not_found', reason: 'ambiguous' }, searched),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toEqual({
      status: 'not_found',
      reason: 'no_official_site',
      municipality: null,
      tried: [],
    });
    expect(searched).toEqual([]);
  });

  it('a source that did not answer is asked again', async () => {
    const found = await lookupCityRegistration(
      deps(pages([A]), {}, [], { status: 'retry', reason: 'source_failed:TypeError' }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toEqual({ status: 'retry', reason: 'official_site:source_failed:TypeError' });
  });
});

describe("lookupCityRegistration with the official site's own search (VIL-826)", () => {
  const C = 'https://www.toronto.ca/explore-enjoy/recreation/winter-dates/';
  const D = 'https://www.toronto.ca/explore-enjoy/recreation/fees/';
  const OFF_SITE = 'https://toronto.example.com/register/';
  const later = (url: string) =>
    ({
      ...source(url),
      status: 'unverified',
      reason: 'no_dates_for_cycle',
      partialDates: [],
    }) satisfies LiveRegistrationReading;
  const notOutYet = (url: string) =>
    ({
      ...source(url),
      status: 'unverified',
      reason: 'announced_later',
      partialDates: [],
    }) satisfies LiveRegistrationReading;

  type Ask = { candidates: readonly string[]; query: string };
  /** The asker as a scripted port. It answers what it is scripted to, even a page that
   * was never a candidate: the lookup itself must not read one. */
  function scriptedSearch(answer: SiteSearchAnswer, asks: Ask[] = []): SiteSearch {
    return async (candidates, query) => {
      asks.push({ candidates, query });
      return answer;
    };
  }
  const answered = (first: string, ...rest: string[]): SiteSearchAnswer => ({
    outcome: 'answered',
    via: 'homepage_meta',
    pages: [first, ...rest],
  });

  async function reads(
    urls: string[],
    siteSearch: SiteSearch | null,
    readings: Record<string, LiveRegistrationReading>,
  ) {
    const asked: RegistrationTarget[] = [];
    const found = await lookupCityRegistration(
      deps(pages(urls), readings, asked, TORONTO_SITE, [], siteSearch),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    return { found, read: asked.map((target) => target.sourceUrl) };
  }

  it("with no asker (the flag off) the pages are read in the search's order", async () => {
    const { found, read } = await reads([A, B, C], null, {
      [A]: later(A),
      [B]: later(B),
      [C]: verified(C, ['unclassified_open']),
    });
    expect(found).toMatchObject({ status: 'verified', sourceUrl: C });
    expect(read).toEqual([A, B, C]);
  });

  it('asks once, about the official pages only, with the season and no place', async () => {
    const asks: Ask[] = [];
    await reads([A, OFF_SITE, B], scriptedSearch(answered(B), asks), {
      [A]: later(A),
      [B]: verified(B, ['unclassified_open']),
    });
    expect(asks).toEqual([
      { candidates: [A, B], query: 'Winter 2027 recreation program registration dates' },
    ]);
  });

  it('reads the page the site named first, and no other once it verifies', async () => {
    const { found, read } = await reads([A, B, C], scriptedSearch(answered(C)), {
      [A]: later(A),
      [B]: later(B),
      [C]: verified(C, ['unclassified_open']),
    });
    expect(found).toMatchObject({
      status: 'verified',
      municipality: 'City of Toronto',
      sourceUrl: C,
    });
    expect(read).toEqual([C]);
  });

  it("goes on to the search's other pages when the named page states no opening", async () => {
    const { found, read } = await reads([A, B, C], scriptedSearch(answered(C)), {
      [C]: later(C),
      [A]: later(A),
      [B]: verified(B, ['unclassified_open']),
    });
    expect(found).toMatchObject({ status: 'verified', sourceUrl: B });
    expect(read).toEqual([C, A, B]);
  });

  it('reads the named pages in the order the site gave, then the rest, each once', async () => {
    const { found, read } = await reads([A, B, C], scriptedSearch(answered(C, B, C)), {
      [A]: later(A),
      [B]: later(B),
      [C]: later(C),
    });
    expect(found).toMatchObject({ status: 'not_found', reason: 'no_opening_for_family' });
    expect(read).toEqual([C, B, A]);
  });

  it('never reads a page the search did not find on the official site, whoever names it', async () => {
    const { found, read } = await reads([A, B], scriptedSearch(answered(D, OFF_SITE, B)), {
      [A]: later(A),
      [B]: later(B),
    });
    expect(found).toMatchObject({ status: 'not_found', reason: 'no_opening_for_family' });
    expect(read).toEqual([B, A]);
  });

  it("every page the search gave is still read: a named page takes no other page's place", async () => {
    const { found, read } = await reads([A, B, C], scriptedSearch(answered(D, C)), {
      [A]: later(A),
      [B]: later(B),
      [C]: later(C),
    });
    expect(found).toMatchObject({
      tried: [
        { url: C, outcome: 'unverified:no_dates_for_cycle' },
        { url: A, outcome: 'unverified:no_dates_for_cycle' },
        { url: B, outcome: 'unverified:no_dates_for_cycle' },
      ],
    });
    expect(read).toEqual([C, A, B]);
  });

  it('"not out yet" is said only by a page the search found, never by one the site alone named', async () => {
    // The scripted reader would answer "announced later" for D, were it ever read.
    const named = await reads([A], scriptedSearch(answered(D)), {
      [D]: notOutYet(D),
      [A]: later(A),
    });
    expect(named.found).toMatchObject({ status: 'not_found', reason: 'no_opening_for_family' });
    expect(named.read).toEqual([A]);
    const found = await reads([A, D], scriptedSearch(answered(D)), {
      [D]: notOutYet(D),
      [A]: later(A),
    });
    expect(found.found).toMatchObject({ status: 'not_found', reason: 'not_published' });
    expect(found.read).toEqual([D, A]);
  });

  it.each(['missing', 'timeout', 'wrong_type', 'endpoint_other_host', 'no_page_named'] as const)(
    "an answer that is %s leaves the search's own order",
    async (reason) => {
      const { found, read } = await reads([A, B], scriptedSearch({ outcome: 'unusable', reason }), {
        [A]: later(A),
        [B]: verified(B, ['unclassified_open']),
      });
      expect(found).toMatchObject({ status: 'verified', sourceUrl: B });
      expect(read).toEqual([A, B]);
    },
  );

  it('is not asked before the official site is corroborated and has a page', async () => {
    const asks: Ask[] = [];
    const siteSearch = scriptedSearch(answered(C), asks);
    const unreferenced: OfficialSite = { ...TORONTO_SITE, referenced: false };
    const uncorroborated = await lookupCityRegistration(
      deps(pages([OFF_SITE]), {}, [], unreferenced, [], siteSearch),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(uncorroborated).toMatchObject({ reason: 'official_site_unconfirmed' });
    const watched = Object.fromEntries(
      watchedRegistrationPages('toronto', 'Winter 2027').map((url) => [
        url,
        {
          ...source(url),
          status: 'unverified' as const,
          reason: 'no_dates_for_cycle' as const,
          partialDates: [],
        },
      ]),
    );
    const noPage = await lookupCityRegistration(
      deps(pages([OFF_SITE]), watched, [], TORONTO_SITE, [], siteSearch),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(noPage).toMatchObject({ reason: 'no_opening_for_family' });
    expect(asks).toEqual([]);
  });
});

describe('a portal the official site links', () => {
  const PORTAL =
    'https://townofmilton.perfectmind.com/SocialSite/MemberRegistration/GetLoginPageCustomContent?locationId=';
  const OFF = 'https://other.example/register';

  it('reads the portal and does not search when the site is already referenced', async () => {
    const searched: string[] = [];
    const found = await lookupCityRegistration(
      deps(
        pages([A]),
        { [PORTAL]: verified(PORTAL, ['unclassified_open']) },
        [],
        TORONTO_SITE,
        searched,
        null,
        async () => {
          expect(searched).toEqual([]);
          return [PORTAL];
        },
      ),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({
      status: 'verified',
      sourceUrl: PORTAL,
      municipality: 'Toronto',
    });
    expect(searched).toEqual([]);
  });

  it('still searches when the portal page states no opening for this season', async () => {
    const searched: string[] = [];
    const quiet = {
      ...source(PORTAL),
      status: 'unverified',
      reason: 'no_dates_for_cycle',
      partialDates: [],
    } satisfies LiveRegistrationReading;
    const found = await lookupCityRegistration(
      deps(
        pages([A]),
        { [PORTAL]: quiet, [A]: verified(A, ['unclassified_open']) },
        [],
        TORONTO_SITE,
        searched,
        null,
        async () => [PORTAL],
      ),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(searched).toEqual(['Toronto']);
    expect(found).toMatchObject({ status: 'verified', sourceUrl: A });
  });

  it('does not open a portal on a site the search has not corroborated', async () => {
    let calls = 0;
    const unreferenced: OfficialSite = { ...TORONTO_SITE, referenced: false };
    const found = await lookupCityRegistration(
      deps(pages([OFF]), {}, [], unreferenced, [], null, async () => {
        calls += 1;
        return [PORTAL];
      }),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ reason: 'official_site_unconfirmed' });
    expect(calls).toBe(0);
  });

  it('reads the portal once the search corroborates an unreferenced site', async () => {
    const searched: string[] = [];
    const unreferenced: OfficialSite = { ...TORONTO_SITE, referenced: false };
    const found = await lookupCityRegistration(
      deps(
        pages([A]),
        {
          [PORTAL]: verified(PORTAL, ['unclassified_open']),
          [A]: verified(A, ['unclassified_open']),
        },
        [],
        unreferenced,
        searched,
        null,
        async () => {
          expect(searched).toEqual(['Toronto']);
          return [PORTAL];
        },
      ),
      NORTH_YORK,
      'Winter 2027',
      NOW,
    );
    expect(found).toMatchObject({ status: 'verified', sourceUrl: PORTAL });
  });
});

describe('readCycleLabel', () => {
  it('names a Toronto district, and nothing elsewhere', () => {
    expect(readCycleLabel({ district: 'toronto_east_york' }, 'Winter 2027')).toBe(
      'Winter 2027 (toronto east york)',
    );
    expect(readCycleLabel({ district: null }, 'Winter 2027')).toBe('Winter 2027');
  });
});
