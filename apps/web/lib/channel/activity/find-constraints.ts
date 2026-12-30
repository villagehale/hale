import type { FindDay, FindTimeOfDay } from '~/lib/channel/activity/catalog-keyword';
import type { ActivityPick } from '~/lib/channel/activity/lane';
import { fitsHouseholdAges } from '~/lib/channel/intake/pick-fit';

/** Why a catalog row is not a fit for the structured find. */
export type FindConstraintMiss = 'day' | 'time' | 'price' | 'age';

export interface FindConstraintInput {
  day?: FindDay | null;
  time?: FindTimeOfDay | null;
  maxPrice?: number | null;
  ageMonths?: readonly number[] | null;
  /** When set, a full class is not a fit. A later alternative still prefers an open spot. */
  openSpots?: boolean | null;
  /**
   * Neighbourhood or part of the city the parent named. When set, a closest
   * alternative in that area ranks ahead of a cheaper one outside it. The town
   * alone is not a stated area.
   */
  statedArea?: string | null;
}

/**
 * The parent named a neighbourhood or part of the city. The town fallback from
 * findAreaFor is ranking-from, not a stated area, so alternative order stays.
 */
export function statedFindArea(
  near: string | null | undefined,
  town: string | null | undefined,
): string | null {
  const area = near?.trim() ?? '';
  if (!area) return null;
  const city = town?.trim() ?? '';
  if (city && area.toLowerCase() === city.toLowerCase()) return null;
  return area;
}

const DAY_TOKEN: Record<FindDay, string> = {
  monday: 'mon',
  tuesday: 'tue',
  wednesday: 'wed',
  thursday: 'thu',
  friday: 'fri',
  saturday: 'sat',
  sunday: 'sun',
};

const AFTER_SCHOOL_HOUR = 15;

/** Catalog day text, such as Sat or Saturdays. Not a parent's message. */
export function catalogDayFits(
  raw: string | null | undefined,
  day: FindDay | null | undefined,
): boolean {
  if (!day) return true;
  return (raw ?? '').toLowerCase().includes(DAY_TOKEN[day]);
}

/** Catalog fee text. Not a parent's message. */
export function catalogFeeAmount(label: string | null | undefined): number | null {
  const amounts = catalogFeeAmounts(label);
  return amounts[0] ?? null;
}

/** Highest listed dollar fee. A range is a confirmed fit only when every charge is within the cap. */
export function catalogFeeCeiling(label: string | null | undefined): number | null {
  const amounts = catalogFeeAmounts(label);
  if (amounts.length === 0) return null;
  return Math.max(...amounts);
}

function catalogFeeAmounts(label: string | null | undefined): number[] {
  const text = label ?? '';
  if (/^view fee/i.test(text.trim())) return [];
  const amounts: number[] = [];
  for (const match of text.matchAll(/\$?\s*(\d+(?:\.\d+)?)/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) amounts.push(value);
  }
  return amounts;
}

export function catalogFeeFitsMax(
  label: string | null | undefined,
  maxPrice: number | null | undefined,
): boolean {
  if (maxPrice == null) return true;
  const amount = catalogFeeCeiling(label);
  if (amount == null) return false;
  return amount <= maxPrice;
}

function startHour(timeRange: string | null | undefined): number | null {
  const match = /(\d{1,2})(?::(\d{2}))?\s*(AM|PM)/i.exec((timeRange ?? '').trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const suffix = (match[3] ?? '').toUpperCase();
  if (suffix === 'PM' && hour < 12) hour += 12;
  if (suffix === 'AM' && hour === 12) hour = 0;
  return hour;
}

function hourFitsTime(hour: number | null, time: FindTimeOfDay | null | undefined): boolean {
  if (!time) return true;
  if (hour === null) return true;
  if (time === 'morning') return hour < 12;
  if (time === 'midday') return hour >= 11 && hour < 15;
  if (time === 'afternoon') return hour >= 12 && hour < 17;
  if (time === 'late_afternoon') return hour >= 15 && hour < 18;
  if (time === 'after_school') return hour >= AFTER_SCHOOL_HOUR;
  if (time === 'evening') return hour >= 17;
  return true;
}

function pickFitsAge(pick: ActivityPick, ageMonths: readonly number[] | null | undefined): boolean {
  if (!ageMonths || ageMonths.length === 0) return true;
  return fitsHouseholdAges(
    pick,
    ageMonths.map((months) => ({ ageMonths: months, dobPrecision: 'exact' as const })),
  );
}

/** Misses on a catalog pick. Empty means the pick is a fit. */
export function pickConstraintMisses(
  pick: ActivityPick,
  constraints: FindConstraintInput,
): FindConstraintMiss[] {
  const misses: FindConstraintMiss[] = [];
  if (constraints.day && !catalogDayFits(pick.when, constraints.day)) misses.push('day');
  if (constraints.time && !hourFitsTime(startHour(pick.when), constraints.time))
    misses.push('time');
  if (!catalogFeeFitsMax(pick.price, constraints.maxPrice)) misses.push('price');
  if (!pickFitsAge(pick, constraints.ageMonths)) misses.push('age');
  return misses;
}

export function hasFindConstraints(constraints: FindConstraintInput): boolean {
  return Boolean(
    constraints.day ||
      constraints.time ||
      constraints.maxPrice != null ||
      (constraints.ageMonths && constraints.ageMonths.length > 0),
  );
}

/** Day, time, or a max price. Age alone stays on the ordinary keyword ranking. */
export function hasClassFindConstraints(constraints: FindConstraintInput): boolean {
  return Boolean(constraints.day || constraints.time || constraints.maxPrice != null);
}

function pickIsOpen(pick: ActivityPick): boolean {
  return pick.openings !== 0;
}

function requireOpenSpots(constraints: FindConstraintInput): boolean {
  return (
    constraints.openSpots === true ||
    Boolean(constraints.day || constraints.time || constraints.maxPrice != null)
  );
}

/** Catalog marked this pick adapted. A general ask keeps a general row when one is there. */
function preferGeneralPrograms<T extends { pick: ActivityPick }>(entries: readonly T[]): T[] {
  const general = entries.filter((entry) => entry.pick.adapted !== true);
  return general.length > 0 ? general : [...entries];
}

/** Known fees sort by the listed ceiling. An unknown fee stays behind a known one. */
function alternativePrice(pick: ActivityPick): number {
  return catalogFeeCeiling(pick.price) ?? Number.POSITIVE_INFINITY;
}

function foldAreaLabel(label: string): string {
  const lower = label.toLowerCase();
  let folded = '';
  let pendingSpace = false;
  for (const ch of lower) {
    const code = ch.charCodeAt(0);
    const letterOrDigit = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (!letterOrDigit) {
      pendingSpace = folded.length > 0;
      continue;
    }
    if (pendingSpace) folded += ' ';
    pendingSpace = false;
    folded += ch;
  }
  return folded;
}

/** Catalog area or venue names the stated place. Not a scan of a parent's message. */
function areaLabelFits(label: string | null | undefined, statedArea: string): boolean {
  const left = foldAreaLabel(label ?? '');
  const right = foldAreaLabel(statedArea);
  if (!left || !right) return false;
  return (
    left === right ||
    left.startsWith(`${right} `) ||
    left.endsWith(` ${right}`) ||
    left.includes(` ${right} `)
  );
}

function pickDistanceKm(pick: ActivityPick): number {
  return typeof pick.distanceKm === 'number' && Number.isFinite(pick.distanceKm)
    ? pick.distanceKm
    : Number.POSITIVE_INFINITY;
}

/**
 * Kilometres past the nearest placed alternative that still count as the same
 * stated area. A part of the city is wider than one hall; a class across town
 * is not.
 */
const STATED_AREA_CLUSTER_KM = 5;

function pickNamesStatedArea(pick: ActivityPick, statedArea: string): boolean {
  return areaLabelFits(pick.area, statedArea) || areaLabelFits(pick.venue, statedArea);
}

/**
 * Alternatives in the parent's stated area. A catalog area or venue that names
 * that place wins. Otherwise the placed classes nearest that area, within one
 * local cluster, are in it. When nothing can be placed, the pool is unchanged.
 */
function alternativesInStatedArea<T extends { pick: ActivityPick }>(
  pool: readonly T[],
  statedArea: string | null | undefined,
): T[] {
  const stated = statedArea?.trim() ?? '';
  if (!stated) return [...pool];
  const named = pool.filter((entry) => pickNamesStatedArea(entry.pick, stated));
  if (named.length > 0) return named;
  const placed = pool.filter((entry) => Number.isFinite(pickDistanceKm(entry.pick)));
  if (placed.length === 0) return [...pool];
  const nearest = Math.min(...placed.map((entry) => pickDistanceKm(entry.pick)));
  const clustered = pool.filter((entry) => {
    const km = pickDistanceKm(entry.pick);
    return Number.isFinite(km) && km <= nearest + STATED_AREA_CLUSTER_KM;
  });
  return clustered.length > 0 ? clustered : [...pool];
}

/**
 * Fits stay unmarked. When none fit, one closest open alternative keeps its
 * miss keys so the model can say what is closest. A miss is never returned as
 * an unmarked fit. A full or out-of-age row is not the alternative when an
 * open age-fit row is there. An adapted catalog program is not the fit or the
 * alternative when a general program is still there. When the remaining miss
 * is price, the alternative is the open age-fit row closest above the max.
 * When the parent named an area, an alternative in that area ranks ahead of
 * the fee. Fits keep their current order.
 */
export function rankPicksByConstraints(
  picks: readonly ActivityPick[],
  constraints: FindConstraintInput,
): ActivityPick[] {
  if (!hasFindConstraints(constraints)) return [...picks];
  const openRequired = requireOpenSpots(constraints);
  const scored = picks.map((pick, index) => ({
    pick,
    index,
    misses: pickConstraintMisses(pick, constraints),
    open: pickIsOpen(pick),
    ageFit: !pickConstraintMisses(pick, { ageMonths: constraints.ageMonths }).includes('age'),
  }));
  const fits = preferGeneralPrograms(
    scored.filter((entry) => entry.misses.length === 0 && (!openRequired || entry.open)),
  ).sort((left, right) => {
    if (left.open !== right.open) return left.open ? -1 : 1;
    return left.index - right.index;
  });
  if (fits.length > 0) return fits.map((entry) => entry.pick);
  const open = scored.filter((entry) => entry.open);
  const pool = alternativesInStatedArea(
    preferGeneralPrograms(open.length > 0 ? open : scored),
    constraints.statedArea,
  );
  const ranked = [...pool].sort((left, right) => {
    if (left.ageFit !== right.ageFit) return left.ageFit ? -1 : 1;
    if (left.misses.length !== right.misses.length) return left.misses.length - right.misses.length;
    const leftDay = !left.misses.includes('day');
    const rightDay = !right.misses.includes('day');
    if (constraints.day && leftDay !== rightDay) return leftDay ? -1 : 1;
    const leftTime = !left.misses.includes('time');
    const rightTime = !right.misses.includes('time');
    if (constraints.time && leftTime !== rightTime) return leftTime ? -1 : 1;
    if (constraints.maxPrice != null) {
      const price = alternativePrice(left.pick) - alternativePrice(right.pick);
      if (price !== 0) return price;
    }
    return left.index - right.index;
  });
  const best = ranked[0];
  if (!best) return [];
  return [{ ...best.pick, misses: best.misses }];
}
