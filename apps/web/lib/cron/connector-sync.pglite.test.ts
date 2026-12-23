import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import type PgBoss from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptedStatus } from '~/lib/channel/ledger';
import type { CalendarChange } from '~/lib/integrations/calendar-alert';
import {
  EMAIL_ALERT_TEMPLATE_KEY,
  type GmailAlertEnvelope,
  emailAlertDedupeKey,
} from '~/lib/integrations/email-alert';
import type { ActiveConnectorConnection } from '~/lib/integrations/store';
import { type TestDb, createTestDb, seedFamily, seedIntegration } from '~/lib/testing/pglite';
import { connectorSyncDeps } from './connector-sync';

/**
 * The PRODUCTION wiring of BOTH connector alerts — the seam that decides WHO gets texted.
 *
 * Every other test of these features injects the ports, which means every other test is
 * blind to the one thing this file pins: that `connectorSyncDeps` maps the CONNECTION's
 * own fields onto each alert's inputs. Swap `connection.userId` for a hard-coded id here
 * and a household gets another household's parent; swap `connection.id` and the dedupe
 * key stops matching, so the same email or the same event is re-sent every sweep. Both
 * are invisible to a suite that hands the alert its arguments.
 *
 * The cases are the ones reachable with DB reads alone: they end before the classifier,
 * so no model is called and no token is needed.
 */

let db: TestDb;
let family: { familyId: string; parentUserId: string };
/** A REAL integrations row per test: the calendar alert's snapshot memory hangs off it by
 * a cascading foreign key, so a fabricated uuid is rejected by the production DDL. */
let CONNECTION: string;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  // The mirror's kid gate hashes each input with a keyed blind index (VIL-548).
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  family = await seedFamily(db.database);
  CONNECTION = await seedIntegration(db.database, family.familyId, family.parentUserId);
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  vi.stubEnv('CALENDAR_ALERT_ENABLED', 'true');
  // Belt and braces for a wiring that regresses PAST the early outcomes: the alert would
  // then reach the real classifier. Both make that a loud failure rather than a live call.
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubGlobal('fetch', () => {
    throw new Error('no network in this test');
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function connection(over: Partial<ActiveConnectorConnection> = {}): ActiveConnectorConnection {
  return {
    id: CONNECTION,
    familyId: family.familyId,
    userId: family.parentUserId,
    provider: 'gmail',
    providerMetadata: {},
    tokens: { accessToken: 'ya29.test' },
    ...over,
  };
}

function change(eventId: string): CalendarChange {
  return {
    eventId,
    updated: '2026-09-17T14:55:00.000Z',
    status: 'confirmed',
    title: 'Cartwheels Gym',
    // Far enough ahead that the window is never the reason an outcome came back — these
    // cases are about the WIRING, and a stale fixture date would silently make them all
    // pass as `outside_window`.
    start: { dateTime: new Date(Date.now() + 86_400_000).toISOString() },
    end: { dateTime: new Date(Date.now() + 90_000_000).toISOString() },
    standing: 'organizer',
  };
}

function envelope(messageId: string): GmailAlertEnvelope {
  return {
    messageId,
    subject: 'Swim cancelled',
    from: 'Pool <info@pool.example>',
    snippet: 'the pool is closed Saturday',
    receivedAt: '2026-09-17T14:00:00.000Z',
  };
}

/** The real deps, with a queue that would throw if anything tried to enqueue (this path
 * never does). */
function alertPort() {
  const deps = connectorSyncDeps(db.database, {} as PgBoss).buildDeps();
  return deps.alertGmailEnvelopes;
}

function calendarAlertPort() {
  const deps = connectorSyncDeps(db.database, {} as PgBoss).buildDeps();
  return deps.alertCalendarChanges;
}

describe('connectorSyncDeps — the email alert wiring', () => {
  it('reads the parent to text off the CONNECTION, so a mailbox with no user texts nobody', async () => {
    const outcomes = await alertPort()({
      connection: connection({ userId: null }),
      accessToken: 'ya29.test',
      seeding: false,
      envelopes: [envelope('m1'), envelope('m2')],
    });
    expect(outcomes.map((o) => o.alert)).toEqual(['no_parent_user', 'no_parent_user']);
    // The booking axis is untouched by an envelope that never reached the decision.
    expect(outcomes.map((o) => o.booking)).toEqual([null, null]);
  });

  it("passes the sweep's SEEDING flag through, so a first sync stays silent", async () => {
    const outcomes = await alertPort()({
      connection: connection(),
      accessToken: 'ya29.test',
      seeding: true,
      envelopes: [envelope('m1')],
    });
    expect(outcomes).toEqual([
      { alert: 'seeding_run', booking: null, going: null, stoppedStep: 'lane' },
    ]);
  });

  it('keys the dedupe read on THIS connection and THIS message id', async () => {
    // The claim is written by the send path; here it is pre-placed, so the only way to
    // reach `already_sent` is for the wiring to have built the very same key from
    // connection.id + envelope.messageId.
    const conn = connection();
    await db.database.insert(schema.channelMessages).values({
      familyId: family.familyId,
      parentUserId: family.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'email_alert',
      templateKey: EMAIL_ALERT_TEMPLATE_KEY,
      dedupeKey: emailAlertDedupeKey(conn.id, 'm1'),
      status: acceptedStatus('sms'),
      sentAt: new Date(),
    });

    const outcomes = await alertPort()({
      connection: conn,
      accessToken: 'ya29.test',
      seeding: false,
      envelopes: [envelope('m1')],
    });
    expect(outcomes).toEqual([{ alert: 'already_sent', booking: null, going: null }]);
  });
});

describe('connectorSyncDeps — the calendar alert wiring', () => {
  it('reads the parent to text off the CONNECTION, so a calendar with no user texts nobody', async () => {
    const sweep = await calendarAlertPort()({
      connection: connection({ provider: 'gcal', userId: null }),
      seeding: false,
      changes: [change('ev1'), change('ev2')],
    });
    expect(sweep).toEqual({ changes: ['no_parent_user', 'no_parent_user'], reoffers: [] });
  });

  it("passes the sweep's SEEDING flag through, so a first sync stays silent", async () => {
    const sweep = await calendarAlertPort()({
      connection: connection({ provider: 'gcal' }),
      seeding: true,
      changes: [change('ev1')],
    });
    expect(sweep).toEqual({ changes: ['seeding_run'], reoffers: [] });
  });

  it('VIL-527: never sends the fixed-copy calendar sentence, whatever the stamp', async () => {
    const conn = connection({ provider: 'gcal' });
    const moved = change('ev1');
    for (const updated of [moved.updated, '2026-09-17T15:40:00.000Z']) {
      await expect(
        calendarAlertPort()({ connection: conn, seeding: false, changes: [{ ...moved, updated }] }),
      ).resolves.toEqual({ changes: ['not_material'], reoffers: [] });
    }
  });
});

describe('connectorSyncDeps — the calendar mirror wiring', () => {
  const NOW = new Date('2026-10-03T16:00:00.000Z');

  function mirrorPort() {
    return connectorSyncDeps(db.database, {} as PgBoss).buildDeps().mirrorCalendarWindow;
  }

  function swim(): Record<string, unknown> {
    return {
      id: 'ev-swim',
      status: 'confirmed',
      summary: 'Swim',
      start: { dateTime: '2026-10-04T15:00:00.000Z' },
      end: { dateTime: '2026-10-04T16:00:00.000Z' },
    };
  }

  function familyEventRows() {
    return db.database
      .select()
      .from(schema.familyEvents)
      .where(eq(schema.familyEvents.familyId, family.familyId));
  }

  /** The parent's own word that an event is the kids'. Read with no model and no key, so
   * these cases reach a real mirror write without a network. */
  async function seedParentKidVerdict(eventId: string): Promise<string> {
    const [row] = await db.database
      .insert(schema.kidRelevanceVerdicts)
      .values({
        familyId: family.familyId,
        source: 'google_calendar',
        integrationId: CONNECTION,
        itemKey: eventId,
        inputHash: 'a-parent-row-ignores-the-hash',
        verdict: 'kid',
        decidedBy: 'parent',
      })
      .returning({ id: schema.kidRelevanceVerdicts.id });
    if (!row) throw new Error('verdict seed returned no row');
    return row.id;
  }

  it('writes no family_events and reports the window held while the mirror lane is off', async () => {
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    const counts = await mirrorPort()({
      connection: connection({ provider: 'gcal' }),
      items: [swim()],
      trustWindow: true,
      now: NOW,
    });

    expect(counts).toEqual({
      mirrored: 0,
      updated: 0,
      removed: 0,
      alreadyKnown: 0,
      skipped: 0,
      notKid: 0,
      unjudged: 0,
      unjudgedNoJudge: 0,
      held: true,
      heldReason: 'lane_off',
    });
    await expect(familyEventRows()).resolves.toEqual([]);
    expect(info).toHaveBeenCalledWith(
      { integrationId: CONNECTION },
      'calendar mirror: parent_calendar_mirror lane off, skipped',
    );
  });

  it('with no model key and nothing stored, mirrors nothing and names it unjudgedNoJudge (VIL-548)', async () => {
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', 'true');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    const counts = await mirrorPort()({
      connection: connection({ provider: 'gcal' }),
      items: [swim()],
      trustWindow: true,
      now: NOW,
    });

    expect(counts).toMatchObject({ mirrored: 0, unjudgedNoJudge: 1, held: false });
    await expect(familyEventRows()).resolves.toEqual([]);
    expect(info).toHaveBeenCalledWith(
      { integrationId: CONNECTION },
      'calendar mirror: no kid judge client, stored verdicts only',
    );
  });

  it("with no model key, mirrors an event the parent said is the kids', linked to that verdict (VIL-548)", async () => {
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const verdictId = await seedParentKidVerdict('ev-swim');

    const counts = await mirrorPort()({
      connection: connection({ provider: 'gcal' }),
      items: [swim()],
      trustWindow: true,
      now: NOW,
    });

    expect(counts).toMatchObject({ mirrored: 1, unjudgedNoJudge: 0, held: false });
    const rows = await familyEventRows();
    expect(rows.map((row) => [row.source, row.googleEventId])).toEqual([['parent', 'ev-swim']]);
    expect(rows[0]?.kidVerdictId).toBe(verdictId);
  });

  it('names a connection with no parent user as held for no_parent_user', async () => {
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});

    const counts = await mirrorPort()({
      connection: connection({ provider: 'gcal', userId: null }),
      items: [swim()],
      trustWindow: true,
      now: NOW,
    });

    expect(counts).toMatchObject({ mirrored: 0, held: true, heldReason: 'no_parent_user' });
    await expect(familyEventRows()).resolves.toEqual([]);
  });

  function allDay(): Record<string, unknown> {
    return {
      id: 'ev-fair',
      status: 'confirmed',
      summary: 'School fair',
      start: { date: '2026-10-04' },
      end: { date: '2026-10-05' },
    };
  }

  function setParentTimezone(timezone: string) {
    return db.database
      .update(schema.users)
      .set({ timezone })
      .where(eq(schema.users.id, family.parentUserId));
  }

  it("places an all-day occasion on the family's own local midnight", async () => {
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await setParentTimezone('America/Vancouver');
    await seedParentKidVerdict('ev-fair');

    await mirrorPort()({
      connection: connection({ provider: 'gcal' }),
      items: [allDay()],
      trustWindow: true,
      now: NOW,
    });

    const rows = await familyEventRows();
    // Midnight PDT (UTC-7) on the 4th, not midnight in any other zone.
    expect(rows.map((row) => row.startsAt.toISOString())).toEqual(['2026-10-04T07:00:00.000Z']);
  });

  it('holds the window for no_timezone, writes nothing and logs it, when the family has no timezone', async () => {
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', 'true');
    await setParentTimezone('');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    const counts = await mirrorPort()({
      connection: connection({ provider: 'gcal' }),
      items: [allDay(), swim()],
      trustWindow: true,
      now: NOW,
    });

    expect(counts).toEqual({
      mirrored: 0,
      updated: 0,
      removed: 0,
      alreadyKnown: 0,
      skipped: 0,
      notKid: 0,
      unjudged: 0,
      unjudgedNoJudge: 0,
      held: true,
      heldReason: 'no_timezone',
    });
    await expect(familyEventRows()).resolves.toEqual([]);
    expect(info).toHaveBeenCalledWith(
      { integrationId: CONNECTION },
      'calendar mirror: no timezone for the family, skipped',
    );
  });

  it('leaves mirrors already written in place when the lane goes off', async () => {
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await seedParentKidVerdict('ev-swim');
    const conn = connection({ provider: 'gcal' });
    await mirrorPort()({ connection: conn, items: [swim()], trustWindow: true, now: NOW });

    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', undefined);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(
      mirrorPort()({ connection: conn, items: [], trustWindow: true, now: NOW }),
    ).resolves.toMatchObject({ removed: 0, held: true });

    const rows = await familyEventRows();
    expect(rows.map((row) => [row.googleEventId, row.deletedAt])).toEqual([['ev-swim', null]]);
  });
});
