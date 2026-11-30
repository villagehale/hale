import { schema } from '@hale/db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REGISTRATION_OPENING_KIND } from '~/lib/registration/city/context';
import { type SeededFamily, type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { pageOps } from './failure-page';
import { type LoopName, type LoopOutcome, checkLoopLiveness } from './loop-liveness';

/**
 * VIL-739 · against the real DDL. Only the Slack post is faked, at the pager's port, so
 * the once-a-day claim is the real rate_limits row.
 */

const HOUR = 3_600_000;
const NOW = new Date('2026-12-02T20:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const EDGE = 72 * HOUR;

const LOOP_FLAGS: Record<LoopName, Record<string, string>> = {
  reminders: { LOOP_SEND_ENABLED: 'true' },
  proactive_review: { PROACTIVE_CADENCE: 'shadow' },
  watched_spots: { WATCHED_SPOTS_ENABLED: 'true', F14_ENABLED: 'true' },
  group_reminders: {
    LINQ_GROUP_REMINDERS_ENABLED: 'true',
    LINQ_GROUP_TURN_AI_ENABLED: 'true',
    LINQ_GROUP_ONBOARDING_V2_ENABLED: 'true',
  },
};
const CRON: Record<LoopName, string> = {
  reminders: 'reminders',
  proactive_review: 'proactive-review',
  watched_spots: 'watched-spots',
  group_reminders: 'drain',
};
const LOOPS = Object.keys(CRON) as LoopName[];

let db: TestDb;
let family: SeededFamily;
let posted: string[];
let seq = 0;

beforeAll(async () => {
  db = await createTestDb();
}, 60_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  posted = [];
  for (const flags of Object.values(LOOP_FLAGS)) {
    for (const [name, value] of Object.entries(flags)) vi.stubEnv(name, value);
  }
  vi.stubEnv('LOOP_LIVENESS_ALERT_ENABLED', 'true');
  for (const name of [
    'PARENT_CALENDAR_MIRROR_ENABLED',
    'ANY_PAGE_SPOT_WATCH_ENABLED',
    'OWN_CITY_REGISTRATION_ENABLED',
    'F14_FAMILY_ALLOWLIST',
  ]) {
    vi.stubEnv(name, '');
  }
  vi.spyOn(console, 'error').mockImplementation(() => {});
  family = await seedFamily(db.database);
  for (const name of Object.values(CRON)) await heartbeat(name, NOW);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.exec(
    'truncate table rate_limits, cron_heartbeats, audit_log, event_reminders, family_events, proactive_candidates, watched_spots, group_reminders, family_members, families, users cascade',
  );
});

async function heartbeat(name: string, at: Date) {
  await db.database
    .insert(schema.cronHeartbeats)
    .values({ name, lastRanAt: at })
    .onConflictDoUpdate({ target: schema.cronHeartbeats.name, set: { lastRanAt: at } });
}

async function check(database = db.database, now = NOW) {
  return checkLoopLiveness(
    database,
    {
      page: (page) =>
        pageOps(database, page, {
          now,
          post: async (text) => {
            posted.push(text);
            return 'sent';
          },
        }),
    },
    now,
  );
}

async function outcomeOf(loop: LoopName, database = db.database, now = NOW): Promise<LoopOutcome> {
  const result = await check(database, now);
  if ('skipped' in result) throw new Error(`skipped: ${result.skipped}`);
  return result[loop];
}

async function seedReminder(
  over: Partial<typeof schema.eventReminders.$inferInsert> = {},
  google = false,
) {
  seq += 1;
  const [event] = await db.database
    .insert(schema.familyEvents)
    .values({
      familyId: family.familyId,
      title: 'Placeholder',
      startsAt: ago(0),
      source: 'placement',
      ...(google ? { googleEventId: `event-${seq}` } : {}),
    } as typeof schema.familyEvents.$inferInsert)
    .returning({ id: schema.familyEvents.id });
  await db.database.insert(schema.eventReminders).values({
    familyId: family.familyId,
    eventRef: (event as { id: string }).id,
    parentUserId: family.parentUserId,
    offset: '-PT1H',
    fireAt: ago(EDGE),
    updatedAt: ago(EDGE),
    ...over,
  });
}

async function seedCandidate(over: Partial<typeof schema.proactiveCandidates.$inferInsert> = {}) {
  seq += 1;
  await db.database.insert(schema.proactiveCandidates).values({
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    kind: 'nudge',
    category: 'nudge',
    templateKey: 'nudge',
    what: 'x',
    why: 'x',
    dedupeKey: `k-${seq}`,
    createdAt: ago(EDGE),
    ...over,
  } as typeof schema.proactiveCandidates.$inferInsert);
}

async function seedWatch(over: Partial<typeof schema.watchedSpots.$inferInsert> = {}) {
  seq += 1;
  await db.database.insert(schema.watchedSpots).values({
    familyId: family.familyId,
    parentUserId: family.parentUserId,
    sourceUrl: `https://example.test/${seq}`,
    label: 'class',
    nextPollAt: ago(EDGE),
    createdAt: ago(EDGE),
    expiresAt: ago(-30 * 24 * HOUR),
    createdFrom: 'x',
    ...over,
  });
}

async function seedGroupReminder(over: Partial<typeof schema.groupReminders.$inferInsert> = {}) {
  seq += 1;
  await db.database.insert(schema.groupReminders).values({
    familyId: family.familyId,
    chatId: 'chat',
    sourceMessageId: `m-${seq}`,
    askedByPhoneHash: 'hash',
    forKind: 'everyone',
    delivery: 'group',
    status: 'scheduled',
    askedForAt: ago(EDGE),
    deliverAt: ago(EDGE),
    ...over,
  });
}

async function seedAudit(actionTaken: string, at: Date, after: Record<string, unknown>) {
  await db.database.insert(schema.auditLog).values({
    familyId: family.familyId,
    actor: 'system',
    actionTaken,
    occurredAt: at,
    after,
  });
}

const DUE: Record<LoopName, (at: Date) => Promise<void>> = {
  reminders: (at) => seedReminder({ fireAt: at }),
  proactive_review: (at) => seedCandidate({ createdAt: at }),
  watched_spots: (at) => seedWatch({ nextPollAt: at, createdAt: at }),
  group_reminders: (at) => seedGroupReminder({ deliverAt: at }),
};

/** Every row that proves each loop did something. */
const PROOF: Record<LoopName, Record<string, (at: Date) => Promise<void>>> = {
  reminders: {
    sent: (at) => seedReminder({ status: 'sent', fireAt: ago(EDGE), updatedAt: at }),
    suppressed: (at) =>
      seedReminder({ status: 'suppressed', suppressReason: 'started', updatedAt: at }),
    'held for the writer': (at) =>
      seedReminder({ suppressReason: 'compose_unavailable', composeNextTryAt: at }),
  },
  proactive_review: {
    decision: (at) => seedAudit('proactive_cadence_decision', at, { mode: 'live' }),
    held: (at) => seedAudit('proactive_cadence_held', at, { mode: 'live' }),
    skipped: (at) => seedAudit('proactive_cadence_skipped', at, { mode: 'shadow' }),
  },
  watched_spots: {
    read: (at) => seedWatch({ lastPolledAt: at }),
    released: (at) => seedAudit('watched_spot_released', at, { reason: 'registration_closed' }),
  },
  group_reminders: {
    sent: (at) => seedGroupReminder({ status: 'sent', closedAt: at }),
    dropped: (at) => seedGroupReminder({ status: 'dropped', closedAt: at }),
    failed: (at) => seedGroupReminder({ status: 'failed', closedAt: at }),
  },
};

/** Rows someone else wrote: they prove nothing about the loop. */
const NOT_PROOF: Record<LoopName, Record<string, (at: Date) => Promise<void>>> = {
  reminders: {
    'a converge bump': (at) => seedReminder({ fireAt: ago(-HOUR), updatedAt: at }),
    'a cancelled event': (at) => seedReminder({ status: 'cancelled', updatedAt: at }),
    'a calendar sync': (at) =>
      seedReminder({
        status: 'suppressed',
        suppressReason: 'calendar_mirror_dropped',
        updatedAt: at,
      }),
  },
  proactive_review: {
    'the city sweep': (at) => seedAudit('proactive_cadence_skipped', at, { reason: 'moved' }),
    'a queueing sweep': (at) => seedAudit('proactive_cadence_queued', at, { mode: 'live' }),
  },
  watched_spots: {
    'the parent stopping it': (at) =>
      seedAudit('watched_spot_released', at, { reason: 'parent_stopped', via: 'asked' }),
    'an expiry': (at) => seedAudit('watched_spot_released', at, { reason: 'expired' }),
  },
  group_reminders: {
    'a cancel': (at) => seedGroupReminder({ status: 'cancelled', closedAt: at }),
    'a claim': (at) => seedGroupReminder({ status: 'sending', deliverAt: ago(0), updatedAt: at }),
  },
};

describe.each(LOOPS)('%s', (loop) => {
  it('due for exactly 72 h with no outcome pages once a day: the loop and a count only', async () => {
    await DUE[loop](ago(EDGE));
    await DUE[loop](ago(EDGE + HOUR));

    expect(await outcomeOf(loop)).toEqual({ outcome: 'silent', due: 2, page: 'paged' });
    const sameDay = new Date('2026-12-02T23:59:59.000Z');
    for (const name of Object.values(CRON)) await heartbeat(name, sameDay);
    expect(await outcomeOf(loop, db.database, sameDay)).toMatchObject({ page: 'already_paged' });
    expect(posted).toEqual([`Hale: ops page. site loop_silent. loop ${loop}. count 2.`]);

    const nextDay = new Date('2026-12-03T00:00:00.000Z');
    for (const name of Object.values(CRON)) await heartbeat(name, nextDay);
    expect(await outcomeOf(loop, db.database, nextDay)).toMatchObject({ page: 'paged' });
    expect(posted).toHaveLength(2);
  });

  it('due a millisecond short of 72 h is not silent', async () => {
    await DUE[loop](ago(EDGE - 1));
    expect(await outcomeOf(loop)).toEqual({ outcome: 'nothing_due' });
    expect(posted).toEqual([]);
  });

  it.each(Object.entries(PROOF[loop]))(
    '%s just inside the window keeps it quiet, at 72 h it does not',
    async (_name, seed) => {
      await DUE[loop](ago(EDGE));
      await seed(ago(EDGE));
      expect(await outcomeOf(loop)).toMatchObject({ outcome: 'silent', page: 'paged' });

      posted = [];
      await seed(ago(EDGE - 1));
      expect(await outcomeOf(loop)).toMatchObject({ outcome: 'working' });
      expect(posted).toEqual([]);
    },
  );

  it.each(Object.entries(NOT_PROOF[loop]))('%s does not keep it quiet', async (_name, seed) => {
    await DUE[loop](ago(EDGE));
    await seed(ago(HOUR));
    expect(await outcomeOf(loop)).toMatchObject({ outcome: 'silent', page: 'paged' });
  });

  it('another family doing work keeps it quiet', async () => {
    await DUE[loop](ago(EDGE));
    family = await seedFamily(db.database, 'Other Family');
    const [seed] = Object.values(PROOF[loop]);
    await seed?.(ago(HOUR));
    expect(await outcomeOf(loop)).toMatchObject({ outcome: 'working' });
  });

  it('no due work is never silent', async () => {
    expect(await outcomeOf(loop)).toEqual({ outcome: 'nothing_due' });
    expect(posted).toEqual([]);
  });

  it.each(Object.keys(LOOP_FLAGS[loop]).filter((name) => name !== 'F14_ENABLED'))(
    'with %s off it is never silent',
    async (name) => {
      await DUE[loop](ago(EDGE));
      vi.stubEnv(name, 'off');
      expect(await outcomeOf(loop)).toEqual({ outcome: 'flag_off' });
      expect(posted).toEqual([]);
    },
  );

  it('a cron that does not complete is the dead-man switch, not this', async () => {
    await DUE[loop](ago(EDGE));
    await heartbeat(CRON[loop], ago(24 * HOUR));
    expect(await outcomeOf(loop)).toEqual({ outcome: 'cron_dark' });
    await db.exec(`delete from cron_heartbeats where name = '${CRON[loop]}'`);
    expect(await outcomeOf(loop)).toEqual({ outcome: 'cron_dark' });
    expect(posted).toEqual([]);
  });

  it('a read that fails pages nothing and leaves the other loops judged', async () => {
    for (const each of LOOPS) await DUE[each](ago(EDGE));
    const table = {
      reminders: schema.eventReminders,
      proactive_review: schema.proactiveCandidates,
      watched_spots: schema.watchedSpots,
      group_reminders: schema.groupReminders,
    }[loop];
    expect(await outcomeOf(loop, failingReads(table))).toEqual({ outcome: 'read_failed' });
    expect(posted).toHaveLength(3);
    expect(posted.join()).not.toContain(`loop ${loop}.`);
  });
});

/** The database with every read of one table throwing. */
function failingReads(table: unknown): TestDb['database'] {
  return new Proxy(db.database, {
    get(target, prop, receiver) {
      if (prop !== 'select') return Reflect.get(target, prop, receiver);
      return (...args: Parameters<typeof target.select>) => {
        const builder = target.select(...args);
        return new Proxy(builder, {
          get(inner, key) {
            if (key !== 'from') return Reflect.get(inner, key);
            return (from: never) => {
              if (from === table) throw new Error('statement timeout');
              return inner.from(from);
            };
          },
        });
      };
    },
  });
}

describe('the switch', () => {
  it.each(['', 'false', 'TRUE', 'true\n', '1'])(
    '%j is off: nothing read, nothing paged',
    async (v) => {
      for (const loop of LOOPS) await DUE[loop](ago(EDGE));
      vi.stubEnv('LOOP_LIVENESS_ALERT_ENABLED', v);
      const unread = new Proxy(db.database, {
        get() {
          throw new Error('read while off');
        },
      });
      expect(await check(unread)).toEqual({ skipped: 'flag_off' });
      expect(posted).toEqual([]);
    },
  );

  it('unread heartbeats judge no loop', async () => {
    for (const loop of LOOPS) await DUE[loop](ago(EDGE));
    expect(await check(failingReads(schema.cronHeartbeats))).toEqual({ skipped: 'read_failed' });
    expect(posted).toEqual([]);
    expect(await outcomeOf('reminders')).toMatchObject({ outcome: 'silent' });
  });

  it('each silent loop gets its own page', async () => {
    for (const loop of LOOPS) await DUE[loop](ago(EDGE));
    await check();
    expect(posted).toEqual(
      LOOPS.map((loop) => `Hale: ops page. site loop_silent. loop ${loop}. count 1.`),
    );
  });

  it('a page that did not leave is tried again on the next tick', async () => {
    await DUE.reminders(ago(EDGE));
    const fail = await checkLoopLiveness(
      db.database,
      { page: (page) => pageOps(db.database, page, { now: NOW, post: async () => 'failed' }) },
      NOW,
    );
    expect(fail).toMatchObject({ reminders: { outcome: 'silent', page: 'page_failed' } });
    expect(await outcomeOf('reminders')).toMatchObject({ page: 'paged' });
  });

  it('writes nothing but its own page claim', async () => {
    for (const loop of LOOPS) await DUE[loop](ago(EDGE));
    const tables = [
      'event_reminders',
      'proactive_candidates',
      'watched_spots',
      'group_reminders',
      'audit_log',
      'cron_heartbeats',
    ];
    const dump = async () =>
      JSON.stringify(
        await Promise.all(
          tables.map(async (t) => (await db.client.query(`select * from ${t}`)).rows),
        ),
      );
    const before = await dump();
    await check();
    expect(posted).toHaveLength(4);
    expect(await dump()).toBe(before);
  });
});

describe('due work a working loop rightly leaves alone', () => {
  it('a calendar copy while its lane is off; due again once it is on', async () => {
    await seedReminder({}, true);
    expect(await outcomeOf('reminders')).toEqual({ outcome: 'nothing_due' });
    vi.stubEnv('PARENT_CALENDAR_MIRROR_ENABLED', 'true');
    expect(await outcomeOf('reminders')).toMatchObject({ outcome: 'silent', due: 1 });
  });

  it('a reminder held for a try still to come', async () => {
    await seedReminder({ composeNextTryAt: ago(-1) });
    expect(await outcomeOf('reminders')).toEqual({ outcome: 'nothing_due' });
  });

  it('a candidate whose own lane is off; due again once it is on', async () => {
    await seedCandidate({ kind: REGISTRATION_OPENING_KIND });
    expect(await outcomeOf('proactive_review')).toEqual({ outcome: 'nothing_due' });
    vi.stubEnv('OWN_CITY_REGISTRATION_ENABLED', 'true');
    expect(await outcomeOf('proactive_review')).toMatchObject({ outcome: 'silent', due: 1 });
  });

  it.each([
    ['a hold still on its clock', { holdUntil: ago(-HOUR) }, false],
    ['a hold whose clock ran out inside the window', { holdUntil: ago(EDGE - 1) }, false],
    ['a hold whose clock ran out 72 h ago', { holdUntil: ago(EDGE) }, true],
    ['an open hold not yet offered again', { decidedAt: ago(EDGE + 24 * HOUR - 1) }, false],
    ['an open hold a day past its decision', { decidedAt: ago(EDGE + 24 * HOUR) }, true],
    ['an open code hold', { decidedAt: ago(9 * 24 * HOUR), decision: 'send_now' }, false],
  ])('%s', async (_name, over, silent) => {
    await seedCandidate({ status: 'held', createdAt: ago(20 * 24 * HOUR), ...over });
    expect(await outcomeOf('proactive_review')).toMatchObject({
      outcome: silent ? 'silent' : 'nothing_due',
    });
  });

  it('a settled candidate', async () => {
    await seedCandidate({ status: 'sent' });
    expect(await outcomeOf('proactive_review')).toEqual({ outcome: 'nothing_due' });
  });

  it.each([
    ['in backoff', { nextPollAt: ago(-HOUR) }],
    ['awaiting a receipt', { notifiedMessageId: 'x' }],
    ['released', { releasedAt: ago(EDGE), releasedReason: 'notified' as const }],
    ['on an outside page while that flag is off', { sessionAnchor: 'x' }],
  ])('a watch %s', async (_name, over) => {
    await seedWatch(over);
    expect(await outcomeOf('watched_spots')).toEqual({ outcome: 'nothing_due' });
  });

  it('an outside page is due once that flag is on', async () => {
    await seedWatch({ sessionAnchor: 'x' });
    vi.stubEnv('ANY_PAGE_SPOT_WATCH_ENABLED', 'true');
    expect(await outcomeOf('watched_spots')).toMatchObject({ outcome: 'silent', due: 1 });
  });

  it('a watch of a family that is dark', async () => {
    await seedWatch();
    vi.stubEnv('F14_ENABLED', '');
    expect(await outcomeOf('watched_spots')).toEqual({ outcome: 'nothing_due' });
  });

  it.each(['pending', 'sent', 'cancelled'] as const)('a %s group reminder', async (status) => {
    await seedGroupReminder({ status, closedAt: ago(EDGE) });
    expect(await outcomeOf('group_reminders')).toEqual({ outcome: 'nothing_due' });
  });

  it.each(['sending', 'in_flight'] as const)('a group reminder stuck %s is due', async (status) => {
    await seedGroupReminder({ status });
    expect(await outcomeOf('group_reminders')).toMatchObject({ outcome: 'silent', due: 1 });
  });
});

describe('the reads stay on an index', () => {
  it('a few thousand settled rows are not scanned', async () => {
    await db.exec(`
      insert into families (display_name) select 'f' from generate_series(1, 300);
      insert into users (email, name) values ('bulk@example.test', 'x');
      insert into family_events (family_id, title, starts_at, source)
        select f.id, 'x', timestamptz '${NOW.toISOString()}' - n * interval '1 hour', 'placement'
        from (select id, row_number() over () r from families) f
        join generate_series(1, 4000) n on n % 300 + 1 = f.r;
      insert into event_reminders (family_id, event_ref, parent_user_id, fire_offset, fire_at, status)
        select e.family_id, e.id, u.id, '-PT1H', e.starts_at - interval '40 days', 'sent'
        from family_events e, users u where u.email = 'bulk@example.test';
      insert into proactive_candidates (family_id, parent_user_id, kind, category, template_key, what, why, dedupe_key, status)
        select f.id, u.id, 'nudge', 'nudge', 'nudge', '', '', 'k' || n, 'sent'
        from (select id, row_number() over () r from families) f
        join generate_series(1, 4000) n on n % 300 + 1 = f.r, users u where u.email = 'bulk@example.test';
      insert into watched_spots (family_id, parent_user_id, source_url, label, expires_at, created_from, released_at, released_reason)
        select f.id, u.id, 'u' || n, 'x', now(), 'x', now(), 'notified'
        from (select id, row_number() over () r from families) f
        join generate_series(1, 4000) n on n % 300 + 1 = f.r, users u where u.email = 'bulk@example.test';
      insert into group_reminders (family_id, chat_id, source_message_id, asked_by_phone_hash, for_kind, asked_for_at, deliver_at, delivery, status)
        select f.id, 'c', 'm' || n, 'h', 'everyone', now(), timestamptz '${NOW.toISOString()}' - (40 * 24 + n) * interval '1 hour', 'group', 'sent'
        from (select id, row_number() over () r from families) f
        join generate_series(1, 4000) n on n % 300 + 1 = f.r;
      insert into audit_log (family_id, actor, action_taken, occurred_at)
        select f.id, 'system', 'sms_turn_answered', timestamptz '${NOW.toISOString()}' - (4 * 24 + n % 100) * interval '1 hour'
        from families f, generate_series(1, 40) n;
      analyze;
    `);
    for (const loop of LOOPS) await DUE[loop](ago(EDGE));

    const statements: Array<{ text: string; params: unknown[] }> = [];
    const query = db.client.query.bind(db.client);
    vi.spyOn(db.client, 'query').mockImplementation(((
      text: string,
      params: unknown[],
      opts: never,
    ) => {
      statements.push({ text, params });
      return query(text, params, opts);
    }) as typeof db.client.query);
    await check();
    vi.mocked(db.client.query).mockRestore();

    const plans: string[] = [];
    for (const { text, params } of statements) {
      if (!/^select/.test(text) || text.includes('cron_heartbeats')) continue;
      const bound = params.map((p) => (p instanceof Date ? p.toISOString() : p));
      const { rows } = await query(`explain ${text}`, bound);
      plans.push(rows.map((row) => (row as Record<string, string>)['QUERY PLAN']).join('\n'));
    }
    if (process.env.SHOW_PLANS) console.info(plans.join('\n---\n'));
    expect(plans).toHaveLength(9);
    const all = plans.join('\n');
    for (const index of [
      'event_reminders_due_idx',
      'proactive_candidates_open_idx',
      'watched_spots_due_idx',
      'group_reminders_due_idx',
      'audit_log_family_time_idx',
    ]) {
      expect(all).toContain(index);
    }
    expect(all).not.toMatch(
      /Seq Scan on (event_reminders|family_events|proactive_candidates|watched_spots|group_reminders|audit_log)/,
    );
  }, 60_000);

  it('the count stops at the scan bound', async () => {
    await db.exec(`
      insert into group_reminders (family_id, chat_id, source_message_id, asked_by_phone_hash, for_kind, asked_for_at, deliver_at, delivery, status)
      select '${family.familyId}', 'c', 'b' || n, 'h', 'everyone', now(), '${ago(EDGE).toISOString()}', 'group', 'scheduled'
      from generate_series(1, 1001) n`);
    expect(await outcomeOf('group_reminders')).toMatchObject({ outcome: 'silent', due: 1000 });
  });
});
