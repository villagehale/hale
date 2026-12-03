import type { Database } from '@hale/db';
import { speak } from '~/lib/channel/spoken-line';
import { CRON_SWEEP_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { winterCycleLabel } from '~/lib/registration/city/cycle';
import { ownCityAskLookupKilled } from '~/lib/registration/city/flag';
import { type CityLookup, lookupCityRegistration } from '~/lib/registration/city/lookup';
import { type CityPlace, readOwnCity } from '~/lib/registration/city/place';
import {
  latestCityReading,
  recordCityReading,
  recordUnfinishedLookup,
} from '~/lib/registration/city/store';
import { cityLookupDeps } from '~/lib/registration/city/sweep';
import {
  liveOpeningSentence,
  livePageStatesNoDate,
  rememberLiveWindows,
  windowsFromReading,
} from '~/lib/registration/live-window';

/**
 * VIL-684 · the answer to "when does registration open?" once the hand catalog
 * has no morning still ahead.
 *
 * A fresh verified reading is last-known state and is spoken as it stands. A
 * missing or stale one is looked up now, unless OWN_CITY_REGISTRATION_ENABLED is
 * exactly `false` (the kill). Unset does not kill this ask: the hourly sweep
 * stays dark until that flag is trimmed `true`, and a parent who asked still
 * hears the page. A lookup that does not finish says nothing about the page, so
 * it never becomes "not posted".
 */

export interface LiveAnswerInput {
  familyId: string;
  parentUserId: string;
  body: string;
  now: Date;
  language: string | null;
}

export type LiveCityLookup = (
  database: Database,
  place: CityPlace,
  cycleLabel: string,
  now: Date,
) => Promise<CityLookup | null>;

const URL_IN_FACTS = /\bhttps?:\/\/[^\s]+/gi;

async function speakAnswer(
  body: string,
  answer: string,
  language: string | null,
): Promise<string | null> {
  const verbatim = [...answer.matchAll(URL_IN_FACTS)].map((match) =>
    match[0].replace(/[.,]+$/, ''),
  );
  const text = await speak({
    purpose: 'rec_morning',
    language,
    facts: { answer, parentWords: body },
    verbatim,
  });
  if (!text) {
    console.error(
      { outcome: 'rec_morning_unwritten' },
      'rec-morning: no model-written reply from the live page',
    );
    return null;
  }
  return text;
}

async function productionLookup(
  database: Database,
  place: CityPlace,
  cycleLabel: string,
  now: Date,
): Promise<CityLookup | null> {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return lookupCityRegistration(
    cityLookupDeps(
      budgetedAnthropic(CRON_SWEEP_CLIENT_OPTIONS, { stage: 'registration' }),
      database,
    ),
    place,
    cycleLabel,
    now,
  );
}

export async function answerLiveRegistration(
  database: Database,
  input: LiveAnswerInput,
  ports: { lookup?: LiveCityLookup } = {},
): Promise<string | null> {
  if (ownCityAskLookupKilled()) {
    console.info({ outcome: 'registration_ask_lookup_killed' }, 'registration ask lookup killed');
    return null;
  }
  const own = await readOwnCity(database, input.familyId);
  if (own.status !== 'known') return null;
  const cycle = winterCycleLabel(input.now);
  const place = own.place;
  let stored = await latestCityReading(database, place, cycle);
  const fresh = stored !== null && stored.reverifyAt.getTime() > input.now.getTime();
  if (!fresh) {
    const lookup = await (ports.lookup ?? productionLookup)(database, place, cycle, input.now);
    if (lookup === null) {
      console.info(
        { outcome: 'registration_live_unread', reason: 'no_reader' },
        'registration live lookup unavailable',
      );
    } else if (lookup.status === 'retry') {
      await recordUnfinishedLookup(database, place, cycle, lookup.reason, input.now);
    } else {
      await recordCityReading(database, place, cycle, lookup, input.now);
      stored = await latestCityReading(database, place, cycle);
    }
  }
  if (stored?.status === 'verified') {
    const sentence = liveOpeningSentence(place, cycle, stored.reading, input.now);
    if (!sentence) return null;
    try {
      await rememberLiveWindows(database, windowsFromReading(place, cycle, stored.reading), {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
      });
    } catch (err) {
      console.error(
        {
          outcome: 'registration_window_unremembered',
          err: err instanceof Error ? err.name : 'unknown',
        },
        'registration window from the live page was not stored',
      );
    }
    return speakAnswer(input.body, sentence, input.language);
  }
  if (stored?.status === 'not_found') {
    return speakAnswer(input.body, livePageStatesNoDate(place.city, cycle), input.language);
  }
  return null;
}
