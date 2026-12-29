import {
  type FindDay,
  type FindTimeOfDay,
  acceptCatalogKeywords,
  acceptFindDay,
  catalogForKeywords,
  whenFitsWindow,
  windowDaysConstraint,
  windowIsWeekendDropIn,
  windowMonths,
  windowWeekdayName,
} from '~/lib/channel/activity/catalog-keyword';
import { deidentifyActivityQuery, namesAPerson } from '~/lib/channel/activity/deidentify';
import { rankPicksByConstraints } from '~/lib/channel/activity/find-constraints';
import type {
  ActivityFindOptions,
  ActivityFindResult,
  ActivityFinder,
  ActivityPick,
} from '~/lib/channel/activity/lane';
import { locateTorontoPlace } from '~/lib/channel/activity/toronto-place';
import {
  isTorontoTown,
  offeredVenueKey,
  omitOfferedPicks,
  preferKeywordNamePicks,
} from '~/lib/channel/activity/toronto-rec';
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
export function namedFindLine(pick: ActivityPick, requested?: string | null): string {
  const age = pick.ageFit.trim();
  const page = absoluteHttpsUrl(pick.url);
  const venue = pick.venue?.trim() ?? '';
  const area = pick.area?.trim() ?? '';
  const asked = requested?.trim() ?? '';
  return JSON.stringify({
    name: pick.name,
    ...(asked ? { requested: asked } : {}),
    ...(age ? { ageFit: age } : {}),
    ...(pick.when ? { when: pick.when } : {}),
    ...(venue ? { venue } : {}),
    ...(typeof pick.distanceKm === 'number' && Number.isFinite(pick.distanceKm)
      ? { distanceKm: pick.distanceKm }
      : {}),
    ...(area ? { area } : {}),
    ...(pick.price ? { price: pick.price } : {}),
    ...(typeof pick.openings === 'number' ? { openings: pick.openings } : {}),
    ...(pick.openings === 0 ? { full: true } : {}),
    ...(pick.alternative ? { alternative: pick.alternative } : {}),
    ...(pick.misses && pick.misses.length > 0 ? { misses: pick.misses } : {}),
    ...(page ? { ref: linkRef(page) } : {}),
  });
}

/** Page refs and venue keys from find lines already shown to this parent. */
export function offeredKeysFromFindLines(lines: readonly string[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const key = value.trim();
    if (!key) return;
    const fold = key.toLowerCase();
    if (seen.has(fold)) return;
    seen.add(fold);
    keys.push(key);
  };
  for (const line of lines) {
    try {
      const row = JSON.parse(line) as { name?: unknown; venue?: unknown; ref?: unknown };
      if (typeof row.ref === 'string') add(row.ref);
      const name = typeof row.name === 'string' ? row.name.trim() : '';
      const venue = typeof row.venue === 'string' ? row.venue.trim() : '';
      if (name && venue) add(offeredVenueKey(name, venue));
      else if (name && typeof row.ref !== 'string') add(name);
    } catch {
      // Older numbered map lines are not named-find JSON.
    }
  }
  return keys;
}

/** Prior offered keys plus the classes on these find lines. */
export function mergeOfferedKeys(
  prior: readonly string[] | null | undefined,
  lines: readonly string[],
): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const key of [...(prior ?? []), ...offeredKeysFromFindLines(lines)]) {
    const trimmed = key.trim();
    if (!trimmed) continue;
    const fold = trimmed.toLowerCase();
    if (seen.has(fold)) continue;
    seen.add(fold);
    keys.push(trimmed);
  }
  return keys;
}

function offeredReplies(priorReply: string | readonly string[] | null | undefined): string[] {
  if (!priorReply) return [];
  return (typeof priorReply === 'string' ? [priorReply] : [...priorReply])
    .map((reply) => reply.trim())
    .filter(Boolean);
}

function parseOfferedLine(line: string): { name: string; venue: string; ref: string } | null {
  try {
    const row = JSON.parse(line) as { name?: unknown; venue?: unknown; ref?: unknown };
    return {
      name: typeof row.name === 'string' ? row.name.trim() : '',
      venue: typeof row.venue === 'string' ? row.venue.trim() : '',
      ref: typeof row.ref === 'string' ? row.ref.trim() : '',
    };
  } catch {
    return null;
  }
}

function isBareOfferedName(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.length > 0 && !/^link-[0-9a-f]{6}$/i.test(trimmed) && !trimmed.includes(' @ ');
}

/**
 * A bare class name cannot say which venue was offered. On a too-far follow-up,
 * recover that venue from the earlier find lines or the earlier reply.
 */
export function recoverNameOnlyOfferedKeys(input: {
  offered?: readonly string[] | null;
  priorFindLines?: readonly string[] | null;
  priorReply?: string | readonly string[] | null;
}): string[] {
  const offered = [...(input.offered ?? [])];
  const replies = offeredReplies(input.priorReply);
  const lines = (input.priorFindLines ?? [])
    .map(parseOfferedLine)
    .filter((row): row is { name: string; venue: string; ref: string } => row !== null);
  const add = (value: string) => {
    const key = value.trim();
    if (!key) return;
    if (offered.some((seen) => seen.toLowerCase() === key.toLowerCase())) return;
    offered.push(key);
  };
  for (const key of input.offered ?? []) {
    if (!isBareOfferedName(key)) continue;
    const named = lines.filter((row) => row.name.toLowerCase() === key.trim().toLowerCase());
    let recovered = false;
    for (let index = replies.length - 1; index >= 0; index -= 1) {
      const folded = replies[index]?.toLowerCase() ?? '';
      const hits = named.filter((row) => row.venue && folded.includes(row.venue.toLowerCase()));
      if (hits.length === 0) continue;
      for (const hit of hits) {
        if (hit.venue) add(offeredVenueKey(hit.name, hit.venue));
        if (hit.ref) add(hit.ref);
      }
      recovered = true;
      break;
    }
    if (!recovered && named.length === 1 && named[0]?.venue) {
      add(offeredVenueKey(named[0].name, named[0].venue));
      if (named[0].ref) add(named[0].ref);
    }
  }
  return offered;
}

function dropNameOnlyReplyVenue(
  pick: ActivityPick,
  offered: readonly string[] | null | undefined,
  priorFindLines: readonly string[] | null | undefined,
  priorReply: string | readonly string[] | null | undefined,
): boolean {
  const name = pick.name.trim().toLowerCase();
  const venue = pick.venue?.trim().toLowerCase() ?? '';
  if (!name || !venue) return false;
  if (!(offered ?? []).some((key) => isBareOfferedName(key) && key.trim().toLowerCase() === name)) {
    return false;
  }
  const lined = (priorFindLines ?? [])
    .map(parseOfferedLine)
    .some((row) => row?.name.toLowerCase() === name && Boolean(row.venue));
  if (lined) return false;
  return offeredReplies(priorReply).some((reply) => reply.toLowerCase().includes(venue));
}

/** Find lines whose venue, page, or unique class name appears in Hale's reply. */
export function linesNamedInReply(reply: string, lines: readonly string[]): string[] {
  const folded = reply.toLowerCase();
  const parsed = lines.map((line) => {
    try {
      const row = JSON.parse(line) as { name?: unknown; venue?: unknown; ref?: unknown };
      return {
        line,
        name: typeof row.name === 'string' ? row.name.trim() : '',
        venue: typeof row.venue === 'string' ? row.venue.trim() : '',
        ref: typeof row.ref === 'string' ? row.ref.trim() : '',
      };
    } catch {
      return { line, name: '', venue: '', ref: '' };
    }
  });
  return parsed
    .filter((row) => {
      if (row.ref && folded.includes(row.ref.toLowerCase())) return true;
      if (row.venue && folded.includes(row.venue.toLowerCase())) return true;
      if (!row.name || !folded.includes(row.name.toLowerCase())) return false;
      const sameName = parsed.filter(
        (other) => other.name.toLowerCase() === row.name.toLowerCase(),
      );
      return sameName.length === 1;
    })
    .map((row) => row.line);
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

function fromPicks(
  picks: readonly ActivityPick[],
  subject: string | null,
  requested?: string | null,
  incomplete = false,
): NamedFindResult {
  const lines = picks.map((pick) => namedFindLine(pick, requested));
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
      search: { ran: true, empty: !incomplete },
      pending: false,
      catalogOutside: null,
    };
  }
  const fit = picks.some((pick) => !pick.misses || pick.misses.length === 0);
  return {
    status: 'picks',
    lines,
    urls,
    subject,
    search: { ran: true, empty: incomplete ? false : !fit },
    pending: false,
    catalogOutside: null,
  };
}

function findHasFit(found: ActivityFindResult): boolean {
  return found.found && found.picks.some((pick) => !pick.misses || pick.misses.length === 0);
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
  preferTransit?: boolean | null;
  timeOfDay?: FindTimeOfDay | null;
  avoidMidday?: boolean | null;
  day?: FindDay | null;
  maxPrice?: number | null;
  /** Venue keys or page refs already offered to this parent. */
  offered?: readonly string[] | null;
  /** The parent said the offered class is too far. */
  tooFar?: boolean | null;
  /** Find lines from the earlier search, used to recover a name-only offer. */
  priorFindLines?: readonly string[] | null;
  /** Earlier Hale replies, used to recover a name-only offer. */
  priorReply?: string | readonly string[] | null;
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
  const classLimits = Boolean(input.day || input.timeOfDay || typeof input.maxPrice === 'number');
  // Empty keywords with a day, time, or price still read the class catalog.
  // Without that, an unnamed under-$20 ask never reaches the keyword walk.
  const unnamed = keywords.length === 0 && !classLimits && !windowIsWeekendDropIn(input.window);
  const subjectSeed =
    choice.keywords[0] ??
    (keywords.length === 0 && classLimits
      ? WEEK_FIND_SUBJECT
      : choice.program === 'weekend'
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
  const offered =
    input.tooFar === true
      ? recoverNameOnlyOfferedKeys({
          offered: input.offered,
          priorFindLines: input.priorFindLines,
          priorReply: input.priorReply,
        })
      : input.offered;
  const day = input.day ?? acceptFindDay(windowWeekdayName(input.window));
  const toronto = isTorontoTown(query.query.town);
  const controller = new AbortController();
  const kill = setTimeout(() => controller.abort(), NAMED_FIND_BUDGET_MS);
  if (typeof kill.unref === 'function') kill.unref();
  const unnamedCatalog = toronto && keywords.length === 0 && classLimits;
  const findOptions = (catalog: boolean): ActivityFindOptions => ({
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
    ...(offered && offered.length > 0 ? { offered } : {}),
    ...(day ? { day } : {}),
    ...(input.timeOfDay ? { timeOfDay: input.timeOfDay } : {}),
    ...(typeof input.maxPrice === 'number' ? { maxPrice: input.maxPrice } : {}),
    ...(catalog && toronto && !unnamed
      ? {
          toronto: {
            catalog: keywords.length === 0 && classLimits ? 'keyword' : choice.program,
            keyword: choice.keywords[0] ?? null,
            ...(choice.keywords.length > 0 ? { keywords: choice.keywords } : {}),
            ...(input.exclude && input.exclude.length > 0 ? { exclude: input.exclude } : {}),
            ...(input.preferCheap === true ? { preferCheap: true } : {}),
            ...(input.shortCommitment === true ? { shortCommitment: true } : {}),
            ...(windowDaysConstraint(input.window)
              ? { days: windowDaysConstraint(input.window) }
              : {}),
            ...(input.window ? { window: input.window } : {}),
            ...(input.timeOfDay ? { time: input.timeOfDay } : {}),
            ...(input.avoidMidday === true ? { avoidMidday: true } : {}),
            ...(day ? { day } : {}),
            ...(typeof input.maxPrice === 'number' ? { maxPrice: input.maxPrice } : {}),
          },
        }
      : {}),
    ...(input.exclude && input.exclude.length > 0 ? { exclude: input.exclude } : {}),
    ...(input.preferCheap === true ? { preferCheap: true } : {}),
    ...(input.shortCommitment === true ? { shortCommitment: true } : {}),
    ...(windowDaysConstraint(input.window) ? { days: windowDaysConstraint(input.window) } : {}),
  });
  const work = (async () => {
    const first = await input.finder.find(query.query, findOptions(true));
    // A capped unnamed walk that found no fit is not a complete search. Fall
    // back to the week search the unnamed path already uses, which does not
    // force the keyword catalog.
    if (unnamedCatalog && first.truncated === true && !findHasFit(first)) {
      const week = await input.finder.find(query.query, findOptions(false));
      return { found: week, incomplete: week.truncated === true || !findHasFit(week) };
    }
    return { found: first, incomplete: first.truncated === true && !findHasFit(first) };
  })().then(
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
  const found = raced.found.found;
  const incomplete = raced.found.incomplete;
  if (!found.found) {
    if (found.reason === 'no_picks') {
      return fromPicks([], query.query.subject, undefined, incomplete);
    }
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
  const monthWindow = windowMonths(input.window)
    ? input.window
    : windowWeekdayName(input.window)
      ? null
      : input.window;
  const named = preferKeywordNamePicks(
    found.picks.filter((pick) => whenFitsWindow(pick.when, monthWindow)),
    keywords,
  );
  const unused = omitOfferedPicks(named, offered).filter(
    (pick) =>
      input.tooFar !== true ||
      !dropNameOnlyReplyVenue(pick, input.offered, input.priorFindLines, input.priorReply),
  );
  // When every remaining row was already offered, keep the closest of those so
  // the reply can name it and say none is closer.
  const kept = unused.length > 0 ? unused : named;
  const ranked = rankPicksByConstraints(kept, {
    day,
    time: input.timeOfDay,
    maxPrice: input.maxPrice,
    ageMonths: input.ageMonths,
  });
  return fromPicks(
    ranked,
    query.query.subject,
    keywords[0] ?? null,
    incomplete && !findHasFit(found),
  );
}
