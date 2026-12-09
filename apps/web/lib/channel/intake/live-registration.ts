import type { Database } from '@hale/db';
import type { ReplyLanguage } from '~/lib/channel/language';
import { matchPostalToken } from '~/lib/channel/off-domain/place';
import { recMorningAsksOpeningDate, resolveRecMorningWhere } from '~/lib/channel/rec-morning/match';
import { sharedRecMorningReader } from '~/lib/channel/rec-morning/read';
import { speak, speakMarked } from '~/lib/channel/spoken-line';
import {
  CRON_SWEEP_CLIENT_OPTIONS,
  budgetedAnthropic,
  modelConfigured,
} from '~/lib/pipeline/client';
import { winterCycleLabel } from '~/lib/registration/city/cycle';
import { ownCityAskLookupKilled } from '~/lib/registration/city/flag';
import {
  type CityLookup,
  lookupCityRegistration,
  readWatchedCityPages,
} from '~/lib/registration/city/lookup';
import { type CityPlace, type OwnCity, ownCityOfRow } from '~/lib/registration/city/place';
import {
  latestCityReading,
  recordCityReading,
  recordUnfinishedLookup,
} from '~/lib/registration/city/store';
import { cityLookupDeps } from '~/lib/registration/city/sweep';
import type { LiveCityLookup } from '~/lib/registration/live-answer';
import {
  liveOpeningSentence,
  livePageStatesNoDate,
  rememberLiveWindows,
  windowsFromReading,
} from '~/lib/registration/live-window';
import { intakeLiveRegCityEnabled } from './first-touch-place';
import {
  REGISTRATION_PROSE_BUBBLE_MAX,
  longestRegistrationProse,
  registrationBubbles,
  registrationUrlSharesProse,
  restatesRegistrationOpening,
} from './registration-bubbles';

/**
 * VIL-943 · a registration-date question during intake is answered from the same
 * live page the coach reads (VIL-684 / VIL-939), for the district the postal code
 * names. The hand catalog is not the source. A lookup that does not finish is
 * not "not posted": that sentence is what a failed web search used to send.
 *
 * `live-answer.ts` is left to the coach (and to VIL-944). This is the intake
 * door onto the same store, lookup, and sentence.
 */

export interface IntakeLiveRegistrationPort {
  database: Database;
  lookup: LiveCityLookup;
  /** Re-reads the pages already watched for this city. A current not_found must
   * not hide one that prints the date. Absent when a test stipulates the lookup. */
  readWatchedPages?: (
    place: CityPlace,
    cycleLabel: string,
    now: Date,
  ) => Promise<CityLookup | null>;
}

export type IntakeLiveRegistration =
  | {
      status: 'answered';
      body: string;
      /** The sentence was built from a printed opening. False when the page states none. */
      openingStatesDate: boolean;
    }
  /** The page was not read, or it was not this question. The caller must not say "not posted". */
  | { status: 'silent' }
  /**
   * VIL-948. The live read did not finish and the retried line was not written.
   * The caller names that. It does not send "not posted" and it does not pretend
   * there was nothing to answer.
   */
  | { status: 'unwritten' }
  /** Not this city's opening. The caller may look somewhere else. */
  | { status: 'not_this' };

/** The coach's opening-date shape, from the postal already on the turn. */
export function intakeAsksLiveOpening(parentWords: string, postal: string): boolean {
  return recMorningAsksOpeningDate(
    parentWords,
    resolveRecMorningWhere({
      city: null,
      postal,
      country: null,
      province: null,
      timeZone: null,
    }),
  );
}

/**
 * VIL-948. The same opening-date read, from a city the parent already gave.
 * Dark unless the city flag is on, so a pre-postal question stays where it was.
 */
export function intakeAsksLiveOpeningFor(parentWords: string, city: string): boolean {
  if (!intakeLiveRegCityEnabled()) return false;
  const named = city.trim();
  if (!named) return false;
  return recMorningAsksOpeningDate(
    parentWords,
    resolveRecMorningWhere({
      city: named,
      postal: null,
      country: 'Canada',
      province: null,
      timeZone: null,
    }),
  );
}

/** The two shapes a gap line must not take. Left as they were. */
const REGISTRATION_UNPOSTED =
  /\b(?:has(?:n't| not) been posted|not been posted|has(?:n't| not) been announced|can(?:not|'t) tell you|not something I can tell)\b/i;

/** A line the model wrote that does not claim the date is unposted. */
function registrationLineUsable(body: string): boolean {
  const text = body.trim();
  return text.length > 0 && !REGISTRATION_UNPOSTED.test(text);
}

/**
 * The page was not read, or the city is not specific enough. The model writes
 * the line, and a line that claims the date is unposted is tried once more.
 * Both missing is `unwritten`, never a fixed sentence.
 */
async function speakRegistrationGap(
  facts: { purpose: 'registration_unread' | 'registration_place'; need: string; city: string },
  language: ReplyLanguage | null,
): Promise<IntakeLiveRegistration> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const body = await speak({
      purpose: facts.purpose,
      language,
      facts,
      addendum: 'intake-registration-gap',
    });
    if (body && registrationLineUsable(body)) {
      return { status: 'answered', body, openingStatesDate: false };
    }
  }
  console.error(
    { outcome: 'registration_unwritten', purpose: facts.purpose },
    'intake registration: no usable reply after the live read',
  );
  return { status: 'unwritten' };
}

async function unreadGap(
  city: string,
  language: ReplyLanguage | null,
): Promise<IntakeLiveRegistration> {
  if (!intakeLiveRegCityEnabled()) return { status: 'silent' };
  return speakRegistrationGap({ purpose: 'registration_unread', need: 'unread', city }, language);
}

/** The ask-path lookup. Unset does not kill it; only an explicit trimmed `false` does.
 * No key means the lookup is absent, and the caller says so. */
export function intakeRegistrationLookup(): LiveCityLookup {
  return async (database, place, cycleLabel, now) => {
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
  };
}

/** The pages the discovery list already watches, read without a new web search.
 * A stored miss stays in the table; a page that prints the date is appended. */
export function intakeReadWatchedPages(
  database: Database,
): NonNullable<IntakeLiveRegistrationPort['readWatchedPages']> {
  return async (place, cycleLabel, now) => {
    if (!modelConfigured()) return null;
    const deps = cityLookupDeps(
      budgetedAnthropic(CRON_SWEEP_CLIENT_OPTIONS, { stage: 'registration' }),
      database,
    );
    return readWatchedCityPages(deps, place, cycleLabel, now);
  };
}

async function placeFromPostal(postal: string): Promise<OwnCity | null> {
  const token = matchPostalToken(postal);
  if (token === null) return null;
  const own = await ownCityOfRow({
    country: token.countryName,
    province: null,
    city: null,
    postalCode: postal,
    areaCoarse: null,
  });
  if (own.status === 'known') return own.place;
  // A postal code that spans two mornings is still this city. The sentence asks
  // which part, and no single morning is stored as theirs.
  if (own.reason === 'district_ambiguous') return { ...own.place, residencyKnown: false };
  return null;
}

async function speakOpening(
  parentWords: string,
  sentence: string,
  language: ReplyLanguage | null,
  verbatim: string[],
  /** The sentence was built from a printed opening. A denial of that date is tried once more. */
  keepsDate: boolean,
  /** Registration lines already sent in this chat. Empty on the first one. */
  alreadySent: string | undefined,
): Promise<string | null> {
  const attempts = keepsDate || alreadySent ? 2 : 1;
  let best: { body: string; prose: number } | null = null;
  let askShorter = false;
  let restated = false;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const written = await speakMarked({
      purpose: 'rec_morning',
      language,
      facts: {
        answer: sentence,
        parentWords,
        openingStatesDate: keepsDate ? 'true' : 'false',
        ...(alreadySent ? { alreadySent } : {}),
        ...(askShorter ? { proseOver80: 'true' } : {}),
        ...(restated ? { restatedOpening: 'true' } : {}),
      },
      verbatim,
      addendum: 'intake-registration-opening',
    });
    if (!written) {
      console.error(
        { outcome: 'registration_unwritten', attempt: attempt + 1 },
        'intake registration: no model-written reply from the live page',
      );
      continue;
    }
    if (keepsDate && written.deniesOpeningDate) {
      console.info(
        { outcome: 'registration_reply_denied_date' },
        'intake registration: the reply denied a date the page printed',
      );
      continue;
    }
    const bubbles = registrationBubbles(written.text, verbatim);
    if (registrationUrlSharesProse(bubbles, verbatim)) continue;
    const body = bubbles.join('\n');
    if (!body) continue;
    if (alreadySent && restatesRegistrationOpening(bubbles, alreadySent, sentence, verbatim)) {
      console.info(
        { outcome: 'registration_reply_restated' },
        'intake registration: the reply restated an opening already sent',
      );
      restated = true;
      continue;
    }
    const prose = longestRegistrationProse(bubbles, verbatim);
    if (prose <= REGISTRATION_PROSE_BUBBLE_MAX) return body;
    if (!best || prose < best.prose) best = { body, prose };
    askShorter = true;
  }
  if (best) return best.body;
  // Both drafts failed. The page address is still the next step, and it is not a sentence.
  const pages = verbatim.filter((url) => url.length > 0);
  return alreadySent && pages.length > 0 ? pages.join('\n') : null;
}

/**
 * The live opening for this postal, or why there is nothing to send.
 * A fresh verified reading is spoken as stored. A stale or missing one is
 * looked up now. Dates come off the page, then the reading is kept as
 * last-known state so the next ask does not search again while it is fresh.
 */
export async function readIntakeLiveRegistration(
  port: IntakeLiveRegistrationPort,
  input: {
    postal: string;
    /** A city already on the session. Used only while the city flag is on. */
    city?: string | null;
    parentWords: string;
    language: ReplyLanguage | null;
    now: Date;
    familyId: string | null;
    parentUserId: string | null;
    /** Hale lines already in this chat. The next opening must not restate them. */
    alreadySent?: string;
  },
): Promise<IntakeLiveRegistration> {
  if (ownCityAskLookupKilled()) {
    console.info(
      { outcome: 'registration_ask_lookup_killed' },
      'intake registration ask lookup killed',
    );
    return { status: 'silent' };
  }
  const resolved = await placeForAsk(input.postal, input.city ?? null);
  if (resolved.kind === 'skip') {
    console.info(
      { outcome: 'registration_skipped' },
      'intake registration: the live read was skipped',
    );
    return { status: 'not_this' };
  }
  if (resolved.kind === 'ask') {
    return speakRegistrationGap(
      { purpose: 'registration_place', need: resolved.need, city: resolved.city },
      input.language,
    );
  }
  const place = resolved.place;
  const reading = await sharedRecMorningReader()({
    text: input.parentWords,
    facts: `${place.city} registration opening`,
    language: input.language,
  });
  if (reading !== 'answers') {
    console.info(
      { reading: reading ?? 'read_failed' },
      'intake registration: own city opening not asked',
    );
    return { status: 'not_this' };
  }

  const cycle = winterCycleLabel(input.now);
  let stored = await latestCityReading(port.database, place, cycle);
  const fresh = stored !== null && stored.reverifyAt.getTime() > input.now.getTime();
  if (!fresh) {
    const lookup = await port.lookup(port.database, place, cycle, input.now);
    if (lookup === null) {
      console.info(
        { outcome: 'registration_live_unread', reason: 'no_reader' },
        'intake registration live lookup unavailable',
      );
      return unreadGap(place.city, input.language);
    }
    if (lookup.status === 'retry') {
      await recordUnfinishedLookup(port.database, place, cycle, lookup.reason, input.now);
      console.info(
        { outcome: 'registration_live_unfinished', reason: lookup.reason },
        'intake registration lookup did not finish',
      );
      return unreadGap(place.city, input.language);
    }
    await recordCityReading(port.database, place, cycle, lookup, input.now);
    stored = await latestCityReading(port.database, place, cycle);
  }

  // A current not_found is not the last word. The row stays. The pages already
  // watched for this city are read again, and a date they print is appended.
  if (fresh && stored?.status === 'not_found' && port.readWatchedPages) {
    const again = await port.readWatchedPages(place, cycle, input.now);
    console.info(
      {
        outcome: 'registration_watched_reread',
        status: again?.status ?? 'none',
        reason: again && 'reason' in again ? again.reason : null,
      },
      'intake registration: re-read the watched page',
    );
    if (again?.status === 'verified') {
      await recordCityReading(port.database, place, cycle, again, input.now);
      stored = await latestCityReading(port.database, place, cycle);
    } else if (again?.status === 'retry') {
      console.info(
        { outcome: 'registration_live_unfinished', reason: again.reason },
        'intake registration: the watched page was not read',
      );
      return unreadGap(place.city, input.language);
    }
  }

  if (stored?.status === 'verified') {
    const sentence = liveOpeningSentence(place, cycle, stored.reading, input.now);
    if (!sentence) {
      console.info(
        { outcome: 'registration_no_sentence' },
        'intake registration: the page states no opening for this district',
      );
      return unreadGap(place.city, input.language);
    }
    if (input.familyId && input.parentUserId) {
      try {
        await rememberLiveWindows(port.database, windowsFromReading(place, cycle, stored.reading), {
          familyId: input.familyId,
          parentUserId: input.parentUserId,
        });
      } catch (err) {
        console.error(
          {
            outcome: 'registration_window_unremembered',
            err: err instanceof Error ? err.name : 'unknown',
          },
          'intake registration window from the live page was not stored',
        );
      }
    }
    console.info(
      { outcome: 'registration_page_read', district: place.district },
      'intake registration: the page was read',
    );
    const body = await speakOpening(
      input.parentWords,
      sentence,
      input.language,
      [stored.reading.sourceUrl],
      true,
      input.alreadySent,
    );
    return body === null
      ? unreadGap(place.city, input.language)
      : { status: 'answered', body, openingStatesDate: true };
  }
  if (stored?.status === 'not_found') {
    console.info(
      { outcome: 'registration_page_no_date', reason: stored.reason },
      'intake registration: the page states no opening date',
    );
    const body = await speakOpening(
      input.parentWords,
      livePageStatesNoDate(place.city, cycle),
      input.language,
      [],
      false,
      input.alreadySent,
    );
    return body === null
      ? unreadGap(place.city, input.language)
      : { status: 'answered', body, openingStatesDate: false };
  }
  return unreadGap(place.city, input.language);
}

type ResolvedPlace =
  | { kind: 'place'; place: OwnCity }
  | { kind: 'ask'; need: 'district' | 'city'; city: string }
  | { kind: 'skip' };

/** A real postal stays the postal path. A city is a place only while the flag is on. */
async function placeForAsk(postal: string, city: string | null): Promise<ResolvedPlace> {
  const token = postal.trim();
  if (token && matchPostalToken(token)) {
    const place = await placeFromPostal(token);
    return place ? { kind: 'place', place } : { kind: 'skip' };
  }
  if (!intakeLiveRegCityEnabled()) return { kind: 'skip' };
  const named = city?.trim() ?? '';
  if (!named) return { kind: 'ask', need: 'city', city: '' };
  const own = await ownCityOfRow({
    country: 'Canada',
    province: null,
    city: named,
    postalCode: null,
    areaCoarse: null,
  });
  if (own.status === 'known') return { kind: 'place', place: own.place };
  if (own.reason === 'district_ambiguous') {
    return { kind: 'place', place: { ...own.place, residencyKnown: false } };
  }
  if (own.reason === 'no_district') return { kind: 'ask', need: 'district', city: named };
  return { kind: 'ask', need: 'city', city: named };
}
