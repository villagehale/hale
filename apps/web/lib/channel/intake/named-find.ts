import {
  acceptCatalogKeyword,
  acceptCatalogKeywords,
  catalogForKeywords,
} from '~/lib/channel/activity/catalog-keyword';
import { deidentifyActivityQuery, namesAPerson } from '~/lib/channel/activity/deidentify';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { isTorontoTown } from '~/lib/channel/activity/toronto-rec';
import { townLabel } from '~/lib/channel/town-label';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import { dayKeyIn } from '~/lib/plan/spine';

/**
 * One live search when a parent names an activity during the cold-start walk.
 *
 * The keyword is the model's field. The child's name and age stay off the
 * query: age is applied to the rows after they come back. A finder that is
 * absent is logged and named `not_configured` (rule #11). A search that does
 * not return inside the budget is `pending`: the reply says it is looking,
 * and the caller writes an activity_followup so the look is owed.
 */
/**
 * One catalog round. A page that already fits ends the read. When it does not,
 * the next pages are read together. With the find-speak caps this stays inside
 * the 25s worst.
 */
export const NAMED_FIND_BUDGET_MS = 5_000;

/**
 * The city the catalog covers. A postal area such as M5V is not a city, so it
 * is not read as outside Toronto. The municipality is. A postal that maps to
 * no covered municipality is outside, the way a named city outside Toronto is.
 */
export function catalogTown(
  place:
    | {
        city?: string | null;
        municipality?: string | null;
        kind?: string | null;
        areaCoarse?: string | null;
      }
    | null
    | undefined,
): string | null {
  const city = place?.city?.trim();
  if (city) return city;
  const municipality = place?.municipality?.trim();
  if (municipality) return townLabel(municipality);
  if (place?.kind !== 'postal') return null;
  const area = place.areaCoarse?.trim();
  return area && area.length > 0 ? area : 'outside';
}

/**
 * The parent's message, when the whole message is already one catalog keyword.
 * Nothing is dropped and nothing is split. A longer message waits for the
 * model's fields. "March break camp" stays that phrase. "no thanks" stays
 * "no thanks". A sentence is not a word list.
 */
export function rawCatalogKeyword(text: string): string | null {
  const trimmed = text.trim();
  const accepted = acceptCatalogKeyword(trimmed);
  return accepted === trimmed ? accepted : null;
}

/**
 * The whole message, when it is not already one catalog keyword. A capture
 * that timed out still searches this. It is not split into words.
 */
/**
 * The whole message, when capture timed out and it is not already one catalog
 * keyword. The model's find fields are the intent when capture returns. This
 * only bounds the size. It does not decide from letters, digits, or punctuation.
 */
export function rawAskForFind(text: string): string | null {
  const trimmed = text.replace(/\s+/gu, ' ').trim();
  if (trimmed.length < 2 || trimmed.length > 80) return null;
  if (acceptCatalogKeyword(trimmed) === trimmed) return null;
  return trimmed;
}

export interface NamedFindResult {
  status: 'picks' | 'empty' | 'pending' | 'unavailable' | 'not_configured' | 'refused' | 'outside';
  lines: string[];
  urls: string[];
  /** De-identified subject, for the follow-up row. Null when there is nothing safe to store. */
  subject: string | null;
  search: {
    ran: boolean;
    empty: boolean;
    unavailable?: boolean;
    seasonEmpty?: boolean;
    ageEmpty?: boolean;
  } | null;
  pending: boolean;
  /** The city, when it is outside the Toronto catalog and no search was run. */
  catalogOutside: string | null;
}

/**
 * Fields, not a sentence. The model writes the reply in the parent's language
 * and does not copy an English label out of the line.
 */
export function namedFindLine(pick: ActivityPick): string {
  const age = pick.ageFit.trim();
  return JSON.stringify({
    name: pick.name,
    ...(age ? { ageFit: age } : {}),
    ...(pick.when ? { when: pick.when } : {}),
    price: pick.price ?? null,
    ...(typeof pick.openings === 'number' ? { openings: pick.openings } : {}),
    ...(pick.alternative ? { alternative: pick.alternative } : {}),
    ...(pick.fitsMonths && pick.fitsMonths.length > 0 ? { fitsMonths: [...pick.fitsMonths] } : {}),
    ...(pick.missesMonths && pick.missesMonths.length > 0
      ? { missesMonths: [...pick.missesMonths] }
      : {}),
  });
}

function listingWords(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);
}

/**
 * The catalog phrase, as its own run of words. Scattered words from two
 * different options are not a third option.
 */
function phraseAt(body: string, phrase: string): number {
  const wanted = listingWords(phrase);
  if (wanted.length === 0) return -1;
  const hay = listingWords(body);
  for (let start = 0; start <= hay.length - wanted.length; start += 1) {
    if (wanted.every((word, index) => hay[start + index] === word)) return start;
  }
  return -1;
}

/** The catalog's own words, in order and together, are in the reply. */
function phraseIn(body: string, phrase: string): boolean {
  return phraseAt(body, phrase) >= 0;
}

function lineRecord(line: string): { name?: string; when?: string } | null {
  try {
    const parsed = JSON.parse(line) as { name?: unknown; when?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
      ...(typeof parsed.when === 'string' ? { when: parsed.when } : {}),
    };
  } catch {
    return null;
  }
}

function tokenAt(body: string, phrase: string): number {
  return phraseAt(body, phrase);
}

/** A longer catalog name that also appears is the option. The shorter one is not a second option. */
function coveredByLonger(name: string, others: readonly { name: string }[], body: string): boolean {
  const words = listingWords(name);
  return others.some((other) => {
    const longer = listingWords(other.name);
    if (longer.length <= words.length) return false;
    if (tokenAt(body, other.name) < 0) return false;
    let at = 0;
    for (const word of words) {
      const found = longer.indexOf(word, at);
      if (found < 0) return false;
      at = found + 1;
    }
    return true;
  });
}

/**
 * One page per option the reply named, in the order it named them. A section
 * whose program is not in the reply does not go out. Extra sections of a
 * program the reply named once do not go out, unless the reply also names
 * that section's day or time.
 */
export function urlsNamedInListing(
  body: string,
  lines: readonly string[],
  urls: readonly string[],
): string[] {
  const named = lines.flatMap((line, index) => {
    const url = urls[index] ?? '';
    const record = lineRecord(line);
    if (!url || !record?.name || !phraseIn(body, record.name)) return [];
    return [{ url, name: record.name, when: record.when ?? '', at: tokenAt(body, record.name) }];
  });
  const options = named.filter((entry) => !coveredByLonger(entry.name, named, body));
  if (options.length === 0) return [];
  const byName = new Map<string, typeof options>();
  for (const entry of options) {
    const key = entry.name.toLowerCase();
    const list = byName.get(key);
    if (list) list.push(entry);
    else byName.set(key, [entry]);
  }
  const chosen: { url: string; at: number }[] = [];
  for (const group of byName.values()) {
    const timed = group.filter((entry) => {
      const clocks = listingWords(entry.when).filter((word) => /^\d+$/u.test(word));
      return clocks.some((clock) => listingWords(body).includes(clock));
    });
    const dated =
      timed.length > 0
        ? timed
        : group.filter((entry) => {
            const day = listingWords(entry.when)[0] ?? '';
            return day.length > 0 && listingWords(body).includes(day);
          });
    const byDay = new Map<string, (typeof group)[number]>();
    for (const entry of dated) {
      const day = listingWords(entry.when)[0] ?? entry.url;
      if (!byDay.has(day)) byDay.set(day, entry);
    }
    const rows = byDay.size > 0 ? [...byDay.values()] : group.slice(0, 1);
    for (const row of rows) {
      const day = listingWords(row.when)[0] ?? '';
      const at = day.length > 0 ? tokenAt(body, day) : row.at;
      chosen.push({ url: row.url, at: at >= 0 ? at : row.at });
    }
  }
  chosen.sort((left, right) => left.at - right.at);
  return uniqueUrls(chosen.map((entry) => entry.url));
}

function uniqueUrls(urls: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function fromPicks(picks: readonly ActivityPick[], subject: string | null): NamedFindResult {
  const lines = picks.map(namedFindLine);
  const urls = uniqueUrls(
    picks.flatMap((pick) => {
      const url = absoluteHttpsUrl(pick.url);
      return url ? [url] : [];
    }),
  );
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
  keyword: string | null;
  keywords?: readonly string[] | null;
  window: 'weekend' | null;
  /** ISO dates and the activity the model named, plus a stored Toronto district. */
  fit?: {
    from?: string | null;
    until?: string | null;
    activity?: string | null;
    locality?: string | null;
  };
  ageMonths: readonly number[];
  now: Date;
  timeZone: string | null;
  householdNames: readonly string[];
  /** The parent's message when capture timed out and it is not one catalog keyword. */
  rawAsk?: string | null;
}): Promise<NamedFindResult> {
  const town = input.town?.trim() ?? '';
  if (town !== '' && !isTorontoTown(town)) {
    console.info({ outcome: 'outside' }, 'cold-start find: city is outside the catalog');
    return {
      status: 'outside',
      lines: [],
      urls: [],
      subject: null,
      search: null,
      pending: false,
      catalogOutside: town,
    };
  }
  const keywords = acceptCatalogKeywords([
    ...(input.keyword ? [input.keyword] : []),
    ...(input.keywords ?? []),
  ]).filter((word) => !namesAPerson(word, input.householdNames));
  const raw = keywords.length === 0 ? rawAskForFind(input.rawAsk ?? '') : null;
  const choice = raw
    ? { program: 'keyword' as const, keywords: [raw] }
    : catalogForKeywords(keywords, input.window);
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
  const subjectSeed =
    choice.keywords[0] ?? (choice.program === 'weekend' ? 'weekend drop-in' : choice.program);
  const today = input.timeZone ? dayKeyIn(input.now, input.timeZone) : null;
  const query = deidentifyActivityQuery({
    subject: subjectSeed,
    town: input.town,
    stage: null,
    householdNames: input.householdNames,
    today,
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
      ...(toronto
        ? {
            toronto: {
              catalog: choice.program,
              keyword: choice.keywords[0] ?? null,
              ...(choice.keywords.length > 0 ? { keywords: choice.keywords } : {}),
              fit: {
                from: input.fit?.from ?? null,
                until: input.fit?.until ?? null,
                activity: input.fit?.activity ?? null,
                locality: input.fit?.locality ?? null,
              },
            },
          }
        : {}),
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
    if (found.reason === 'no_picks') {
      const empty = fromPicks([], query.query.subject);
      if (empty.search && (found.seasonEmpty || found.ageEmpty)) {
        return {
          ...empty,
          search: {
            ...empty.search,
            ...(found.seasonEmpty ? { seasonEmpty: true } : {}),
            ...(found.ageEmpty ? { ageEmpty: true } : {}),
          },
        };
      }
      return empty;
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
  return fromPicks(found.picks, query.query.subject);
}
