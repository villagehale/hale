import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CalendarChange } from './calendar-alert';
import type { GmailAlertEnvelope } from './email-alert';
import type { ActiveConnectorConnection } from './store';
import {
  BOOKED_BACKFILL_MAX_PER_SWEEP,
  BOOKED_BACKFILL_QUERY,
  type CalendarAlertBatch,
  type CalendarMirrorBatch,
  type GmailAlertBatch,
  type GoogleFetch,
  readGmailAlertEnvelope,
  syncConnection,
} from './sync';
import type { OAuthTokens } from './token-vault';

const FAMILY = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const FRESH: OAuthTokens = {
  accessToken: 'ya29.fresh',
  refreshToken: '1//refresh',
  expiresAt: Date.now() + 3600_000,
};

/** Build a GoogleFetch that answers each requested URL from a route table (first
 * substring match), recording the bearer token it was called with. */
function routedFetch(routes: Array<{ match: string; status?: number; body: unknown }>) {
  const calls: Array<{ url: string; token: string }> = [];
  const fetchImpl: GoogleFetch = async (url, accessToken) => {
    calls.push({ url, token: accessToken });
    const route = routes.find((r) => url.includes(r.match));
    if (!route) throw new Error(`no route for ${url}`);
    const status = route.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => route.body };
  };
  return { fetchImpl, calls };
}

interface EnqueuedEvent {
  source: string;
  payload: Record<string, unknown>;
  familyId: string;
}

interface Captured {
  enqueued: EnqueuedEvent[];
  cursor?: Record<string, unknown>;
  errored: boolean;
  /** The PII-free reason markError was given (rule #11 — 'error' alone says nothing). */
  errorCode?: string;
  refreshed?: OAuthTokens;
  /** Every gmail batch handed to the alert port, in order. */
  alerted: GmailAlertBatch[];
  /** Every calendar batch handed to the alert port, in order. */
  calendarAlerted: CalendarAlertBatch[];
  /** Every gmail batch handed to the TRAVEL detect port, in order. The third alert-shaped
   * port on SyncDeps, and non-nullable for the reason the other two are. */
  travelDetected: GmailAlertBatch[];
  /** Every upcoming window handed to the reminder mirror. */
  mirrored: CalendarMirrorBatch[];
}

/** The single enqueued event, asserting exactly one was emitted (narrows away the
 * noUncheckedIndexedAccess `undefined`). */
function onlyEvent(cap: Captured): EnqueuedEvent {
  expect(cap.enqueued).toHaveLength(1);
  const [event] = cap.enqueued;
  if (!event) throw new Error('no enqueued event');
  return event;
}

/** Deps stub: capture enqueue + cursor/error/token writes without a real queue/db. */
function stubDeps(overrides: Partial<Parameters<typeof syncConnection>[1]> = {}) {
  const cap: Captured = {
    enqueued: [],
    errored: false,
    alerted: [],
    calendarAlerted: [],
    travelDetected: [],
    mirrored: [],
  };
  const deps: Parameters<typeof syncConnection>[1] = {
    googleFetch: overrides.googleFetch ?? routedFetch([]).fetchImpl,
    enqueue: async (event) => {
      cap.enqueued.push({
        source: event.source,
        payload: event.payload,
        familyId: event.family_id,
      });
    },
    childNames: overrides.childNames ?? ['Mila'],
    saveCursor: async (_id, meta) => {
      cap.cursor = meta;
    },
    markError: async (_id, code) => {
      cap.errored = true;
      cap.errorCode = code;
    },
    refreshTokens: overrides.refreshTokens ?? (async () => ({ accessToken: 'ya29.refreshed' })),
    saveTokens: async (_id, t) => {
      cap.refreshed = t;
    },
    alertGmailEnvelopes: async (batch) => {
      cap.alerted.push(batch);
      return batch.envelopes.map(() => ({ alert: 'dark' as const, booking: null, going: null }));
    },
    alertCalendarChanges: async (batch) => {
      cap.calendarAlerted.push(batch);
      return { changes: batch.changes.map(() => 'dark' as const), reoffers: [] };
    },
    detectTravelBookings: async (batch) => {
      cap.travelDetected.push(batch);
      return batch.envelopes.map(() => 'dark' as const);
    },
    mirrorCalendarWindow: async (batch) => {
      cap.mirrored.push(batch);
      return {
        mirrored: 0,
        updated: 0,
        removed: 0,
        alreadyKnown: 0,
        skipped: 0,
        notKid: 0,
        unjudged: 0,
        unjudgedNoJudge: 0,
        held: !batch.trustWindow && batch.items.length === 0,
      };
    },
    ...overrides,
  };
  return { deps, cap };
}

/** The changes of the single calendar batch, asserting exactly one batch was handed over. */
function onlyChanges(cap: Captured): readonly CalendarChange[] {
  expect(cap.calendarAlerted).toHaveLength(1);
  const batch = cap.calendarAlerted[0];
  if (!batch) throw new Error('no alerted calendar batch');
  return batch.changes;
}

/** The single alerted envelope, asserting exactly one batch of exactly one. */
function onlyEnvelope(cap: Captured): GmailAlertEnvelope {
  expect(cap.alerted).toHaveLength(1);
  const envelopes = cap.alerted[0]?.envelopes ?? [];
  expect(envelopes).toHaveLength(1);
  const [envelope] = envelopes;
  if (!envelope) throw new Error('no alerted envelope');
  return envelope;
}

function connection(
  provider: ActiveConnectorConnection['provider'],
  meta: Record<string, unknown> = {},
  tokens = FRESH,
): ActiveConnectorConnection {
  return { id: 'i1', familyId: FAMILY, userId: USER, provider, providerMetadata: meta, tokens };
}

describe('syncConnection — Calendar', () => {
  it('maps events.list results → redacted events.ingested and advances syncToken', async () => {
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: {
          items: [
            { id: 'ev1', summary: 'Mila swim class', start: { dateTime: '2026-07-10T15:00:00Z' } },
          ],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.errored).toBe(false);
    const event = onlyEvent(cap);
    expect(event.source).toBe('gcal');
    expect(event.familyId).toBe(FAMILY);
    // Redacted: the known child name is masked (rule #1).
    expect(JSON.stringify(event.payload)).not.toContain('Mila');
    expect(event.payload.summary).toBe('[CHILD] swim class');
    // Cursor advanced to the returned nextSyncToken.
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-2' });
  });

  it('enqueues the event id as Google sent it, beside a redacted summary', async () => {
    // The id holds a ZIP glued to hex letters. A scrubbed id could give two events one
    // dedup hash.
    const glued = '0e14f18e70064eda';
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: {
          items: [
            {
              id: glued,
              summary: 'Mila swim near 99999',
              start: { dateTime: '2026-07-10T15:00:00Z' },
            },
          ],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    const event = onlyEvent(cap);
    expect(event.payload.id).toBe(glued);
    expect(event.payload.summary).toBe('[CHILD] swim near [POSTAL]');
  });

  it('on 410 GONE drops the stale syncToken and full-resyncs', async () => {
    let calls = 0;
    const fetchImpl: GoogleFetch = async (url) => {
      calls += 1;
      if (url.includes('syncToken=STALE')) {
        return { ok: false, status: 410, json: async () => ({ error: 'gone' }) };
      }
      // Full resync (no syncToken) succeeds.
      return {
        ok: true,
        status: 200,
        json: async () => ({ items: [], nextSyncToken: 'SYNC-FULL' }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'STALE' }), deps);

    expect(calls).toBe(3); // stale (410), full resync, then the upcoming window
    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-FULL' });
  });

  it('the incremental URL carries nothing events.list forbids alongside syncToken', async () => {
    // events.list, syncToken: "All events deleted since the previous list request
    // will always be in the result set and it is not allowed to set showDeleted to
    // False. There are several query parameters that cannot be specified together
    // with nextSyncToken ... iCalUID, orderBy, privateExtendedProperty, q,
    // sharedExtendedProperty, timeMin, timeMax, updatedMin."
    const { fetchImpl, calls } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: { items: [], nextSyncToken: 'SYNC-2' },
      },
    ]);
    const { deps } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    const query = new URLSearchParams(new URL(calls[0]?.url ?? 'https://x.invalid/').search);
    expect(query.get('syncToken')).toBe('SYNC-1');
    for (const forbidden of [
      'iCalUID',
      'orderBy',
      'privateExtendedProperty',
      'q',
      'sharedExtendedProperty',
      'timeMin',
      'timeMax',
      'updatedMin',
    ]) {
      expect(query.has(forbidden)).toBe(false);
    }
    expect(query.get('showDeleted')).not.toBe('false');
  });

  it('lists the upcoming window on its own request, with no syncToken', async () => {
    const { fetchImpl, calls } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: { items: [], nextSyncToken: 'SYNC-2' },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    const window = calls.map((call) => call.url).find((url) => url.includes('timeMin='));
    expect(window).toBeDefined();
    const query = new URLSearchParams(new URL(window ?? 'https://x.invalid/').search);
    expect(query.get('syncToken')).toBeNull();
    expect(query.get('orderBy')).toBe('startTime');
    expect(query.get('singleEvents')).toBe('true');
    expect(query.get('maxResults')).toBe('250');
    expect(query.get('timeMin')).toBeTruthy();
    expect(query.get('timeMax')).toBeTruthy();
    expect(query.has('showDeleted')).toBe(false);
    expect(cap.mirrored).toHaveLength(1);
    expect(cap.mirrored[0]?.trustWindow).toBe(true);
    expect(cap.errored).toBe(false);
  });

  it('a window quota leaves the connection healthy and does not trust the window', async () => {
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('timeMin=')) {
        return { ok: false, status: 429, json: async () => ({ error: 'rate' }) };
      }
      return { ok: true, status: 200, json: async () => ({ items: [], nextSyncToken: 'SYNC-2' }) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-2' });
    expect(cap.mirrored).toEqual([expect.objectContaining({ trustWindow: false, items: [] })]);
  });

  it('logs the named reason when the mirror holds the window, and nothing when it does not', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const calendarPage = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: { items: [], nextSyncToken: 'SYNC-2' },
      },
    ]).fetchImpl;
    const counts = {
      mirrored: 0,
      updated: 0,
      removed: 0,
      alreadyKnown: 0,
      skipped: 0,
      notKid: 0,
      unjudged: 0,
      unjudgedNoJudge: 0,
    };

    const held = stubDeps({
      googleFetch: calendarPage,
      mirrorCalendarWindow: async () => ({
        ...counts,
        held: true,
        heldReason: 'untrusted_window' as const,
      }),
    });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), held.deps);
    expect(info).toHaveBeenCalledWith(
      { connectionId: 'i1', heldReason: 'untrusted_window' },
      'connector sync: calendar mirror held',
    );

    info.mockClear();
    const kept = stubDeps({
      googleFetch: calendarPage,
      mirrorCalendarWindow: async () => ({ ...counts, held: false }),
    });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), kept.deps);
    expect(info).not.toHaveBeenCalledWith(
      expect.anything(),
      'connector sync: calendar mirror held',
    );
    info.mockRestore();
  });

  it('survives a Google that enforces the syncToken contract (the full sync is legal, the incremental must be too)', async () => {
    // The prod shape: a base carrying showDeleted=false passes the FULL sync and
    // 400s every incremental, so a connection syncs once at connect and never
    // again -- last_sync_at frozen seconds after created_at.
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('syncToken=') && url.includes('showDeleted=false')) {
        return { ok: false, status: 400, json: async () => ({ error: { code: 400 } }) };
      }
      return { ok: true, status: 200, json: async () => ({ items: [], nextSyncToken: 'SYNC-2' }) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-2' });
  });

  it('does not ingest a cancelled event (showDeleted=true is forced on us; a tombstone is not an event)', async () => {
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: {
          items: [
            { id: 'ev1', summary: 'swim class', status: 'confirmed' },
            { id: 'ev2', summary: 'swim class', status: 'cancelled' },
          ],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.enqueued.map((e) => e.payload.id)).toEqual(['ev1']);
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-2' });
  });

  it('hands the cancelled event to the ALERT path even though the ingest drops it', async () => {
    // The two halves disagree on purpose: Hale holds no event store to delete from, so a
    // tombstone is not an appointment — but "your Thursday class was cancelled" is the
    // single most useful thing this feature says, and the ingest events structurally
    // cannot carry it.
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: {
          items: [
            {
              id: 'ev2',
              summary: 'Cartwheels Gym',
              status: 'cancelled',
              updated: '2026-09-17T14:55:00.000Z',
              start: { dateTime: '2026-09-17T20:15:00-04:00' },
              end: { dateTime: '2026-09-17T21:00:00-04:00' },
              location: 'Stouffville Leisure Centre',
              organizer: { self: true },
            },
          ],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.enqueued).toEqual([]);
    expect(onlyChanges(cap)).toEqual([
      {
        eventId: 'ev2',
        updated: '2026-09-17T14:55:00.000Z',
        status: 'cancelled',
        title: 'Cartwheels Gym',
        start: { dateTime: '2026-09-17T20:15:00-04:00', date: undefined },
        end: { dateTime: '2026-09-17T21:00:00-04:00', date: undefined },
        location: 'Stouffville Leisure Centre',
        standing: 'organizer',
      },
    ]);
  });

  it('marks a first sync and a 410 resync as SEEDING, and an ordinary incremental as not', async () => {
    // Both read the whole calendar. A seeding run that alerted would text a new family
    // about every event they have ever put in it.
    const full = stubDeps({
      googleFetch: routedFetch([
        { match: 'calendar/v3', body: { items: [], nextSyncToken: 'SYNC-1' } },
      ]).fetchImpl,
    });
    await syncConnection(connection('gcal', {}), full.deps);
    expect(full.cap.calendarAlerted[0]?.seeding).toBe(true);

    const gone: GoogleFetch = async (url) =>
      url.includes('syncToken=STALE')
        ? { ok: false, status: 410, json: async () => ({ error: 'gone' }) }
        : { ok: true, status: 200, json: async () => ({ items: [], nextSyncToken: 'SYNC-FULL' }) };
    const resynced = stubDeps({ googleFetch: gone });
    await syncConnection(connection('gcal', { syncToken: 'STALE' }), resynced.deps);
    expect(resynced.cap.calendarAlerted[0]?.seeding).toBe(true);

    const incremental = stubDeps({
      googleFetch: routedFetch([
        { match: 'calendar/v3', body: { items: [], nextSyncToken: 'SYNC-2' } },
      ]).fetchImpl,
    });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), incremental.deps);
    expect(incremental.cap.calendarAlerted[0]?.seeding).toBe(false);
  });

  it('returns the calendar port outcomes, and alerts only AFTER the cursor advanced', async () => {
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3',
        body: {
          items: [{ id: 'ev1', updated: '2026-09-17T14:55:00.000Z', summary: 'Swim' }],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    const result = await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(result.calendarAlerts).toEqual(['dark']);
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-2' });
    // The control for the drop counter below: a clean page reports nothing dropped, so
    // `1` there cannot be a counter that is simply always on.
    expect(result.calendarDroppedNoId).toBe(0);
  });

  it('a throw from the CALENDAR alert path is named, and never marks the calendar broken', async () => {
    // Mirrors the Gmail case: the two halves fail for unrelated reasons and only one of
    // them is Google's. A bug in Hale's own alert path must not stop the ingest.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3',
        body: {
          items: [{ id: 'ev1', updated: '2026-09-17T14:55:00.000Z', summary: 'Swim' }],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({
      googleFetch: fetchImpl,
      alertCalendarChanges: async () => {
        throw new Error('boom');
      },
    });
    const thrown = await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();

    expect(thrown.calendarAlerts).toEqual(['alert_failed']);
    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-2' });
    expect(cap.enqueued).toHaveLength(1);
  });

  it('drops an item with no id and COUNTS it — the one field nothing can stand in for', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3',
        body: {
          items: [
            { updated: '2026-09-17T14:55:00.000Z', summary: 'no id' },
            { id: 'ev3', updated: '2026-09-17T14:56:00.000Z', summary: 'complete' },
          ],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    const result = await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(onlyChanges(cap).map((c) => c.eventId)).toEqual(['ev3']);
    // A silent drop is a connector going blind (rule #11): the item is still gone, but
    // the sweep says how many and the cron summary carries it.
    expect(result.calendarDroppedNoId).toBe(1);
    expect(warned).toHaveBeenCalledTimes(1);
    warned.mockRestore();
  });

  it('keys an item Google sent with no `updated` on its etag — the same page twice, the same key', async () => {
    // events.list documents a deleted event as "only guaranteed to have the id field
    // populated". Dropping every item without `updated` drops the cancellations, which
    // are the single most useful thing this feature says. The etag is a VERSION, so it
    // keys a replay to the same string and costs one text rather than two.
    const items = [
      {
        id: 'ev1',
        etag: '"3181161784712000"',
        summary: 'Swim',
        start: { dateTime: '2026-09-18T20:15:00-04:00' },
      },
    ];
    const stamps: string[] = [];
    for (let run = 0; run < 2; run += 1) {
      const { fetchImpl } = routedFetch([
        { match: 'calendar/v3', body: { items, nextSyncToken: 'SYNC-2' } },
      ]);
      const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
      await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);
      stamps.push(onlyChanges(cap)[0]?.updated ?? 'MISSING');
    }
    expect(stamps).toEqual(['"3181161784712000"', '"3181161784712000"']);
  });

  it("keys an item with neither `updated` nor etag on the run's own clock rather than dropping it", async () => {
    const before = Date.now();
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3',
        body: {
          items: [{ id: 'ev1', summary: 'Swim', start: { dateTime: '2026-09-18T20:15:00-04:00' } }],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    const [change] = onlyChanges(cap);
    expect(change?.eventId).toBe('ev1');
    const stamp = Date.parse(change?.updated ?? '');
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(Date.now());
  });

  it('places a cancelled recurring instance by its originalStartTime — the only time it carries', async () => {
    // Google returns a cancelled instance of a recurring event as id + recurringEventId +
    // originalStartTime + status, with no `start` at all. Read literally that is a change
    // nobody can place in time; read as Google means it, it is "Friday's class is off".
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3',
        body: {
          items: [
            {
              id: 'ev2_20260918T201500Z',
              status: 'cancelled',
              updated: '2026-09-17T14:55:00.000Z',
              recurringEventId: 'ev2',
              originalStartTime: { dateTime: '2026-09-18T20:15:00-04:00' },
            },
          ],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(onlyChanges(cap)).toEqual([
      {
        eventId: 'ev2_20260918T201500Z',
        // The SERIES this instance belongs to, carried through because it is the only
        // field that says six changes are one edit. Drop it and one moved weekly class is
        // six texts, or five texts and a silently dropped Tuesday.
        recurringEventId: 'ev2',
        updated: '2026-09-17T14:55:00.000Z',
        status: 'cancelled',
        title: undefined,
        start: { dateTime: '2026-09-18T20:15:00-04:00', date: undefined },
        end: { dateTime: '2026-09-18T20:15:00-04:00', date: undefined },
        location: undefined,
        standing: 'own',
      },
    ]);
    // ...and a one-off carries none, so nothing groups two unrelated events together.
    const { fetchImpl: plain } = routedFetch([
      {
        match: 'calendar/v3',
        body: {
          items: [{ id: 'ev9', updated: '2026-09-17T14:55:00.000Z', summary: 'Dentist' }],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const single = stubDeps({ googleFetch: plain });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), single.deps);
    expect(onlyChanges(single.cap)[0]?.recurringEventId).toBeUndefined();
  });

  it('counts a RE-OFFERED text in the sweep outcomes, not only the changes on the page', async () => {
    // The alert answers in two lists because only the first is positional; a re-offer
    // answers no change on this page. A summary that counted the first alone would report
    // a sweep that texted three parents as a sweep that did nothing (rule #11).
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3',
        body: {
          items: [{ id: 'ev1', updated: '2026-09-17T14:55:00.000Z', summary: 'Swim' }],
          nextSyncToken: 'SYNC-2',
        },
      },
    ]);
    const { deps } = stubDeps({
      googleFetch: fetchImpl,
      alertCalendarChanges: async () => ({
        changes: ['outside_window'] as const,
        reoffers: ['sent', 'pending_expired'] as const,
      }),
    });
    const result = await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);
    expect(result.calendarAlerts).toEqual(['outside_window', 'sent', 'pending_expired']);
  });
});

describe('syncConnection — Gmail', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('first run: messages.list then per-message metadata; advances historyId', async () => {
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/messages/m1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm1',
            snippet: 'Reminder for Mila from daycare',
            payload: { headers: [{ name: 'Subject', value: 'Daycare note about Mila' }] },
          }),
        };
      }
      // getProfile carries the mailbox historyId — the REAL cursor source. The
      // messages.list resource does NOT return a historyId (the seed bug this
      // guards: reading it from the list yields undefined -> a {} cursor -> the
      // next run re-seeds and re-emits every message).
      if (url.includes('/profile')) {
        return { ok: true, status: 200, json: async () => ({ historyId: '9002' }) };
      }
      // messages.list (no historyId cursor yet on first run) — NO historyId field.
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'm1' }] }) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', {}), deps);

    expect(cap.errored).toBe(false);
    const event = onlyEvent(cap);
    expect(event.source).toBe('gmail');
    expect(JSON.stringify(event.payload)).not.toContain('Mila');
    // First run seeds the historyId cursor from the list response.
    expect(cap.cursor).toEqual({ historyId: '9002' });
  });

  it('a 410 GONE on incremental history.list ERRORS — never wipes the historyId cursor (no re-seed double-enqueue)', async () => {
    // 410 is a Calendar-only full-resync signal. For Gmail it must NOT be treated
    // as an empty success: that would advance the cursor to {historyId: undefined},
    // and the next run re-runs the first-run seed, re-enqueuing up to 25 messages.
    const fetchImpl: GoogleFetch = async () => ({ ok: false, status: 410, json: async () => ({}) });
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(true);
    expect(cap.cursor).toBeUndefined(); // cursor untouched
    expect(cap.enqueued).toHaveLength(0);
  });

  it('an incremental run whose history pages carry NO historyId ERRORS — cursor never wiped', async () => {
    // Guard mirroring calendar/drive: draining to a run with no terminal historyId
    // must not advance {historyId: undefined}; throw so the cursor holds.
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/messages/m5')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: 'm5', snippet: 'x', payload: { headers: [] } }),
        };
      }
      // history.list returns a change but omits historyId (no terminal cursor).
      return {
        ok: true,
        status: 200,
        json: async () => ({ history: [{ messagesAdded: [{ message: { id: 'm5' } }] }] }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(true);
    expect(cap.cursor).toBeUndefined();
    expect(cap.enqueued).toHaveLength(0);
  });

  it('incremental run: history.list from stored historyId; advances to the new historyId', async () => {
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/messages/m2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm2',
            snippet: 'hello',
            payload: { headers: [{ name: 'Subject', value: 'Hi' }] },
          }),
        };
      }
      // history.list from startHistoryId
      return {
        ok: true,
        status: 200,
        json: async () => ({
          history: [{ messagesAdded: [{ message: { id: 'm2' } }] }],
          historyId: '9100',
        }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    onlyEvent(cap);
    expect(cap.cursor).toEqual({ historyId: '9100' });
  });

  it('a webhook and a cron sync of the same history alert that mail once', async () => {
    let meta: Record<string, unknown> = { historyId: '9002' };
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('startHistoryId=9100')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ history: [], historyId: '9100' }),
        };
      }
      if (url.includes('/messages/m2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm2',
            snippet: 'hello',
            payload: { headers: [{ name: 'Subject', value: 'Hi' }] },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          history: [{ messagesAdded: [{ message: { id: 'm2' } }] }],
          historyId: '9100',
        }),
      };
    };
    const { deps, cap } = stubDeps({
      googleFetch: fetchImpl,
      saveCursor: async (_id, next) => {
        meta = next;
        cap.cursor = next;
      },
      loadCursor: async () => meta,
    });
    await Promise.all([
      syncConnection(connection('gmail', { historyId: '9002' }), deps),
      syncConnection(connection('gmail', { historyId: '9002' }), deps),
    ]);
    expect(
      cap.alerted.flatMap((batch) => batch.envelopes.map((envelope) => envelope.messageId)),
    ).toEqual(['m2']);
  });

  it('does not sync the stale cursor when the reload is empty', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { deps, cap } = stubDeps({ loadCursor: async () => null });
      const result = await syncConnection(connection('gmail', { historyId: '9002' }), deps);
      expect(result.emailAlerts).toEqual([]);
      expect(result.gmailCursor).toBeNull();
      expect(cap.alerted).toEqual([]);
      expect(cap.errored).toBe(false);
      expect(cap.cursor).toBeUndefined();
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it('skips the tick when the cross-process lock is not reserved', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { deps, cap } = stubDeps({ withSyncLock: async () => null });
      const result = await syncConnection(connection('gmail', { historyId: '9002' }), deps);
      expect(result.emailAlerts).toEqual([]);
      expect(result.gmailCursor).toBeNull();
      expect(cap.alerted).toEqual([]);
      expect(cap.errored).toBe(false);
      expect(cap.cursor).toBeUndefined();
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it('a messages.get 404 skips that message and keeps the connection healthy', async () => {
    // Deleted or trashed between history.list and the fetch. One missing id used to
    // park the whole mailbox on google_404; the rest of the batch is still real mail.
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/messages/gone')) {
        return { ok: false, status: 404, json: async () => ({ error: { code: 404 } }) };
      }
      if (url.includes('/messages/m2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm2',
            snippet: 'hello',
            payload: { headers: [{ name: 'Subject', value: 'Hi' }] },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          history: [{ messagesAdded: [{ message: { id: 'gone' } }, { message: { id: 'm2' } }] }],
          historyId: '9100',
        }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.enqueued.map((event) => event.payload.id)).toEqual(['m2']);
    expect(cap.cursor).toEqual({ historyId: '9100' });
    expect(cap.alerted[0]?.seeding).toBe(false);
    expect(cap.alerted[0]?.envelopes.map((envelope) => envelope.messageId)).toEqual(['m2']);
    // mockRestore clears the call record along with the stub.
    expect(logged).toHaveBeenCalledWith(
      { integrationId: 'i1', skippedNotFound: 1 },
      'connector sync: gmail messages gone before fetch, skipped',
    );
    logged.mockRestore();
  });

  it('enqueues the Gmail message id as Gmail sent it, beside a redacted snippet', async () => {
    // The id holds a ZIP glued to hex letters. The draft path reads events.payload.id back
    // as the message id, so a scrubbed id is a message Hale can no longer find.
    const glued = '0e14f18e70064eda';
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes(`/messages/${glued}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: glued, snippet: 'pool near 99999', payload: { headers: [] } }),
        };
      }
      if (url.includes('/profile')) {
        return { ok: true, status: 200, json: async () => ({ historyId: '9002' }) };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: glued }] }) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', {}), deps);

    const event = onlyEvent(cap);
    expect(event.payload.id).toBe(glued);
    expect(event.payload.snippet).toBe('pool near [POSTAL]');
  });

  it('a history.list 404 re-seeds like a first run and does not alert on the old mail', async () => {
    // Gmail's history window moved past the stored historyId. The recovery is the
    // seeding run: profile cursor, a bounded page of mail already in the mailbox,
    // and seeding so those messages are not texts. The cursor write is also what
    // clears status=error / last_error_code — the sweep already retries error rows.
    const urls: string[] = [];
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl: GoogleFetch = async (url) => {
      urls.push(url);
      if (url.includes('/history')) {
        return { ok: false, status: 404, json: async () => ({ error: { code: 404 } }) };
      }
      if (url.includes('/profile')) {
        return { ok: true, status: 200, json: async () => ({ historyId: '9500' }) };
      }
      if (url.includes('/messages/m1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm1',
            snippet: 'already read',
            payload: { headers: [{ name: 'Subject', value: 'Old mail' }] },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'm1' }] }) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '22161400' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ historyId: '9500' });
    expect(cap.enqueued.map((event) => event.payload.id)).toEqual(['m1']);
    expect(cap.alerted[0]?.seeding).toBe(true);
    expect(cap.travelDetected[0]?.seeding).toBe(true);
    expect(urls.filter((url) => url.includes('/history'))).toHaveLength(1);
    expect(urls.some((url) => url.includes('/profile'))).toBe(true);
    expect(urls.some((url) => url.includes('/messages?maxResults=25'))).toBe(true);
    expect(logged).toHaveBeenCalledWith(
      { integrationId: 'i1' },
      'connector sync: gmail historyId expired, re-seeding',
    );
    logged.mockRestore();
  });

  it('a 404 that is not a deleted message or a stale historyId still errors the connection', async () => {
    // messages.list during a seed is neither recoverable 404. Swallowing it would
    // advance a cursor over a mailbox we never read.
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/profile')) {
        return { ok: true, status: 200, json: async () => ({ historyId: '9002' }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', {}), deps);

    expect(cap.errored).toBe(true);
    expect(cap.errorCode).toBe('google_404');
    expect(cap.cursor).toBeUndefined();
    expect(cap.enqueued).toHaveLength(0);
    expect(cap.alerted).toEqual([]);
  });

  it('a non-404 failure on messages.get still errors the connection and leaves the cursor', async () => {
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/messages/m2')) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          history: [{ messagesAdded: [{ message: { id: 'm2' } }] }],
          historyId: '9100',
        }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(true);
    expect(cap.errorCode).toBe('google_500');
    expect(cap.cursor).toBeUndefined();
    expect(cap.enqueued).toHaveLength(0);
  });

  it('a 404 on a later history page still errors — only the startHistoryId 404 re-seeds', async () => {
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('pageToken=H2')) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          history: [{ messagesAdded: [{ message: { id: 'm1' } }] }],
          nextPageToken: 'H2',
          historyId: '9100',
        }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(true);
    expect(cap.errorCode).toBe('google_404');
    expect(cap.cursor).toBeUndefined();
    expect(cap.enqueued).toHaveLength(0);
  });
});

describe('syncConnection — the gmail alert hand-off', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A mailbox whose one message carries internalDate and a child's name. */
  function mailbox(internalDate?: string): GoogleFetch {
    return async (url) => {
      if (url.includes('/messages/m2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'm2',
            snippet: "Mila's swim class is cancelled",
            internalDate,
            payload: {
              headers: [
                { name: 'Subject', value: 'Swim cancelled' },
                { name: 'From', value: 'Pool <info@pool.example>' },
              ],
            },
          }),
        };
      }
      if (url.includes('/profile')) {
        return { ok: true, status: 200, json: async () => ({ historyId: '9002' }) };
      }
      if (url.includes('/history')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            history: [{ messagesAdded: [{ message: { id: 'm2' } }] }],
            historyId: '9100',
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'm2' }] }) };
    };
  }

  it('hands the UNREDACTED envelope over, with internalDate as an ISO instant', async () => {
    // The triage stage matches on the family's child NAMES, so the alert path reads the
    // envelope before redactEventPayload masks them. Kills the mutation that reuses the
    // redacted `events` payloads: triage would then never recognise a child.
    const { deps, cap } = stubDeps({ googleFetch: mailbox('1789000000000') });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(onlyEnvelope(cap)).toEqual({
      messageId: 'm2',
      labelIds: [],
      subject: 'Swim cancelled',
      from: 'Pool <info@pool.example>',
      snippet: "Mila's swim class is cancelled",
      receivedAt: new Date(1789000000000).toISOString(),
    });
    // The ENQUEUED copy is still redacted — the alert path is an addition, not a hole.
    expect(JSON.stringify(onlyEvent(cap).payload)).not.toContain('Mila');
  });

  it('leaves receivedAt absent when Gmail returned no internalDate', async () => {
    // No Date header is requested, so there is nothing to fall back to. Anchoring the
    // extraction on `now` would move an appointment rather than decline to mention it.
    const { deps, cap } = stubDeps({ googleFetch: mailbox() });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(onlyEnvelope(cap).receivedAt).toBeUndefined();
  });

  it('marks the SEEDING run so 25 old emails never become 25 texts', async () => {
    const { deps, cap } = stubDeps({ googleFetch: mailbox('1789000000000') });
    await syncConnection(connection('gmail', {}), deps);
    expect(cap.alerted[0]?.seeding).toBe(true);

    const incremental = stubDeps({ googleFetch: mailbox('1789000000000') });
    await syncConnection(connection('gmail', { historyId: '9002' }), incremental.deps);
    expect(incremental.cap.alerted[0]?.seeding).toBe(false);
  });

  it('never calls the GMAIL alert port for a provider that is not gmail', async () => {
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: { items: [{ id: 'ev1', summary: 'Swim' }], nextSyncToken: 'SYNC-2' },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);
    expect(cap.alerted).toEqual([]);
  });

  it("returns the port's outcomes to the caller, and alerts only AFTER the cursor advanced", async () => {
    // Ordering is the invariant: the ingest contract is what this sweep owes, and a text
    // is a bonus on top of it. A throw from the alert port must therefore find the cursor
    // already saved — otherwise a slow alert pass would re-enqueue the whole batch next run.
    const ok = stubDeps({ googleFetch: mailbox('1789000000000') });
    const result = await syncConnection(connection('gmail', { historyId: '9002' }), ok.deps);
    expect(result.emailAlerts).toEqual([{ alert: 'dark', booking: null, going: null }]);
    expect(ok.cap.cursor).toEqual({ historyId: '9100' });
  });

  it('a throw from the ALERT path is named, and never marks the mailbox broken', async () => {
    // The two halves fail for unrelated reasons and only one of them is Google's. A
    // channel_messages insert that hits a missing enum value, a timezone read that races
    // a deletion — anything in Hale's own alert path — would otherwise reach this
    // module's catch, mark the CONNECTION errored and stop the INGEST too, so a bug in a
    // bonus feature silently ends the sync it rides on. One envelope in, one named
    // outcome out (rule #11).
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, cap } = stubDeps({
      googleFetch: mailbox('1789000000000'),
      alertGmailEnvelopes: async () => {
        throw new Error('boom');
      },
    });
    const thrown = await syncConnection(connection('gmail', { historyId: '9002' }), deps);
    // Before the restore: `mockRestore` clears the call record along with the stub.
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();

    // The PAIR, with a null booking and not a booking outcome: the alert pass threw, so
    // the booking decision was never reached, which is a different fact from a booking
    // that was refused (rule #11).
    expect(thrown.emailAlerts).toEqual([{ alert: 'alert_failed', booking: null, going: null }]);
    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ historyId: '9100' });
    // The ingest half is untouched: the message still reached the queue.
    expect(cap.enqueued).toHaveLength(1);
  });

  it('hands the SAME batch to the travel detect pass, after the alert pass', async () => {
    // It reuses the envelopes and the access token this run already holds, so noticing a
    // trip costs no second Gmail call and no second token read.
    const { deps, cap } = stubDeps({ googleFetch: mailbox('1789000000000') });
    const result = await syncConnection(connection('gmail', { historyId: '9002' }), deps);
    expect(result.travelDetections).toEqual(['dark']);
    expect(cap.travelDetected).toHaveLength(1);
    expect(cap.travelDetected[0]?.envelopes).toEqual(cap.alerted[0]?.envelopes);
    expect(cap.travelDetected[0]?.accessToken).toBe(cap.alerted[0]?.accessToken);
  });

  it('a throw from the TRAVEL path is named, and never marks the mailbox broken', async () => {
    // Its own boundary, for exactly the reason the alert pass has one: a bug in Hale's
    // travel path must not mark the CONNECTION errored and stop the ingest. One envelope
    // in, one named outcome out (rule #11).
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, cap } = stubDeps({
      googleFetch: mailbox('1789000000000'),
      detectTravelBookings: async () => {
        throw new Error('boom');
      },
    });
    const thrown = await syncConnection(connection('gmail', { historyId: '9002' }), deps);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();

    expect(thrown.travelDetections).toEqual(['detect_failed']);
    // The connection is healthy, the cursor advanced, the email alert still ran, and the
    // ingest still happened — the whole point of a boundary of its own.
    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ historyId: '9100' });
    expect(thrown.emailAlerts).toEqual([{ alert: 'dark', booking: null, going: null }]);
    expect(cap.enqueued).toHaveLength(1);
  });
});

describe('syncConnection — the envelope keeps the labels and thread the metadata read returned', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const LABELLED = {
    id: 'm1',
    threadId: 't1',
    labelIds: ['INBOX', 'IMPORTANT'],
    snippet: 'Swim is on Saturday',
    internalDate: '1789000000000',
    payload: { headers: [{ name: 'Subject', value: 'Swim' }] },
  };
  const BARE = {
    id: 'm2',
    snippet: 'Swim is on Saturday',
    internalDate: '1789000060000',
    payload: { headers: [{ name: 'Subject', value: 'Swim' }] },
  };

  function mailbox(list: 'history' | 'backfill'): GoogleFetch {
    return async (url) => {
      const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      if (url.includes('/messages/m1')) return ok(LABELLED);
      if (url.includes('/messages/m2')) return ok(BARE);
      if (url.includes('/history')) {
        return ok({
          history:
            list === 'history'
              ? [{ messagesAdded: [{ message: { id: 'm1' } }, { message: { id: 'm2' } }] }]
              : [],
          historyId: '9100',
        });
      }
      if (url.includes('/messages?')) return ok({ messages: [{ id: 'm1' }, { id: 'm2' }] });
      throw new Error(`no route for ${url}`);
    };
  }

  function expectCarried(envelopes: readonly GmailAlertEnvelope[]) {
    expect(envelopes.map((e) => e.messageId)).toEqual(['m1', 'm2']);
    const [labelled, bare] = envelopes;
    expect(labelled?.threadId).toBe('t1');
    expect(labelled?.labelIds).toEqual(['INBOX', 'IMPORTANT']);
    // A 200 IS a label read: Gmail omits an empty repeated field, so no key means no labels.
    expect(bare?.labelIds).toEqual([]);
    expect(bare !== undefined && 'threadId' in bare).toBe(false);
  }

  it('on the live pass', async () => {
    const { deps, cap } = stubDeps({ googleFetch: mailbox('history') });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);
    expect(cap.alerted).toHaveLength(1);
    expectCarried(cap.alerted[0]?.envelopes ?? []);
  });

  it('on the booked-detection backfill pass', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    const { deps, cap } = stubDeps({ googleFetch: mailbox('backfill') });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);
    const backfill = cap.alerted.filter((batch) => batch.pass === 'backfill');
    expectCarried(backfill.flatMap((batch) => batch.envelopes));
  });
});

describe('syncConnection — the gmail alert watermark under the email lane', () => {
  /** A mailbox whose history depends on where it is read from: m1 arrived after 9002,
   * m2 after 9100. */
  function mailbox(): { fetchImpl: GoogleFetch; urls: string[] } {
    const message = (id: string, internalDate: string) => ({
      id,
      snippet: `snippet ${id}`,
      internalDate,
      payload: {
        headers: [
          { name: 'Subject', value: `Subject ${id}` },
          { name: 'From', value: 'Pool <info@pool.example>' },
        ],
      },
    });
    const { fetchImpl, calls } = routedFetch([
      { match: '/messages/m1', body: message('m1', '1789000000000') },
      { match: '/messages/m2', body: message('m2', '1789000600000') },
      {
        match: 'startHistoryId=9002',
        body: {
          history: [
            { messagesAdded: [{ message: { id: 'm1' } }] },
            { messagesAdded: [{ message: { id: 'm2' } }] },
          ],
          historyId: '9200',
        },
      },
      {
        match: 'startHistoryId=9100',
        body: { history: [{ messagesAdded: [{ message: { id: 'm2' } }] }], historyId: '9200' },
      },
      { match: 'startHistoryId=9200', body: { history: [], historyId: '9200' } },
    ]);
    return {
      fetchImpl,
      get urls() {
        return calls.map((call) => call.url);
      },
    };
  }

  /** The real port's lane behaviour, per envelope: answered lane_off while the lane is off,
   * sent otherwise. Counts every send by message id across runs. */
  function laneAwarePort(sent: string[]) {
    return async (batch: GmailAlertBatch) =>
      batch.envelopes.map((envelope) => {
        if (process.env.EMAIL_ALERT_ENABLED !== 'true') {
          return { alert: 'lane_off' as const, booking: null, going: null };
        }
        sent.push(envelope.messageId);
        return { alert: 'sent' as const, booking: null, going: null };
      });
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('lane off: the ingest watermark advances, the alert watermark is held and named', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { fetchImpl } = mailbox();
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });

    const result = await syncConnection(connection('gmail', { historyId: '9100' }), deps);

    expect(cap.cursor).toEqual({ historyId: '9200', alertHistoryId: '9100' });
    expect(result.gmailCursor).toBe('held_lane_off');
    expect(cap.enqueued.map((event) => event.payload.id)).toEqual(['m2']);
    expect(logged).toHaveBeenCalledWith(
      { connectionId: 'i1', gmailCursor: 'held_lane_off', lane: 'email_alert' },
      'connector sync: gmail alert watermark',
    );
  });

  it('a second sweep with the lane still off keeps the FIRST held watermark', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { fetchImpl } = mailbox();
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });

    await syncConnection(connection('gmail', { historyId: '9100', alertHistoryId: '9002' }), deps);

    expect(cap.cursor).toEqual({ historyId: '9200', alertHistoryId: '9002' });
  });

  it('lane on: both advance, nothing is held, and no extra history read is made', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    const mail = mailbox();
    const { deps, cap } = stubDeps({ googleFetch: mail.fetchImpl });

    const result = await syncConnection(connection('gmail', { historyId: '9100' }), deps);

    expect(cap.cursor).toEqual({ historyId: '9200' });
    expect(result.gmailCursor).toBe('advanced');
    expect(mail.urls.filter((url) => url.includes('/history'))).toHaveLength(1);
  });

  it('off then on: mail that arrived while off is alerted exactly once, and ingested once', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const sent: string[] = [];
    const { fetchImpl } = mailbox();
    const { deps, cap } = stubDeps({
      googleFetch: fetchImpl,
      alertGmailEnvelopes: laneAwarePort(sent),
    });

    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    const off = await syncConnection(connection('gmail', { historyId: '9002' }), deps);
    expect(off.emailAlerts.map((result) => result.alert)).toEqual(['lane_off', 'lane_off']);
    expect(cap.cursor).toEqual({ historyId: '9200', alertHistoryId: '9002' });
    const heldCursor = cap.cursor ?? {};

    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    const on = await syncConnection(connection('gmail', heldCursor), deps);
    expect(on.gmailCursor).toBe('released');
    expect(cap.cursor).toEqual({ historyId: '9200' });
    const releasedCursor = cap.cursor ?? {};

    const after = await syncConnection(connection('gmail', releasedCursor), deps);
    expect(after.gmailCursor).toBe('advanced');

    expect(sent.sort()).toEqual(['m1', 'm2']);
    // The held mail rides the ALERT pass only: it reached the queue and the travel pass
    // when it arrived, and neither is idempotent on a message id.
    expect(cap.enqueued.map((event) => event.payload.id)).toEqual(['m1', 'm2']);
    expect(cap.travelDetected.flatMap((batch) => batch.envelopes.map((e) => e.messageId))).toEqual([
      'm1',
      'm2',
    ]);
  });

  it('a held watermark Gmail no longer has is named held_expired and dropped, never re-seeded into texts', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchImpl } = routedFetch([
      { match: 'startHistoryId=9002', status: 404, body: {} },
      { match: 'startHistoryId=9100', body: { history: [], historyId: '9200' } },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });

    const result = await syncConnection(
      connection('gmail', { historyId: '9100', alertHistoryId: '9002' }),
      deps,
    );

    expect(result.gmailCursor).toBe('held_expired');
    expect(cap.cursor).toEqual({ historyId: '9200' });
    expect(cap.errored).toBe(false);
    expect(cap.alerted.flatMap((batch) => batch.envelopes)).toEqual([]);
    expect(logged).toHaveBeenCalledWith(
      { connectionId: 'i1', gmailCursor: 'held_expired', lane: 'email_alert' },
      'connector sync: gmail alert watermark',
    );
  });

  /** Mail held since 9002, one history record per message, oldest first; nothing new
   * since 9100. `endless` makes every held history page point at another one. */
  function backlog(count: number, options: { endless?: boolean } = {}) {
    const ids = Array.from({ length: count }, (_, i) => `h${String(i + 1).padStart(2, '0')}`);
    let served = 0;
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    const fetchImpl: GoogleFetch = async (url) => {
      const messageId = /\/messages\/([^?]+)/.exec(url)?.[1];
      if (messageId !== undefined) {
        return ok({
          id: messageId,
          snippet: `snippet ${messageId}`,
          internalDate: String(1789000000000 + Number(messageId.slice(1)) * 60_000),
          payload: { headers: [{ name: 'Subject', value: `Subject ${messageId}` }] },
        });
      }
      if (url.includes('startHistoryId=9002')) {
        if (options.endless) {
          served += 1;
          return ok({
            history: [
              { id: String(9002 + served), messagesAdded: [{ message: { id: `e${served}` } }] },
            ],
            nextPageToken: `page-${served}`,
            historyId: '9999',
          });
        }
        return ok({
          history: ids.map((id, i) => ({
            id: String(9003 + i),
            messagesAdded: [{ message: { id } }],
          })),
          historyId: '9200',
        });
      }
      if (url.includes('startHistoryId=9100') || url.includes('startHistoryId=9200')) {
        return ok({ history: [], historyId: '9200' });
      }
      throw new Error(`no route for ${url}`);
    };
    return {
      fetchImpl,
      ids,
      get served() {
        return served;
      },
    };
  }

  it('releases a held backlog in one run, oldest first, each message once', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const sent: string[] = [];
    const mail = backlog(12);
    const { deps, cap } = stubDeps({
      googleFetch: mail.fetchImpl,
      alertGmailEnvelopes: laneAwarePort(sent),
    });

    const first = await syncConnection(
      connection('gmail', { historyId: '9100', alertHistoryId: '9002' }),
      deps,
    );
    expect(first.gmailCursor).toBe('released');
    expect(sent).toEqual(mail.ids);
    expect(cap.cursor).toEqual({ historyId: '9200' });
  });

  it('an alert pass that throws on the release leaves the held watermark, and the next run releases it', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent: string[] = [];
    const mail = backlog(3);
    const port = laneAwarePort(sent);
    let failing = true;
    const { deps, cap } = stubDeps({
      googleFetch: mail.fetchImpl,
      alertGmailEnvelopes: async (batch) => {
        if (failing && batch.envelopes.length > 0) throw new Error('boom');
        return port(batch);
      },
    });

    const failed = await syncConnection(
      connection('gmail', { historyId: '9100', alertHistoryId: '9002' }),
      deps,
    );
    expect(failed.gmailCursor).toBe('release_failed');
    expect(failed.emailAlerts.map((result) => result.alert)).toEqual([
      'alert_failed',
      'alert_failed',
      'alert_failed',
    ]);
    expect(cap.cursor).toEqual({ historyId: '9200', alertHistoryId: '9002' });
    expect(cap.errored).toBe(false);

    failing = false;
    const retried = await syncConnection(connection('gmail', cap.cursor ?? {}), deps);
    // The positive control: a backlog of one slice is released in one run.
    expect(retried.gmailCursor).toBe('released');
    expect(cap.cursor).toEqual({ historyId: '9200' });
    expect(sent).toEqual(mail.ids);
  });

  it('a held drain that hits the page cap carries the last history record it reached forward', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const sent: string[] = [];
    const mail = backlog(0, { endless: true });
    const { deps, cap } = stubDeps({
      googleFetch: mail.fetchImpl,
      alertGmailEnvelopes: laneAwarePort(sent),
    });

    const result = await syncConnection(
      connection('gmail', { historyId: '9100', alertHistoryId: '9002' }),
      deps,
    );

    expect(result.gmailCursor).toBe('releasing');
    expect(sent).toEqual(Array.from({ length: mail.served }, (_, i) => `e${i + 1}`));
    expect(cap.cursor?.alertHistoryId).toBe(String(9002 + mail.served));
    expect(cap.cursor?.alertPendingIds).toBeUndefined();
  });

  it('the lane going off mid-release keeps the ids still owed beside a new held watermark', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { fetchImpl } = backlog(0);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });

    const result = await syncConnection(
      connection('gmail', { historyId: '9100', alertPendingIds: ['h11', 'h12'] }),
      deps,
    );

    expect(result.gmailCursor).toBe('held_lane_off');
    expect(cap.cursor).toEqual({
      historyId: '9200',
      alertHistoryId: '9100',
      alertPendingIds: ['h11', 'h12'],
    });
  });
});

describe('syncConnection — Drive', () => {
  it('first run: getStartPageToken then changes.list; advances pageToken', async () => {
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('changes/startPageToken')) {
        return { ok: true, status: 200, json: async () => ({ startPageToken: 'P1' }) };
      }
      // changes.list from P1
      return {
        ok: true,
        status: 200,
        json: async () => ({
          changes: [
            { file: { id: 'f1', name: 'Mila report card.pdf', mimeType: 'application/pdf' } },
          ],
          newStartPageToken: 'P2',
        }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gdrive', {}), deps);

    expect(cap.errored).toBe(false);
    const event = onlyEvent(cap);
    expect(event.source).toBe('gdrive');
    expect(JSON.stringify(event.payload)).not.toContain('Mila');
    expect(cap.cursor).toEqual({ pageToken: 'P2' });
  });

  it('enqueues the file id as Google sent it, beside a redacted name', async () => {
    // The id holds a ZIP glued to hex letters. A scrubbed id could give two files one
    // dedup hash.
    const glued = '0e14f18e70064eda';
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('changes/startPageToken')) {
        return { ok: true, status: 200, json: async () => ({ startPageToken: 'P1' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          changes: [
            { file: { id: glued, name: 'Mila report card.pdf', mimeType: 'application/pdf' } },
          ],
          newStartPageToken: 'P2',
        }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gdrive', {}), deps);

    const event = onlyEvent(cap);
    expect(event.payload.id).toBe(glued);
    expect(event.payload.name).toBe('[CHILD] report card.pdf');
  });
});

describe('syncConnection — pagination (drain all pages before advancing)', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('Calendar drains every page; the terminal nextSyncToken arrives only on the last', async () => {
    const { fetchImpl } = routedFetch([
      // page 2 (matched first): terminal nextSyncToken, no nextPageToken
      {
        match: 'pageToken=PAGE2',
        body: { items: [{ id: 'ev2', summary: 'park' }], nextSyncToken: 'SYNC-2' },
      },
      // page 1: items + nextPageToken, NO nextSyncToken
      {
        match: 'calendar/v3/calendars/primary/events',
        body: { items: [{ id: 'ev1', summary: 'library' }], nextPageToken: 'PAGE2' },
      },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.errored).toBe(false);
    // BOTH pages' items emitted — page-2 items are silently lost without pagination.
    expect(cap.enqueued.map((e) => e.payload.id)).toEqual(['ev1', 'ev2']);
    // Cursor advances to the LAST page's sync token, not {syncToken: undefined}.
    expect(cap.cursor).toEqual({ syncToken: 'SYNC-2' });
  });

  it('Calendar: a page with items but NO terminal token errors — cursor untouched, nothing emitted (no double-emit)', async () => {
    const { fetchImpl } = routedFetch([
      { match: 'calendar/v3/calendars/primary/events', body: { items: [{ id: 'ev1' }] } },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.errored).toBe(true);
    expect(cap.errorCode).toBe('cursor_missing');
    expect(cap.cursor).toBeUndefined();
    expect(cap.enqueued).toHaveLength(0);
  });

  it('Gmail drains all history pages before advancing historyId (later-page messages are not skipped)', async () => {
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/messages/m1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: 'm1', snippet: 'a', payload: { headers: [] } }),
        };
      }
      if (url.includes('/messages/m2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: 'm2', snippet: 'b', payload: { headers: [] } }),
        };
      }
      if (url.includes('pageToken=H2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            history: [{ messagesAdded: [{ message: { id: 'm2' } }] }],
            historyId: '9200',
          }),
        };
      }
      // history page 1: m1 + nextPageToken H2 (no terminal historyId advance yet)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          history: [{ messagesAdded: [{ message: { id: 'm1' } }] }],
          nextPageToken: 'H2',
          historyId: '9100',
        }),
      };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.enqueued.map((e) => e.payload.id).sort()).toEqual(['m1', 'm2']);
    // historyId advances to the last page's value, past all drained messages.
    expect(cap.cursor).toEqual({ historyId: '9200' });
  });
});

describe('syncConnection — failure isolation & token refresh', () => {
  it('a failed fetch sets status=error and does NOT advance the cursor (no double-emit / no loss)', async () => {
    const fetchImpl: GoogleFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', { syncToken: 'SYNC-1' }), deps);

    expect(cap.errored).toBe(true);
    // The status Google answered with, never a line of its body (rule #1/#11).
    expect(cap.errorCode).toBe('google_500');
    expect(cap.cursor).toBeUndefined(); // cursor untouched
    expect(cap.enqueued).toHaveLength(0);
  });

  it('an expiring token with NO refresh grant is a NAMED failure, not a stale-token retry', async () => {
    // Returning the expired token instead would 401 on every run from the first hour
    // on, under a status that says only "error" — the exact shape rule #11 forbids.
    const stranded: OAuthTokens = { accessToken: 'ya29.old', expiresAt: Date.now() - 1000 };
    const { fetchImpl, calls } = routedFetch([
      { match: 'calendar/v3', body: { items: [], nextSyncToken: 'S' } },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gcal', {}, stranded), deps);

    expect(calls).toHaveLength(0); // a dead token is never spent on Google
    expect(cap.errored).toBe(true);
    expect(cap.errorCode).toBe('no_refresh_token');
    expect(cap.cursor).toBeUndefined();
  });

  it('a rejected refresh grant is named apart from a failed request', async () => {
    const expired: OAuthTokens = {
      accessToken: 'ya29.old',
      refreshToken: '1//revoked',
      expiresAt: Date.now() - 1000,
    };
    const { fetchImpl } = routedFetch([
      { match: 'calendar/v3', body: { items: [], nextSyncToken: 'S' } },
    ]);
    const { deps, cap } = stubDeps({
      googleFetch: fetchImpl,
      refreshTokens: async () => {
        throw new Error('invalid_grant');
      },
    });
    await syncConnection(connection('gcal', {}, expired), deps);

    expect(cap.errorCode).toBe('token_refresh_failed');
  });

  it('refreshes an expired access token before fetching, then persists it', async () => {
    const expired: OAuthTokens = {
      accessToken: 'ya29.old',
      refreshToken: '1//refresh',
      expiresAt: Date.now() - 1000,
    };
    const { fetchImpl, calls } = routedFetch([
      { match: 'calendar/v3', body: { items: [], nextSyncToken: 'S' } },
    ]);
    let refreshCalled = false;
    const { deps, cap } = stubDeps({
      googleFetch: fetchImpl,
      refreshTokens: async () => {
        refreshCalled = true;
        return { accessToken: 'ya29.refreshed' };
      },
    });
    await syncConnection(connection('gcal', {}, expired), deps);

    expect(refreshCalled).toBe(true);
    // The refreshed access token (not the stale one) is what hit Google.
    expect(calls[0]?.token).toBe('ya29.refreshed');
    // The refreshed token is persisted, preserving the original refresh token.
    expect(cap.refreshed?.accessToken).toBe('ya29.refreshed');
    expect(cap.refreshed?.refreshToken).toBe('1//refresh');
  });

  it('does NOT refresh a still-valid token', async () => {
    const { fetchImpl } = routedFetch([
      { match: 'calendar/v3', body: { items: [], nextSyncToken: 'S' } },
    ]);
    let refreshCalled = false;
    const { deps } = stubDeps({
      googleFetch: fetchImpl,
      refreshTokens: async () => {
        refreshCalled = true;
        return { accessToken: 'x' };
      },
    });
    await syncConnection(connection('gcal', {}, FRESH), deps);
    expect(refreshCalled).toBe(false);
  });
});

describe('syncConnection — cursor never advances past a failed enqueue', () => {
  it('enqueue rejecting mid-batch marks errored and leaves the cursor untouched', async () => {
    const { fetchImpl } = routedFetch([
      {
        match: 'calendar/v3/calendars/primary/events',
        body: {
          items: [
            { id: 'e1', summary: 'One', updated: '2026-07-01T00:00:00Z' },
            { id: 'e2', summary: 'Two', updated: '2026-07-01T00:00:00Z' },
            { id: 'e3', summary: 'Three', updated: '2026-07-01T00:00:00Z' },
          ],
          nextSyncToken: 'TOK-NEW',
        },
      },
    ]);
    let sent = 0;
    const { deps, cap } = stubDeps({
      googleFetch: fetchImpl,
      enqueue: async () => {
        sent += 1;
        if (sent === 2) throw new Error('queue down');
      },
    });

    await syncConnection(connection('gcal'), deps);

    expect(cap.errored).toBe(true);
    // The cursor must NOT move: unemitted items would be lost forever.
    expect(cap.cursor).toBeUndefined();
  });
});

describe('syncConnection — booked-detection backfill', () => {
  const RECEIPT = {
    id: 'old-receipt',
    snippet: 'Payment received for swim.',
    internalDate: '1780000000000',
    payload: {
      headers: [
        { name: 'Subject', value: 'Invoice #00061460' },
        { name: 'From', value: 'Cartwheels <hello@uplifterinc.com>' },
      ],
    },
  };

  function backfillFetch(
    pages: Array<{ messages: Array<{ id: string }>; nextPageToken?: string }>,
  ): {
    fetchImpl: GoogleFetch;
    urls: string[];
  } {
    const urls: string[] = [];
    let page = 0;
    const fetchImpl: GoogleFetch = async (url) => {
      urls.push(url);
      if (url.includes('/history')) {
        return { ok: true, status: 200, json: async () => ({ history: [], historyId: '9100' }) };
      }
      if (url.includes('/messages?')) {
        const body = pages[Math.min(page, pages.length - 1)] ?? { messages: [] };
        page += 1;
        return { ok: true, status: 200, json: async () => body };
      }
      if (url.includes('/messages/')) {
        return { ok: true, status: 200, json: async () => RECEIPT };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    return { fetchImpl, urls };
  }

  function backfillQueries(urls: string[]): string[] {
    return urls
      .filter((url) => url.includes('/messages?'))
      .map((url) => new URL(url).searchParams.get('q') ?? '');
  }

  beforeEach(() => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stays off unless BOOKED_DETECTION_BACKFILL_ENABLED is exactly true', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true\n');
    const { fetchImpl, urls } = backfillFetch([{ messages: [{ id: 'old-receipt' }] }]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(backfillQueries(urls).filter((q) => q.length > 0)).toEqual([]);
    expect(cap.cursor).toEqual({ historyId: '9100' });
    expect(cap.alerted.every((batch) => batch.pass !== 'backfill')).toBe(true);
  });

  it('lists one capped page of booking-shaped mail from the last 90 days and records completion', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    const { fetchImpl, urls } = backfillFetch([{ messages: [{ id: 'old-receipt' }] }]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    const listed = urls.filter((url) => url.includes('/messages?'));
    expect(listed).toHaveLength(1);
    const params = new URL(listed[0] ?? '').searchParams;
    expect(params.get('q')).toBe(BOOKED_BACKFILL_QUERY);
    expect(params.get('maxResults')).toBe(String(BOOKED_BACKFILL_MAX_PER_SWEEP));
    expect(params.get('q')).toContain('newer_than:90d');
    expect(cap.enqueued).toEqual([]);
    const backfill = cap.alerted.filter((batch) => batch.pass === 'backfill');
    expect(backfill).toHaveLength(1);
    expect(backfill[0]?.seeding).toBe(false);
    expect(backfill[0]?.envelopes).toEqual([
      {
        messageId: 'old-receipt',
        labelIds: [],
        subject: 'Invoice #00061460',
        from: 'Cartwheels <hello@uplifterinc.com>',
        snippet: 'Payment received for swim.',
        receivedAt: new Date(1780000000000).toISOString(),
      },
    ]);
    expect(cap.cursor).toMatchObject({ historyId: '9100' });
    expect(cap.cursor?.bookedBackfill).toEqual({ backfilledAt: expect.any(String) });
    expect(cap.errored).toBe(false);
  });

  it('spreads a long mailbox across sweeps and does not list again once backfilled', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    const { fetchImpl, urls } = backfillFetch([
      { messages: [{ id: 'old-receipt' }], nextPageToken: 'PAGE2' },
      { messages: [{ id: 'old-receipt' }] },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.cursor?.bookedBackfill).toEqual({ pageToken: 'PAGE2' });
    expect(backfillQueries(urls)).toEqual([BOOKED_BACKFILL_QUERY]);
    const continued = cap.cursor;
    if (!continued) throw new Error('cursor missing');

    await syncConnection(connection('gmail', continued), deps);
    const queries = backfillQueries(urls);
    expect(queries).toEqual([BOOKED_BACKFILL_QUERY, BOOKED_BACKFILL_QUERY]);
    expect(urls.filter((url) => url.includes('pageToken=PAGE2'))).toHaveLength(1);
    expect(cap.cursor?.bookedBackfill).toEqual({ backfilledAt: expect.any(String) });
    expect(cap.cursor?.historyId).toBe('9100');

    const before = urls.length;
    await syncConnection(connection('gmail', cap.cursor ?? {}), deps);
    expect(backfillQueries(urls.slice(before))).toEqual([]);
    expect(cap.cursor?.bookedBackfill).toEqual({ backfilledAt: expect.any(String) });
  });

  it('does not start, and does not stamp completion, while booked detection is off', async () => {
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'false');
    const { fetchImpl, urls } = backfillFetch([{ messages: [{ id: 'old-receipt' }] }]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(backfillQueries(urls).filter((q) => q.length > 0)).toEqual([]);
    expect(cap.cursor).toEqual({ historyId: '9100' });
  });

  it('a backfill failure leaves the mailbox healthy and the page unadvanced', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fetchImpl } = backfillFetch([
      { messages: [{ id: 'old-receipt' }], nextPageToken: 'PAGE2' },
    ]);
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    deps.alertGmailEnvelopes = async (batch) => {
      cap.alerted.push(batch);
      if (batch.pass === 'backfill') throw new Error('classifier down');
      return batch.envelopes.map(() => ({ alert: 'dark' as const, booking: null, going: null }));
    };

    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({
      historyId: '9100',
      bookedBackfill: { pendingIds: ['old-receipt'], pageToken: 'PAGE2' },
    });
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('stops at the time budget and keeps the unread ids for the next sweep', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    const { fetchImpl, urls } = backfillFetch([
      { messages: [{ id: 'old-receipt' }, { id: 'older' }], nextPageToken: 'PAGE2' },
    ]);
    const { deps, cap } = stubDeps({
      googleFetch: fetchImpl,
      backfillBudgetMs: 0,
      backfillNow: () => 5_000,
    });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(urls.filter((url) => url.includes('/messages/'))).toEqual([]);
    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({
      historyId: '9100',
      bookedBackfill: { pendingIds: ['old-receipt', 'older'], pageToken: 'PAGE2' },
    });

    const resumed = stubDeps({
      googleFetch: fetchImpl,
      backfillNow: () => 0,
    });
    const before = urls.length;
    await syncConnection(connection('gmail', cap.cursor ?? {}), resumed.deps);
    expect(urls.slice(before).filter((url) => url.includes('/messages?'))).toEqual([]);
    expect(urls.slice(before).filter((url) => url.includes('/messages/'))).toHaveLength(2);
    expect(resumed.cap.cursor?.bookedBackfill).toEqual({ pageToken: 'PAGE2' });
    expect(resumed.cap.errored).toBe(false);
  });

  it('a list quota does not stamp the backfill cursor or error the mailbox', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/history')) {
        return { ok: true, status: 200, json: async () => ({ history: [], historyId: '9100' }) };
      }
      if (url.includes('/messages?')) {
        return { ok: false, status: 429, json: async () => ({ error: 'rate' }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({ historyId: '9100' });
  });

  it('a message quota keeps that id pending and leaves the mailbox healthy', async () => {
    vi.stubEnv('BOOKED_DETECTION_ENABLED', 'true');
    vi.stubEnv('BOOKED_DETECTION_BACKFILL_ENABLED', 'true');
    const fetchImpl: GoogleFetch = async (url) => {
      if (url.includes('/history')) {
        return { ok: true, status: 200, json: async () => ({ history: [], historyId: '9100' }) };
      }
      if (url.includes('/messages?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ messages: [{ id: 'old-receipt' }], nextPageToken: 'PAGE2' }),
        };
      }
      if (url.includes('/messages/')) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const { deps, cap } = stubDeps({ googleFetch: fetchImpl });
    await syncConnection(connection('gmail', { historyId: '9002' }), deps);

    expect(cap.errored).toBe(false);
    expect(cap.cursor).toEqual({
      historyId: '9100',
      bookedBackfill: { pendingIds: ['old-receipt'], pageToken: 'PAGE2' },
    });
  });
});

describe('readGmailAlertEnvelope', () => {
  it('reads a held message back as the envelope the sweep built, and a deleted one as null', async () => {
    const { fetchImpl, calls } = routedFetch([
      { match: 'messages/gone', status: 404, body: {} },
      {
        match: 'messages/m9',
        body: {
          id: 'm9',
          threadId: 't9',
          labelIds: ['INBOX'],
          snippet: 'Practice moved',
          internalDate: '1789900000000',
          payload: {
            headers: [
              { name: 'Subject', value: 'Practice moved to Thursday' },
              { name: 'From', value: 'Coach <coach@club.example>' },
            ],
          },
        },
      },
    ]);
    await expect(readGmailAlertEnvelope(fetchImpl, 'ya29.fresh', 'm9')).resolves.toEqual({
      messageId: 'm9',
      threadId: 't9',
      labelIds: ['INBOX'],
      subject: 'Practice moved to Thursday',
      from: 'Coach <coach@club.example>',
      snippet: 'Practice moved',
      receivedAt: new Date(1789900000000).toISOString(),
    });
    await expect(readGmailAlertEnvelope(fetchImpl, 'ya29.fresh', 'gone')).resolves.toBeNull();
    expect(calls.map((c) => c.url)).toEqual([
      expect.stringContaining('format=metadata'),
      expect.stringContaining('format=metadata'),
    ]);
  });
});
