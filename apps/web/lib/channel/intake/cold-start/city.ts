import { type NamedCity, resolveNamedCity } from '~/lib/channel/off-domain/place';
import { hasLinkShape, wordSpans } from '~/lib/format/link-shape';
import type { PostalContext } from '../derive';
import { parseIntakePostal } from '../derive';
import type { ExtractedChild } from '../extract';
import { type FirstTouchPlace, placeFromGivenFields, placeFromMessage } from '../first-touch-place';
import { currencyForCountry, timezoneForAreas } from '../stated-place';

/**
 * VIL-915 — a city or town the parent named, plus ages in any wording.
 *
 * A postal code or ZIP still places them. A city name does too, when
 * resolveNamedCity finds one place. An explicit province or state picks among
 * shared names. A bare shared name is ambiguous and is not guessed. Ages are
 * the numbers the text spells. A relationship such as twins is not an age; that
 * count is the model's structured children. The phone number is not an input.
 */

export interface ColdStartHint {
  city?: string | null;
  region?: string | null;
  country?: 'CA' | 'US' | 'other' | null;
  children?: readonly ExtractedChild[];
}

export type ColdStartPlaceStatus = 'known' | 'ambiguous' | 'none';

export interface ColdStartRead {
  place: FirstTouchPlace | null;
  children: ExtractedChild[];
  /** A code in the text, kept as precision even when the city is the place. */
  postalCode: string | null;
  /** known is one place. ambiguous is more than one. none is no place named. */
  placeStatus: ColdStartPlaceStatus;
}

const MAX_CITY_WORDS = 4;
const MAX_CHILD_AGE = 18;

/** Length-1 words that are never a city. Multi-word names are still looked up. */
const STOP = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'at',
  'for',
  'from',
  'with',
  'near',
  'my',
  'our',
  'your',
  'we',
  'us',
  'i',
  'it',
  'is',
  'are',
  'be',
  'am',
  'hi',
  'hey',
  'hello',
  'ok',
  'okay',
  'thanks',
  'kid',
  'kids',
  'child',
  'children',
  'son',
  'daughter',
  'twin',
  'twins',
  'baby',
  'age',
  'ages',
  'aged',
  'year',
  'years',
  'yr',
  'yrs',
  'yo',
  'old',
  'month',
  'months',
  'both',
  'this',
  'week',
  'live',
  'living',
  'just',
  'almost',
  'nearly',
  'about',
  'around',
  'have',
  'has',
  'got',
  'salut',
  'bonjour',
  'on',
  'est',
  'les',
  'des',
  'un',
  'une',
  'et',
  'pour',
  'dans',
  'au',
  'aux',
  'mes',
  'nos',
  'le',
  'la',
  'du',
  'de',
  'enfants',
  'enfant',
  'ont',
  'ans',
  'mois',
  'je',
  'tu',
  'il',
  'elle',
  'ils',
  'elles',
]);

type CountryCode = 'CA' | 'US';

interface CityHit {
  country: CountryCode;
  named: NamedCity;
}

function fold(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

function child(ageMonths: number, precision: 'years' | 'months'): ExtractedChild {
  return { name: null, ageMonths, agePrecision: precision };
}

function years(n: number): ExtractedChild | null {
  if (!Number.isInteger(n) || n < 1 || n > MAX_CHILD_AGE) return null;
  return child(n * 12, 'years');
}

function months(n: number, precision: 'years' | 'months'): ExtractedChild | null {
  if (!Number.isInteger(n) || n < 1 || n > MAX_CHILD_AGE * 12) return null;
  return child(n, precision);
}

interface AgeHit {
  start: number;
  end: number;
  specificity: number;
  children: ExtractedChild[];
}

function pushHits(
  text: string,
  pattern: RegExp,
  specificity: number,
  build: (match: RegExpMatchArray) => ExtractedChild[] | null,
  into: AgeHit[],
): void {
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    const built = build(match);
    if (!built || built.length === 0) continue;
    into.push({ start, end: start + match[0].length, specificity, children: built });
  }
}

/** Ages in the parent's words. The returned text has those spans blanked. */
export function readColdStartAges(text: string): { children: ExtractedChild[]; rest: string } {
  const hits: AgeHit[] = [];
  pushHits(
    text,
    /(?<!\d)(\d{1,2})\s*(?:and\s+a\s+half|et\s+demi)\b/gi,
    5,
    (match) => {
      const n = Number(match[1]);
      const one = months(n * 12 + 6, 'months');
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?<!\d)(\d{1,2})\s*½/g,
    5,
    (match) => {
      const one = months(Number(match[1]) * 12 + 6, 'months');
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?<!\d)(\d{1,2})\s+1\/2\b/g,
    5,
    (match) => {
      const one = months(Number(match[1]) * 12 + 6, 'months');
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?<!\d)(\d{1,2})\.5\b/g,
    5,
    (match) => {
      const one = months(Number(match[1]) * 12 + 6, 'months');
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?<!\d)(\d{1,2})\s*(?:months?(?:-?\s*old)?|mois)\b/gi,
    4,
    (match) => {
      const one = months(Number(match[1]), 'months');
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?:almost|nearly|about|around|just turned|turning|presque|environ)\s+(\d{1,2})\b/gi,
    3,
    (match) => {
      const one = months(Number(match[1]) * 12, 'months');
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?<!\d)(\d{1,2})\s*(?:years?(?:-?\s*old)?|yrs?|yo|ans)\b/gi,
    2,
    (match) => {
      const one = years(Number(match[1]));
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?<!\d)(\d{1,2})\s*[岁歲]/g,
    2,
    (match) => {
      const one = years(Number(match[1]));
      return one ? [one] : null;
    },
    hits,
  );
  pushHits(
    text,
    /(?<!\d)(\d{1,2}(?:\s*(?:,\s*(?:and|et|和)?|&|and|et|和)\s*\d{1,2}){1,5})(?!\d)/gi,
    1,
    (match) => {
      const numbers = match[1]?.match(/\d{1,2}/g)?.map(Number) ?? [];
      if (numbers.length < 2 || numbers.some((n) => n < 1 || n > MAX_CHILD_AGE)) return null;
      return numbers.flatMap((n) => {
        const one = years(n);
        return one ? [one] : [];
      });
    },
    hits,
  );

  hits.sort((a, b) => a.start - b.start || b.specificity - a.specificity || b.end - a.end);
  const taken: AgeHit[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start < cursor) continue;
    taken.push(hit);
    cursor = hit.end;
  }

  const children = taken.flatMap((hit) => hit.children);
  if (children.length > 0) {
    pushHits(
      text,
      /\b(?:and|et|和)\s+(\d{1,2})\b(?!\s*(?:minutes?|hours?|am|pm|dollars?|km)\b)/gi,
      0,
      (match) => {
        const start = match.index ?? 0;
        if (taken.some((hit) => start < hit.end && start + match[0].length > hit.start))
          return null;
        const one = years(Number(match[1]));
        return one ? [one] : null;
      },
      taken,
    );
  }

  const spans = taken
    .filter((hit) => hit.specificity > 0 || hit.children.length > 0)
    .sort((a, b) => a.start - b.start);
  let rest = '';
  let at = 0;
  const ordered: ExtractedChild[] = [];
  for (const hit of spans) {
    if (hit.start < at) continue;
    rest += text.slice(at, hit.start) + ' '.repeat(hit.end - hit.start);
    at = hit.end;
    ordered.push(...hit.children);
  }
  rest += text.slice(at);
  return { children: ordered, rest };
}

/** Drop words a phone would link, without rewriting the rest of the text. */
function withoutLinkedWords(text: string): string {
  let kept = '';
  let at = 0;
  for (const span of wordSpans(text)) {
    if (!hasLinkShape(span.word)) continue;
    kept += text.slice(at, span.from);
    at = span.to;
  }
  kept += text.slice(at);
  return kept;
}

function scrubPlaceTokens(text: string): string {
  return withoutLinkedWords(text)
    .replace(/\+\d[\d\s().-]{8,}\d/g, ' ')
    .replace(/\b\d{5}(?:-\d{4})?\b/g, ' ')
    .replace(/\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z](?:[ -]?\d[ABCEGHJ-NPRSTV-Z]\d)?\b/gi, ' ');
}

function contentWords(text: string): string[] {
  return text
    .split(/[^\p{L}\p{N}'’.-]+/u)
    .map((word) => word.replace(/^[.'’-]+|[.'’-]+$/g, ''))
    .filter((word) => word.length > 0 && !/^\d+(?:\.\d+)?$/.test(word));
}

type CityLookup = { status: 'known'; hit: CityHit } | { status: 'ambiguous' } | { status: 'none' };

async function lookupCity(
  name: string,
  region: string | null,
  only: CountryCode | null,
): Promise<CityLookup> {
  const resolved = await resolveNamedCity({ city: name, region, country: only });
  if (resolved.status === 'known') {
    return { status: 'known', hit: { country: resolved.country, named: resolved.named } };
  }
  return resolved.reason === 'ambiguous' ? { status: 'ambiguous' } : { status: 'none' };
}

/** An explicit region that is itself ambiguous is kept. A miss falls through. */
async function lookupWindow(
  name: string,
  regions: readonly (string | null)[],
  only: CountryCode | null,
): Promise<CityLookup> {
  let bareAmbiguous = false;
  for (const region of regions) {
    const found = await lookupCity(name, region, only);
    if (found.status === 'known') return found;
    if (found.status === 'ambiguous') {
      if (region !== null) return found;
      bareAmbiguous = true;
    }
  }
  return bareAmbiguous ? { status: 'ambiguous' } : { status: 'none' };
}

function placeFromHit(hit: CityHit, postal: PostalContext | null): FirstTouchPlace {
  const sameCountry = postal?.countryCode === hit.country;
  return {
    kind: 'city',
    areaCoarse: hit.named.city,
    postalCode: sameCountry ? (postal?.postalCode ?? postal?.areaCoarse ?? null) : null,
    municipality: null,
    city: hit.named.city,
    country: hit.country === 'US' ? 'United States' : 'Canada',
    countryCode: hit.country,
    province: hit.named.provinceOrState,
    timezone: timezoneForAreas(hit.country, hit.named.areaKeys),
    currency: currencyForCountry(hit.country),
  };
}

function placeFromPostal(postal: PostalContext): FirstTouchPlace | null {
  const base = placeFromGivenFields({
    postalCode: postal.postalCode ?? postal.areaCoarse,
    city: null,
  });
  if (!base) return null;
  return {
    ...base,
    country: postal.country,
    countryCode: postal.countryCode,
    timezone: postal.timezone,
    currency: currencyForCountry(postal.countryCode),
  };
}

/**
 * A free-text city, or the city field the model already filled.
 * resolveNamedCity: an explicit region wins, and a bare shared name does not.
 */
export async function resolveColdStartPlace(input: {
  postalCode: string | null;
  city: string | null;
  country: 'CA' | 'US' | 'other' | null;
  region: string | null;
}): Promise<FirstTouchPlace | null> {
  const postal = input.postalCode ? parseIntakePostal(input.postalCode.trim()) : null;
  const only = input.country === 'CA' || input.country === 'US' ? input.country : null;
  if (input.country === 'other' && !input.city) return postal ? placeFromPostal(postal) : null;
  if (input.city?.trim()) {
    const found = await lookupCity(input.city.trim(), input.region, only);
    if (found.status === 'known') return placeFromHit(found.hit, postal);
  }
  return postal ? placeFromPostal(postal) : null;
}

async function scanCity(text: string, only: CountryCode | null): Promise<CityLookup> {
  const words = contentWords(text);
  const capped = Math.min(MAX_CITY_WORDS, words.length);
  let sawAmbiguous = false;
  for (let len = capped; len >= 1; len--) {
    for (let index = 0; index + len <= words.length; index++) {
      const window = words.slice(index, index + len);
      if (window.length === 1 && STOP.has(fold(window[0] ?? ''))) continue;
      const name = window.join(' ');
      const after = words.slice(index + len, index + len + 2);
      const region2 = after.length === 2 ? after.join(' ') : null;
      const region1 = after[0] ?? null;
      const regions: (string | null)[] = [];
      if (region2) regions.push(region2);
      if (region1 && region1 !== region2) regions.push(region1);
      regions.push(null);
      const found = await lookupWindow(name, regions, only);
      if (found.status === 'known') return found;
      if (found.status === 'ambiguous') sawAmbiguous = true;
    }
  }
  return sawAmbiguous ? { status: 'ambiguous' } : { status: 'none' };
}

function hintChildren(hint: ColdStartHint | undefined): ExtractedChild[] {
  return (hint?.children ?? []).flatMap((one) => {
    if (one.ageMonths == null || one.agePrecision == null) return [];
    return [
      {
        name: one.name,
        ageMonths: one.ageMonths,
        agePrecision: one.agePrecision,
        ...(one.dateOfBirth ? { dateOfBirth: one.dateOfBirth } : {}),
      },
    ];
  });
}

/** City, postal, and ages from one text. A model hint fills only what the text did not. */
export async function readColdStartMessage(
  text: string,
  hint?: ColdStartHint,
): Promise<ColdStartRead> {
  const scrubbed = scrubPlaceTokens(text);
  const ages = readColdStartAges(scrubbed);
  const children = ages.children.length > 0 ? ages.children : hintChildren(hint);
  const postalPlace = placeFromMessage(text);
  const postal = postalPlace
    ? parseIntakePostal(postalPlace.postalCode ?? postalPlace.areaCoarse)
    : null;
  const only = hint?.country === 'CA' || hint?.country === 'US' ? hint.country : null;
  const fromText = await scanCity(ages.rest, only);
  if (fromText.status === 'known') {
    return {
      place: placeFromHit(fromText.hit, postal),
      children,
      postalCode: postal?.postalCode ?? postal?.areaCoarse ?? null,
      placeStatus: 'known',
    };
  }
  if (postal) {
    return {
      place: placeFromPostal(postal),
      children,
      postalCode: postal.postalCode ?? postal.areaCoarse,
      placeStatus: 'known',
    };
  }
  if (hint?.city?.trim()) {
    const hinted = await lookupCity(hint.city.trim(), hint.region ?? null, only);
    if (hinted.status === 'known') {
      return {
        place: placeFromHit(hinted.hit, null),
        children,
        postalCode: null,
        placeStatus: 'known',
      };
    }
    if (hinted.status === 'ambiguous') {
      return { place: null, children, postalCode: null, placeStatus: 'ambiguous' };
    }
  }
  if (fromText.status === 'ambiguous') {
    return { place: null, children, postalCode: null, placeStatus: 'ambiguous' };
  }
  return { place: null, children, postalCode: null, placeStatus: 'none' };
}
