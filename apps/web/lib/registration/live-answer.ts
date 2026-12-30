import type { Database } from '@hale/db';
import { readOutboundClaimKinds } from '~/lib/channel/reconcile/claim-kind';
import { speak } from '~/lib/channel/spoken-line';
import {
  CRON_SWEEP_CLIENT_OPTIONS,
  budgetedAnthropic,
  modelConfigured,
} from '~/lib/pipeline/client';
import { cityOpeningFacts } from '~/lib/registration/city/context';
import { winterCycleLabel } from '~/lib/registration/city/cycle';
import { ownCityAskLookupKilled } from '~/lib/registration/city/flag';
import { type CityLookup, lookupCityRegistration } from '~/lib/registration/city/lookup';
import { type CityPlace, type OwnCity, readOwnCity } from '~/lib/registration/city/place';
import {
  latestCityReading,
  readingStillCurrent,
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

/** A page that stated an opening, plus the morning this family may register on
 * when that morning is still ahead. */
export interface VerifiedLiveRegistration {
  status: 'verified';
  sentence: string;
  place: OwnCity;
  cycle: string;
  sourceUrl: string;
  opensFor: string | null;
  opensAt: Date | null;
}

export interface UnstatedLiveRegistration {
  status: 'not_found';
  sentence: string;
}

export type LiveRegistration = VerifiedLiveRegistration | UnstatedLiveRegistration;

async function speakAnswer(
  body: string,
  answer: string,
  language: string | null,
  verbatim: string[],
): Promise<string | null> {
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

/** A later text, as the claim reader named it. A failed read is not a promise. */
async function promisesLaterText(text: string, input: LiveAnswerInput): Promise<boolean> {
  const kindRead = await readOutboundClaimKinds({
    body: text,
    language: input.language,
    now: input.now,
    inbound: input.body,
  });
  if (kindRead.status !== 'read') return false;
  return kindRead.claims.some(
    (claim) => claim.kind === 'registration_watch' || claim.kind === 'spot_watch',
  );
}

async function productionLookup(
  database: Database,
  place: CityPlace,
  cycleLabel: string,
  now: Date,
): Promise<CityLookup | null> {
  if (!modelConfigured()) return null;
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

/** The live page for this family's winter registration, stored as last-known
 * state when it states a date. Null when the ask-path kill is on, the city is
 * unknown, or the lookup did not finish. */
export async function resolveLiveRegistration(
  database: Database,
  input: LiveAnswerInput,
  ports: { lookup?: LiveCityLookup } = {},
): Promise<LiveRegistration | null> {
  if (ownCityAskLookupKilled()) {
    console.info({ outcome: 'registration_ask_lookup_killed' }, 'registration ask lookup killed');
    return null;
  }
  const own = await readOwnCity(database, input.familyId);
  // A postal code that spans two mornings is still this city. The sentence asks
  // which part, and no single opening is stored as theirs.
  let place: OwnCity | null = null;
  let districtUnresolved = false;
  if (own.status === 'known') {
    place = own.place;
  } else if (own.reason === 'district_ambiguous') {
    districtUnresolved = true;
    place = { ...own.place, residencyKnown: false };
  }
  if (place === null) return null;
  const cycle = winterCycleLabel(input.now);
  let stored = await latestCityReading(database, place, cycle);
  const fresh = stored !== null && readingStillCurrent(stored.reverifyAt, input.now);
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
    const opening = districtUnresolved
      ? null
      : cityOpeningFacts(place, cycle, stored.reading, input.now);
    return {
      status: 'verified',
      sentence,
      place,
      cycle,
      sourceUrl: stored.reading.sourceUrl,
      opensFor: opening?.opensFor ?? null,
      opensAt: opening?.opensAt ?? null,
    };
  }
  if (stored?.status === 'not_found') {
    return { status: 'not_found', sentence: livePageStatesNoDate(place.city, cycle) };
  }
  return null;
}

export async function answerLiveRegistration(
  database: Database,
  input: LiveAnswerInput,
  ports: { lookup?: LiveCityLookup } = {},
): Promise<string | null> {
  const resolved = await resolveLiveRegistration(database, input, ports);
  if (resolved === null) return null;
  const reply = await speakAnswer(
    input.body,
    resolved.sentence,
    input.language,
    resolved.status === 'verified' ? [resolved.sourceUrl] : [],
  );
  if (reply && resolved.status === 'not_found' && (await promisesLaterText(reply, input))) {
    console.error(
      { outcome: 'registration_promise_unarmed' },
      'registration answer promised a later text with no date in hand',
    );
    return null;
  }
  return reply;
}
