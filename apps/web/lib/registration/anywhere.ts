import { type CityLookupDeps, lookupCityRegistration } from './city/lookup';
import { familyOpening } from './city/opening';
import { type OwnCity, ownCityOfRow } from './city/place';
import { municipalitiesForFsa } from './fsa-municipalities';

/**
 * VIL-916 · a registration answer for a family anywhere in the US or Canada.
 *
 * The place is the postal table's city (or the town the parent named, when a
 * rural code spans several). The date is the live page the lookup read. The
 * GTA hint table is not consulted: an empty hint is not a refusal, and a row
 * in it is not the date. The words the parent sees are whatever `write`
 * returns. A writer that returns nothing sends nothing: there is no fixed
 * sentence underneath it.
 */

export type RegistrationFacts = Readonly<Record<string, string>>;

export type RegistrationAnswer =
  | { status: 'written'; text: string; facts: RegistrationFacts }
  | { status: 'unwritten'; reason: 'writer_empty'; facts: RegistrationFacts };

type PlaceRow = Parameters<typeof ownCityOfRow>[0];

function blank(over: RegistrationFacts): RegistrationFacts {
  return {
    town: '',
    region: '',
    country: '',
    cycle: '',
    date: '',
    time: '',
    sourceUrl: '',
    lookup: '',
    detail: '',
    ...over,
  };
}

function fromPlace(place: OwnCity, cycle: string, over: RegistrationFacts): RegistrationFacts {
  return blank({
    town: place.city,
    region: place.provinceOrState ?? '',
    country: place.country,
    cycle,
    ...over,
  });
}

async function finish(
  facts: RegistrationFacts,
  write: (facts: RegistrationFacts) => Promise<string | null>,
): Promise<RegistrationAnswer> {
  const text = await write(facts);
  if (!text) {
    console.info(
      { lookup: facts.lookup, detail: facts.detail },
      'registration answer: writer returned nothing - nothing sent',
    );
    return { status: 'unwritten', reason: 'writer_empty', facts };
  }
  return { status: 'written', text, facts };
}

/**
 * The optional GTA hint for a Canadian code, when the hint names exactly one
 * town. Never a reason to skip {@link answerRegistration}. Exported so a caller
 * that still arms a reminder from the curated rows can see the hint beside the
 * live answer, and so a test can show the hint being empty while the answer
 * still happens.
 */
export function curatedTownHint(postal: string | null | undefined): string | null {
  if (!postal) return null;
  const fsa = postal.replace(/\s+/g, '').toUpperCase().slice(0, 3);
  if (!/^[A-Z]\d[A-Z]$/.test(fsa)) return null;
  const towns = municipalitiesForFsa(fsa);
  return towns.length === 1 ? (towns[0] ?? null) : null;
}

export async function answerRegistration(input: {
  row: PlaceRow;
  cycleLabel: string;
  now: Date;
  lookup: CityLookupDeps;
  write: (facts: RegistrationFacts) => Promise<string | null>;
}): Promise<RegistrationAnswer> {
  const { cycleLabel, now, write } = input;
  const own = await ownCityOfRow(input.row);
  if (own.status !== 'known') {
    return finish(
      blank({
        country: input.row.country?.trim() ?? '',
        cycle: cycleLabel,
        lookup: 'needs_a_town',
        detail: own.reason,
      }),
      write,
    );
  }

  const found = await lookupCityRegistration(input.lookup, own.place, cycleLabel, now);
  if (found.status === 'retry') {
    return finish(
      fromPlace(own.place, cycleLabel, { lookup: 'retry', detail: found.reason }),
      write,
    );
  }
  if (found.status !== 'verified') {
    return finish(
      fromPlace(own.place, cycleLabel, { lookup: 'no_date_on_page', detail: found.reason }),
      write,
    );
  }

  const opening = familyOpening(found.reading, own.place);
  return finish(
    fromPlace(own.place, cycleLabel, {
      date: opening?.own.date ?? '',
      time: opening?.own.time ?? '',
      sourceUrl: found.sourceUrl,
      lookup: opening ? 'open' : 'no_opening_for_family',
      detail: '',
    }),
    write,
  );
}
