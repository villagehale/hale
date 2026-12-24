import {
  acceptCatalogKeywords,
  catalogForKeywords,
  whenFitsWindow,
  windowDaysConstraint,
  windowIsWeekendDropIn,
} from '~/lib/channel/activity/catalog-keyword';
import { deidentifyActivityQuery, namesAPerson } from '~/lib/channel/activity/deidentify';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { locateTorontoPlace } from '~/lib/channel/activity/toronto-place';
import { isTorontoTown } from '~/lib/channel/activity/toronto-rec';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { dayKeyIn } from '~/lib/plan/spine';
import { geocodeArea, geocodeVenue } from '~/lib/village/geocode';
import { WEEK_FIND_SUBJECT } from './first-touch-find';

/**
 * One live search during the cold-start walk. A named activity uses the
 * model's catalog word. Age and a city, with no activity named, still search:
 * the lane classifies that live lookup. The child's name and age stay off the
 * query: age is applied to the rows after they come back. A finder that is
 * absent is logged and named `not_configured` (rule #11). A search that does
 * not return inside the budget is `pending`: the reply gives a concrete next
 * step in the same turn, and the caller writes an activity_followup so the look is owed.
 *
 * A keyword catalog is walked live, page by page. Dance is dozens of pages;
 * the old 8s window returned before later pages, so a too-far reply only saw
 * the first name-ordered slice. A city outside Toronto is searched live the
 * same way the activity lane already searches it. The search is not refused
 * for the town.
 */
export const NAMED_FIND_BUDGET_MS = 40_000;

export interface NamedFindResult {
  status: 'picks' | 'empty' | 'pending' | 'unavailable' | 'not_configured' | 'refused' | 'outside';
  lines: string[];
  urls: string[];
  /** De-identified subject, for the follow-up row. Null when there is nothing safe to store. */
  subject: string | null;
  search: { ran: boolean; empty: boolean; unavailable?: boolean } | null;
  pending: boolean;
  /** Always null. A city outside Toronto is searched live, not refused. */
  catalogOutside: string | null;
}

/**
 * Fields, not a sentence. The model writes the reply in the parent's language
 * and does not copy an English label out of the line.
 */
export function namedFindLine(pick: ActivityPick): string {
  const age = pick.ageFit.trim();
  const page = absoluteHttpsUrl(pick.url);
  return JSON.stringify({
    name: pick.name,
    ...(age ? { ageFit: age } : {}),
    ...(pick.when ? { when: pick.when } : {}),
    ...(pick.venue?.trim() ? { venue: pick.venue.trim() } : {}),
    ...(pick.price ? { price: pick.price } : {}),
    ...(typeof pick.openings === 'number' ? { openings: pick.openings } : {}),
    ...(pick.openings === 0 ? { full: true } : {}),
    ...(pick.alternative ? { alternative: pick.alternative } : {}),
    ...(page ? { ref: linkRef(page) } : {}),
  });
}

const findLocateCache = new Map<string, Promise<{ lat: number; lng: number } | null>>();

function cachedFindLocate(
  town: string,
): (label: string) => Promise<{ lat: number; lng: number } | null> {
  return (label) => {
    const key = `${town}\n${label.trim().toLowerCase()}`;
    const hit = findLocateCache.get(key);
    if (hit) return hit;
    const pending = (async () => {
      // City lists first: production has no Maps key, and a missed hall must
      // stay unplaced. Pinning it to the Toronto centroid made one geocoded
      // hall look like the only nearby class.
      if (isTorontoTown(town)) {
        const city = await locateTorontoPlace(label);
        if (city) return city;
      }
      const bias = town || label;
      const venue = await geocodeVenue(label, bias);
      if (venue) return { lat: venue.lat, lng: venue.lng };
      const area = await geocodeArea(label);
      if (area) return area;
      return null;
    })().then((point) => {
      if (!point) findLocateCache.delete(key);
      return point;
    });
    findLocateCache.set(key, pending);
    return pending;
  };
}

function fromPicks(picks: readonly ActivityPick[], subject: string | null): NamedFindResult {
  const lines = picks.map(namedFindLine);
  const urls = picks.flatMap((pick) => {
    const url = absoluteHttpsUrl(pick.url);
    return url ? [url] : [];
  });
  if (lines.length === 0) {
    return {
      status: 'empty',
      lines: [],
      urls: [],
      subject,
      search: { ran: true, empty: true },
      pending: false,
      catalogOutside: null,
    };
  }
  return {
    status: 'picks',
    lines,
    urls,
    subject,
    search: { ran: true, empty: false },
    pending: false,
    catalogOutside: null,
  };
}

export async function runNamedFind(input: {
  finder: ActivityFinder | null;
  town: string | null;
  /** Neighbourhood or part of the city to rank from. The search town stays the city. */
  near?: string | null;
  keyword: string | null;
  keywords?: readonly string[] | null;
  window: string | null;
  ageMonths: readonly number[];
  now: Date;
  timeZone: string | null;
  householdNames: readonly string[];
  exclude?: readonly string[] | null;
  preferCheap?: boolean | null;
  shortCommitment?: boolean | null;
}): Promise<NamedFindResult> {
  const town = input.town?.trim() ?? '';
  const keywords = acceptCatalogKeywords([
    ...(input.keyword ? [input.keyword] : []),
    ...(input.keywords ?? []),
  ]).filter((word) => !namesAPerson(word, input.householdNames));
  const choice = catalogForKeywords(keywords, input.window);
  if (!input.finder) {
    console.info({ outcome: 'not_configured' }, 'cold-start find: skipped: not_configured');
    return {
      status: 'not_configured',
      lines: [],
      urls: [],
      subject: null,
      search: { ran: false, empty: false, unavailable: true },
      pending: false,
      catalogOutside: null,
    };
  }
  const unnamed = keywords.length === 0 && !windowIsWeekendDropIn(input.window);
  const subjectSeed =
    choice.keywords[0] ??
    (choice.program === 'weekend'
      ? 'weekend drop-in'
      : unnamed
        ? WEEK_FIND_SUBJECT
        : choice.program);
  const today = input.timeZone ? dayKeyIn(input.now, input.timeZone) : null;
  const query = deidentifyActivityQuery({
    subject: subjectSeed,
    town: input.town,
    stage: null,
    householdNames: input.householdNames,
    today,
    window: input.window,
  });
  if (!query.ok) {
    console.info({ outcome: 'refused', reason: query.refusal }, 'cold-start find: query refused');
    return {
      status: 'refused',
      lines: [],
      urls: [],
      subject: null,
      search: { ran: false, empty: false, unavailable: true },
      pending: false,
      catalogOutside: null,
    };
  }
  const toronto = isTorontoTown(query.query.town);
  const controller = new AbortController();
  const kill = setTimeout(() => controller.abort(), NAMED_FIND_BUDGET_MS);
  if (typeof kill.unref === 'function') kill.unref();
  const work = input.finder
    .find(query.query, {
      ageMonths: input.ageMonths,
      budgetMs: NAMED_FIND_BUDGET_MS,
      signal: controller.signal,
      reads: 'parallel',
      ...(input.near?.trim() || town
        ? {
            near: input.near?.trim() || town,
            locate: cachedFindLocate(town),
          }
        : {}),
      ...(toronto && !unnamed
        ? {
            toronto: {
              catalog: choice.program,
              keyword: choice.keywords[0] ?? null,
              ...(choice.keywords.length > 0 ? { keywords: choice.keywords } : {}),
              ...(input.exclude && input.exclude.length > 0 ? { exclude: input.exclude } : {}),
              ...(input.preferCheap === true ? { preferCheap: true } : {}),
              ...(input.shortCommitment === true ? { shortCommitment: true } : {}),
              ...(windowDaysConstraint(input.window)
                ? { days: windowDaysConstraint(input.window) }
                : {}),
              ...(input.window ? { window: input.window } : {}),
            },
          }
        : {}),
      ...(input.exclude && input.exclude.length > 0 ? { exclude: input.exclude } : {}),
      ...(input.preferCheap === true ? { preferCheap: true } : {}),
      ...(input.shortCommitment === true ? { shortCommitment: true } : {}),
      ...(windowDaysConstraint(input.window) ? { days: windowDaysConstraint(input.window) } : {}),
    })
    .then(
      (found) => ({ kind: 'done' as const, found }),
      (err: unknown) => ({ kind: 'error' as const, err }),
    );
  const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
    const timer = setTimeout(() => resolve({ kind: 'timeout' }), NAMED_FIND_BUDGET_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const raced = await Promise.race([work, timeout]);
  clearTimeout(kill);
  if (raced.kind === 'timeout') {
    console.info({ outcome: 'pending' }, 'cold-start find: still running');
    return {
      status: 'pending',
      lines: [],
      urls: [],
      subject: query.query.subject,
      search: null,
      pending: true,
      catalogOutside: null,
    };
  }
  if (raced.kind === 'error') {
    console.error(
      { err: raced.err instanceof Error ? raced.err.name : 'unknown' },
      'cold-start find: search failed',
    );
    return {
      status: 'unavailable',
      lines: [],
      urls: [],
      subject: query.query.subject,
      search: null,
      pending: true,
      catalogOutside: null,
    };
  }
  const found = raced.found;
  if (!found.found) {
    if (found.reason === 'no_picks') return fromPicks([], query.query.subject);
    console.info({ outcome: found.reason }, 'cold-start find: no listing');
    return {
      status: found.reason === 'client_unavailable' ? 'not_configured' : 'unavailable',
      lines: [],
      urls: [],
      subject: query.query.subject,
      search:
        found.reason === 'client_unavailable'
          ? { ran: false, empty: false, unavailable: true }
          : null,
      pending: found.reason !== 'client_unavailable',
      catalogOutside: null,
    };
  }
  return fromPicks(
    found.picks.filter((pick) => whenFitsWindow(pick.when, input.window)),
    query.query.subject,
  );
}
