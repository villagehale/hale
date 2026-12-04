import { type Database, type Municipality, type ProgramDomain, schema } from '@hale/db';
import { sql } from 'drizzle-orm';
import { cityOpeningFacts } from '~/lib/registration/city/context';
import { winterCycleLabel } from '~/lib/registration/city/cycle';
import { namesDistrict, openingInstant, openingPhrase } from '~/lib/registration/city/opening';
import { type OwnCity, readOwnCity } from '~/lib/registration/city/place';
import { latestCityReading } from '~/lib/registration/city/store';
import { TORONTO_DISTRICT_NAME, type TorontoDistrict } from '~/lib/registration/fsa-municipalities';
import type {
  LiveRegistrationDate,
  VerifiedRegistrationReading,
} from '~/lib/registration/live-reading';
import { dateCopiesReadStamp } from '~/lib/registration/spoken-time';

/**
 * VIL-684 · last-known registration dates, read off a city's own page.
 *
 * The hand catalog is not the schedule a parent is told once its mornings have
 * passed. A verified reading is. These rows are that reading written down so a
 * watch, a reminder and a later change-check have an instant to stand on. They
 * are not a second catalog: the next ask reads the page again when the reading
 * is due.
 */

const TORONTO_DISTRICTS = [
  'toronto_east_york',
  'etobicoke_york',
  'north_york',
  'scarborough',
] as const satisfies readonly TorontoDistrict[];

export interface LiveWindowDraft {
  municipality: string;
  programDomain: ProgramDomain;
  cycleLabel: string;
  district: string | null;
  residentOpenAt: Date | null;
  openAt: Date;
  sourceUrl: string;
  verifiedAt: Date;
  notes: string;
}

/** The city's name as the registration_windows slug. The column is text; the TS
 * union is the hand catalog's towns and is not a gate on a page we just read. */
export function municipalitySlug(city: string): string {
  return city
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function instant(reading: VerifiedRegistrationReading, date: LiveRegistrationDate): Date {
  return openingInstant(reading, date);
}

function datesForDistrict(
  reading: VerifiedRegistrationReading,
  district: TorontoDistrict,
): LiveRegistrationDate[] {
  return reading.dates.filter(
    (date) =>
      (date.kind === 'general_open' ||
        date.kind === 'unclassified_open' ||
        date.kind === 'resident_open') &&
      namesDistrict(date, district),
  );
}

function openDateFor(dates: readonly LiveRegistrationDate[]): LiveRegistrationDate | undefined {
  return (
    dates.find((date) => date.kind !== 'resident_open') ??
    dates.find((date) => date.kind === 'resident_open')
  );
}

/**
 * One row per district the page ties a date to, or one city-wide row when it
 * does not split. Dates the page stated are kept even after they have passed:
 * this is last-known state, and a reminder decides for itself whether the
 * instant is still ahead.
 */
export function windowsFromReading(
  place: Pick<OwnCity, 'city'>,
  cycleLabel: string,
  reading: VerifiedRegistrationReading,
): LiveWindowDraft[] {
  if (!reading.sourceUrl.startsWith('https://')) return [];
  const printed: VerifiedRegistrationReading = {
    ...reading,
    dates: reading.dates.filter(
      (date) => !dateCopiesReadStamp(date, reading.checkedAt, reading.timeZone),
    ),
  };
  const slug = municipalitySlug(place.city);
  const base = {
    municipality: slug,
    programDomain: 'rec_program' as const,
    cycleLabel,
    sourceUrl: printed.sourceUrl,
    verifiedAt: printed.checkedAt,
    notes: 'Read from the live page.',
  };

  const districtRows: LiveWindowDraft[] = [];
  for (const district of TORONTO_DISTRICTS) {
    const dated = datesForDistrict(printed, district);
    const general = dated.find((date) => date.kind !== 'resident_open');
    const resident = dated.find((date) => date.kind === 'resident_open');
    const openDate = openDateFor(dated);
    if (!openDate) continue;
    const openAt = instant(printed, openDate);
    const residentAt = resident && general ? instant(printed, resident) : null;
    districtRows.push({
      ...base,
      district,
      openAt,
      residentOpenAt:
        residentAt !== null && residentAt.getTime() <= openAt.getTime() ? residentAt : null,
    });
  }
  if (districtRows.length > 0) return districtRows;

  const resident = printed.dates.find((date) => date.kind === 'resident_open');
  const general =
    printed.dates.find((date) => date.kind === 'general_open') ??
    printed.dates.find((date) => date.kind === 'unclassified_open');
  const openDate = general ?? resident;
  if (!openDate) return [];
  const openAt = instant(printed, openDate);
  const residentAt = resident && general ? instant(printed, resident) : null;
  return [
    {
      ...base,
      district: null,
      openAt,
      residentOpenAt:
        residentAt !== null && residentAt.getTime() <= openAt.getTime() ? residentAt : null,
    },
  ];
}

function sqlExcluded(column: string) {
  return sql.raw(`excluded.${column}`);
}

/** Upsert last-known windows. A conflict on the natural key updates the dates
 * in place. Returns how many drafts were written. */
export async function rememberLiveWindows(
  database: Database,
  drafts: readonly LiveWindowDraft[],
  audit?: { familyId: string; parentUserId: string | null },
): Promise<number> {
  if (drafts.length === 0) return 0;
  await database
    .insert(schema.registrationWindows)
    .values(
      drafts.map((draft) => ({
        municipality: draft.municipality as Municipality,
        programDomain: draft.programDomain,
        cycleLabel: draft.cycleLabel,
        district: draft.district,
        previewAt: null,
        residentOpenAt: draft.residentOpenAt,
        openAt: draft.openAt,
        residentPriorityDays: null,
        waitlistResponseHours: null,
        ageMinMonths: null,
        ageMaxMonths: null,
        sourceUrl: draft.sourceUrl,
        verifiedAt: draft.verifiedAt,
        notes: draft.notes,
      })),
    )
    .onConflictDoUpdate({
      target: [
        schema.registrationWindows.municipality,
        schema.registrationWindows.programDomain,
        schema.registrationWindows.cycleLabel,
        schema.registrationWindows.district,
      ],
      set: {
        residentOpenAt: sqlExcluded('resident_open_at'),
        openAt: sqlExcluded('open_at'),
        sourceUrl: sqlExcluded('source_url'),
        verifiedAt: sqlExcluded('verified_at'),
        notes: sqlExcluded('notes'),
        updatedAt: sql`now()`,
      },
    });
  if (audit) {
    await database.insert(schema.auditLog).values({
      familyId: audit.familyId,
      actor: 'system',
      actionTaken: 'registration_window_remembered',
      targetTable: 'registration_windows',
      targetId: drafts[0]?.municipality ?? null,
      audience: audit.parentUserId,
      after: {
        cycleLabel: drafts[0]?.cycleLabel ?? null,
        sourceUrl: drafts[0]?.sourceUrl ?? null,
        openings: drafts.map((draft) => ({
          district: draft.district,
          openAt: draft.openAt.toISOString(),
          residentOpenAt: draft.residentOpenAt?.toISOString() ?? null,
        })),
      },
    });
  }
  return drafts.length;
}

interface SpokenOpening {
  at: Date;
  phrase: string;
  who: string;
  family: boolean;
}

function groupOpenings(items: readonly SpokenOpening[]): SpokenOpening[][] {
  const groups: SpokenOpening[][] = [];
  for (const item of items) {
    const existing = groups.find((group) => group[0]?.phrase === item.phrase);
    if (existing) existing.push(item);
    else groups.push([item]);
  }
  groups.sort(
    (a, b) =>
      Number(b.some((item) => item.family)) - Number(a.some((item) => item.family)) ||
      (a[0]?.at.getTime() ?? 0) - (b[0]?.at.getTime() ?? 0),
  );
  return groups;
}

/**
 * The facts a rec-morning line is written from, once the page has been read.
 * A family whose postal code names one district hears that morning only. A
 * postal code that names none, on a page that splits by district, hears every
 * morning and is asked which part is theirs. Null when the page states no
 * opening at all, or states none for the family's district.
 */
export function liveOpeningSentence(
  place: Pick<OwnCity, 'city' | 'district'>,
  cycleLabel: string,
  reading: VerifiedRegistrationReading,
  now: Date,
): string | null {
  const districtOpenings: SpokenOpening[] = [];
  for (const district of TORONTO_DISTRICTS) {
    const chosen = openDateFor(datesForDistrict(reading, district));
    if (!chosen) continue;
    districtOpenings.push({
      at: instant(reading, chosen),
      phrase: openingPhrase(reading, chosen, now),
      who: TORONTO_DISTRICT_NAME[district],
      family: place.district === district,
    });
  }

  if (districtOpenings.length > 0) {
    const openings =
      place.district === null ? districtOpenings : districtOpenings.filter((item) => item.family);
    if (openings.length === 0) return null;
    const clauses = groupOpenings(openings).map((group) => {
      const head = group[0];
      if (!head) return '';
      const verb = head.at.getTime() > now.getTime() ? 'opens' : 'opened';
      return `${verb} ${head.phrase} for ${group.map((item) => item.who).join(' and ')}`;
    });
    const ask = place.district === null ? '\nWhich part of the city is yours?' : '';
    return `${place.city} ${cycleLabel} registration ${clauses.join(', and ')}.${ask}\n${reading.sourceUrl}`;
  }

  const resident = reading.dates.find((date) => date.kind === 'resident_open');
  const general =
    reading.dates.find((date) => date.kind === 'general_open') ??
    reading.dates.find((date) => date.kind === 'unclassified_open');
  const openDate = general ?? resident;
  if (!openDate) return null;
  if (resident && general && resident !== general) {
    // The page's own word for the later morning, when it prints one. "Everyone else"
    // stays where the page does not say non-residents.
    const later = general.evidence.some((quote) => /non[-\s]?residents/i.test(quote))
      ? 'non-residents'
      : 'everyone else';
    return `${place.city} ${cycleLabel} registration: residents ${openingPhrase(reading, resident, now)}, ${later} ${openingPhrase(reading, general, now)}.\n${reading.sourceUrl}`;
  }
  const at = instant(reading, openDate);
  const verb = at.getTime() > now.getTime() ? 'opens' : 'opened';
  return `${place.city} ${cycleLabel} registration ${verb} ${openingPhrase(reading, openDate, now)}.\n${reading.sourceUrl}`;
}

/** What to say after a finished read whose page states no opening. */
export function livePageStatesNoDate(town: string, cycleLabel: string): string {
  return `${town} ${cycleLabel}: the official page was read and it states no opening date.`;
}

/**
 * The family's next opening on a stored reading, for a watch that has no catalog
 * row to match. The reading is last-known state. No flag: storing a date a page
 * already stated is not the hourly sweep.
 */
export async function rememberedFamilyOpening(
  database: Database,
  familyId: string,
  now: Date,
): Promise<{ town: string; opensForFamilyAt: Date } | null> {
  const own = await readOwnCity(database, familyId);
  if (own.status !== 'known') return null;
  const cycle = winterCycleLabel(now);
  const stored = await latestCityReading(database, own.place, cycle);
  if (stored?.status !== 'verified') return null;
  const facts = cityOpeningFacts(own.place, cycle, stored.reading, now);
  if (!facts) return null;
  return { town: facts.town, opensForFamilyAt: facts.opensAt };
}
