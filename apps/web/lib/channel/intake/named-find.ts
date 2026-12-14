import { acceptCatalogKeywords, catalogForKeywords } from '~/lib/channel/activity/catalog-keyword';
import { deidentifyActivityQuery, namesAPerson } from '~/lib/channel/activity/deidentify';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { isTorontoTown } from '~/lib/channel/activity/toronto-rec';
import { noteTurnStage } from '~/lib/channel/intake/turn-timing';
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
export const NAMED_FIND_BUDGET_MS = 8_000;

/** The listing names up to two programs. The prompt and the links are those rows. */
export const SHOWN_FIND_ROWS = 2;

export function uniqueShownUrls(urls: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    unique.push(url);
  }
  return unique;
}

export function shownFindRows<T extends { lines: string[]; urls: string[] }>(found: T): T {
  return {
    ...found,
    lines: found.lines.slice(0, SHOWN_FIND_ROWS),
    urls: uniqueShownUrls(found.urls).slice(0, SHOWN_FIND_ROWS),
  };
}

/** The links under a reply. The same URL is one link, and a URL already in the reply is not added. */
export function appendCatalogLinks(voiced: string, urls: readonly string[]): string {
  const extra = uniqueShownUrls(urls).filter((url) => !voiced.includes(url));
  if (extra.length === 0) return voiced;
  return `${voiced}\n\n${extra.join('\n\n')}`;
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
    ...(pick.price ? { price: pick.price } : {}),
    ...(typeof pick.openings === 'number' ? { openings: pick.openings } : {}),
    ...(pick.alternative ? { alternative: pick.alternative } : {}),
  });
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

export async function runNamedFind(
  input: Parameters<typeof runNamedFindSearch>[0],
): Promise<NamedFindResult> {
  const started = performance.now();
  const result = await runNamedFindSearch(input);
  noteTurnStage({
    stage: 'catalog',
    ms: performance.now() - started,
    outcome: result.status,
  });
  return result;
}

async function runNamedFindSearch(input: {
  finder: ActivityFinder | null;
  town: string | null;
  keyword: string | null;
  keywords?: readonly string[] | null;
  window: 'weekend' | null;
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
