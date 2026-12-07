import type { Database } from '@hale/db';
import { deidentifyActivityQuery } from '~/lib/channel/activity/deidentify';
import { type ActivityFinder, createActivityFinder } from '~/lib/channel/activity/lane';
import { readActivityPlace } from '~/lib/channel/activity/place';
import { readFamilyLocalTime, readFamilyToday } from '~/lib/channel/activity/reader';
import { activityClient, modelConfigured } from '~/lib/pipeline/client';

/** What the group-safe line is handed from a live search: one pick, public facts only. */
export interface GroupLookup {
  title: string;
  when: string | null;
  place: string | null;
}

/** How long a group ask waits on the live search before the line is written without it.
 * One Gemini search read ran 24s on Preview (Dec 6), so 25s declined a real ask. */
export const GROUP_FIND_BUDGET_MS = 40_000;

/**
 * VIL-952 · a real ask in a group gets a live search, not "I don't have that here".
 *
 * Group-safe (VIL-456): no family's calendar, inbox or children reach the search or the
 * line. The query is the asker's own words, through the same de-identifying gate every
 * find uses, plus the coarse town of the asking parent's family and that family's own
 * date. The model reads the pick as `facts.lookup` and decides whether it answers the ask;
 * a question that is not a find gets no pick it can use, and says so in its own words.
 * Every miss (no model, no place, refused words, nothing found, budget) is a null lookup
 * with its reason logged; the line is still written.
 */
export async function groupAskLookup(
  database: Database,
  input: {
    familyId: string;
    words: string;
    finder?: ActivityFinder | null;
    budgetMs?: number;
    now?: Date;
    /** Seams for tests; absent reads the family's place and own day from the DB. */
    readPlace?: typeof readActivityPlace;
    readToday?: typeof readFamilyToday;
    readLocalTime?: typeof readFamilyLocalTime;
  },
): Promise<GroupLookup | null> {
  const finder =
    input.finder === undefined
      ? modelConfigured()
        ? createActivityFinder(activityClient)
        : null
      : input.finder;
  if (!finder) return logged('not_configured');
  const place = await (input.readPlace ?? readActivityPlace)(database, input.familyId).catch(
    () => null,
  );
  if (!place || place.status !== 'known') return logged('no_place');
  const [today, localTime] = await Promise.all([
    (input.readToday ?? readFamilyToday)(database, input.familyId, input.now),
    (input.readLocalTime ?? readFamilyLocalTime)(database, input.familyId, input.now),
  ]);
  const query = deidentifyActivityQuery({
    subject: input.words,
    town: place.town,
    stage: null,
    householdNames: [],
    today,
    localTime,
  });
  if (!query.ok) return logged(`refused_${query.refusal}`);
  const budgetMs = input.budgetMs ?? GROUP_FIND_BUDGET_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    const found = await finder.find(query.query, {
      reads: 'parallel',
      budgetMs,
      signal: controller.signal,
    });
    if (!found.found || found.picks.length === 0) {
      return logged(found.found ? 'empty' : found.reason);
    }
    const pick = found.picks[0];
    if (!pick) return logged('empty');
    console.info({ outcome: 'found', picks: found.picks.length }, 'group find: lookup');
    return { title: pick.name, when: pick.when, place: pick.sourceName || null };
  } catch (err) {
    return logged(
      controller.signal.aborted ? 'budget' : err instanceof Error ? err.name : 'failed',
    );
  } finally {
    clearTimeout(timer);
  }
}

function logged(outcome: string): null {
  console.info({ outcome }, 'group find: no lookup');
  return null;
}
