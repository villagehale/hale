import { acceptCatalogKeyword, catalogForKeyword } from '~/lib/channel/activity/catalog-keyword';
import { deidentifyActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { isTorontoTown } from '~/lib/channel/activity/toronto-rec';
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

export interface NamedFindResult {
  status: 'picks' | 'empty' | 'pending' | 'unavailable' | 'not_configured' | 'refused';
  lines: string[];
  urls: string[];
  /** De-identified subject, for the follow-up row. Null when there is nothing safe to store. */
  subject: string | null;
  search: { ran: boolean; empty: boolean; unavailable?: boolean } | null;
  pending: boolean;
}

export function namedFindLine(pick: ActivityPick): string {
  const tag =
    pick.alternative === 'nearby_age'
      ? 'Nearby age: '
      : pick.alternative === 'other_session'
        ? 'Other session: '
        : '';
  const age = pick.ageFit.trim() ? ` (${pick.ageFit.trim()})` : '';
  const bits = [
    pick.when,
    pick.price,
    typeof pick.openings === 'number' ? `${pick.openings} spots open` : null,
  ].filter((bit): bit is string => Boolean(bit));
  return `${tag}${pick.name}${age}${bits.length > 0 ? ` — ${bits.join(', ')}` : ''}`;
}

function fromPicks(picks: readonly ActivityPick[], subject: string | null): NamedFindResult {
  const lines = picks.map(namedFindLine);
  const urls = picks.flatMap((pick) =>
    pick.url && /^https:\/\//.test(pick.url) ? [pick.url] : [],
  );
  if (lines.length === 0) {
    return {
      status: 'empty',
      lines: [],
      urls: [],
      subject,
      search: { ran: true, empty: true },
      pending: false,
    };
  }
  return {
    status: 'picks',
    lines,
    urls,
    subject,
    search: { ran: true, empty: false },
    pending: false,
  };
}

export async function runNamedFind(input: {
  finder: ActivityFinder | null;
  town: string | null;
  keyword: string | null;
  window: 'weekend' | null;
  ageMonths: readonly number[];
  now: Date;
  timeZone: string | null;
  householdNames: readonly string[];
}): Promise<NamedFindResult> {
  const keyword = acceptCatalogKeyword(input.keyword);
  const choice = catalogForKeyword(keyword, input.window);
  if (!input.finder) {
    console.info({ outcome: 'not_configured' }, 'cold-start find: skipped: not_configured');
    return {
      status: 'not_configured',
      lines: [],
      urls: [],
      subject: null,
      search: { ran: false, empty: false, unavailable: true },
      pending: false,
    };
  }
  const subjectSeed =
    choice.keyword ?? (choice.program === 'weekend' ? 'weekend drop-in' : choice.program);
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
      ...(toronto ? { toronto: { catalog: choice.program, keyword: choice.keyword } } : {}),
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
    };
  }
  return fromPicks(found.picks, query.query.subject);
}
