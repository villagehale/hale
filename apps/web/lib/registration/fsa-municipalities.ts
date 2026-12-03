import type { Municipality } from '@hale/db';

/**
 * VIL-236 · M1 — Forward Sortation Area (the first three characters of a postal code)
 * to municipality, for the GTA towns whose registration dates were read by hand.
 *
 * THIS TABLE IS A HINT (VIL-916). It never decides who is served. An empty result is
 * "no hint row": the registration answer looks the city up live, and village intros
 * pair by distance rather than by this list. A wrong entry would still misdate a
 * curated reminder, which is why the confidence bar below stays where it is.
 *
 * WHAT THE HINT REFUSES TO GUESS, deliberately, before extending this:
 *
 * 1. Toronto is a RULE, not a list. Canada Post assigns the entire M range to the City
 *    of Toronto with two non-residential exceptions (M7R and M0R are Canada Post
 *    facilities in Mississauga). An enumerated M list is easy to get subtly wrong —
 *    ours was missing four real Toronto FSAs on the first pass — so the rule is safer.
 *
 * 2. Rural L0* FSAs are UNLISTED. Each one spans four to six municipalities
 *    (L0P covers Halton Hills, Milton, Burlington, Caledon and Brampton; L0G covers
 *    Richmond Hill plus five York/Simcoe towns). A hint that picked one of them would
 *    hand a Milton family Halton Hills dates. The postal tables place a town the
 *    parent named; this list does not guess one. Each town below keeps only its urban
 *    FSA, and its rural communities have no hint row:
 *      L0G "Ontario Centre"  — Kettleby, King City, Nobleton, Schomberg (King);
 *          Holland Landing, Mount Albert, Queensville, River Drive Park, Sharon (East
 *          Gwillimbury); Oak Ridges, Lake Wilcox (Richmond Hill); plus Bradford, Beeton,
 *          Bond Head, Tottenham and Loretto, three towns this hint does not list.
 *      L0E "Lake Simcoe Southeast Shore" — Baldwin, Jackson's Point, Keswick, Pefferlaw,
 *          Roches Point, Sutton West, Willow Beach (Georgina); Zephyr (Uxbridge);
 *          Cannington (Brock, unlisted here).
 *      L0C "West Durham Region" — Goodwood, Leaskdale, Sandford, Udora, Uxbridge
 *          (Uxbridge); Greenbank, Seagrave (Scugog); Sunderland (Brock).
 *    So Nobleton, Sharon, Sutton West and Goodwood are heard by name (the rec-morning
 *    lane reads the town out of the text). Their rural code has no hint row.
 *
 * 3. Two Thornhill FSAs genuinely straddle a municipal boundary and are recorded as
 *    spanning both towns. Yonge Street is the line, but postal walks are not published
 *    at parcel level, so neither can be attributed with confidence. The matcher's
 *    response is to decline to claim residency rather than pick the likelier town.
 *
 * 4. The FSA's second character does NOT group by municipality — L4 alone spans
 *    Richmond Hill, Vaughan, Mississauga, Barrie, Keswick, Midland, Stouffville and
 *    Aurora. Any prefix-range shortcut here would be a bug; the table is explicit.
 *
 * 5. The source tabulates several FSAs under a COMMUNITY rather than its town, so a
 *    search for the town name returns nothing and the FSA looks unassigned. Georgetown
 *    (L7G) and Acton (L7J) are Halton Hills; Bolton (L7E), Caledon East and Caledon
 *    Village (L7C, L7K) are Caledon; Stouffville (L4A) is Whitchurch-Stouffville; King
 *    City (L7B) is King, Keswick (L4P) is Georgina, and Holland Landing / River Drive
 *    Park (L9N) is East Gwillimbury. Read the community names, not just the town ones.
 *
 * Sources: Canada Post's published FSA assignments as tabulated in
 * https://en.wikipedia.org/wiki/List_of_postal_codes_of_Canada:_L and
 * https://en.wikipedia.org/wiki/List_of_postal_codes_of_Canada:_M, spot-corroborated
 * against GeoNames for the disputed Thornhill codes. Verified 2026-07-30; Brampton,
 * Caledon, Ajax, Pickering, Whitby, Oshawa and Aurora added and verified 2026-08-12
 * against the same tables, with L7A (Brampton, not Caledon's adjacent Mayfield West)
 * and L7E (Bolton, Caledon's largest community) double-checked per-code. L4A added and
 * verified 2026-09-17 against the same L table, where it is tabulated under the
 * community name Stouffville rather than under the Town of Whitchurch-Stouffville.
 * Newmarket, King, East Gwillimbury, Georgina and Uxbridge added and verified
 * 2026-09-18 against the same table, each code read off its printed name and each town
 * searched for a second code (there is none — every entry below is a one-town FSA).
 */
export const FSA_MUNICIPALITIES: Readonly<Record<string, readonly Municipality[]>> = {
  // ── Markham ──
  L3P: ['markham'],
  L3R: ['markham'],
  L3S: ['markham'],
  L6B: ['markham'],
  L6C: ['markham'],
  L6E: ['markham'],
  L6G: ['markham'],

  // ── Vaughan ──
  L3L: ['vaughan'],
  L4H: ['vaughan'],
  L4K: ['vaughan'],
  L4L: ['vaughan'],
  L6A: ['vaughan'],

  // ── Thornhill: genuinely split on Yonge Street, so both towns, neither claimed ──
  L3T: ['markham', 'vaughan'],
  L4J: ['vaughan', 'markham'],

  // ── Richmond Hill ──
  L4B: ['richmond_hill'],
  L4C: ['richmond_hill'],
  L4E: ['richmond_hill'],
  L4S: ['richmond_hill'],

  // ── Mississauga ──
  L4T: ['mississauga'],
  L4V: ['mississauga'],
  L4W: ['mississauga'],
  L4X: ['mississauga'],
  L4Y: ['mississauga'],
  L4Z: ['mississauga'],
  L5A: ['mississauga'],
  L5B: ['mississauga'],
  L5C: ['mississauga'],
  L5E: ['mississauga'],
  L5G: ['mississauga'],
  L5H: ['mississauga'],
  L5J: ['mississauga'],
  L5K: ['mississauga'],
  L5L: ['mississauga'],
  L5M: ['mississauga'],
  L5N: ['mississauga'],
  L5P: ['mississauga'],
  L5R: ['mississauga'],
  L5S: ['mississauga'],
  L5T: ['mississauga'],
  L5V: ['mississauga'],
  L5W: ['mississauga'],

  // ── Oakville ──
  L6H: ['oakville'],
  L6J: ['oakville'],
  L6K: ['oakville'],
  L6L: ['oakville'],
  L6M: ['oakville'],

  // ── Burlington ──
  L7L: ['burlington'],
  L7M: ['burlington'],
  L7N: ['burlington'],
  L7P: ['burlington'],
  L7R: ['burlington'],
  L7S: ['burlington'],
  L7T: ['burlington'],

  // ── Halton Hills ──
  L7G: ['halton_hills'],
  L7J: ['halton_hills'],

  // ── Brampton ──
  L6P: ['brampton'],
  L6R: ['brampton'],
  L6S: ['brampton'],
  L6T: ['brampton'],
  L6V: ['brampton'],
  L6W: ['brampton'],
  L6X: ['brampton'],
  L6Y: ['brampton'],
  L6Z: ['brampton'],
  L7A: ['brampton'],

  // ── Caledon ──
  L7C: ['caledon'],
  L7E: ['caledon'],
  L7K: ['caledon'],

  // ── Ajax ──
  L1S: ['ajax'],
  L1T: ['ajax'],
  L1Z: ['ajax'],

  // ── Pickering ──
  L1V: ['pickering'],
  L1W: ['pickering'],
  L1X: ['pickering'],
  L1Y: ['pickering'],

  // ── Whitby ──
  L1M: ['whitby'],
  L1N: ['whitby'],
  L1P: ['whitby'],
  L1R: ['whitby'],

  // ── Oshawa ──
  L1G: ['oshawa'],
  L1H: ['oshawa'],
  L1J: ['oshawa'],
  L1K: ['oshawa'],
  L1L: ['oshawa'],

  // ── Aurora ──
  L4G: ['aurora'],

  // ── Whitchurch-Stouffville ──
  L4A: ['whitchurch_stouffville'],

  // ── Newmarket ──
  L3X: ['newmarket'],
  L3Y: ['newmarket'],

  // ── King: King City only. Nobleton, Schomberg and Kettleby are L0G (see limit 2) ──
  L7B: ['king'],

  // ── East Gwillimbury: Holland Landing only. Sharon, Mount Albert and Queensville are L0G ──
  L9N: ['east_gwillimbury'],

  // ── Georgina: Keswick only. Sutton West, Pefferlaw and Jackson's Point are L0E ──
  L4P: ['georgina'],

  // ── Uxbridge: the town only. Goodwood, Leaskdale, Sandford and Udora are L0C ──
  L9P: ['uxbridge'],
};

/** The two M FSAs that are Canada Post facilities in Mississauga, not Toronto. Nobody
 * lives at either, so they resolve to nothing rather than to a town. */
const NON_TORONTO_M_FSAS = new Set(['M0R', 'M7R']);

/**
 * The four areas Toronto Parks and Recreation registers by. The Fall 2026 release
 * opened Etobicoke with Toronto and East York on one morning and North York with
 * Scarborough on the next; the rows are per area so a later cycle can split the
 * pair without another migration.
 *
 * Names are the community-council areas, not the release's paired mornings.
 * `etobicoke_york` is the former cities of Etobicoke and York.
 */
export type TorontoDistrict = 'etobicoke_york' | 'north_york' | 'scarborough' | 'toronto_east_york';

/** The name the city page uses for a district. Former York registers with Etobicoke. */
export const TORONTO_DISTRICT_NAME: Record<TorontoDistrict, string> = {
  toronto_east_york: 'Toronto and East York',
  etobicoke_york: 'Etobicoke York',
  north_york: 'North York',
  scarborough: 'Scarborough',
};

/** The national postal table's name (off-domain/postal-cities) for the city every Toronto
 * FSA is in. It registers by district, on different mornings, so a family placed there
 * with no district of its own has no morning Hale can call theirs. */
export const DISTRICT_REGISTRATION_CITY = 'Toronto';

/**
 * FSA → district.
 *
 * Neighbourhood: https://en.wikipedia.org/wiki/List_of_postal_codes_of_Canada:_M
 * (read 2026-09-23, and again 2026-12-03). Former municipality, per delivery
 * code: the Service Canada postal-code file
 * (https://srv129.services.gc.ca/rbin/eng/postalcode.aspx, sampled 2026-12-03).
 * Which former city registers on which morning: the City of Toronto registration
 * page (https://www.toronto.ca/explore-enjoy/parks-recreation/program-activities/register-for-recreation-activities/,
 * read 2026-12-03). Winter recreation opens Tuesday December 8 at 7 a.m. for
 * Toronto, East York and Etobicoke, and Wednesday December 9 at 7 a.m. for
 * North York and Scarborough. The December 8 in-person list includes York
 * Recreation Centre, so former York is the December 8 morning (`etobicoke_york`).
 *
 * A Service Canada row that pairs a specific former city with TORONTO on the
 * same code is the amalgamation twin. The specific name decides that code.
 * TORONTO alone, EAST YORK, ETOBICOKE and YORK are December 8. NORTH YORK and
 * SCARBOROUGH are December 9. An FSA whose codes then fall on both mornings is
 * not given either one.
 *
 * The second letter is NOT a district. M4 is East York and old Toronto except
 * M4A (Victoria Village, North York). M6 is west Toronto and York except M6A
 * and M6L (North York). M9 is Etobicoke and York except M9L and M9M (North
 * York). An unassigned code (M1A, and the rest of the gaps in that table) is
 * absent here and resolves to no district — the matcher then keeps the
 * city-wide row rather than guessing a morning.
 */
const TORONTO_DISTRICT_FSAS: Readonly<Record<TorontoDistrict, readonly string[]>> = {
  scarborough: [
    'M1B',
    'M1C',
    'M1E',
    'M1G',
    'M1H',
    'M1J',
    'M1K',
    'M1L',
    'M1M',
    'M1N',
    'M1P',
    'M1R',
    'M1S',
    'M1T',
    'M1V',
    'M1W',
    'M1X',
  ],
  north_york: [
    'M2H',
    'M2J',
    'M2K',
    'M2L',
    'M2M',
    'M2N',
    'M2P',
    'M2R',
    'M3A',
    'M3B',
    'M3C',
    'M3H',
    'M3J',
    'M3K',
    'M3L',
    'M3M',
    'M3N',
    // Victoria Village. M4 otherwise is East York and old Toronto.
    'M4A',
    // Lawrence Manor and Maple Leaf. Glencairn (M6B) is split across mornings.
    'M6A',
    'M6L',
    // Humber Summit and Emery. M9 otherwise is Etobicoke and York.
    'M9L',
    'M9M',
  ],
  etobicoke_york: [
    'M8V',
    'M8W',
    'M8X',
    'M8Y',
    'M8Z',
    'M9A',
    'M9B',
    'M9C',
    'M9P',
    'M9R',
    'M9V',
    'M9W',
    // Former City of York. York and old Toronto are the same registration morning.
    // Caledonia-Fairbanks (M6E), Del Ray (M6M) and Weston (M9N) also contain
    // North York codes, so they are not in this list.
    'M6C',
    'M6N',
  ],
  toronto_east_york: [
    // East York. Leaside (M4G) also has North York codes, so it is not here.
    'M4B',
    'M4C',
    'M4H',
    'M4J',
    // East Toronto, including the Eastern Avenue business-reply enclave.
    'M4E',
    'M4K',
    'M4L',
    'M4M',
    'M7Y',
    // Central Toronto. Lawrence Park (M4N) and Roselawn (M5N) also have North York codes.
    'M4P',
    'M4R',
    'M4S',
    'M4T',
    'M4V',
    'M5P',
    'M5R',
    // Downtown, Queen's Park, and the Stn A post-office enclave.
    'M4W',
    'M4X',
    'M4Y',
    'M5A',
    'M5B',
    'M5C',
    'M5E',
    'M5G',
    'M5H',
    'M5J',
    'M5K',
    'M5L',
    'M5S',
    'M5T',
    'M5V',
    'M5W',
    'M5X',
    'M6G',
    'M7A',
    // West Toronto
    'M6H',
    'M6J',
    'M6K',
    'M6P',
    'M6R',
    'M6S',
  ],
};

/**
 * FSAs whose Service Canada codes fall on both registration mornings (sampled
 * 2026-12-03). A code that lists only TORONTO and a code that lists only NORTH
 * YORK are different mornings. One or two codes on the other morning is enough:
 * the FSA is what Hale has on file, and assigning the majority morning would
 * still hand the other codes the wrong day.
 *
 *   M4G Leaside — East York, except M4G 1H1 and M4G 1J1 which also name North York
 *   M4N Lawrence Park — Toronto-only codes and North York-only codes
 *   M5M Bedford Park — Toronto-only codes and North York-only codes
 *   M5N Roselawn — Toronto-only codes and North York-only codes
 *   M6B Glencairn — Toronto-only codes and North York-only codes
 *   M6E Caledonia-Fairbanks — York/Toronto, except M6E 3B2 which names North York
 *   M6M Del Ray / Mount Dennis — York/Toronto codes and North York-only codes
 *   M9N Weston — York codes and North York-only codes
 */
const AMBIGUOUS_TORONTO_FSAS = new Set(['M4G', 'M4N', 'M5M', 'M5N', 'M6B', 'M6E', 'M6M', 'M9N']);

const FSA_TORONTO_DISTRICT: ReadonlyMap<string, TorontoDistrict> = (() => {
  const map = new Map<string, TorontoDistrict>();
  for (const [district, fsas] of Object.entries(TORONTO_DISTRICT_FSAS) as [
    TorontoDistrict,
    readonly string[],
  ][]) {
    for (const fsa of fsas) {
      if (map.has(fsa)) {
        throw new Error(`FSA ${fsa} is listed under two Toronto districts`);
      }
      map.set(fsa, district);
    }
  }
  return map;
})();

export type TorontoDistrictLookup =
  | { status: 'resolved'; district: TorontoDistrict }
  | { status: 'ambiguous' }
  | { status: 'none' };

function fsaKey(fsa: string): string {
  return fsa.replace(/\s+/g, '').toUpperCase().slice(0, 3);
}

/**
 * The Toronto registration district a postal area names.
 *
 * `resolved` is one district. `ambiguous` is an FSA whose delivery codes fall on
 * both registration mornings, so neither morning is this family's. `none` is
 * not a Toronto neighbourhood code (including an unassigned M code). A full
 * postal code uses its FSA: the district is the area, not one retired delivery
 * unit.
 */
export function lookupTorontoDistrict(fsa: string): TorontoDistrictLookup {
  const key = fsaKey(fsa);
  if (!/^[A-Z]\d[A-Z]$/.test(key)) return { status: 'none' };
  if (AMBIGUOUS_TORONTO_FSAS.has(key)) return { status: 'ambiguous' };
  const district = FSA_TORONTO_DISTRICT.get(key);
  return district ? { status: 'resolved', district } : { status: 'none' };
}

/** The public name of a district slug, or null when the slug is not one. */
export function torontoDistrictName(district: string | null): string | null {
  if (
    district === 'toronto_east_york' ||
    district === 'etobicoke_york' ||
    district === 'north_york' ||
    district === 'scarborough'
  ) {
    return TORONTO_DISTRICT_NAME[district];
  }
  return null;
}

/**
 * The Toronto registration district a validated FSA belongs to, or null when it
 * does not name exactly one. Null covers an unassigned code and an FSA that
 * straddles two mornings. Callers that have to ask use `lookupTorontoDistrict`.
 */
export function districtForFsa(fsa: string): TorontoDistrict | null {
  const looked = lookupTorontoDistrict(fsa);
  return looked.status === 'resolved' ? looked.district : null;
}

/**
 * Every municipality the hint records for a validated FSA. Empty means no hint row,
 * never that the family is unserved. More than one entry means the FSA straddles a
 * boundary, and residency stays unconfirmed.
 */
export function municipalitiesForFsa(fsa: string): readonly Municipality[] {
  if (fsa.startsWith('M')) return NON_TORONTO_M_FSAS.has(fsa) ? [] : ['toronto'];
  return FSA_MUNICIPALITIES[fsa] ?? [];
}

/** The reverse index, over UNAMBIGUOUS entries only: an FSA recorded as straddling two
 * towns belongs to neither list, the same way `resolveFamilyOpen` declines to claim
 * residency for one. Toronto is absent by construction — it is a rule, not a list. */
const MUNICIPALITY_FSAS: ReadonlyMap<Municipality, readonly string[]> = (() => {
  const index = new Map<Municipality, string[]>();
  for (const [fsa, municipalities] of Object.entries(FSA_MUNICIPALITIES)) {
    if (municipalities.length !== 1) continue;
    const only = municipalities[0] as Municipality;
    const bucket = index.get(only);
    if (bucket) bucket.push(fsa);
    else index.set(only, [fsa]);
  }
  for (const bucket of index.values()) bucket.sort();
  return index;
})();

/**
 * Every FSA that resolves to this municipality alone — the inverse of
 * {@link municipalitiesForFsa}, and the width of the municipality on the map.
 *
 * EMPTY FOR TORONTO, and that is the table being honest rather than a gap: the entire M
 * range is Toronto (see limit 1), so there is no list to return and a caller that wants
 * a Toronto radius has to decide what it means for a city of three million. Callers
 * handle the M range before they get here.
 */
export function fsasForMunicipality(municipality: Municipality): readonly string[] {
  return MUNICIPALITY_FSAS.get(municipality) ?? [];
}
