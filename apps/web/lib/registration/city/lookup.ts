import { verifyOfficialHost } from '~/lib/official-host';
import { watchedRegistrationPages } from '../discovery-targets';
import type { LiveRegistrationReading, VerifiedRegistrationReading } from '../live-reading';
import { municipalitySlug } from '../live-window';
import type { RegistrationReader, RegistrationTarget } from '../read';
import type { SiteSearch } from '../site-search';
import { type OfficialSite, onOfficialSite } from './official-site';
import { opensForSomeone } from './opening';
import type { CityPlace, OwnCity } from './place';
import type { PageSearch } from './search';

/**
 * VIL-684 · one city's registration opening for one season, looked up live: establish the
 * city's official site, then read a registration portal that site links (VIL-944)
 * before searching. The search keeps only pages on that site, and each page is read
 * with the VIL-423 reader. The first page that verifies an opening wins. Nothing here
 * guesses: a city whose page says "later", whose page refuses to be read, or that has
 * no official page Hale could find, is `not_found` with the reason named, and the
 * parent hears Hale does not know yet.
 *
 * A read that did not finish (a timeout, a network error, a server error, a model call
 * that failed, Hale out of fetch capacity) says nothing about the page: the lookup is a
 * `retry`, nothing is stored, and the next sweep asks again.
 */

export type CityNotFoundReason =
  /** The structured source names no single official website for this place. */
  | 'no_official_site'
  /** The source's one value for the site carries no reference, and the live search's top
   * result is not on its domain: nothing corroborates it (lib/official-host.ts). */
  | 'official_site_unconfirmed'
  /** The search named no page on the municipality's official site for this place. */
  | 'no_official_page'
  /** A page was read and said this season's opening is not out yet (announced later, not
   * published). The only answer that takes back a date Hale already had (sweep.ts). */
  | 'not_published'
  /** Pages answered, but none states an opening for any family here: only a preview,
   * another season, nothing for this season, or no date for this district. Not "later". */
  | 'no_opening_for_family'
  /** A page prints this season's opening without its year. The stale-year rule reads no
   * year a page does not state, so it is not a date yet (Toronto's table, 2026-11-12). */
  | 'date_without_year'
  /** Every page refused or failed to load, or its dates did not verify. */
  | 'unreadable'
  /** The page the known date came from is no longer on the city's official site as the
   * source now names it (a reverted edit), and no official page confirms a date. */
  | 'known_page_off_official_site';

export type CityLookup =
  | {
      status: 'verified';
      municipality: string;
      sourceUrl: string;
      reading: VerifiedRegistrationReading;
    }
  | {
      status: 'not_found';
      reason: CityNotFoundReason;
      municipality: string | null;
      /** Each page read and what the reader said, by name. Never page text. */
      tried: Array<{ url: string; outcome: string }>;
    }
  /** The search did not finish, or Hale was out of fetch capacity: ask again soon. */
  | { status: 'retry'; reason: string };

export interface CityLookupDeps {
  officialSite(place: CityPlace, now: Date): Promise<OfficialSite>;
  search(place: CityPlace, cycleLabel: string, today: string): Promise<PageSearch>;
  read: RegistrationReader;
  /** VIL-826 · the official site's own search for agents, asked which of the pages to
   * read first. Null while `SITE_AGENT_SEARCH_ENABLED` is off: the pages are read in the
   * search's order, as before. */
  siteSearch: SiteSearch | null;
  /** VIL-944 · login-content URLs linked from the official site. Read before the model
   * search, and only once that site is corroborated (a reference, or the search).
   * Absent on a caller that has no page fetch. */
  portals?(site: Extract<OfficialSite, { status: 'found' }>, place: CityPlace): Promise<string[]>;
}

/** What a city's own search is asked: the season and what Hale is looking for. No place
 * (the site is the place) and nothing about a family. */
export function siteSearchQuery(cycleLabel: string): string {
  return `${cycleLabel} recreation program registration dates`;
}

/**
 * VIL-826 · the pages to read, with the ones the official site's own search names first.
 * Its answer only orders the reading: every date still comes off a page, read by the
 * VIL-423 reader, and only a page the search already found on the official site is ever
 * read, whatever the answer names. An answer that cannot be used leaves the search's
 * order, so the lookup goes on as it would have.
 */
async function siteNamedFirst(
  siteSearch: SiteSearch,
  official: readonly string[],
  cycleLabel: string,
): Promise<string[]> {
  const answer = await siteSearch(official, siteSearchQuery(cycleLabel));
  if (answer.outcome !== 'answered') return [...official];
  const named = answer.pages.filter((page) => official.includes(page));
  return [...new Set([...named, ...official])];
}

/** The season as the reader is asked it. A Toronto district names its own morning, the
 * same label the catalog's district rows are read with. */
export function readCycleLabel(place: Pick<OwnCity, 'district'>, cycleLabel: string): string {
  return place.district ? `${cycleLabel} (${place.district.replaceAll('_', ' ')})` : cycleLabel;
}

function outcomeName(reading: LiveRegistrationReading): string {
  return 'reason' in reading ? `${reading.status}:${reading.reason}` : reading.status;
}

/** A page that answered, in so many words, that this season is not out yet. A page that
 * said nothing for the season, showed another season, or verified no date for this family
 * did not say "later": a reading with no date for this family is not evidence the date
 * is gone, so it is never this. */
export function pageSaysSeasonNotOut(reading: LiveRegistrationReading): boolean {
  return (
    reading.status === 'unverified' &&
    (reading.reason === 'announced_later' || reading.reason === 'not_published')
  );
}

/** A page that answered and stated no opening for this family, short of "later". */
function pageAnsweredWithoutOpening(reading: LiveRegistrationReading): boolean {
  if (reading.status === 'verified') return true;
  return (
    reading.status === 'unverified' &&
    (reading.reason === 'different_cycle_only' || reading.reason === 'no_dates_for_cycle')
  );
}

/** A read that did not finish: it says nothing about the page, so it is asked again. */
export function readDidNotFinish(reading: LiveRegistrationReading): boolean {
  if (reading.status === 'busy') return true;
  return (
    reading.status === 'unreadable' &&
    (reading.reason === 'timeout' ||
      reading.reason === 'network_error' ||
      reading.reason === 'http_server_error' ||
      reading.reason === 'extract_failed')
  );
}

/** The register pages this season is already watched on, and only while they sit on
 * the city's corroborated official site. A search that named news sites and nothing
 * on that site used to store `no_official_page` without opening the page. */
export function watchedOfficialPages(
  place: Pick<CityPlace, 'city'>,
  cycleLabel: string,
  site: Extract<OfficialSite, { status: 'found' }>,
): string[] {
  if (!site.referenced) return [];
  return watchedRegistrationPages(municipalitySlug(place.city), cycleLabel).filter((url) =>
    onOfficialSite(url, site),
  );
}

/** Re-read the pages the discovery list already watches. Null when this city has
 * none on its official site. A read that did not finish is a retry, not "no page". */
export async function readWatchedCityPages(
  deps: Pick<CityLookupDeps, 'read' | 'officialSite'>,
  place: CityPlace,
  cycleLabel: string,
  now: Date,
): Promise<CityLookup | null> {
  const site = await deps.officialSite(place, now);
  if (site.status === 'retry') return { status: 'retry', reason: `official_site:${site.reason}` };
  if (site.status !== 'found') return null;
  const urls = watchedOfficialPages(place, cycleLabel, site);
  if (urls.length === 0) return null;

  const tried: Array<{ url: string; outcome: string }> = [];
  let unfinished: string | null = null;
  let notYet = false;
  let noOpening = false;
  let noYear = false;
  for (const url of urls) {
    const reading = await readCityPage(
      deps.read,
      { place, cycleLabel, municipality: place.city, sourceUrl: url },
      now,
    );
    tried.push({ url, outcome: outcomeName(reading) });
    if (reading.status === 'verified' && opensForSomeone(reading, place)) {
      return { status: 'verified', municipality: place.city, sourceUrl: url, reading };
    }
    if (readDidNotFinish(reading)) {
      unfinished ??=
        reading.status === 'busy' || !('reason' in reading)
          ? 'reader_busy'
          : `page_unread:${reading.reason}`;
    } else if (pageSaysSeasonNotOut(reading)) notYet = true;
    else if (pageAnsweredWithoutOpening(reading)) noOpening = true;
    if (reading.status === 'unverified' && reading.reason === 'incomplete_date') noYear = true;
  }
  if (unfinished !== null) return { status: 'retry', reason: unfinished };
  return {
    status: 'not_found',
    reason: notFoundReason({ readSomething: true, noYear, notYet, noOpening }),
    municipality: place.city,
    tried,
  };
}

/** Re-read one known page: the cheap re-verify of a city whose page Hale already has. */
export async function readCityPage(
  read: RegistrationReader,
  input: { place: CityPlace; cycleLabel: string; municipality: string; sourceUrl: string },
  now: Date,
): Promise<LiveRegistrationReading> {
  const target: RegistrationTarget = {
    municipality: input.municipality,
    programDomain: 'rec_program',
    cycleLabel: readCycleLabel(input.place, input.cycleLabel),
    sourceUrl: input.sourceUrl,
  };
  return read(target, now);
}

function notFoundReason(flags: {
  readSomething: boolean;
  noYear: boolean;
  notYet: boolean;
  noOpening: boolean;
}): CityNotFoundReason {
  if (!flags.readSomething) return 'no_official_page';
  if (flags.noYear) return 'date_without_year';
  if (flags.notYet) return 'not_published';
  if (flags.noOpening) return 'no_opening_for_family';
  return 'unreadable';
}

export async function lookupCityRegistration(
  deps: CityLookupDeps,
  place: CityPlace,
  cycleLabel: string,
  now: Date,
): Promise<CityLookup> {
  const site = await deps.officialSite(place, now);
  if (site.status === 'retry') return { status: 'retry', reason: `official_site:${site.reason}` };
  if (site.status === 'not_found') {
    return { status: 'not_found', reason: 'no_official_site', municipality: null, tried: [] };
  }

  const tried: Array<{ url: string; outcome: string }> = [];
  let unfinished: string | null = null;
  let notYet = false;
  let noOpening = false;
  let noYear = false;

  const consider = async (
    url: string,
    municipality: string,
  ): Promise<Extract<CityLookup, { status: 'verified' }> | null> => {
    const reading = await readCityPage(
      deps.read,
      { place, cycleLabel, municipality, sourceUrl: url },
      now,
    );
    tried.push({ url, outcome: outcomeName(reading) });
    if (reading.status === 'verified' && opensForSomeone(reading, place)) {
      return { status: 'verified', municipality, sourceUrl: url, reading };
    }
    if (readDidNotFinish(reading)) {
      unfinished ??=
        reading.status === 'busy' || !('reason' in reading)
          ? 'reader_busy'
          : `page_unread:${reading.reason}`;
    }
    if (pageSaysSeasonNotOut(reading)) notYet = true;
    else if (pageAnsweredWithoutOpening(reading)) noOpening = true;
    if (reading.status === 'unverified' && reading.reason === 'incomplete_date') noYear = true;
    return null;
  };

  const fromPages = async (urls: readonly string[], municipality: string) => {
    for (const url of urls) {
      const won = await consider(url, municipality);
      if (won) return won;
    }
    return null;
  };

  // A search that names nothing on the official site is not "no page" while the
  // discovery list already watches one. Dec 7 stored no_official_page for Toronto
  // because the search's hits were off-site and the portal pass never opens the
  // register page, so the printed table was never read.
  const readWatchedIfUnread = async (
    municipality: string | null,
  ): Promise<Extract<CityLookup, { status: 'verified' }> | null> => {
    if (tried.some((row) => row.outcome !== 'not_official_site')) return null;
    const urls = watchedOfficialPages(place, cycleLabel, site).filter(
      (url) => !tried.some((row) => row.url === url),
    );
    if (urls.length === 0) return null;
    return fromPages(urls, municipality ?? place.city);
  };

  // A referenced site is already corroborated. Read the portal it links before the
  // model search, which is what runs out of time and hides a date the page printed.
  if (site.referenced && deps.portals) {
    const won = await fromPages(await deps.portals(site, place), place.city);
    if (won) return won;
  }

  const search = await deps.search(place, cycleLabel, now.toISOString().slice(0, 10));
  if (search.outcome === 'failed') return { status: 'retry', reason: search.reason };
  if (search.outcome === 'none') {
    const watched = await readWatchedIfUnread(null);
    if (watched) return watched;
    if (unfinished !== null) return { status: 'retry', reason: unfinished };
    const readSomething = tried.some((row) => row.outcome !== 'not_official_site');
    return {
      status: 'not_found',
      reason: notFoundReason({ readSomething, noYear, notYet, noOpening }),
      municipality: readSomething ? place.city : null,
      tried,
    };
  }
  const trust = verifyOfficialHost({
    host: site.host,
    referenced: site.referenced,
    topResultUrl: search.urls[0] ?? null,
  });
  if (!trust.trusted) {
    console.info(
      { reason: trust.reason, source: site.source },
      'own-city registration: official site not corroborated',
    );
    return {
      status: 'not_found',
      reason: 'official_site_unconfirmed',
      municipality: search.municipality,
      tried,
    };
  }

  // An unreferenced site is read only after the search corroborates the host.
  if (!site.referenced && deps.portals) {
    const won = await fromPages(await deps.portals(site, place), place.city);
    if (won) return won;
  }

  const official = search.urls.filter((url) => {
    const on = onOfficialSite(url, site);
    if (!on) tried.push({ url, outcome: 'not_official_site' });
    return on;
  });
  if (official.length === 0) {
    const watched = await readWatchedIfUnread(search.municipality);
    if (watched) return watched;
    if (unfinished !== null) return { status: 'retry', reason: unfinished };
    return {
      status: 'not_found',
      reason: notFoundReason({
        readSomething: tried.some((row) => row.outcome !== 'not_official_site'),
        noYear,
        notYet,
        noOpening,
      }),
      municipality: search.municipality,
      tried,
    };
  }
  const pages = deps.siteSearch
    ? await siteNamedFirst(deps.siteSearch, official, cycleLabel)
    : official;
  const won = await fromPages(pages, search.municipality);
  if (won) return won;
  if (unfinished !== null) return { status: 'retry', reason: unfinished };
  return {
    status: 'not_found',
    reason: notFoundReason({ readSomething: true, noYear, notYet, noOpening }),
    municipality: search.municipality,
    tried,
  };
}
