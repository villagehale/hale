import type { Municipality } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { resolveMunicipalities } from '~/lib/registration/match-registration-windows';
import { type PostalContext, parseIntakePostal } from './derive';

/**
 * A place the parent actually gave, read synchronously.
 * A Canadian postal code or a US ZIP is enough here.
 * A city or town is placed by readColdStartMessage when
 * {@link firstTextCityAgesEnabled} is on (the tables are async). The phone
 * number is not an input. Plan v2 does not decide this (VIL-948).
 */

/** The first text asks the city and the kids' ages. Exact `true` only. */
export function firstTextCityAgesEnabled(): boolean {
  return isEnabled('first-text-city-ages');
}

/** A name is kept, an answer is not asked again, an expecting parent is heard. */
export function firstTextFriendReadEnabled(): boolean {
  return isEnabled('first-text-friend-read');
}

/** A registration question can use the live page from a known city. */
export function intakeLiveRegCityEnabled(): boolean {
  return isEnabled('intake-live-reg-city');
}

/**
 * Intake answers what the parent asked, and an optional connect is asked at most
 * once. Exact `true` only. Off, the onboarding prompt keeps today's bytes.
 */
export function intakeKatWalkEnabled(): boolean {
  return isEnabled('intake-kat-walk');
}

/** The message contains a US ZIP. A Canadian postal code is not one. */
export function messageHasUsZip(body: string): boolean {
  return postalIn(body)?.countryCode === 'US';
}

/**
 * VIL-948. The town a US ZIP is, from the postal table. Null when the friend-read
 * flag is off, the message has no ZIP, or the table has no single town for it.
 * The model says this town; nothing here writes a parent-facing line.
 */
export async function zipTownFor(
  body: string,
): Promise<{ city: string; region: string | null } | null> {
  if (!firstTextFriendReadEnabled()) return null;
  const postal = postalIn(body);
  if (postal?.countryCode !== 'US') return null;
  const code = postal.postalCode ?? postal.areaCoarse;
  const { placeOf } = await import('~/lib/channel/off-domain/place');
  const placed = await placeOf({
    country: 'United States',
    province: null,
    city: null,
    postalCode: code,
    areaCoarse: null,
  });
  if (placed.status !== 'known' || !placed.city) return null;
  return { city: placed.city, region: placed.provinceOrState ?? null };
}

export interface FirstTouchPlace {
  kind: 'postal' | 'city';
  /** FSA for a postal. The city label for a city. Never a street. */
  areaCoarse: string;
  postalCode: string | null;
  /** One municipality when the FSA or the city names exactly one. */
  municipality: Municipality | null;
  city: string | null;
  /** Set when a stated place names the country. Absent on a postal-only read. */
  country?: 'Canada' | 'United States';
  countryCode?: 'CA' | 'US';
  province?: string | null;
  /** The zone the code or the city gives. Null when the city sits in more than one. */
  timezone?: string | null;
  currency?: 'CAD' | 'USD';
}

const POSTAL_IN_TEXT =
  /(?:^|[^A-Za-z0-9])([ABCEGHJKLMNPRSTVXY]\d[A-Za-z])(?:[ -]?(\d[A-Za-z]\d))?(?![A-Za-z0-9])/i;
const ZIP_ONLY = /^(\d{5})(?:-(\d{4}))?[.!?]*$/;
/**
 * A ZIP in a sentence counts when one of these is a whole word in the window
 * before it. Tokens, not a `\b(a|b)\b` regex: that shape is the word-list
 * allowlist, and it may only shrink.
 */
const PLACE_WORDS = new Set([
  'zip',
  'zips',
  'postal',
  'postcode',
  'live',
  'lives',
  'living',
  'located',
  'in',
  'from',
  'near',
  'around',
]);

/**
 * A postal code or a city the model already pulled out as its own field.
 * The field has to be that fact and nothing else. This does not search a sentence.
 */
export function placeFromGivenFields(input: {
  postalCode: string | null;
  city: string | null;
}): FirstTouchPlace | null {
  if (input.postalCode) {
    const postal = parseIntakePostal(input.postalCode.trim());
    if (postal) return fromPostal(postal);
  }
  // Synchronous on purpose: a city name is resolved by resolveColdStartPlace.
  void input.city;
  return null;
}

/**
 * A SOURCE_VENUES code. The poster's city is the place we say back. The FSA
 * is the venue's own coarse area, not a street. No area means no place: a
 * newsletter or a referral must not invent one.
 */
export function placeFromVenue(venue: {
  areaCoarse?: string | null;
  poster?: string;
}): FirstTouchPlace | null {
  const area = venue.areaCoarse?.trim();
  if (!area) return null;
  const postal = parseIntakePostal(area);
  if (!postal) return null;
  const place = fromPostal(postal);
  const city = venue.poster?.trim();
  return city ? { ...place, city } : place;
}

export function placeFromMessage(body: string): FirstTouchPlace | null {
  const postal = postalIn(body);
  if (!postal) return null;
  return fromPostal(postal);
}

function fromPostal(postal: PostalContext): FirstTouchPlace {
  const municipalities = resolveMunicipalities(postal.postalCode ?? postal.areaCoarse);
  const only = municipalities.length === 1 ? (municipalities[0] ?? null) : null;
  return {
    kind: 'postal',
    areaCoarse: postal.areaCoarse,
    postalCode: postal.postalCode ?? postal.areaCoarse,
    municipality: only,
    city: null,
  };
}

/**
 * A US ZIP the parent gave as a place. The whole message, or a ZIP after a
 * place word ("in", "zip", "near"). A 5-digit run inside a token, a price, or
 * an order number is not one: treating it as a ZIP names a town they never gave.
 */
function offeredUsZip(body: string): string | null {
  const only = ZIP_ONLY.exec(body.trim());
  if (only?.[1]) return only[2] ? `${only[1]}-${only[2]}` : only[1];
  const tokens = /(?:^|[^A-Za-z0-9])(\d{5})(?:-(\d{4}))?(?![A-Za-z0-9])/g;
  for (const match of body.matchAll(tokens)) {
    const zip = match[1];
    if (!zip || match.index === undefined) continue;
    const before = body.slice(Math.max(0, match.index - 40), match.index);
    if (!windowHasPlaceWord(before)) continue;
    return match[2] ? `${zip}-${match[2]}` : zip;
  }
  return null;
}

function windowHasPlaceWord(before: string): boolean {
  for (const token of before.toLowerCase().split(/[^a-z]+/)) {
    if (PLACE_WORDS.has(token)) return true;
  }
  return false;
}

function postalIn(body: string): PostalContext | null {
  const zip = offeredUsZip(body);
  if (zip) {
    const parsed = parseIntakePostal(zip);
    if (parsed) return parsed;
  }
  const match = POSTAL_IN_TEXT.exec(body);
  if (!match?.[1]) return null;
  const token = match[2] ? `${match[1]} ${match[2]}` : match[1];
  return parseIntakePostal(token);
}
