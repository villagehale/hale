import { type Database, schema } from '@hale/db';
import { type FamilyStage, ageInMonths, deriveStage } from '@hale/types';
import {
  type FactReader,
  type FactSource,
  correctedAgeMonths,
  factsForContext,
  recordCorrections,
} from '@hale/worker/memory-context';
import { eq } from 'drizzle-orm';
import { familyLocalNow } from '~/lib/channel/coach/local-now';
import { type DatedPlace, familyPlaceForDates } from '~/lib/channel/coach/place-for-dates';
import { knownHouseholdTimezone } from '~/lib/channel/household-timezone';
import { recordFieldOf } from '~/lib/memory/record-field';
import { type ActivityPlace, readActivityPlace } from './place';

/**
 * THE THREE FACTS THE ACTIVITY LANE READS FROM THE DATABASE — and the whole reason it
 * reads them rather than accepting them from the model.
 *
 * The town and the age band travel with a query to Anthropic's US `web_search`: a
 * cross-border disclosure, so rule #1 governs what they may be. A model asked for "the
 * location" will happily write a street; a model asked for "the age" writes the age. Both
 * are exactly what must not cross. Resolving them HERE, from the family's place (place.ts)
 * and a date of birth, is what makes "town-level and age-band only" a property of the code
 * rather than a line in a prompt.
 *
 * The names are the third, and they are read for the opposite purpose: nothing is sent
 * with them, they are what a query is REFUSED for containing (deidentify.ts).
 */
export interface ActivityFamilyReader {
  place(database: Database, familyId: string): Promise<ActivityPlace>;
  stage(database: Database, familyId: string, childId: string | null): Promise<FamilyStage | null>;
  householdNames(database: Database, familyId: string): Promise<string[]>;
  familyFit?(
    database: Database,
    familyId: string,
    reader: FactReader,
    now?: Date,
  ): Promise<FamilyFit>;
  /** Today on the family's own clock, `YYYY-MM-DD (Weekday)`, or null when the zone is
   * unknown (VIL-435). */
  today?(database: Database, familyId: string): Promise<string | null>;
}

/**
 * VIL-518. THE SMALL SLICE OF THE FAMILY A FIND IS RANKED AND OPENED ON — handed back to
 * the model beside the picks, never sent to the search (only town + age band cross).
 *
 * Facts, not copy: who the kids are (age, stage; a teen is a stage and nothing else), the
 * home town, and the durable preferences that change which pick wins. The model uses it
 * to rank and to say who a pick is for; it is not a list to recite. Every field may be
 * empty, and empty means unknown — the find still runs and nothing is invented to fill it.
 */
export interface FamilyFitChild {
  childId: string;
  /** Null for a teen (rule #1/#5 — no teen name leaves the household). */
  name: string | null;
  stage: FamilyStage;
  /** Whole years; null for a teen. */
  ageYears: number | null;
  /** Completed months from the date of birth; null for a teen. Catalog age cuts use this. */
  ageMonths?: number | null;
}

export interface FamilyFitPreference {
  /** The child it is about, or null for the whole family. */
  childId: string | null;
  key: string;
  value: unknown;
  /** VIL-519. Where Hale learned it: the parent said it, a calendar or receipt showed
   * it, or Hale inferred it. `legacy` is a row from before sources were kept. */
  source: FactSource;
  /** VIL-519. The day (UTC, YYYY-MM-DD) the source was seen — how fresh it is. */
  seenOn: string;
}

/** Kept on the result so a caller can see there is nothing to re-ask. Always empty:
 * a stale guess's key would name the interest (`loves_swimming`), so it is omitted
 * rather than handed to the finder. */
export interface FamilyFitRecheck {
  childId: string | null;
  key: string;
  seenOn: string;
}

export interface FamilyFit {
  children: FamilyFitChild[];
  /** The town the search looked around, or null when the family has none. */
  homeArea: string | null;
  /** Finer home area for ranking picks. Null when only the town is known. */
  homeNear?: string | null;
  /** Fresh, at or above the confidence floor, and not a remembered copy of the age or
   * home record: the shared prompt read (`factsForContext`) leaves the rest out. */
  preferences: FamilyFitPreference[];
  /** Always empty. Stale guesses are left out of the result so their key cannot name an interest. */
  recheck: FamilyFitRecheck[];
}

/** Durable facts that steer a pick: tastes (indoor, not scary, swim) and logistics
 * (stroller, language, how far they will drive). Medical/relationship/voice never ride. */
const FIT_FACT_TYPES = ['preference', 'logistic'] as const;
/** Small on purpose: a slice, not the memory. */
export const FAMILY_FIT_PREFERENCE_LIMIT = 8;

/** The same three reads with the database already closed over — the shape a coach tool
 * wants, since a tool handler is handed a family and not a connection. */
export interface BoundActivityReader {
  place(familyId: string): Promise<ActivityPlace>;
  stage(familyId: string, childId: string | null): Promise<FamilyStage | null>;
  householdNames(familyId: string): Promise<string[]>;
  familyFit?(familyId: string): Promise<FamilyFit>;
  today?(familyId: string): Promise<string | null>;
  /** Where the family is on the dates a find or a lookup is about (E5). */
  whereOn?(
    familyId: string,
    input: { named?: string | null; dates: readonly string[] },
  ): Promise<DatedPlace | null>;
}

/** `factReader`: who the turn is for, so a pick is never ranked on another adult's 1:1. */
export function bindActivityReader(
  database: Database,
  reader: ActivityFamilyReader,
  factReader: FactReader,
): BoundActivityReader {
  return {
    place: (familyId) => reader.place(database, familyId),
    stage: (familyId, childId) => reader.stage(database, familyId, childId),
    householdNames: (familyId) => reader.householdNames(database, familyId),
    ...(reader.familyFit
      ? { familyFit: (familyId: string) => reader.familyFit!(database, familyId, factReader) }
      : {}),
    ...(reader.today ? { today: (familyId: string) => reader.today!(database, familyId) } : {}),
    whereOn: (familyId, input) => familyPlaceForDates(database, familyId, input),
  };
}

/**
 * Today on the family's own clock (VIL-435), `YYYY-MM-DD (Weekday)`, so a find for "today"
 * is checked against the day it is where they live. Null when the zone is unknown. A failed
 * read is logged by fault class and leaves the day out; the find still runs.
 */
export async function readFamilyToday(
  database: Database,
  familyId: string,
  now = new Date(),
): Promise<string | null> {
  try {
    const zone = await knownHouseholdTimezone(database, familyId);
    if (!zone) return null;
    const local = familyLocalNow(now, zone);
    return `${local.date} (${local.weekday})`;
  } catch (err) {
    console.error(
      { fault: err instanceof Error ? err.name : typeof err },
      'activity reader: family day unavailable',
    );
    return null;
  }
}

export function productionActivityFamilyReader(): ActivityFamilyReader {
  return {
    today: (database, familyId) => readFamilyToday(database, familyId),
    /**
     * Where the family is now, as a search may be told it (place.ts), or why it cannot
     * be. A postal area that covers two towns is not guessed: the find does not run.
     */
    place: readActivityPlace,

    /**
     * The named child's stage, or the YOUNGEST child's when none was named.
     *
     * Youngest rather than eldest because that is who the constraint is: a drop-in that
     * takes a two-year-old takes a six-year-old's sibling too, and the other way round it
     * takes nobody. Derived by `deriveStage` at read time — the same age-derived floor the
     * teen redaction uses — so it is never a stored flag that can go stale.
     */
    stage: async (database, familyId, childId) => {
      const children = await database
        .select({ id: schema.children.id, dateOfBirth: schema.children.dateOfBirth })
        .from(schema.children)
        .where(eq(schema.children.familyId, familyId));
      if (children.length === 0) return null;
      if (childId !== null) {
        const named = children.find((child) => child.id === childId);
        return named ? deriveStage(named.dateOfBirth) : null;
      }
      const youngest = children.reduce((a, b) =>
        ageInMonths(a.dateOfBirth) <= ageInMonths(b.dateOfBirth) ? a : b,
      );
      return deriveStage(youngest.dateOfBirth);
    },

    /**
     * Every name in the household — the children's, and the parents' where they have given
     * one. All of them, not just the teens': this list is what a search query is refused
     * for containing, and there is no age at which a child's name may go to a search
     * engine.
     */
    householdNames: async (database, familyId) => {
      const [children, parents] = await Promise.all([
        database
          .select({ name: schema.children.name })
          .from(schema.children)
          .where(eq(schema.children.familyId, familyId)),
        database
          .select({ name: schema.users.name })
          .from(schema.familyMembers)
          .innerJoin(schema.users, eq(schema.familyMembers.userId, schema.users.id))
          .where(eq(schema.familyMembers.familyId, familyId)),
      ]);
      return [...children, ...parents]
        .map((row) => row.name?.trim() ?? '')
        .filter((name) => name !== '');
    },

    familyFit: async (database, familyId, factReader, now = new Date()) => {
      const self = productionActivityFamilyReader();
      const [place, corrections, childRows, placeRow] = await Promise.all([
        self.place(database, familyId),
        recordCorrections(database, familyId, now),
        database
          .select({
            id: schema.children.id,
            name: schema.children.name,
            dateOfBirth: schema.children.dateOfBirth,
          })
          .from(schema.children)
          .where(eq(schema.children.familyId, familyId)),
        database
          .select({ areaCoarse: schema.families.areaCoarse, city: schema.families.city })
          .from(schema.families)
          .where(eq(schema.families.id, familyId))
          .limit(1),
      ]);
      // The parent's age correction stands in for the date of birth's age, as in the coach
      // (VIL-519). The stage stays the date of birth's: the teen gate reads nothing else.
      const children = childRows.map((row) => {
        const child = toFitChild(row, now);
        const fact = corrections.age.get(row.id);
        if (!fact || child.ageYears === null) return child;
        const months = correctedAgeMonths(fact, now);
        return {
          ...child,
          ageYears: months === null ? null : Math.floor(months / 12),
          ageMonths: months,
        };
      });
      const teenIds = new Set(
        children.filter((child) => child.stage === 'teenager').map((child) => child.childId),
      );
      // A passing question (`one_off`) is not a family preference (Devin, #980).
      const factRows = (
        await factsForContext(database, familyId, {
          now,
          reader: factReader,
          limit: FAMILY_FIT_PREFERENCE_LIMIT,
          factTypes: FIT_FACT_TYPES,
          excludeKinds: ['one_off'],
        })
      ).map((row) => ({
        childId: row.childId,
        key: row.factKey,
        value: row.factValue,
        source: row.memorySource as FactSource,
        sourcedAt: row.sourcedAt,
      }));
      return {
        children,
        homeArea: place.status === 'known' ? place.town : null,
        homeNear: homeNearOf(
          placeRow[0],
          place.status === 'known' ? place.town : null,
          placeFactText(corrections.place?.factValue),
        ),
        preferences: selectFitPreferences(factRows, teenIds),
        recheck: [],
      };
    },
  };
}

function placeFactText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  for (const key of ['text', 'city', 'summary', 'value']) {
    const field = fields[key];
    if (typeof field === 'string' && field.trim()) return field.trim();
  }
  return null;
}

function homeNearOf(
  row: { areaCoarse: string | null; city: string | null } | undefined,
  town: string | null,
  placeText: string | null,
): string | null {
  const city = row?.city?.trim() || town || '';
  if (placeText && placeText.toLowerCase() !== city.toLowerCase()) return placeText;
  const area = row?.areaCoarse?.trim() ?? '';
  // A postal area is the finest place on file for a family that arrived by text.
  // It ranks the picks and stays off the search and off the slice the model reads.
  if (area) return area;
  const storedCity = row?.city?.trim() ?? '';
  if (storedCity) return storedCity;
  return town;
}

export function toFitChild(
  row: { id: string; name: string | null; dateOfBirth: string },
  now: Date = new Date(),
): FamilyFitChild {
  const stage = deriveStage(row.dateOfBirth, now);
  if (stage === 'teenager') {
    return { childId: row.id, name: null, stage, ageYears: null, ageMonths: null };
  }
  const months = ageInMonths(row.dateOfBirth, now);
  return {
    childId: row.id,
    name: row.name?.trim() || null,
    stage,
    ageYears: Math.floor(months / 12),
    ageMonths: months,
  };
}

/** Household ages in months for a catalog cut. Exact months win over whole years. */
export function householdAgeMonthsFromFit(
  family: FamilyFit | null | undefined,
  childId: string | null,
): number[] {
  if (!family) return [];
  const named = childId
    ? family.children.filter((child) => child.childId === childId)
    : family.children;
  const children = named.length > 0 ? named : family.children;
  return children.flatMap((child) => {
    if (typeof child.ageMonths === 'number') return [child.ageMonths];
    if (typeof child.ageYears === 'number') return [child.ageYears * 12];
    return [];
  });
}

export interface FitFactRow {
  childId: string | null;
  key: string;
  value: unknown;
  source: FactSource;
  sourcedAt: Date;
}

/**
 * A teen's preferences never ride (rule #1/#5); the rest are capped to the slice, in the
 * order the shared read ranked them (what the parent said ahead of Hale's guess).
 * One per (child, key): `writeFact` keeps one live row per identity, and should two
 * types share a key the later-seen one wins.
 */
export function selectFitPreferences(
  rows: readonly FitFactRow[],
  teenIds: ReadonlySet<string>,
): FamilyFitPreference[] {
  const newest = new Map<string, FitFactRow>();
  for (const row of rows) {
    if (row.childId !== null && teenIds.has(row.childId)) continue;
    // Age and place belong on the record. A marked row that is a correction is read
    // there (`recordCorrections`); keeping it here would hide an unmarked preference
    // that shares the key (Devin #981).
    if (recordFieldOf(row.value)) continue;
    const id = `${row.childId ?? ''}\u0000${row.key}`;
    const seen = newest.get(id);
    if (!seen || row.sourcedAt.getTime() > seen.sourcedAt.getTime()) newest.set(id, row);
  }
  return [...newest.values()].slice(0, FAMILY_FIT_PREFERENCE_LIMIT).map((row) => ({
    childId: row.childId,
    key: row.key,
    value: row.value,
    source: row.source,
    seenOn: row.sourcedAt.toISOString().slice(0, 10),
  }));
}
