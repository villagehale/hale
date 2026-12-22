import {
  type NamedCity,
  resolveNamedCity,
  soleLargeCensusPlace,
} from '~/lib/channel/off-domain/place';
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
 * shared names. A name the census lists once, at 10,000 or more, is that place
 * even when a smaller town in the other country spells it the same way. A name
 * the census lists more than once stays ambiguous. A word that labels a child's
 * age is not a city. Ages are the numbers the text spells. A relationship such
 * as twins is not an age; that
 * count is the model's structured children. The phone number is not an input.
 *
 * A census hit is a stated place only when the leftover text is that place, or
 * when a locative puts the name in a place slot. A unique small town that
 * merely appears as a word in a sentence is not a city. The model city field
 * still fills a place the text did not state.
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

/** Weeks become months, and a newborn under one month is still one month. */
function weeks(n: number): ExtractedChild | null {
  if (!Number.isInteger(n) || n < 1 || n > MAX_CHILD_AGE * 52) return null;
  return months(Math.max(1, Math.round((n * 12) / 52)), 'months');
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
    /(?<!\d)(\d{1,2})\s*(?:weeks?(?:-?\s*old)?|semaines?)\b/gi,
    4,
    (match) => {
      const one = weeks(Number(match[1]));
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

/** A verb that puts the word in front of it in the subject slot of an age. */
const COPULA = new Set(['is', 'are', 'est', 'sont', 'ont']);
/** Joins two ages into one span, so "4 and 7" is not two children with names. */
const AGE_CONNECTOR = new Set(['and', 'et', '和', '&']);

interface WordToken {
  word: string;
  from: number;
  to: number;
}

function wordTokens(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}'’.-]+/gu)) {
    const raw = match[0];
    const trimmed = raw.replace(/^[.'’-]+|[.'’-]+$/g, '');
    if (!trimmed) continue;
    const from = (match.index ?? 0) + raw.indexOf(trimmed);
    tokens.push({ word: trimmed, from, to: from + trimmed.length });
  }
  return tokens;
}

function isChildAge(word: string): boolean {
  if (!/^\d{1,2}$/.test(word)) return false;
  const n = Number(word);
  return Number.isInteger(n) && n >= 1 && n <= MAX_CHILD_AGE;
}

/**
 * Blank the word that labels a child's age, so a name that is also a town is
 * not read as the place. "Leo is 4" labels Leo. "Austin 6 and Madison 4" labels
 * both, because two name-plus-one-age pairs are a list of children. One bare
 * pair does not: "Boise 4" keeps Boise. "4 and 7" is one span, so the word in
 * front of it is not a child. A city named before the list stays.
 */
function blankAgeLabels(text: string): string {
  const tokens = wordTokens(text);
  const copulaLabels: WordToken[] = [];
  const bareLabels: WordToken[] = [];
  const consumed = new Set<number>();
  const keep = (token: WordToken | undefined): token is WordToken => {
    if (!token) return false;
    const word = fold(token.word);
    return word.length >= 2 && !STOP.has(word) && !isChildAge(token.word);
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token || consumed.has(index) || !isChildAge(token.word)) continue;
    let end = index;
    let count = 1;
    while (end + 1 < tokens.length) {
      const connector = tokens[end + 1];
      const after = tokens[end + 2];
      if (connector && after && AGE_CONNECTOR.has(fold(connector.word)) && isChildAge(after.word)) {
        consumed.add(end + 1);
        consumed.add(end + 2);
        end += 2;
        count += 1;
        continue;
      }
      const adjacent = tokens[end + 1];
      if (adjacent && isChildAge(adjacent.word)) {
        const between = text.slice(tokens[end]?.to ?? 0, adjacent.from);
        if (/^[\s,;&]+$/u.test(between)) {
          consumed.add(end + 1);
          end += 1;
          count += 1;
          continue;
        }
      }
      break;
    }
    consumed.add(index);
    if (count !== 1) continue;
    const previous = tokens[index - 1];
    if (previous && COPULA.has(fold(previous.word))) {
      const label = tokens[index - 2];
      if (keep(label)) copulaLabels.push(label);
    } else if (keep(previous)) {
      bareLabels.push(previous);
    }
  }
  const labels = copulaLabels.concat(bareLabels.length >= 2 ? bareLabels : []);
  if (labels.length === 0) return text;
  let out = text;
  for (const label of [...labels].sort((a, b) => b.from - a.from)) {
    out = `${out.slice(0, label.from)}${' '.repeat(label.to - label.from)}${out.slice(label.to)}`;
  }
  return out;
}

type CityLookup = { status: 'known'; hit: CityHit } | { status: 'ambiguous' } | { status: 'none' };

/**
 * Former boroughs of the City of Toronto. They are not municipalities in the
 * postal table, so a bare name was ambiguous or unmapped and the catalog,
 * which is Toronto, never ran.
 */
const TORONTO_DISTRICTS = new Set(['scarborough', 'north york', 'etobicoke']);

function isTorontoDistrict(name: string, region: string | null, only: CountryCode | null): boolean {
  if (only === 'US') return false;
  if (!TORONTO_DISTRICTS.has(fold(name))) return false;
  if (!region) return true;
  const named = fold(region);
  return named === 'ontario' || named === 'on' || named === 'canada';
}

async function lookupCity(
  name: string,
  region: string | null,
  only: CountryCode | null,
): Promise<CityLookup> {
  if (isTorontoDistrict(name, region, only)) {
    return lookupCity('Toronto', 'Ontario', 'CA');
  }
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

async function knownIsSoleLarge(name: string, hit: CityHit): Promise<boolean> {
  const sole = await soleLargeCensusPlace(name);
  return sole !== null && sole.country === hit.country && fold(sole.city) === fold(hit.named.city);
}

/** Place grammar, not intent. English "a" is not a locative; French "à" is. */
function isLocative(word: string): boolean {
  const nfc = word.normalize('NFC').toLowerCase();
  if (nfc === 'à') return true;
  const folded = fold(word);
  return (
    folded === 'in' ||
    folded === 'near' ||
    folded === 'from' ||
    folded === 'at' ||
    folded === 'dans' ||
    folded === 'au' ||
    folded === 'aux' ||
    folded === 'en'
  );
}

function leftoverWords(text: string): string[] {
  return contentWords(text).filter((word) => {
    const folded = fold(word);
    return folded.length > 0 && !STOP.has(folded);
  });
}

function regionsAfter(words: readonly string[], index: number, len: number): (string | null)[] {
  const after = words.slice(index + len, index + len + 2);
  const region2 = after.length === 2 ? after.join(' ') : null;
  const region1 = after[0] ?? null;
  const regions: (string | null)[] = [];
  if (region2) regions.push(region2);
  if (region1 && region1 !== region2) regions.push(region1);
  regions.push(null);
  return regions;
}

async function acceptKnown(
  name: string,
  found: CityLookup,
  statedRegion: boolean,
): Promise<CityLookup | null> {
  if (found.status !== 'known') return null;
  if (statedRegion) return found;
  if (isTorontoDistrict(name, null, null)) return found;
  if (await knownIsSoleLarge(name, found.hit)) return found;
  return null;
}

/**
 * The leftover is the place itself: "Toronto", "Boise ID", "Friend, Nebraska".
 * Extra words mean the text is a sentence, not a bare place. A small unique
 * town needs the region here, or a locative in {@link scanLocatedCity}.
 */
async function scanLeftoverPlace(
  words: readonly string[],
  only: CountryCode | null,
): Promise<CityLookup> {
  if (words.length === 0 || words.length > MAX_CITY_WORDS + 2) return { status: 'none' };
  let sawAmbiguous = false;
  const capped = Math.min(MAX_CITY_WORDS, words.length);
  for (let len = capped; len >= 1; len--) {
    const rest = words.slice(len);
    if (rest.length > 2) continue;
    const name = words.slice(0, len).join(' ');
    if (rest.length > 0) {
      const region = rest.join(' ');
      const withRegion = await lookupCity(name, region, only);
      const accepted = await acceptKnown(name, withRegion, true);
      if (accepted) return accepted;
      if (withRegion.status === 'ambiguous') sawAmbiguous = true;
      continue;
    }
    const found = await lookupCity(name, null, only);
    const accepted = await acceptKnown(name, found, false);
    if (accepted) return accepted;
    if (found.status === 'ambiguous') sawAmbiguous = true;
  }
  return sawAmbiguous ? { status: 'ambiguous' } : { status: 'none' };
}

async function scanLocatedCity(
  words: readonly string[],
  only: CountryCode | null,
): Promise<CityLookup> {
  let sawAmbiguous = false;
  let small: CityLookup | null = null;
  for (let index = 0; index < words.length; index++) {
    if (!isLocative(words[index] ?? '')) continue;
    const start = index + 1;
    const capped = Math.min(MAX_CITY_WORDS, words.length - start);
    for (let len = capped; len >= 1; len--) {
      const window = words.slice(start, start + len);
      if (window.length === 1 && STOP.has(fold(window[0] ?? ''))) continue;
      const name = window.join(' ');
      const found = await lookupWindow(name, regionsAfter(words, start, len), only);
      if (found.status === 'known') {
        if (isTorontoDistrict(name, null, only)) return found;
        if (await knownIsSoleLarge(name, found.hit)) return found;
        small ??= found;
        continue;
      }
      if (found.status === 'ambiguous') sawAmbiguous = true;
    }
  }
  if (small?.status === 'known') return small;
  return sawAmbiguous ? { status: 'ambiguous' } : { status: 'none' };
}

async function scanCity(text: string, only: CountryCode | null): Promise<CityLookup> {
  const words = contentWords(text);
  const leftover = leftoverWords(text);
  const bare = await scanLeftoverPlace(leftover, only);
  if (bare.status === 'known') return bare;
  const located = await scanLocatedCity(words, only);
  if (located.status === 'known') return located;
  if (bare.status === 'ambiguous' || located.status === 'ambiguous') {
    return { status: 'ambiguous' };
  }
  return { status: 'none' };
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

/**
 * A hinted city that the text uses only as one side of a cross street is not
 * where they live. "We live in O'Connor" still places them.
 */
function placeWords(text: string): string[] {
  const words: string[] = [];
  let current = '';
  const folded = text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  for (const ch of folded) {
    if (/[\p{L}\p{N}'’.-]/u.test(ch)) {
      current += ch;
      continue;
    }
    if (current) words.push(current);
    if (ch === '&') words.push('&');
    current = '';
  }
  if (current) words.push(current);
  return words;
}

export function cityOnlyAsCrossStreet(city: string, text: string): boolean {
  const name = city.trim();
  if (name.length < 2 || text.trim() === '') return false;
  const nameWords = placeWords(name);
  if (nameWords.length === 0) return false;
  const words = placeWords(text);
  const conjunction = (word: string | undefined) => word === 'and' || word === '&' || word === 'et';
  const locative = (word: string | undefined) =>
    word === 'in' || word === 'near' || word === 'from' || word === 'at' || word === 'dans';
  let paired = false;
  for (let i = 0; i <= words.length - nameWords.length; i += 1) {
    if (!nameWords.every((word, offset) => words[i + offset] === word)) continue;
    const before = words[i - 1];
    if (locative(before)) return false;
    const after = words[i + nameWords.length];
    const pairedAfter = conjunction(after) && Boolean(words[i + nameWords.length + 1]);
    const pairedBefore = conjunction(before) && i >= 2;
    if (pairedAfter || pairedBefore) paired = true;
  }
  return paired;
}

/** City, postal, and ages from one text. A model hint fills only what the text did not. */
export async function readColdStartMessage(
  text: string,
  hint?: ColdStartHint,
): Promise<ColdStartRead> {
  const scrubbed = blankAgeLabels(scrubPlaceTokens(text));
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
  if (hint?.city?.trim() && !cityOnlyAsCrossStreet(hint.city, text)) {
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
