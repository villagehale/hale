import type Anthropic from '@anthropic-ai/sdk';
import { type RegisteredTool, cachedSystem, defineTool, pickModel } from '@hale/agent';
import { z } from 'zod';
import { deidentifyActivitySubject } from '~/lib/channel/activity/deidentify';
import { readEvidence } from '~/lib/channel/activity/evidence';
import { loadCronSkill } from '~/lib/cron/skill';
import { activityClient } from '~/lib/pipeline/client';
import { linkRef } from './activity-links';
import { type DatedPlace, datesForAsk, isoDay } from './place-for-dates';

/**
 * A live reading for this turn: current conditions, hours, a closure, whether
 * something is on. The coach writes the text. This tool only brings back what a
 * search found just now, for the place the family is on the dates asked.
 *
 * A search that found nothing comes back as `lookedUp: false` and a named
 * reason, with no figure attached (rule #11). The stored forecast is not a
 * fallback and is not on this result.
 */

const SEARCH_SKILL = 'live-conditions-search';
const MAX_READING_CHARS = 700;

export interface ConditionsQuery {
  what: string;
  place: string;
  dates: readonly string[];
}

export type ConditionsSearchResult =
  | { ok: true; reading: string; sources: string[] }
  | { ok: false; reason: 'no_current_source' | 'search_failed' };

export type ConditionsSearch = (input: ConditionsQuery) => Promise<ConditionsSearchResult>;

export type WhereOn = (
  familyId: string,
  input: { named?: string | null; dates: readonly string[] },
) => Promise<DatedPlace | null>;

function clip(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_READING_CHARS) return trimmed;
  return trimmed.slice(0, MAX_READING_CHARS).trim();
}

/** The search this turn. Notes with no results under them are memory, and dropped. */
export async function searchLiveConditions(
  input: ConditionsQuery,
): Promise<ConditionsSearchResult> {
  const skill = await loadCronSkill(SEARCH_SKILL);
  let message: Anthropic.Message;
  try {
    message = await activityClient()
      .messages.stream({
        model: pickModel(skill.meta.task),
        max_tokens: 600,
        system: cachedSystem(skill.instructions),
        tools: [{ name: 'web_search', type: 'web_search_20250305', max_uses: 2 }],
        messages: [
          {
            role: 'user',
            content: JSON.stringify({
              what: input.what,
              place: input.place,
              dates: input.dates,
            }),
          },
        ],
      })
      .finalMessage();
  } catch (err) {
    console.warn(
      { err: err instanceof Error ? err.name : 'unknown' },
      'coach: live conditions search failed',
    );
    return { ok: false, reason: 'search_failed' };
  }
  const evidence = readEvidence(new Date(), message.content);
  if (evidence.searchResults === 0) return { ok: false, reason: 'no_current_source' };
  const fromHits = (evidence.searchHits ?? [])
    .map((hit) => hit.title.trim())
    .filter((title) => title !== '')
    .join('\n');
  const reading = clip(evidence.prose.trim() || fromHits);
  if (reading === '') return { ok: false, reason: 'no_current_source' };
  const sources = (evidence.searchHits ?? [])
    .map((hit) => hit.url)
    .filter((url) => url.startsWith('https://'))
    .slice(0, 3);
  console.info(
    { results: evidence.searchResults, sources: sources.length },
    'coach: live conditions searched',
  );
  return { ok: true, reading, sources };
}

export function lookupConditionsTool(args: {
  familyId: string;
  now: Date;
  whereOn?: WhereOn;
  householdNames: (familyId: string) => Promise<readonly string[]>;
  /** Today on the family's clock, `YYYY-MM-DD` or `YYYY-MM-DD (Weekday)`. */
  today: () => Promise<string | null>;
  /** Records a page so a `[link-…]` marker in the reply becomes that page's bubble. */
  onLinks?: (links: readonly { title: string; url: string }[]) => void;
  search?: ConditionsSearch;
}): RegisteredTool {
  const search = args.search ?? searchLiveConditions;
  return defineTool({
    name: 'lookup_conditions',
    description:
      "Look up what is true right now for this family: the current weather, today's hours, a closure, or whether a place is open. Call it in this turn before answering any of those. `what` is the question in a short phrase with no person's name and no street. `dates` are the YYYY-MM-DD days they asked about; omit them for today. `window` is today, tomorrow, or this weekend when you have no date yet. `area` is a place they named. The family's place for those dates is decided in code (a trip covering the dates, then where they are, then home) and comes back as `place`. Say that place. A result with `lookedUp: false` has no reading: say you could not check, and do not use a figure from memory, an earlier message, or the forecast in your context. `reading` is this turn's lookup. `sources` is at most one page ref; cite it as [that ref] in the bubble about it, and only when the parent would open the page. Never type a URL.",
    inputSchema: z.object({
      what: z.string().min(1).max(200),
      dates: z.array(z.string()).max(4).optional(),
      window: z.string().max(40).optional(),
      area: z.string().max(80).optional(),
    }),
    inputExamples: [
      { what: 'current weather and today high' },
      { what: 'library hours today', dates: ['2026-12-02'] },
      { what: 'weather', window: 'this weekend' },
    ],
    monetary: false,
    touchesChildContent: false,
    handler: async (input) => {
      if (!args.whereOn) return { lookedUp: false as const, reason: 'not_configured' as const };
      const names = await args.householdNames(args.familyId);
      const subject = deidentifyActivitySubject(input.what, names);
      if (!subject.ok) {
        return { lookedUp: false as const, reason: subject.refusal };
      }
      const today = isoDay(await args.today());
      const dates = datesForAsk({
        dates: input.dates,
        window: input.window,
        today,
      });
      const asked = dates.length > 0 ? dates : today ? [today] : [];
      let place: DatedPlace | null;
      try {
        place = await args.whereOn(args.familyId, { named: input.area ?? null, dates: asked });
      } catch (err) {
        console.warn(
          { err: err instanceof Error ? err.name : 'unknown' },
          'coach: live conditions place unavailable',
        );
        return { lookedUp: false as const, reason: 'no_place' as const };
      }
      if (!place) return { lookedUp: false as const, reason: 'no_place' as const };
      const found = await search({ what: subject.value, place: place.town, dates: asked });
      if (!found.ok) {
        return { lookedUp: false as const, reason: found.reason, place };
      }
      const page = found.sources.find((url) => url.startsWith('https://'));
      if (page && args.onLinks) args.onLinks([{ title: place.town, url: page }]);
      return {
        lookedUp: true as const,
        place,
        dates: asked,
        reading: found.reading,
        ...(page && args.onLinks ? { sources: [linkRef(page)] } : {}),
      };
    },
  });
}
