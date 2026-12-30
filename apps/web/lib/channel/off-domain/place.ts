import { type Database, schema } from '@hale/db';
import { postalCountryOf } from '@hale/types';
import { recordCorrections } from '@hale/worker/memory-context';
import { and, eq } from 'drizzle-orm';
import type { HealthPlace } from '../health-line';
import { timezoneForIntakePostal } from '../intake/postal-zone';
import type { FamilyPlace, PlaceUnknown } from './answer';

/**
 * Where a family is, as the off-topic search may be told it: a city and a country, or a
 * named reason there is none (founder, 2026-10-12; see answer.ts).
 *
 * THE FAMILY'S OWN ROWS ARE THE ONLY SOURCE, AND NONE OF THEIR TEXT LEAVES. A stored
 * city, province and country are free text (location-input.ts only trims them), so none
 * is ever sent as stored. Every name that leaves is one checked in beside this file: the
 * country is the name fixed below for the table the row's country selects, and the city
 * is a place name from that table (postal-cities/README.md). A stored city is used only
 * when it IS one of those names, compared without case or accents, and what is sent is
 * the table's spelling of it. Otherwise it is ignored, and the city is the one the
 * family's postal area belongs to. A family that arrived by text has a country and a
 * postal code and no city (intake never asks for one), so that is the usual path. It is
 * geography, checked in, with no network call and no model behind it.
 *
 * THE PROVINCE OR STATE GOES ONLY WITH A CITY NAME THAT NEEDS IT (Sloane, 2026-10-12):
 * one the table has in more than one province or state, so that "Windsor, Canada" is two
 * places. It is the table's name for the one the postal area is in. For a row with a city
 * and no postal area, the stored province only CHOOSES among the table's names for the
 * places that share the city's, by name or postal abbreviation; it is never sent as
 * stored, and when it chooses none the city is not guessed.
 *
 * WHERE THEY ARE NOW, NOT WHERE HOME IS. A family can keep more than one saved area and
 * make one of them active (family-areas.ts). When there is an active one it is the place,
 * read by these same rules with the family's country, and the home row is not used
 * beside it: an active area that cannot be named is not swapped for another city.
 *
 * NOTHING HERE GUESSES. The table is the one for the country ON THE ROW, never picked
 * from the shape of the code; a country that is not on the row is never inferred, and one
 * with no table says so. An area the table could not reduce to one municipality is
 * `ambiguous` (it covers more than one town) or `unmapped`.
 *
 * `area_coarse` is not reliably a postal area: for a family with no postal code it holds
 * a city or a neighbourhood name, and for a US family the first three digits of the ZIP.
 * It is read only as a code of the row's country, so neither can come back out as a city.
 *
 * The postal code and the area never leave this function. It returns two or three names
 * from the tables, or a reason.
 */

type PostalCountry = 'CA' | 'US';

interface PostalTable {
  /** Every area the source has, sorted. */
  codes: string[];
  cities: string[];
  /** Beside `codes`: an index into `cities`, or one of the two reasons below. */
  cityOf: number[];
  /** Every province or state, by name, and beside it the postal abbreviation of each. */
  regions: string[];
  regionCodes: string[];
  /** Beside `codes`: an index into `regions`, or -1 where the source names none. */
  regionOf: number[];
  /** The place names found in more than one province or state, by index into `cities`,
   * and beside each the `regions` it is found in. */
  sharedCities: number[];
  sharedRegions: number[][];
}

/** `cityOf` values, as postal-cities/build.mjs writes them. */
const AMBIGUOUS = -1;

/** The country as the search is told it. */
const COUNTRY_NAME: Record<PostalCountry, string> = { CA: 'Canada', US: 'United States' };

/** The part of a postal code the table is keyed by: a Canadian forward sortation area, a
 * five-digit US ZIP. */
const AREA_OF: Record<PostalCountry, RegExp> = {
  CA: /^([a-z]\d[a-z])(?:[ -]?\d[a-z]\d)?$/i,
  US: /^(\d{5})(?:-\d{4})?$/,
};

/** Canada Post's 18 first letters. `W1A` is a London outward code and is not an FSA. */
const CANADA_POST_FIRST = /^[ABCEGHJ-NPRSTVXY]/i;

/**
 * A postal token Hale can place in Canada or the US, using the same area patterns as
 * the off-domain tables. The country is chosen by shape: the two patterns do not overlap.
 * Anything else (a UK postcode, a neighbourhood name) is null — the caller asks the
 * model to say so, and does not guess a country.
 */
export function matchPostalToken(raw: string): {
  country: PostalCountry;
  countryName: string;
  /** FSA, or ZIP5. The key the postal-city table is indexed by. */
  areaKey: string;
  /** Full code when the parent gave one; null for a bare FSA. */
  postalCode: string | null;
} | null {
  const token = raw.trim();
  if (!token) return null;
  const us = AREA_OF.US.exec(token);
  if (us?.[1]) {
    return {
      country: 'US',
      countryName: COUNTRY_NAME.US,
      areaKey: us[1],
      postalCode: token.toUpperCase(),
    };
  }
  if (!CANADA_POST_FIRST.test(token)) return null;
  const ca = AREA_OF.CA.exec(token);
  if (!ca?.[1]) return null;
  const fsa = ca[1].toUpperCase();
  const rest = token.slice(ca[1].length).replace(/[\s-]/g, '');
  const ldu = rest.length === 3 ? rest.toUpperCase() : null;
  return {
    country: 'CA',
    countryName: COUNTRY_NAME.CA,
    areaKey: fsa,
    postalCode: ldu ? `${fsa} ${ldu}` : null,
  };
}

/**
 * LOADED WHEN FIRST NEEDED, and only the one country's: a turn that is dark, or whose
 * question does not turn on where the family is, never opens either file, and neither
 * does a row with no stored city and no postal area to look up. The module system keeps
 * what it loaded.
 */
const TABLES: Record<PostalCountry, () => Promise<PostalTable>> = {
  CA: async () => (await import('./postal-cities/ca.json')).default,
  US: async () => (await import('./postal-cities/us.json')).default,
};

/**
 * The province a Canadian postal token is in, by the table's own name (VIL-589: the
 * health line differs by province). Null for a US or other token, which opens no table:
 * nothing Hale says by state differs, and the US file is the large one. Null too for an
 * FSA the table does not have. Never a guess.
 */
export async function provinceOfPostal(raw: string): Promise<string | null> {
  const matched = matchPostalToken(raw);
  if (matched?.country !== 'CA') return null;
  const table = await TABLES.CA();
  return table.regions[table.regionOf[table.codes.indexOf(matched.areaKey)] ?? -1] ?? null;
}

/**
 * The country a Canadian or US postal token is in, and the table's name for its province
 * or state (VIL-592: the intake searches look for that country's sources). Null for a
 * token that is neither; the province or state is null for an area the table does not
 * have. Never a guess, and the code itself is not returned.
 */
export async function regionOfPostal(
  raw: string,
): Promise<{ countryName: string; provinceOrState: string | null } | null> {
  const matched = matchPostalToken(raw);
  if (matched === null) return null;
  const table = await TABLES[matched.country]();
  const region = table.regionOf[table.codes.indexOf(matched.areaKey)];
  return {
    countryName: matched.countryName,
    provinceOrState: region === undefined ? null : (table.regions[region] ?? null),
  };
}

function stored(value: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** A name as it is compared: without case, accents or doubled spaces. Apostrophes
 * are the ASCII one, so a curly apostrophe matches the table. */
function folded(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[’‘]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Periods are not part of the name. "St John's" and "St. John's" are one place. */
function nameKey(name: string): string {
  return folded(name).replace(/\./g, '').replace(/\s+/g, ' ').trim();
}

/** St./Ste./Mt./Ft. beside the spelled-out form. Apostrophes stay, so "St. John's"
 * does not become "Saint Johns". */
function expandedKey(name: string): string {
  return nameKey(name)
    .replace(/\bst\b/g, 'saint')
    .replace(/\bste\b/g, 'sainte')
    .replace(/\bmt\b/g, 'mount')
    .replace(/\bft\b/g, 'fort')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The table's row for a name. An exact fold wins, then a match with the periods
 * removed, then St/Saint (and Ste, Mt, Ft) when that spelling is only one city.
 * Two different cities that share an expanded spelling are not collapsed.
 *
 * Indexed once per table. A cold-start text is scanned as every window of up to
 * four words, and each window used to walk both country files.
 */
interface CityNameIndex {
  exact: Map<string, number>;
  periods: Map<string, number[]>;
  expanded: Map<string, number[]>;
}

const cityNameIndexes = new WeakMap<PostalTable, CityNameIndex>();

function pushName(map: Map<string, number[]>, key: string, index: number): void {
  const list = map.get(key);
  if (list) list.push(index);
  else map.set(key, [index]);
}

function cityNameIndex(table: PostalTable): CityNameIndex {
  const cached = cityNameIndexes.get(table);
  if (cached) return cached;
  const exact = new Map<string, number>();
  const periods = new Map<string, number[]>();
  const expanded = new Map<string, number[]>();
  for (let index = 0; index < table.cities.length; index++) {
    const entry = table.cities[index];
    if (entry === undefined) continue;
    const exactKey = folded(entry);
    if (!exact.has(exactKey)) exact.set(exactKey, index);
    pushName(periods, nameKey(entry), index);
    pushName(expanded, expandedKey(entry), index);
  }
  const built = { exact, periods, expanded };
  cityNameIndexes.set(table, built);
  return built;
}

function cityIndex(table: PostalTable, name: string): number {
  const names = cityNameIndex(table);
  const exactHit = names.exact.get(folded(name));
  if (exactHit !== undefined) return exactHit;
  const periodHits = names.periods.get(nameKey(name));
  if (periodHits?.length === 1) return periodHits[0] ?? -1;
  const expandedHits = names.expanded.get(expandedKey(name));
  if (expandedHits?.length === 1) return expandedHits[0] ?? -1;
  return -1;
}

/**
 * Names the postal-city table does not have, each one municipality the table does
 * have. L0P is `cityOf: -1` (more than one town), so the code alone stays
 * ambiguous. The hamlet name is what resolves, and only when it is not already a
 * city in the table.
 */
const HAMLETS: readonly { name: string; city: string; region: string }[] = [
  { name: 'Palgrave', city: 'Caledon', region: 'Ontario' },
  { name: 'Alton', city: 'Caledon', region: 'Ontario' },
  { name: 'Belfountain', city: 'Caledon', region: 'Ontario' },
  { name: 'Terra Cotta', city: 'Caledon', region: 'Ontario' },
  { name: 'Cheltenham', city: 'Caledon', region: 'Ontario' },
  { name: 'Inglewood', city: 'Caledon', region: 'Ontario' },
  { name: 'Cataract', city: 'Caledon', region: 'Ontario' },
  { name: 'Caledon East', city: 'Caledon', region: 'Ontario' },
  { name: 'Caledon Village', city: 'Caledon', region: 'Ontario' },
  { name: 'Campbellville', city: 'Milton', region: 'Ontario' },
  { name: 'Brookville', city: 'Milton', region: 'Ontario' },
  { name: 'Moffat', city: 'Milton', region: 'Ontario' },
  { name: 'Kilbride', city: 'Burlington', region: 'Ontario' },
  { name: 'Norval', city: 'Halton Hills', region: 'Ontario' },
  { name: 'Limehouse', city: 'Halton Hills', region: 'Ontario' },
  { name: 'Glen Williams', city: 'Halton Hills', region: 'Ontario' },
  { name: 'Ballinafad', city: 'Halton Hills', region: 'Ontario' },
];

function hamletOf(
  country: PostalCountry,
  name: string,
): { city: string; region: string } | undefined {
  if (country !== 'CA') return undefined;
  const key = nameKey(name);
  return HAMLETS.find((hamlet) => nameKey(hamlet.name) === key);
}

const unknown = (reason: PlaceUnknown): FamilyPlace => ({ status: 'unknown', reason });

/** The columns a place read may see. `country` / `province` are the discovery pair;
 * `countryCode` / `provinceOrState` are the older pair. Either may be missing. */
export interface PlaceColumns {
  country: string | null;
  province: string | null;
  city: string | null;
  postalCode: string | null;
  areaCoarse: string | null;
  countryCode?: string | null;
  provinceOrState?: string | null;
}

/** A city, a postal code, or a coarse area. The default `country_code` of CA is not one. */
function hasRealLocation(family: PlaceColumns): boolean {
  return (
    stored(family.city) !== null ||
    stored(family.postalCode) !== null ||
    stored(family.areaCoarse) !== null
  );
}

/**
 * Discovery columns win. When they are empty, the older pair fills in, but only
 * once the row also has a city or another real location: `country_code` defaults
 * to CA on every family, and that default is not a place.
 */
export function placeColumnsOf(family: PlaceColumns): {
  country: string | null;
  province: string | null;
  city: string | null;
  postalCode: string | null;
  areaCoarse: string | null;
} {
  const located = hasRealLocation(family);
  return {
    country: stored(family.country) ?? (located ? stored(family.countryCode ?? null) : null),
    province: stored(family.province) ?? (located ? stored(family.provinceOrState ?? null) : null),
    city: family.city,
    postalCode: family.postalCode,
    areaCoarse: family.areaCoarse,
  };
}

/** The regions the table has this place name in, when it has it in more than one. */
function sharedAmong(table: PostalTable, cityAt: number): number[] | undefined {
  return table.sharedRegions[table.sharedCities.indexOf(cityAt)];
}

/** The province or state a stored value names, by name or postal abbreviation, as an
 * index into the table's own. -1 when it names none, or nothing is stored. */
function regionNamed(table: PostalTable, value: string | null): number {
  if (value === null) return -1;
  const asStored = folded(value);
  const byName = table.regions.findIndex((region) => folded(region) === asStored);
  return byName !== -1
    ? byName
    : table.regionCodes.findIndex((code) => code.toLowerCase() === asStored);
}

export async function placeOf(family: PlaceColumns): Promise<FamilyPlace> {
  const row = placeColumnsOf(family);
  const storedCountry = stored(row.country);
  if (storedCountry === null) return unknown('no_country');
  const postalCountry = postalCountryOf(storedCountry);
  if (postalCountry === undefined) return unknown('unsupported_country');
  const country = COUNTRY_NAME[postalCountry];

  const storedCity = stored(row.city);
  if (storedCity !== null) {
    const table = await TABLES[postalCountry]();
    let cityAt = cityIndex(table, storedCity);
    let regionHint = stored(row.province);
    if (cityAt === -1) {
      const hamlet = hamletOf(postalCountry, storedCity);
      if (hamlet) {
        const hinted = stored(row.province);
        const given = regionNamed(table, hinted);
        const home = regionNamed(table, hamlet.region);
        if (hinted === null || given === home) {
          cityAt = cityIndex(table, hamlet.city);
          regionHint = hamlet.region;
        }
      }
    }
    const named = table.cities[cityAt];
    if (named !== undefined) {
      const among = sharedAmong(table, cityAt);
      if (among === undefined) return { status: 'known', city: named, country };
      const regionAt = regionNamed(table, regionHint);
      const provinceOrState = among.includes(regionAt) ? table.regions[regionAt] : undefined;
      if (provinceOrState !== undefined) {
        return { status: 'known', city: named, provinceOrState, country };
      }
      // A name more than one province has, and the row does not say which: the postal
      // area decides, below.
    }
  }

  const postal = stored(row.postalCode) ?? stored(row.areaCoarse);
  if (postal === null) return unknown('no_postal');
  const area = AREA_OF[postalCountry].exec(postal)?.[1]?.toUpperCase();
  if (area === undefined) return unknown('unmapped');

  const table = await TABLES[postalCountry]();
  const areaAt = table.codes.indexOf(area);
  const cityAt = table.cityOf[areaAt];
  if (cityAt === AMBIGUOUS) return unknown('ambiguous');
  const town = cityAt === undefined ? undefined : table.cities[cityAt];
  if (cityAt === undefined || town === undefined) return unknown('unmapped');
  if (sharedAmong(table, cityAt) === undefined) return { status: 'known', city: town, country };
  const provinceOrState = table.regions[table.regionOf[areaAt] ?? -1];
  // A shared name in an area whose province the source does not give names two places.
  if (provinceOrState === undefined) return unknown('ambiguous');
  return { status: 'known', city: town, provinceOrState, country };
}

/** A city the postal table has in one country, spelled as the table spells it. */
export interface NamedCity {
  city: string;
  provinceOrState: string | null;
  /**
   * Areas (FSA or ZIP5) in this city and region. When those areas span more than
   * one time zone, only the city centre's zone is kept: the zone most of the
   * areas are in. A tie keeps every area and {@link NamedCity.timeZone} is null.
   */
  areaKeys: string[];
  /** The zone of the city centre, or null when the areas do not agree and none leads. */
  timeZone: string | null;
}

/**
 * The zone most of a city's areas are in, and the areas in that zone. One zone is
 * the centre. A tie is not guessed: every area is kept and the zone is null.
 * UTC is a table miss, not a zone of the city.
 */
function centreOf(
  country: PostalCountry,
  areaKeys: string[],
): { zone: string | null; keys: string[] } {
  const byZone = new Map<string, string[]>();
  for (const key of areaKeys) {
    const zone = timezoneForIntakePostal(country, key);
    if (zone === 'UTC') continue;
    const list = byZone.get(zone);
    if (list === undefined) byZone.set(zone, [key]);
    else list.push(key);
  }
  if (byZone.size === 0) return { zone: null, keys: areaKeys };
  if (byZone.size === 1) {
    const only = [...byZone.entries()][0];
    if (only === undefined) return { zone: null, keys: areaKeys };
    return { zone: only[0], keys: only[1] };
  }
  let bestZone: string | null = null;
  let bestCount = -1;
  let tie = false;
  for (const [zone, keys] of byZone) {
    if (keys.length > bestCount) {
      bestZone = zone;
      bestCount = keys.length;
      tie = false;
    } else if (keys.length === bestCount) {
      tie = true;
    }
  }
  if (tie || bestZone === null) return { zone: null, keys: areaKeys };
  return { zone: bestZone, keys: byZone.get(bestZone) ?? areaKeys };
}

function namedAt(
  table: PostalTable,
  country: PostalCountry,
  cityAt: number,
  region: string | null,
): NamedCity | null {
  const named = table.cities[cityAt];
  if (named === undefined) return null;
  const hinted = stored(region);
  const givenRegion = regionNamed(table, hinted);
  if (hinted !== null && givenRegion === -1) return null;
  const among = sharedAmong(table, cityAt);
  if (among !== undefined && !among.includes(givenRegion)) return null;
  const areaKeys: string[] = [];
  const regions = new Set<number>();
  for (let index = 0; index < table.codes.length; index++) {
    if (table.cityOf[index] !== cityAt) continue;
    const areaRegion = table.regionOf[index] ?? -1;
    if (givenRegion !== -1 && areaRegion !== givenRegion) continue;
    const code = table.codes[index];
    if (code !== undefined) areaKeys.push(code);
    if (areaRegion >= 0) regions.add(areaRegion);
  }
  // A unique city whose areas are not in the named region is not that region.
  // A shared name can be in the province with no area pointing at it yet
  // (Brighton, Ontario): the shared-region index is what says so.
  if (among === undefined && hinted !== null && areaKeys.length === 0) return null;
  const centre = centreOf(country, areaKeys);
  const onlyRegion = regions.size === 1 ? [...regions][0] : undefined;
  const provinceOrState =
    givenRegion >= 0
      ? (table.regions[givenRegion] ?? null)
      : (table.regions[onlyRegion ?? -1] ?? null);
  return { city: named, provinceOrState, areaKeys: centre.keys, timeZone: centre.zone };
}

/**
 * The table's city for a name the parent already gave as its own field, in the
 * country they named. A name more than one province or state has is returned only
 * when `region` picks one of them. A region that is not this city's region does
 * not match, even when the name is unique here: the hint wins, and this country
 * is not a guess. Null when the table has no such place.
 *
 * The other country's table is not consulted. A caller that does not know the
 * country uses {@link resolveNamedCity}, which asks when the name exists in both.
 *
 * `city` must be the table's own name. Accents fold, so Montréal and Montreal
 * are one place. A translation is not mapped: `多伦多` and `Londres` resolve to
 * nothing. The model that fills `city` sends the English table name.
 */
export async function cityInCountry(
  country: PostalCountry,
  city: string,
  region: string | null,
): Promise<NamedCity | null> {
  const name = stored(city);
  if (name === null) return null;
  const table = await TABLES[country]();
  const direct = cityIndex(table, name);
  if (direct !== -1) return namedAt(table, country, direct, region);
  const hamlet = hamletOf(country, name);
  if (!hamlet) return null;
  const hinted = stored(region);
  if (hinted !== null) {
    const given = regionNamed(table, hinted);
    const home = regionNamed(table, hamlet.region);
    if (given === -1 || given !== home) return null;
  }
  const cityAt = cityIndex(table, hamlet.city);
  if (cityAt === -1) return null;
  return namedAt(table, country, cityAt, hamlet.region);
}

export type NamedCityResolution =
  | { status: 'known'; country: PostalCountry; named: NamedCity }
  | { status: 'unknown'; reason: 'ambiguous' | 'unmapped' };

/** Whether this country's table has the name, ignoring which region. */
async function nameInCountry(
  country: PostalCountry,
  city: string,
): Promise<'unique' | 'shared' | 'absent'> {
  const table = await TABLES[country]();
  const cityAt = cityIndex(table, city);
  if (cityAt === -1) return hamletOf(country, city) ? 'unique' : 'absent';
  return sharedAmong(table, cityAt) === undefined ? 'unique' : 'shared';
}

/**
 * A city named without a postal code, in Canada or the US or both.
 *
 * An explicit region wins: London plus Kentucky is London, Kentucky, and London
 * plus Ontario is London, Ontario. With no region, a name the census lists as
 * one place of 10,000 or more, in one country and one province or state, is
 * that place. Toronto is Toronto, Ontario; a smaller Toronto elsewhere does
 * not make it a question. London and Kingston stay `ambiguous`: the census
 * lists each more than once. A name the census does not list, shared inside
 * the only country that has it, is `ambiguous` too. A name unique in one
 * country and absent from the other is that city (Boise, and Leo, Indiana).
 * Nothing is translated.
 */
export async function resolveNamedCity(input: {
  city: string;
  region: string | null;
  country: PostalCountry | null;
}): Promise<NamedCityResolution> {
  const countries: PostalCountry[] = input.country === null ? ['CA', 'US'] : [input.country];
  if (stored(input.region) !== null) {
    const hits: { country: PostalCountry; named: NamedCity }[] = [];
    for (const country of countries) {
      const named = await cityInCountry(country, input.city, input.region);
      if (named) hits.push({ country, named });
    }
    const only = hits[0];
    if (hits.length === 1 && only !== undefined) return { status: 'known', ...only };
    return { status: 'unknown', reason: hits.length === 0 ? 'unmapped' : 'ambiguous' };
  }
  const large = await soleLargeCensusPlace(input.city);
  if (large && (input.country === null || input.country === large.country)) {
    const named = await cityInCountry(large.country, large.city, large.region);
    if (named) return { status: 'known', country: large.country, named };
  }
  const present: { country: PostalCountry; kind: 'unique' | 'shared' }[] = [];
  for (const country of countries) {
    const kind = await nameInCountry(country, input.city);
    if (kind !== 'absent') present.push({ country, kind });
  }
  const only = present[0];
  if (present.length !== 1 || only === undefined || only.kind === 'shared') {
    return { status: 'unknown', reason: present.length === 0 ? 'unmapped' : 'ambiguous' };
  }
  const named = await cityInCountry(only.country, input.city, null);
  if (!named) return { status: 'unknown', reason: 'ambiguous' };
  return { status: 'known', country: only.country, named };
}

/**
 * {@link placeOf}, with the province or state ALWAYS named where the postal area gives
 * one — the activity find's grain (VIL-590), where "Seattle, Washington" is a better
 * search than "Seattle". The off-topic search keeps {@link placeOf}'s narrower rule.
 * The region is the one the table has for the area the city was read from, and is left
 * off when the city came from a stored name the area does not belong to.
 */
export async function searchPlaceOf(family: Parameters<typeof placeOf>[0]): Promise<FamilyPlace> {
  const place = await placeOf(family);
  if (place.status !== 'known' || place.provinceOrState !== undefined) return place;
  const row = placeColumnsOf(family);
  const postalCountry = row.country === null ? undefined : postalCountryOf(row.country);
  const postal = stored(row.postalCode) ?? stored(row.areaCoarse);
  if (postalCountry === undefined || postal === null) return place;
  const area = AREA_OF[postalCountry].exec(postal)?.[1]?.toUpperCase();
  if (area === undefined) return place;
  const table = await TABLES[postalCountry]();
  const areaAt = table.codes.indexOf(area);
  if (table.cities[table.cityOf[areaAt] ?? -1] !== place.city) return place;
  const provinceOrState = table.regions[table.regionOf[areaAt] ?? -1];
  return provinceOrState === undefined ? place : { ...place, provinceOrState };
}

/**
 * A place name the search may be told, and the nearest larger place to send instead
 * when fewer than 10,000 people live there. `city` is null when no place of 10,000 or
 * more in the same province or state is within the cap: the province or state is sent
 * on its own. `cityProvince` is set only when the nearest place's name is more than
 * one place.
 */
interface VillageInstead {
  region: string;
  city: string | null;
  cityProvince: string | null;
}

type CoarsenRow = [string, string, string | null, string | null];
type LargeRow = [string, string];

interface CoarsenIndex {
  byNameRegion: Map<string, VillageInstead>;
  byName: Map<string, VillageInstead[]>;
}

interface LargePlace {
  city: string;
  region: string;
}

interface LargeIndex {
  byNameRegion: Set<string>;
  byName: Map<string, number>;
  places: Map<string, LargePlace[]>;
}

interface PlaceLists {
  small: CoarsenIndex;
  large: LargeIndex;
}

/** Opened only when a search is about to be told a place the sanitizer read as
 * sensitive. One file for both countries; the module system keeps it. */
let coarsenLoaded: Promise<Record<PostalCountry, PlaceLists>> | null = null;

function indexCoarsen(rows: readonly CoarsenRow[]): CoarsenIndex {
  const byNameRegion = new Map<string, VillageInstead>();
  const byName = new Map<string, VillageInstead[]>();
  for (const [name, region, city, cityProvince] of rows) {
    const entry: VillageInstead = { region, city, cityProvince };
    byNameRegion.set(`${folded(name)}\t${folded(region)}`, entry);
    const key = folded(name);
    const list = byName.get(key);
    if (list === undefined) byName.set(key, [entry]);
    else list.push(entry);
  }
  return { byNameRegion, byName };
}

function indexLarge(rows: readonly LargeRow[]): LargeIndex {
  const byNameRegion = new Set<string>();
  const byName = new Map<string, number>();
  const places = new Map<string, LargePlace[]>();
  for (const [name, region] of rows) {
    byNameRegion.add(`${folded(name)}\t${folded(region)}`);
    const key = folded(name);
    byName.set(key, (byName.get(key) ?? 0) + 1);
    const place = { city: name, region };
    const list = places.get(key);
    if (list === undefined) places.set(key, [place]);
    else list.push(place);
  }
  return { byNameRegion, byName, places };
}

/**
 * The one census place of 10,000 or more with this name. One country and one
 * province or state, or null. London, Kingston, Austin and Madison are null
 * because the census lists each more than once. Leo is null because the census
 * does not list it. Toronto and Halifax are the one large place each name has.
 * The postal tables are not consulted, and nothing is translated.
 */
export async function soleLargeCensusPlace(city: string): Promise<{
  country: PostalCountry;
  city: string;
  region: string;
} | null> {
  const name = stored(city);
  if (name === null) return null;
  const key = folded(name);
  const lists = await loadCoarsen();
  const hits: { country: PostalCountry; city: string; region: string }[] = [];
  for (const country of ['CA', 'US'] as const) {
    for (const place of lists[country].large.places.get(key) ?? []) {
      hits.push({ country, city: place.city, region: place.region });
    }
  }
  const only = hits[0];
  if (hits.length !== 1 || only === undefined) return null;
  return only;
}

function loadCoarsen(): Promise<Record<PostalCountry, PlaceLists>> {
  coarsenLoaded ??= import('./postal-cities/coarsen.json').then((file) => {
    const data = file.default as unknown as {
      large: { CA: LargeRow[]; US: LargeRow[] };
      CA: CoarsenRow[];
      US: CoarsenRow[];
    };
    return {
      CA: { small: indexCoarsen(data.CA), large: indexLarge(data.large.CA) },
      US: { small: indexCoarsen(data.US), large: indexLarge(data.large.US) },
    };
  });
  return coarsenLoaded;
}

/**
 * The place a sensitive search may be told. {@link placeOf} names the municipality the
 * family's area belongs to, and this is the step in front of the search (answer.ts):
 * a place of fewer than 10,000 people is not that place.
 *
 * WHICH NAMES MAY BE SENT is the allowlist in coarsen.json (`large`), built by
 * postal-cities/coarsen.mjs from the 2021 Census of Population (Statistics Canada table
 * 98-10-0002) and the 2020 Census (P.L. 94-171). A name is on it only when that census
 * shows 10,000 or more people for it in that province or state, after Saint/St.,
 * Sainte/Ste., Mount/Mt., Fort/Ft., Mc X/McX, and period and hyphen spellings are
 * treated as one name. Every other name is coarsened. Addison, Illinois is on the list.
 *
 * WHAT IS SENT INSTEAD is the nearest place of 10,000 or more in that same province or
 * state, within the cap the file records, or the province or state alone when there is
 * none. That place's own province or state goes with it only when its name is more than
 * one place, the same rule as {@link placeOf}. A small name that belongs to more than
 * one province or state, on a place that does not say which, is sent as the country alone.
 *
 * ONLY WHEN ASKED. The caller decides, and only an explicit not-sensitive reading asks
 * for the place as {@link placeOf} read it. This file stays unopened until then.
 */
export async function coarsenPlace(
  place: { city?: string; provinceOrState?: string; country: string },
  sensitive: boolean,
): Promise<{ city?: string; provinceOrState?: string; country: string }> {
  if (!sensitive) return place;
  const city = place.city;
  if (city === undefined) return place;
  const country = postalCountryOf(place.country);
  if (country === undefined) return place;
  const index = (await loadCoarsen())[country];
  const name = folded(city);
  const region = place.provinceOrState === undefined ? null : folded(place.provinceOrState);
  const asRead = () => place;
  const coarsened = (chosen: VillageInstead) => {
    if (chosen.city !== null) {
      return {
        city: chosen.city,
        ...(chosen.cityProvince !== null ? { provinceOrState: chosen.cityProvince } : {}),
        country: place.country,
      };
    }
    return { provinceOrState: chosen.region, country: place.country };
  };
  if (region !== null) {
    if (index.large.byNameRegion.has(`${name}\t${region}`)) return asRead();
    const chosen = index.small.byNameRegion.get(`${name}\t${region}`);
    if (chosen !== undefined) return coarsened(chosen);
    // Not proven to have 10,000 people: the province or state, not the name.
    return { provinceOrState: place.provinceOrState, country: place.country };
  }
  const largeCount = index.large.byName.get(name) ?? 0;
  const matches = index.small.byName.get(name) ?? [];
  const only = matches[0];
  if (largeCount > 0 && matches.length === 0) return asRead();
  if (matches.length === 1 && largeCount === 0 && only !== undefined) return coarsened(only);
  return { country: place.country };
}

/**
 * Where a family is for the health line (VIL-589): the country on the row, and for Canada
 * the province its postal area is in. A stored province counts only when it is the
 * table's own name or abbreviation, and only when no postal area names one. A US
 * family carries no state: nothing Hale says by state differs. Null when the row has no
 * country Hale has a table for. Never a guess, and nothing from it leaves as stored.
 */
export async function healthPlaceOf(family: {
  country: string | null;
  province: string | null;
  postalCode: string | null;
  areaCoarse: string | null;
  city?: string | null;
  countryCode?: string | null;
  provinceOrState?: string | null;
}): Promise<HealthPlace | null> {
  const row = placeColumnsOf({
    country: family.country,
    province: family.province,
    city: family.city ?? null,
    postalCode: family.postalCode,
    areaCoarse: family.areaCoarse,
    countryCode: family.countryCode,
    provinceOrState: family.provinceOrState,
  });
  const storedCountry = stored(row.country);
  const country = storedCountry === null ? undefined : postalCountryOf(storedCountry);
  if (country === undefined) return null;
  if (country === 'US') return { country, provinceOrState: null };
  const postal = stored(row.postalCode) ?? stored(row.areaCoarse);
  const fromPostal = postal === null ? null : await provinceOfPostal(postal);
  if (fromPostal !== null) return { country, provinceOrState: fromPostal };
  const table = await TABLES.CA();
  return {
    country,
    provinceOrState: table.regions[regionNamed(table, stored(row.province))] ?? null,
  };
}

/** The columns {@link placeOf} and {@link healthPlaceOf} read: the active saved area's,
 * with the family's country, or the home row's when there is no active area. */
export async function readPlaceRow(database: Database, familyId: string, now: Date = new Date()) {
  const [active] = await database
    .select({
      province: schema.familyAreas.province,
      city: schema.familyAreas.city,
      postalCode: schema.familyAreas.postalCode,
    })
    .from(schema.familyAreas)
    .where(and(eq(schema.familyAreas.familyId, familyId), eq(schema.familyAreas.isActive, true)))
    .limit(1);
  const [family] = await database
    .select({
      country: schema.families.country,
      province: schema.families.province,
      city: schema.families.city,
      postalCode: schema.families.postalCode,
      areaCoarse: schema.families.areaCoarse,
      countryCode: schema.families.countryCode,
      provinceOrState: schema.families.provinceOrState,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  if (!family) throw new Error('off-domain place: no family row');
  const home = placeColumnsOf(family);
  // The parent said where they live after the record was last written (VIL-519): that is
  // where they are now, but only when what they said IS a place name in the table for the
  // family's country, sent in the table's spelling. Any other text is the parent's own words
  // (a street, a child's name): it stays out of every place read and rides only in the
  // teen-filtered memory facts, and the stored record stands.
  const corrected = await tableCityNamed(
    home.country,
    placeText((await recordCorrections(database, familyId, now)).place?.factValue),
  );
  if (corrected !== null) {
    return {
      country: home.country,
      province: null,
      city: corrected,
      postalCode: null,
      areaCoarse: null,
    };
  }
  if (!active) return home;
  // The active area is the place. Its own province stays, even when empty: the home
  // province is not borrowed for a city the family said they are in now. Country still
  // comes from the family row, with the same older-column fallback as the home read.
  return placeColumnsOf({
    country: family.country,
    countryCode: family.countryCode,
    province: active.province,
    city: active.city,
    postalCode: active.postalCode,
    areaCoarse: null,
  });
}

async function tableCityNamed(country: string | null, text: string | null): Promise<string | null> {
  const postalCountry = country === null ? undefined : postalCountryOf(country);
  if (postalCountry === undefined || text === null) return null;
  const asSaid = folded(text);
  const table = await TABLES[postalCountry]();
  return table.cities.find((city) => folded(city) === asSaid) ?? null;
}

function placeText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  for (const key of ['city', 'text', 'summary', 'value']) {
    const field = fields[key];
    if (typeof field === 'string' && field.trim()) return field.trim();
  }
  return null;
}

/**
 * Reads what {@link placeOf} needs and no other column: the family's country, and the
 * city, province and postal code of its active saved area, or of its home row when it has
 * no active area.
 */
export async function readFamilyPlace(database: Database, familyId: string): Promise<FamilyPlace> {
  return placeOf(await readPlaceRow(database, familyId));
}

/** The health line's place for this family, read like {@link readFamilyPlace}. */
export async function readHealthPlace(
  database: Database,
  familyId: string,
): Promise<HealthPlace | null> {
  return healthPlaceOf(await readPlaceRow(database, familyId));
}
