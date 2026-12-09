import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REC_MORNING_MODEL_TOPIC_ENABLED_ENV } from '~/lib/channel/rec-morning/flag';
import { type SpokenLineRequest, setSharedSpokenLineWriter } from '~/lib/channel/spoken-line';
import { winterCycleLabel } from '~/lib/registration/city/cycle';
import { OWN_CITY_REGISTRATION_ENABLED_ENV } from '~/lib/registration/city/flag';
import type { CityLookup } from '~/lib/registration/city/lookup';
import { ownCityOfRow } from '~/lib/registration/city/place';
import { recordCityReading } from '~/lib/registration/city/store';
import type { VerifiedRegistrationReading } from '~/lib/registration/live-reading';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { scriptedSpokenLineWriter } from '~/lib/testing/spoken-line.fixture';
import { createIntakeAnswerComposer } from './answer';

/**
 * VIL-943 · a brand-new Toronto family (M6G) asks during intake when city swim
 * registration opens. The intake lane reads the same live page as the coach,
 * for the district the postal code names, and does not answer "not posted".
 * The lookup is stipulated. The scripted writer restates the sentence it is handed.
 */

const NOW = new Date('2026-12-03T15:00:00.000Z');
const PAGE = 'https://www.toronto.ca/explore-enjoy/recreation/registration/';
const ASK = "no thanks to gmail. when does registration open for the city's swim lessons?";

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv(REC_MORNING_MODEL_TOPIC_ENABLED_ENV, '');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setSharedSpokenLineWriter(scriptedSpokenLineWriter);
  await db.exec('truncate table city_registration_readings');
});

function torontoReading(): VerifiedRegistrationReading {
  return {
    sourceUrl: PAGE,
    checkedAt: NOW,
    reader: 'ai',
    status: 'verified',
    timeZone: 'America/Toronto',
    partialDates: [],
    dates: [
      {
        kind: 'general_open',
        date: '2026-12-08',
        time: '07:00',
        evidence: ['Tuesday, December 8, 7 a.m. for Toronto and East York'],
      },
      {
        kind: 'general_open',
        date: '2026-12-08',
        time: '07:00',
        evidence: ['Tuesday, December 8, 7 a.m. for Etobicoke York'],
      },
      {
        kind: 'general_open',
        date: '2026-12-09',
        time: '07:00',
        evidence: ['Wednesday, December 9, 7 a.m. for North York'],
      },
      {
        kind: 'general_open',
        date: '2026-12-09',
        time: '07:00',
        evidence: ['Wednesday, December 9, 7 a.m. for Scarborough'],
      },
    ],
  };
}

function programDatesClient() {
  let searches = 0;
  const client = {
    messages: {
      create: async (req: { tools?: Array<{ type?: string }> }) => {
        if (req.tools?.[0]?.type === 'web_search_20250305') {
          searches += 1;
          return {
            content: [
              { type: 'text', text: 'Registration opens December 5 at 9:00 a.m.' },
              {
                type: 'web_search_tool_result',
                tool_use_id: 'srvtu_1',
                content: [{ type: 'web_search_result', url: PAGE, title: 'source' }],
              },
            ],
          };
        }
        return {
          stop_reason: 'end_turn',
          usage: { input_tokens: 0, output_tokens: 0 },
          content: [
            {
              type: 'text',
              text: JSON.stringify({ askKind: 'program_dates', answer: '', returnLine: '' }),
            },
          ],
        };
      },
    },
  } as never;
  return { client, searches: () => searches };
}

const ask = {
  parentWords: ASK,
  pendingAsk: '',
  children: [],
  postalCode: 'M6G 2L7',
};

describe('intake answers a new Toronto family from the live page (VIL-943)', () => {
  it('grounds Tue Dec 8 at 7 a.m. for M6G, with the page on its own line', async () => {
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const { client, searches } = programDatesClient();
    const outcome = await createIntakeAnswerComposer(client, async () => null, {
      database: db.database,
      lookup,
    }).compose(ask);

    expect(lookup).toHaveBeenCalledOnce();
    expect(searches()).toBe(0);
    expect(outcome).toMatchObject({ status: 'answered', registration: true });
    if (outcome.status !== 'answered') return;
    const [line, url] = outcome.body.split('\n');
    expect(line).toContain('Tue Dec 8 at 7 a.m.');
    expect(line).not.toContain('7:00');
    expect(line).toContain('Toronto and East York');
    expect(line).not.toContain('Dec 9');
    expect(line).not.toMatch(/which part/i);
    expect(line).not.toMatch(/not posted/i);
    expect(url).toBe(PAGE);
    const [stored] = await db.database
      .select({ district: schema.cityRegistrationReadings.district })
      .from(schema.cityRegistrationReadings)
      .where(eq(schema.cityRegistrationReadings.status, 'verified'));
    expect(stored?.district).toBe('toronto_east_york');
  });

  it('does not send a no-date line when the page printed the date', async () => {
    let mornings = 0;
    setSharedSpokenLineWriter({
      async write(request) {
        if (request.purpose === 'rec_morning' && mornings++ === 0) {
          return {
            text: `I checked the official page for Toronto Winter 2027, and it doesn't state an opening date yet.\n${PAGE}`,
            deniesOpeningDate: true,
          };
        }
        return scriptedSpokenLineWriter.write(request);
      },
    });
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const outcome = await createIntakeAnswerComposer(
      programDatesClient().client,
      async () => null,
      {
        database: db.database,
        lookup,
      },
    ).compose(ask);

    expect(outcome.status).toBe('answered');
    if (outcome.status !== 'answered') return;
    expect(outcome.body).toContain('Tue Dec 8 at 7 a.m.');
    expect(outcome.body).not.toMatch(/doesn't state|no opening date|not posted/i);
    expect(mornings).toBe(2);
  });

  it('keeps a reply that states the date and says there are no dates for drop-in', async () => {
    const reply = `Registration opens Tue Dec 8 at 7 a.m. for Toronto and East York. There are no dates for drop-in swims on that page.\n${PAGE}`;
    const seen: string[] = [];
    setSharedSpokenLineWriter({
      async write(request) {
        if (request.purpose !== 'rec_morning') return scriptedSpokenLineWriter.write(request);
        seen.push(request.facts?.openingStatesDate ?? '');
        return { text: reply, deniesOpeningDate: false };
      },
    });
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const outcome = await createIntakeAnswerComposer(
      programDatesClient().client,
      async () => null,
      {
        database: db.database,
        lookup,
      },
    ).compose(ask);

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((flag) => flag === 'true')).toBe(true);
    expect(outcome.status).toBe('answered');
    if (outcome.status !== 'answered') return;
    expect(outcome.body).toContain('Tue Dec 8 at 7 a.m.');
    expect(outcome.body).toContain('no dates for drop-in');
    expect(outcome.body.split('\n').some((bubble) => bubble === PAGE)).toBe(true);
    expect(
      outcome.body.split('\n').some((bubble) => bubble.includes(PAGE) && bubble !== PAGE),
    ).toBe(false);
  });

  it('keeps the register link in its own bubble and shows the line already sent', async () => {
    const prior = 'The register page is the one I sent.';
    const seen: SpokenLineRequest[] = [];
    setSharedSpokenLineWriter({
      async write(request) {
        if (request.purpose !== 'rec_morning') return scriptedSpokenLineWriter.write(request);
        seen.push(request);
        return {
          text: `The next step is the register page, and it is the same one from the last text I sent you here today. ${PAGE}`,
          deniesOpeningDate: false,
        };
      },
    });
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const hand = await createIntakeAnswerComposer(programDatesClient().client, async () => null, {
      database: db.database,
      lookup,
    }).registrationAnswer?.({
      parentWords: ASK,
      postalCode: 'M6G 2L7',
      language: null,
      now: NOW,
      familyId: null,
      parentUserId: null,
      alreadySent: prior,
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.addendum).toBe('intake-registration-opening');
    expect(seen[0]?.facts?.alreadySent).toBe(prior);
    expect(seen[0]?.facts?.proseOver80).toBeUndefined();
    expect(seen.at(-1)?.facts?.proseOver80).toBe('true');
    const bubbles = hand?.body.split('\n') ?? [];
    expect(bubbles.at(-1)).toBe(PAGE);
    expect(bubbles.some((bubble) => bubble.includes(PAGE) && bubble !== PAGE)).toBe(false);
  });

  it('does not repeat the opening already sent when the parent asks again', async () => {
    const turn2 = 'Toronto Winter 2027 opened Tue Dec 8 at 7 a.m. for Toronto and East York.';
    const seen: SpokenLineRequest[] = [];
    setSharedSpokenLineWriter({
      async write(request) {
        if (request.purpose !== 'rec_morning') return scriptedSpokenLineWriter.write(request);
        seen.push(request);
        if (seen.length === 1) {
          return { text: `${turn2}\n${PAGE}`, deniesOpeningDate: false };
        }
        return { text: `The page is the next step.\n${PAGE}`, deniesOpeningDate: false };
      },
    });
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const hand = await createIntakeAnswerComposer(programDatesClient().client, async () => null, {
      database: db.database,
      lookup,
    }).registrationAnswer?.({
      parentWords: ASK,
      postalCode: 'M6G 2L7',
      language: null,
      now: NOW,
      familyId: null,
      parentUserId: null,
      alreadySent: turn2,
    });

    expect(seen).toHaveLength(2);
    expect(seen[0]?.facts?.alreadySent).toBe(turn2);
    expect(seen[0]?.facts?.restatedOpening).toBeUndefined();
    expect(seen[1]?.facts?.restatedOpening).toBe('true');
    expect(hand?.body).not.toContain('Tue Dec 8');
    expect(hand?.body).not.toContain('Winter 2027');
    expect(hand?.body).toContain('The page is the next step.');
    expect(hand?.body.split('\n').at(-1)).toBe(PAGE);
  });

  it('passes an opening already sent when compose reads the live page', async () => {
    const turn2 = 'Toronto Winter 2027 opened Tue Dec 8 at 7 a.m. for Toronto and East York.';
    const seen: SpokenLineRequest[] = [];
    setSharedSpokenLineWriter({
      async write(request) {
        if (request.purpose !== 'rec_morning') return scriptedSpokenLineWriter.write(request);
        seen.push(request);
        if (seen.length === 1) {
          return { text: `${turn2}\n${PAGE}`, deniesOpeningDate: false };
        }
        return { text: `The page is the next step.\n${PAGE}`, deniesOpeningDate: false };
      },
    });
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const outcome = await createIntakeAnswerComposer(
      programDatesClient().client,
      async () => null,
      {
        database: db.database,
        lookup,
      },
    ).compose({ ...ask, alreadySent: turn2 });

    expect(seen[0]?.facts?.alreadySent).toBe(turn2);
    expect(seen[1]?.facts?.restatedOpening).toBe('true');
    expect(outcome).toMatchObject({ status: 'answered', registration: true });
    if (outcome.status !== 'answered') return;
    expect(outcome.body).not.toContain('Tue Dec 8');
    expect(outcome.body).toContain('The page is the next step.');
  });

  it('uses the second attempt when the first write fails', async () => {
    let calls = 0;
    setSharedSpokenLineWriter({
      async write(request) {
        if (request.purpose !== 'rec_morning') return scriptedSpokenLineWriter.write(request);
        calls += 1;
        if (calls === 1) return null;
        return { text: `The page is the next step.\n${PAGE}`, deniesOpeningDate: false };
      },
    });
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const hand = await createIntakeAnswerComposer(programDatesClient().client, async () => null, {
      database: db.database,
      lookup,
    }).registrationAnswer?.({
      parentWords: ASK,
      postalCode: 'M6G 2L7',
      language: null,
      now: NOW,
      familyId: null,
      parentUserId: null,
      alreadySent: 'Toronto Winter 2027 opened Tue Dec 8 at 7 a.m. for Toronto and East York.',
    });

    expect(calls).toBe(2);
    expect(hand?.body).toContain('The page is the next step.');
    expect(hand?.body).not.toContain('Tue Dec 8');
  });

  it('re-reads the watched page when a current not_found says there is no official page', async () => {
    const own = await ownCityOfRow({
      country: 'Canada',
      province: null,
      city: null,
      postalCode: 'M6G 2L7',
      areaCoarse: null,
    });
    expect(own.status).toBe('known');
    if (own.status !== 'known') return;
    const earlier = new Date(NOW.getTime() - 60_000);
    await recordCityReading(
      db.database,
      own.place,
      winterCycleLabel(NOW),
      { status: 'not_found', reason: 'no_official_page', municipality: null, tried: [] },
      earlier,
    );
    const lookup = vi.fn(async (): Promise<CityLookup> => {
      throw new Error('a current not_found must not start another search');
    });
    const readWatchedPages = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'verified',
        municipality: 'Toronto',
        sourceUrl: PAGE,
        reading: torontoReading(),
      }),
    );
    const outcome = await createIntakeAnswerComposer(
      programDatesClient().client,
      async () => null,
      {
        database: db.database,
        lookup,
        readWatchedPages,
      },
    ).compose(ask);

    expect(lookup).not.toHaveBeenCalled();
    expect(readWatchedPages).toHaveBeenCalledOnce();
    expect(outcome.status).toBe('answered');
    if (outcome.status !== 'answered') return;
    expect(outcome.body).toContain('Tue Dec 8 at 7 a.m.');
    expect(outcome.body).toContain('Toronto and East York');
    expect(outcome.body).toContain(PAGE);
    const rows = await db.database
      .select({
        status: schema.cityRegistrationReadings.status,
        reason: schema.cityRegistrationReadings.reason,
      })
      .from(schema.cityRegistrationReadings);
    expect(rows).toEqual(
      expect.arrayContaining([
        { status: 'not_found', reason: 'no_official_page' },
        { status: 'verified', reason: null },
      ]),
    );
  });

  it('does not say the date is unposted when the page was read and states none', async () => {
    const lookup = vi.fn(
      async (): Promise<CityLookup> => ({
        status: 'not_found',
        reason: 'not_published',
        municipality: 'Toronto',
        tried: [{ url: PAGE, outcome: 'unverified:not_published' }],
      }),
    );
    const { client, searches } = programDatesClient();
    const outcome = await createIntakeAnswerComposer(client, async () => null, {
      database: db.database,
      lookup,
    }).compose(ask);

    expect(searches()).toBe(0);
    expect(outcome.status).toBe('answered');
    if (outcome.status !== 'answered') return;
    expect(outcome.body).toMatch(/official page/i);
    expect(outcome.body).not.toMatch(/not posted/i);
  });

  it('does not say the date is unposted when the lookup does not finish', async () => {
    const lookup = vi.fn(async (): Promise<CityLookup> => ({ status: 'retry', reason: 'timeout' }));
    const { client, searches } = programDatesClient();
    const outcome = await createIntakeAnswerComposer(client, async () => null, {
      database: db.database,
      lookup,
    }).compose(ask);

    expect(lookup).toHaveBeenCalledOnce();
    expect(searches()).toBe(0);
    expect(outcome).toEqual({ status: 'nothing_to_answer' });
  });

  it('does not look the page up when the ask-path kill is on', async () => {
    vi.stubEnv(OWN_CITY_REGISTRATION_ENABLED_ENV, 'false');
    const lookup = vi.fn(async (): Promise<CityLookup> => ({ status: 'retry', reason: 'unused' }));
    const { client, searches } = programDatesClient();
    const outcome = await createIntakeAnswerComposer(client, async () => null, {
      database: db.database,
      lookup,
    }).compose(ask);

    expect(lookup).not.toHaveBeenCalled();
    expect(searches()).toBe(0);
    expect(outcome).toEqual({ status: 'nothing_to_answer' });
  });

  it('retries an AI line when the lookup does not finish and the city flag is on', async () => {
    vi.stubEnv('INTAKE_LIVE_REG_CITY_ENABLED', 'true');
    const lookup = vi.fn(async (): Promise<CityLookup> => ({ status: 'retry', reason: 'timeout' }));
    const { client, searches } = programDatesClient();
    const outcome = await createIntakeAnswerComposer(client, async () => null, {
      database: db.database,
      lookup,
    }).compose(ask);

    expect(lookup).toHaveBeenCalledOnce();
    expect(searches()).toBe(0);
    expect(outcome.status).toBe('answered');
    if (outcome.status !== 'answered') return;
    expect(outcome.body).not.toMatch(/not posted/i);
    expect(outcome.body.length).toBeGreaterThan(0);
  });

  it('asks which part of Toronto when the city is known and no postal is', async () => {
    vi.stubEnv('INTAKE_LIVE_REG_CITY_ENABLED', 'true');
    const lookup = vi.fn(async (): Promise<CityLookup> => ({ status: 'retry', reason: 'unused' }));
    const { client, searches } = programDatesClient();
    const outcome = await createIntakeAnswerComposer(client, async () => null, {
      database: db.database,
      lookup,
    }).compose({ ...ask, postalCode: null, city: 'Toronto' });

    expect(lookup).not.toHaveBeenCalled();
    expect(searches()).toBe(0);
    expect(outcome.status).toBe('answered');
    if (outcome.status !== 'answered') return;
    expect(outcome.body).toMatch(/which part/i);
    expect(outcome.body).not.toMatch(/not posted/i);
  });
});
