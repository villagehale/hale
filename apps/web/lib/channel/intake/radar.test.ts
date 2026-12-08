import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { describe, expect, it, vi } from 'vitest';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { FIXTURE_CITY, FIXTURE_FSA } from '~/lib/testing/fixture-postal';
import { type DailyOutlook, fakeWeather } from '~/lib/weather/open-meteo';
import { makeFakeDb } from './fakes.js';
import {
  checkpointSurvivedCompose,
  createRadarComposer,
  weekendPickSurvivedCompose,
} from './radar.js';
import { YEAR_OPEN_SUBJECT } from './year-open';

/**
 * The radar composer's IO seam: read what Hale knows about this family, decide, and
 * render. The model is NOT exercised here — `client: null` is the real production path
 * when voice is unavailable, and it lands on the deterministic render, so these tests
 * assert the grounded facts rather than a mocked model's words (rule #8).
 *
 * The fake database does not evaluate WHERE clauses (see fakes.ts), so the family
 * scoping and the superseded/standing predicates are SQL-side and not asserted here;
 * what IS asserted is the wiring — which tables are read, what reaches the weather
 * port, and that nothing ungrounded reaches the parent.
 */

const NOW = new Date('2026-07-31T15:00:00.000Z'); // a Friday
const FAMILY_ID = 'fam-1';

const freshPicks = new WeakMap<ReturnType<typeof makeFakeDb>, ActivityPick[]>();

function setFinderPicks(
  db: ReturnType<typeof makeFakeDb>,
  overrides: Record<string, unknown> = {},
) {
  freshPicks.set(db, [
    {
      name: String(overrides.title ?? 'Library story time'),
      ageFit: String(overrides.ageRange ?? '3-5 years'),
      when: 'Saturday 10 a.m.',
      price: 'free',
      sourceName: 'Public Library',
      source: 'web',
      sourceUrl: 'https://library.example/storytime',
      eventDate: '2026-08-01',
    },
  ]);
}

function finder(db: ReturnType<typeof makeFakeDb>): ActivityFinder {
  return { find: async () => ({ found: true, picks: freshPicks.get(db) ?? [] }) };
}

function composer(db: ReturnType<typeof makeFakeDb>) {
  return createRadarComposer({
    database: db.db,
    yearFinder: finder(db),
    weather: fakeWeather([]),
    client: null,
    now: () => NOW,
  });
}

const MAYA = { name: 'Maya', ageMonths: 48, agePrecision: 'years' } as const;

const TOWNS: Record<string, string> = {
  M5V: 'Toronto',
  [FIXTURE_FSA]: FIXTURE_CITY,
  M1B: 'Toronto',
};

/** The area, the place the finds search, and the family zone, as intake hands them in. */
function at(areaCoarse: string | null) {
  const town = areaCoarse === null ? undefined : TOWNS[areaCoarse];
  return {
    areaCoarse,
    place:
      town === undefined
        ? ({ status: 'unknown', reason: 'no_postal' } as const)
        : ({ status: 'known', town } as const),
    timeZone: 'America/Toronto',
  };
}

describe('createRadarComposer', () => {
  it('names a fresh age-fit session without a stored registration date', async () => {
    const db = makeFakeDb();
    setFinderPicks(db);

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [MAYA],
      ...at('M5V'),
    });

    expect(payload.message).toContain('Library story time');
    expect(payload.message).not.toContain('Aug 11');
    expect(payload.message).not.toMatch(/registration opens|registration opened/i);
    expect(payload.itemCount).toBe(1);
    expect(payload.findWon).toBe(true);
    expect(payload.followUpNeeded).toBe(false);
    // Year contents are not the D23 weekend-only anchor.
    expect(payload.weekendPickOffered).toBe(false);
  });

  it('offers no weekend-pick anchor when there was no pick to offer', async () => {
    const db = makeFakeDb();

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [MAYA],
      ...at(FIXTURE_FSA),
    });

    expect(payload.weekendPickOffered).toBe(false);
  });

  it('does not call the voice model', async () => {
    const db = makeFakeDb();
    setFinderPicks(db);
    const create = vi.fn();

    const payload = await createRadarComposer({
      database: db.db,
      yearFinder: finder(db),
      weather: fakeWeather([]),
      client: { messages: { create } } as unknown as AgentClient,
      now: () => NOW,
    }).compose({ familyId: FAMILY_ID, children: [MAYA], ...at('M5V') });

    expect(create).not.toHaveBeenCalled();
    expect(payload.message).toContain('Library story time');
    expect(payload.voiceFallback).toBe('no_client');
    expect(payload.actionMove).toBeNull();
  });

  it('is honest, and asks for a follow-up, when it knows nothing yet in an unpinned town', async () => {
    const db = makeFakeDb();

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [MAYA],
      ...at(FIXTURE_FSA),
    });

    // #868: no fixed empty-radar line; an empty search hands the voice nothing.
    expect(payload.message).toBe('');
    expect(payload.message).not.toMatch(/registration opens|registration opened/i);
    expect(payload.message).not.toContain('toronto.ca/OnlineReg');
    expect(payload.findWon).toBe(false);
    expect(payload.itemCount).toBe(0);
    expect(payload.followUpNeeded).toBe(true);
    // #868: the fixed empty-radar promise is gone; recording the model's promise is the follow-up.
    expect(payload.firstFindPromised).toBe(false);
  });

  it('does not answer a family outside civic adapters with the registration date', async () => {
    const db = makeFakeDb();
    // Fall 2026 opened on Sep 1. It is now Sep 17 and winter is not posted: the
    // production shape of 2026-09-16, where the radar named nothing and the
    // family's own town was never said.

    const payload = await createRadarComposer({
      database: db.db,
      yearFinder: finder(db),
      weather: fakeWeather([]),
      client: null,
      now: () => new Date('2026-09-17T15:00:00.000Z'),
    }).compose({ familyId: FAMILY_ID, children: [MAYA], ...at(FIXTURE_FSA) });

    // #868: no fixed empty-radar line; an empty search hands the voice nothing.
    expect(payload.message).toBe('');
    expect(payload.message).not.toContain(FIXTURE_CITY);
    expect(payload.message).not.toContain('Fall 2026');
    expect(payload.message).not.toMatch(/registration opens|registration opened/i);
    expect(payload.findWon).toBe(false);
  });

  /**
   * THE LIVE CONTROL for the tense, at the composer rather than the renderer: the same
   * town and the same row, read a day past the bound. Main's between-cycles sentence
   * comes back whole — the town, the date and the cycle the sweep is watching for — so
   * nothing Hale says correctly today has been bricked up behind the new tense.
   */
  it('stays off the between-cycles sentence once the page is no longer the place to go', async () => {
    const db = makeFakeDb();

    const payload = await createRadarComposer({
      database: db.db,
      yearFinder: finder(db),
      weather: fakeWeather([]),
      client: null,
      now: () => new Date('2026-09-23T15:00:00.000Z'),
    }).compose({ familyId: FAMILY_ID, children: [MAYA], ...at(FIXTURE_FSA) });

    expect(payload.message).not.toContain('registration already opened');
    expect(payload.message).not.toContain('Winter 2027');
    // #868: no fixed empty-radar line; an empty search hands the voice nothing.
    expect(payload.message).toBe('');
    expect(payload.findWon).toBe(false);
  });

  it('does not recite a past Toronto registration morning', async () => {
    const db = makeFakeDb();

    const payload = await createRadarComposer({
      database: db.db,
      yearFinder: finder(db),
      weather: fakeWeather([]),
      client: null,
      now: () => new Date('2026-09-17T15:00:00.000Z'),
    }).compose({ familyId: FAMILY_ID, children: [MAYA], ...at('M1B') });

    expect(payload.message).not.toContain('registration opened Sep 8, 7:00 a.m.');
    expect(payload.message).not.toContain('Sept 9');
    // #868: no fixed empty-radar line; an empty search hands the voice nothing.
    expect(payload.message).toBe('');
    expect(payload.findWon).toBe(false);
  });

  it('is honest with a Toronto family whose lookup is empty, rather than reciting the pin', async () => {
    const db = makeFakeDb();

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [
        { name: 'Theo', ageMonths: 36, agePrecision: 'years' },
        { name: 'Cruz', ageMonths: 18, agePrecision: 'months' },
      ],
      ...at('M1B'),
    });

    // Nothing read, nothing past: the honest empty-handed answer, with the first-find
    // beat on it. A pinned city line here asserted dates this family was never checked
    // against, and by Sept 16 they were dates that had already gone.
    expect(payload.message).not.toContain('Sept 9');
    // #868: no fixed empty-radar line; an empty search hands the voice nothing.
    expect(payload.message).toBe('');
    // #868: the fixed empty-radar promise is gone; recording the model's promise is the follow-up.
    expect(payload.firstFindPromised).toBe(false);
    expect(payload.followUpNeeded).toBe(true);
  });

  it('treats every other Toronto FSA the same way — no town gets a hard-coded morning', async () => {
    const db = makeFakeDb();

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [MAYA],
      ...at('M5V'),
    });

    expect(payload.message).not.toContain('Sept 9');
    // #868: no fixed empty-radar line; an empty search hands the voice nothing.
    expect(payload.message).toBe('');
  });

  it('never lets a health checkpoint ride the pre-consent first find (ads-week audit, 2026-08-28)', async () => {
    const db = makeFakeDb();
    db.db
      .insert(schema.children)
      .values({ familyId: FAMILY_ID, name: 'Mia', dateOfBirth: '2025-01-31' } as never);
    setFinderPicks(db, { ageRange: '6-24 months' });

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [{ name: 'Mia', ageMonths: 18, agePrecision: 'months' }],
      ...at(FIXTURE_FSA),
    });

    // The first find IS the pre-consent message — the watch offer rides on it. An
    // 18-month-old is inside two reviewed vaccine windows, and neither may be said
    // before the parent has consented to being watched. The activity still goes.
    expect(payload.message).toContain('Library story time');
    expect(payload.message).not.toMatch(/vaccine|18 month|well-baby/i);
    // Nothing was told, so nothing is marked told: the post-consent 48h nudge is the
    // surface that raises it, and a told-marker here would silence that surface too.
    expect(payload.checkpointTold).toBeNull();
  });

  it('stays checkpoint-free even when the checkpoint is the only rung (pre-consent, ads-week audit)', async () => {
    const db = makeFakeDb();
    await db.db
      .insert(schema.children)
      .values({ familyId: FAMILY_ID, name: 'Mia', dateOfBirth: '2025-01-31' } as never)
      .returning();

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [{ name: 'Mia', ageMonths: 18, agePrecision: 'months' }],
      ...at(FIXTURE_FSA),
    });

    // Outside civic adapters: no registration windows, nothing discovered yet.
    // The child is 18 months old and inside a reviewed window — but this message is the
    // PRE-CONSENT first find, so the honest empty-handed answer goes out instead, with
    // the first-find promise on it. The 48h nudge raises the checkpoint post-consent.
    expect(payload.message).not.toMatch(/vaccine|18 month|well-baby/i);
    // #868: no fixed empty-radar line; an empty search hands the voice nothing.
    expect(payload.message).toBe('');
    expect(payload.itemCount).toBe(0);
    expect(payload.checkpointTold).toBeNull();
    // #868: the fixed empty-radar promise is gone; recording the model's promise is the follow-up.
    expect(payload.firstFindPromised).toBe(false);
  });

  it('tells no checkpoint when the two leads already fill the message', async () => {
    const db = makeFakeDb();
    setFinderPicks(db);
    // Four years old in Toronto: three Ontario rows admit her, and none of them fits.
    db.db
      .insert(schema.children)
      .values({ familyId: FAMILY_ID, name: 'Maya', dateOfBirth: '2022-07-31' } as never);

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [MAYA],
      ...at('M5V'),
    });

    expect(payload.itemCount).toBe(1);
    expect(payload.findWon).toBe(true);
    // Nothing was told, so nothing may be marked told: a checkpoint suppressed off the
    // back of a message that never carried it is a reminder this family never gets.
    expect(payload.checkpointTold).toBeNull();
  });

  it('sends only the COARSE area to the weather port — never a postal code (rule #1)', async () => {
    const db = makeFakeDb();
    setFinderPicks(db);
    const getDailyOutlook = vi.fn(
      async (_area: string, _days: number): Promise<DailyOutlook[]> => [],
    );

    await createRadarComposer({
      database: db.db,
      yearFinder: finder(db),
      weather: { getDailyOutlook },
      client: null,
      now: () => NOW,
    }).compose({ familyId: FAMILY_ID, children: [MAYA], ...at('M5V') });

    expect(getDailyOutlook).toHaveBeenCalledTimes(1);
    expect(getDailyOutlook.mock.calls[0]?.[0]).toBe('M5V');
  });

  it('never searches on behalf of a 13+ child (rule #1)', async () => {
    const db = makeFakeDb();
    const [teen] = (await db.db
      .insert(schema.children)
      .values({ familyId: FAMILY_ID, name: 'Ava', dateOfBirth: '2011-01-01' } as never)
      .returning()) as Array<{ id: string }>;
    setFinderPicks(db, { title: 'Teen climbing night', childId: teen?.id, ageRange: 'all ages' });

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [{ name: 'Ava', ageMonths: 180, agePrecision: 'years' }],
      ...at('M5V'),
    });

    expect(payload.message).not.toContain('Teen climbing night');
    // The checkpoint block used to be the one thing a 13+ household still heard here.
    // It no longer rides the pre-consent first find (ads-week audit, 2026-08-28) — the
    // post-consent nudge carries it in the generic wording. Nothing else was readable
    // either, so the empty-handed answer goes out, with no teen name in it (rule #1).
    expect(payload.message).not.toContain('A routine vaccine record check is due');
    expect(payload.message).not.toContain('Ava');
    expect(payload.itemCount).toBe(0);
  });

  it('searches the place it is handed, for a family outside the GTA', async () => {
    const db = makeFakeDb();
    const towns: string[] = [];
    await createRadarComposer({
      database: db.db,
      yearFinder: {
        find: async (query) => {
          towns.push(query.town);
          return { found: false, reason: 'no_picks' };
        },
      },
      weather: fakeWeather([]),
      client: null,
      now: () => NOW,
    }).compose({
      familyId: FAMILY_ID,
      children: [MAYA],
      areaCoarse: '981',
      place: { status: 'known', town: 'Seattle, Washington, United States' },
      timeZone: 'America/Los_Angeles',
    });
    expect(towns).toEqual(['Seattle, Washington, United States']);
  });

  it('never searches when the family has no place', async () => {
    const db = makeFakeDb();
    const find = vi.fn<ActivityFinder['find']>();
    await createRadarComposer({
      database: db.db,
      yearFinder: { find },
      weather: fakeWeather([]),
      client: null,
      now: () => NOW,
    }).compose({ familyId: FAMILY_ID, children: [MAYA], ...at(null) });
    expect(find).not.toHaveBeenCalled();
  });

  it('still composes when the family has no postal-derived area at all', async () => {
    const db = makeFakeDb();

    const payload = await composer(db).compose({
      familyId: FAMILY_ID,
      children: [MAYA],
      ...at(null),
    });

    expect(payload.message).toBe('');
    expect(payload.followUpNeeded).toBe(true);
  });

  it('never lets a weather outage fail the intake', async () => {
    const db = makeFakeDb();
    setFinderPicks(db);

    const payload = await createRadarComposer({
      database: db.db,
      yearFinder: finder(db),
      weather: {
        getDailyOutlook: async () => {
          throw new Error('open-meteo is down');
        },
      },
      client: null,
      now: () => NOW,
    }).compose({ familyId: FAMILY_ID, children: [MAYA], ...at('M5V') });

    expect(payload.message).toContain('Library story time');
  });

  it('fills an empty reply from a live search, for a 17-month-old', async () => {
    const db = makeFakeDb();
    const payload = await createRadarComposer({
      database: db.db,
      weather: fakeWeather([]),
      client: null,
      now: () => new Date('2026-09-17T15:00:00.000Z'),
      yearFinder: {
        async find(query) {
          expect(query.subject).toBe(YEAR_OPEN_SUBJECT);
          expect(query.town).toBe(FIXTURE_CITY);
          expect(query.window).toBe('this year');
          expect(JSON.stringify(query)).not.toContain('Seb');
          expect(JSON.stringify(query)).not.toContain(FIXTURE_FSA);
          return {
            found: true,
            picks: [
              {
                name: 'Parent and tot gym',
                ageFit: '12-24 months',
                when: 'Tuesdays',
                price: 'free',
                sourceName: 'Town library',
                source: 'web',
              },
            ],
          };
        },
      },
    }).compose({
      familyId: FAMILY_ID,
      children: [{ name: 'Seb', ageMonths: 17, agePrecision: 'months' }],
      ...at(FIXTURE_FSA),
    });

    expect(payload.findWon).toBe(true);
    expect(payload.message).toContain('Parent and tot gym');
    expect(payload.message).toMatch(/^1\. /);
    expect(payload.message).not.toMatch(/registration opens|registration opened/i);
    expect(payload.message).not.toContain('Seb');
    expect(payload.message.toLowerCase()).not.toContain('activity finder');
  });
});

describe('createRadarComposer age fit for a stated age', () => {
  const babyCircle: ActivityPick = {
    name: 'Baby rhyme circle',
    ageFit: 'Ages 0-1',
    when: 'Tuesdays',
    price: 'free',
    sourceName: 'Town library',
    source: 'web',
  };
  const toddlerGym: ActivityPick = { ...babyCircle, name: 'Toddler gym', ageFit: '1-3 years' };

  async function titlesFor(child: { ageMonths: number; agePrecision: 'months' | 'years' }) {
    const db = makeFakeDb();
    const payload = await createRadarComposer({
      database: db.db,
      weather: fakeWeather([]),
      client: null,
      now: () => NOW,
      yearFinder: { find: async () => ({ found: true, picks: [babyCircle, toddlerGym] }) },
    }).compose({ familyId: FAMILY_ID, children: [{ name: 'Wren', ...child }], ...at(FIXTURE_FSA) });
    return payload.titles;
  }

  it('reads "18 months" as the age the parent narrowed to, so Ages 0-1 is left out', async () => {
    expect(await titlesFor({ ageMonths: 18, agePrecision: 'months' })).toEqual(['Toddler gym']);
  });

  it('keeps the tolerance for an age stated in years (control)', async () => {
    // "she's 1" is 12 to 23 months, so Ages 0-1 may still fit.
    expect(await titlesFor({ ageMonths: 12, agePrecision: 'years' })).toEqual([
      'Baby rhyme circle',
      'Toddler gym',
    ]);
  });

  it('drops Guardian Swim for a child whose stated age is 6 years', async () => {
    const db = makeFakeDb();
    const guardian: ActivityPick = {
      name: 'Guardian Swim 1',
      ageFit: 'Age at least 6m but less than 6 yrs,',
      when: 'Mondays 4:30 PM',
      price: null,
      sourceName: 'City of Toronto',
      source: 'web',
    };
    const ultra: ActivityPick = {
      ...guardian,
      name: 'Ultra Swim 1',
      ageFit: 'Age at least 5 yrs but less than 17 yrs,',
    };
    const payload = await createRadarComposer({
      database: db.db,
      weather: fakeWeather([]),
      client: null,
      now: () => NOW,
      yearFinder: { find: async () => ({ found: true, picks: [guardian, ultra] }) },
    }).compose({
      familyId: FAMILY_ID,
      children: [{ name: 'Nora', ageMonths: 72, agePrecision: 'years' }],
      ...at(FIXTURE_FSA),
    });
    expect(payload.titles).toEqual(['Ultra Swim 1']);
  });
});

describe('checkpointSurvivedCompose — the told-marker is earned by the text (review P0, 2026-08-11)', () => {
  const TASK = 'Book the Enhanced 18-month well-baby visit with your doctor';

  it('passes when a distinctive task word survives composition', () => {
    expect(
      checkpointSurvivedCompose(
        'While I map your area: the Enhanced well-baby visit is worth booking now.',
        TASK,
      ),
    ).toBe(true);
  });

  it('passes on the age phrase alone — a legitimate paraphrase', () => {
    expect(
      checkpointSurvivedCompose(
        'At 18 months Ontario does its big checkup - clinics book out fast.',
        TASK,
      ),
    ).toBe(true);
  });

  it('fails when the compose dropped the checkpoint entirely', () => {
    expect(
      checkpointSurvivedCompose(
        'Got it - I am mapping what is near you now. Your first weekend find lands in a day or two.',
        TASK,
      ),
    ).toBe(false);
  });

  it('generic words alone cannot fake a tell', () => {
    expect(checkpointSurvivedCompose('I will text you about your kids this month.', TASK)).toBe(
      false,
    );
  });
});

/**
 * VIL-360 · THE D23 ANCHOR IS EARNED BY THE TEXT.
 *
 * The weekday fallback is the prompt `weekend_fallback`. It points at this message.
 * That is a DEICTIC claim about what the parent read, and the register rule's whole
 * corollary is that an anchor Hale cannot check is the same defect as an inference Hale
 * should not make. The composer samples at temperature 1 and the launch-day P0 above
 * records that it CAN drop a decided block, so the decision alone is not the artefact -
 * the sentence is. Wrong in the other direction costs nothing but an ask that never
 * fires; wrong in this one is Hale telling a family what it just sent them.
 */
describe('weekendPickSurvivedCompose', () => {
  const TITLE = 'Riverdale Farm morning drop-in';

  it('passes when a distinctive word of the pick survives composition', () => {
    expect(
      weekendPickSurvivedCompose('Saturday at Riverdale Farm looks like the one.', TITLE),
    ).toBe(true);
  });

  it('fails when the compose dropped the pick entirely', () => {
    expect(
      weekendPickSurvivedCompose(
        'Got it - I am mapping what is near you now. More in a day or two.',
        TITLE,
      ),
    ).toBe(false);
  });

  it('generic words alone cannot fake a find', () => {
    expect(weekendPickSurvivedCompose('I will text you about your kids this week.', TITLE)).toBe(
      false,
    );
  });
});
