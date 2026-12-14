import { acceptCatalogKeywords, catalogForKeywords } from '~/lib/channel/activity/catalog-keyword';
import { deidentifyActivityQuery, namesAPerson } from '~/lib/channel/activity/deidentify';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { isTorontoTown } from '~/lib/channel/activity/toronto-rec';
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
 * Words that are not a catalog search. A lesson phrase is kept whole so
 * "skating lessons" is not the skate drop-in catalog.
 */
const FIND_SEED_SKIP = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'what',
  'whats',
  'about',
  'kids',
  'kid',
  'child',
  'children',
  'year',
  'years',
  'old',
  'please',
  'hale',
  'hey',
  'can',
  'you',
  'your',
  'our',
  'any',
  'some',
  'just',
  'like',
  'love',
  'into',
  'from',
  'they',
  'them',
  'she',
  'her',
  'his',
  'who',
  'how',
  'are',
  'was',
  'does',
  'doing',
  'looking',
  'look',
  'find',
  'finding',
  'want',
  'wanted',
  'need',
  'class',
  'classes',
  'program',
  'programs',
  'saturday',
  'sunday',
  'weekend',
  'summer',
  'winter',
  'spring',
  'fall',
  'autumn',
  'march',
  'break',
  'camp',
  'camps',
  'near',
  'nearby',
  'city',
  'toronto',
]);

/**
 * Catalog words from the parent's message, so the search can start before the
 * capture model returns. Empty when the message does not name an activity.
 * A lesson stays one phrase.
 */
export function seedFindKeywords(text: string): string[] {
  const lesson = /\b(\p{L}+)\s+(lessons?)\b/iu.exec(text);
  if (lesson?.[1] && lesson[2] && !FIND_SEED_SKIP.has(lesson[1].toLowerCase())) {
    const phrase = acceptCatalogKeywords([`${lesson[1]} ${lesson[2]}`]);
    if (phrase.length > 0) return phrase;
  }
  const tokens = text
    .replace(/['’]/gu, '')
    .split(/[^\p{L}]+/u)
    .map((word) => word.trim())
    .filter((word) => word.length >= 3 && !FIND_SEED_SKIP.has(word.toLowerCase()));
  return acceptCatalogKeywords(tokens);
}

export interface NamedFindResult {
  status: 'picks' | 'empty' | 'pending' | 'unavailable' | 'not_configured' | 'refused' | 'outside';
  lines: string[];
  urls: string[];
  /** De-identified subject, for the follow-up row. Null when there is nothing safe to store. */
  subject: string | null;
  search: { ran: boolean; empty: boolean; unavailable?: boolean } | null;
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
  });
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
  return fromPicks(found.picks, query.query.subject);
}
