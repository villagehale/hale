import { MAX_QUERY_FIELD_CHARS, deidentifyActivityQuery } from '~/lib/channel/activity/deidentify';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { activityPlaceOf, activityPlaceOfPostal } from '~/lib/channel/activity/place';
import { presentLabel } from '~/lib/channel/activity/present-label';
import { absoluteHttpsUrl } from '~/lib/format/http-url';
import type { FirstTouchPlace } from './first-touch-place';
import { asciiCopy } from './radar-decide';

/**
 * VIL-385 — the pre-age "what's on this week" lookup.
 *
 * Live search only. No phone, no area code, no street, no child name. A finder
 * that is absent is logged and named `not_configured`; the caller sends the
 * locked empty line. This subject is a search seed, not a parent-facing string.
 */
export const WEEK_FIND_SUBJECT =
  'kids week drop-ins, examples not a limit: swim soccer gym library parks rec centre storytime music';

export type WeekFindOutcome =
  | 'found'
  | 'empty'
  | 'not_configured'
  | 'failed'
  | 'refused'
  | 'budget';

/** How long the first-touch turn waits on the week search. The search may keep running. */
export const WEEK_FIND_BUDGET_MS = 8_000;

/** The shared finder, with its searches side by side. Counts and milliseconds only. */
async function timedWeekFind(
  finder: ActivityFinder,
  query: Parameters<ActivityFinder['find']>[0],
  ageMonths?: readonly number[],
): Promise<Awaited<ReturnType<ActivityFinder['find']>>> {
  const started = Date.now();
  const found = await finder.find(query, {
    reads: 'parallel',
    ...(ageMonths && ageMonths.length > 0 ? { ageMonths } : {}),
  });
  console.info(
    {
      ms: Date.now() - started,
      outcome: found.found ? 'found' : found.reason,
      picks: found.found ? found.picks.length : 0,
    },
    'intake: week find',
  );
  return found;
}

export async function findThisWeek(input: {
  finder: ActivityFinder | null;
  place: FirstTouchPlace;
}): Promise<{ lines: string[]; outcome: WeekFindOutcome }> {
  if (!input.finder) {
    console.info(
      { outcome: 'not_configured', municipality: input.place.municipality },
      'first-touch week find: skipped: not_configured',
    );
    return { lines: [], outcome: 'not_configured' };
  }
  const municipality = input.place.municipality;
  const place = await activityPlaceOfPostal(input.place.postalCode ?? input.place.areaCoarse);
  const query = deidentifyActivityQuery({
    subject: WEEK_FIND_SUBJECT,
    window: 'this week',
    town: place.status === 'known' ? place.town : null,
    stage: null,
    householdNames: [],
  });
  if (!query.ok) {
    console.info(
      { outcome: 'refused', reason: query.refusal, municipality },
      'first-touch week find: query refused',
    );
    return { lines: [], outcome: 'refused' };
  }
  try {
    const found = await timedWeekFind(input.finder, query.query);
    if (!found.found) {
      console.info(
        { outcome: found.reason, municipality, town: query.query.town },
        'first-touch week find: no picks',
      );
      return { lines: [], outcome: 'empty' };
    }
    const lines = found.picks
      .slice(0, 3)
      .map(pickLine)
      .filter((line) => line.length > 0);
    if (lines.length === 0) return { lines: [], outcome: 'empty' };
    return { lines, outcome: 'found' };
  } catch (err) {
    console.error(
      { outcome: 'failed', err: err instanceof Error ? err.name : 'unknown', municipality },
      'first-touch week find: search failed',
    );
    return { lines: [], outcome: 'failed' };
  }
}

/**
 * The same search as {@link findThisWeek}, except a slow finder resolves as
 * `budget` with no lines. The underlying request is not cancelled.
 */
export async function findThisWeekWithin(
  input: { finder: ActivityFinder | null; place: FirstTouchPlace },
  budgetMs = WEEK_FIND_BUDGET_MS,
): Promise<{ lines: string[]; outcome: WeekFindOutcome }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<{ lines: string[]; outcome: 'budget' }>((resolve) => {
    timer = setTimeout(() => {
      console.error({ outcome: 'budget', budgetMs }, 'first-touch week find: budget');
      resolve({ lines: [], outcome: 'budget' });
    }, budgetMs);
  });
  try {
    return await Promise.race([findThisWeek(input), budget]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The find bubble. Numbered pick lines only — no lead, no question. */
export function renderWeekFind(lines: readonly string[]): string | null {
  const shown = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 3);
  if (shown.length === 0) return null;
  return shown.map((line, index) => `${index + 1}. ${line}`).join('\n');
}

function pickLine(pick: ActivityPick): string {
  const name = presentLabel(pick.name);
  if (!name) return '';
  const age = presentLabel(pick.ageFit);
  const who = age ? ` (${age})` : '';
  const whenLabel = presentLabel(pick.when);
  const when = whenLabel ? ` - ${whenLabel}` : '';
  const priceLabel = presentLabel(pick.price);
  const price = priceLabel ? ` - ${priceLabel}` : '';
  return asciiCopy(`${name}${who}${when}${price}`);
}

export interface WeekPick {
  line: string | null;
  url: string | null;
  outcome: WeekFindOutcome;
  town: string | null;
  pick: ActivityPick | null;
}

function httpsUrl(pick: ActivityPick): string | null {
  for (const candidate of [pick.url, pick.sourceUrl]) {
    const page = absoluteHttpsUrl(candidate);
    if (page) return page;
  }
  return null;
}

function weekSubject(ageMonths: readonly number[]): string {
  if (ageMonths.length === 0) return WEEK_FIND_SUBJECT;
  const aged = `${WEEK_FIND_SUBJECT} ages ${ageMonths.join(' ')}`;
  return aged.length <= MAX_QUERY_FIELD_CHARS ? aged : WEEK_FIND_SUBJECT;
}

/**
 * The town a live search can be told. A city the parent named is searched as
 * that city, not as an ambiguous postal area sitting beside it. A code with
 * no city stays on the postal resolver.
 */
function foldTown(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

async function townForWeek(place: FirstTouchPlace): Promise<string | null> {
  if (place.country && place.city) {
    const read = await activityPlaceOf({
      country: place.country,
      province: place.province ?? null,
      city: place.city,
      postalCode: null,
      areaCoarse: null,
    });
    if (read.status !== 'known') return null;
    // The resolver can return only the state. The city on the place is the
    // table's own name, so the search keeps it.
    const city = place.city.trim();
    if (city.length > 0 && !foldTown(read.town).includes(foldTown(city))) {
      console.info(
        { outcome: 'coarsened', town: read.town, city },
        'first-touch week find: resolver dropped the city',
      );
      return [city, place.province, place.country]
        .filter((part) => part && part.length > 0)
        .join(', ');
    }
    return read.town;
  }
  const code = place.postalCode ?? (place.kind === 'postal' ? place.areaCoarse : null);
  if (!code) return null;
  const read = await activityPlaceOfPostal(code);
  return read.status === 'known' ? read.town : null;
}

/**
 * One live pick for this week. The first pick that names a program and who it
 * is for, preferring one whose page is an https URL. A missing finder is
 * `not_configured`. An empty search is `empty`. Nothing here writes a sentence.
 */
export async function findOneThisWeek(input: {
  finder: ActivityFinder | null;
  place: FirstTouchPlace;
  ageMonths?: readonly number[];
}): Promise<WeekPick> {
  const none = (outcome: WeekFindOutcome, town: string | null): WeekPick => ({
    line: null,
    url: null,
    outcome,
    town,
    pick: null,
  });
  if (!input.finder) {
    console.info(
      { outcome: 'not_configured', municipality: input.place.municipality },
      'first-touch week find: skipped: not_configured',
    );
    return none('not_configured', null);
  }
  const town = await townForWeek(input.place);
  if (!town) {
    console.info(
      { outcome: 'refused', reason: 'no_place', municipality: input.place.municipality },
      'first-touch week find: query refused',
    );
    return none('refused', null);
  }
  const query = deidentifyActivityQuery({
    subject: weekSubject(input.ageMonths ?? []),
    window: 'this week',
    town,
    stage: null,
    householdNames: [],
  });
  if (!query.ok) {
    console.info(
      { outcome: 'refused', reason: query.refusal, municipality: input.place.municipality },
      'first-touch week find: query refused',
    );
    return none('refused', town);
  }
  try {
    const found = await timedWeekFind(input.finder, query.query, input.ageMonths);
    if (!found.found) {
      console.info(
        { outcome: found.reason, municipality: input.place.municipality, town },
        'first-touch week find: no picks',
      );
      return none('empty', town);
    }
    const usable = found.picks.filter((pick) => pick.name.trim() && pick.ageFit.trim());
    const pick = usable.find((one) => httpsUrl(one)) ?? usable[0] ?? null;
    if (!pick) return none('empty', town);
    const line = pickLine(pick);
    if (!line) return none('empty', town);
    return { line, url: httpsUrl(pick), outcome: 'found', town, pick };
  } catch (err) {
    console.error(
      { outcome: 'failed', err: err instanceof Error ? err.name : 'unknown' },
      'first-touch week find: search failed',
    );
    return none('failed', town);
  }
}
