import { schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import type PgBoss from 'pg-boss';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WATCH_CONSENT_SCOPE } from '~/lib/channel/intake/watch-consent';
import { POLICY_VERSION } from '~/lib/consent';
import { connectorSyncDeps } from '~/lib/cron/connector-sync';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import type { CalendarChange } from '~/lib/integrations/calendar-alert';
import { calendarStandingOf } from '~/lib/integrations/calendar-standing';
import { listActiveConnectorConnections } from '~/lib/integrations/store';
import { stubbedCalendarJudge } from '~/lib/testing/kid-judge-client';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { groupKidEventText } from './group-coparent-copy';
import {
  captureLogisticsText,
  familyHasTwoCalendars,
  formatDay,
  formatTime,
  narrateHouseholdCalendar,
  narrateHouseholdMailbox,
  rememberAndNarrateCalendar,
  rememberCalendarChanges,
} from './household-calendar';
import { recordLogisticsVote, whoTakesPrompt } from './logistics-poll';

/**
 * Both calendars in one family. Kid news may be said in the group. A non-kid
 * title is not stored and cannot be sent. Quiet hours and a second pass do
 * not send again.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PARENT_PHONE = '+14165550111';
const COPARENT_PHONE = '+19055550182';
const GROUP = 'chat-household-group';
const GROUP_MESSAGES = `https://api.linqapp.com/api/partner/v3/chats/${GROUP}/messages`;
const QUIET = new Date('2026-09-25T03:00:00.000Z');
const DAY = new Date('2026-09-25T18:00:00.000Z');
/** 17:30 America/Toronto — inside the evening handoff window, outside quiet hours. */
const HANDOFF_AT = new Date('2026-09-24T21:30:00.000Z');

/** The floor's live read of GROUP: the two parents, and nobody else. Not a send. */
function chatRead(url: string, init?: RequestInit): Response | null {
  if (init?.method !== 'GET' || !String(url).endsWith(`/chats/${GROUP}`)) return null;
  return Response.json({
    chat: {
      id: GROUP,
      is_group: true,
      handles: [{ handle: PARENT_PHONE }, { handle: COPARENT_PHONE }],
    },
  });
}

let db: TestDb;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
  vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('truncate table families, users, linq_group_rosters cascade');
});

function groupWire(over?: { status?: number }): {
  fetch: typeof fetch;
  linqUrls: () => string[];
  twilioUrls: () => string[];
  bodies: () => string;
} {
  const linqUrls: string[] = [];
  const twilioUrls: string[] = [];
  const bodies: string[] = [];
  const note = (url: string, init?: RequestInit) => {
    const target = String(url);
    if (target.includes('twilio.com')) twilioUrls.push(target);
    else if (target.includes('linqapp.com')) linqUrls.push(target);
    if (init?.body) bodies.push(String(init.body));
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const read = chatRead(url, init);
      if (read) return read;
      note(url, init);
      return new Response('{}', { status: 500 });
    }),
  );
  const status = over?.status ?? 200;
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const read = chatRead(url, init);
    if (read) return read;
    note(url, init);
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { code: status } }), { status });
    }
    return new Response(JSON.stringify({ message: { id: `m-${linqUrls.length}` } }), {
      status: 200,
    });
  });
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    linqUrls: () => [...linqUrls],
    twilioUrls: () => [...twilioUrls],
    bodies: () => bodies.join('\n'),
  };
}

function linqFetch(): { fetch: typeof fetch; texts: () => string } {
  const bodies: unknown[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const read = chatRead(url, init);
    if (read) return read;
    bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(JSON.stringify({ message: { id: `m-${bodies.length}` } }), {
      status: 200,
    });
  });
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    texts: () => JSON.stringify(bodies),
  };
}

function change(
  over: Partial<CalendarChange> & Pick<CalendarChange, 'eventId' | 'title'>,
): CalendarChange {
  return {
    updated: 'stamp-1',
    status: 'confirmed',
    start: { dateTime: '2026-09-25T19:00:00.000Z' },
    end: { dateTime: '2026-09-25T20:00:00.000Z' },
    standing: 'organizer',
    ...over,
  };
}

async function seedPair(): Promise<{
  familyId: string;
  primaryUserId: string;
  coparentUserId: string;
  primaryIntegrationId: string;
  coparentIntegrationId: string;
}> {
  const [family] = await db.database
    .insert(schema.families)
    .values({
      displayName: 'Barton + kids',
      provinceOrState: 'ON',
      postalCode: 'M5V2T6',
      linqGroupChatId: GROUP,
    })
    .returning({ id: schema.families.id });
  const familyId = family?.id as string;
  const [primary] = await db.database
    .insert(schema.users)
    .values({
      externalAuthId: `sms:primary-${familyId}`,
      name: 'Barton',
      timezone: 'America/Toronto',
    })
    .returning({ id: schema.users.id });
  const [coparent] = await db.database
    .insert(schema.users)
    .values({
      externalAuthId: `sms:coparent-${familyId}`,
      name: 'Sam',
      timezone: 'America/Toronto',
    })
    .returning({ id: schema.users.id });
  const primaryUserId = primary?.id as string;
  const coparentUserId = coparent?.id as string;
  await db.database.insert(schema.familyMembers).values([
    { familyId, userId: primaryUserId, role: 'primary_parent' },
    { familyId, userId: coparentUserId, role: 'co_parent' },
  ]);
  await db.database.insert(schema.parentChannels).values([
    {
      userId: primaryUserId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PARENT_PHONE),
      phoneE164Hash: phoneBlindIndex(PARENT_PHONE),
      verifiedAt: DAY,
    },
    {
      userId: coparentUserId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(COPARENT_PHONE),
      phoneE164Hash: phoneBlindIndex(COPARENT_PHONE),
      verifiedAt: DAY,
    },
  ]);
  await db.database.insert(schema.consentRecords).values([
    {
      userId: primaryUserId,
      familyId,
      consentType: 'proactive_watch',
      granted: true,
      consentScope: WATCH_CONSENT_SCOPE,
      policyVersion: POLICY_VERSION,
      evidence: { verbatimReply: 'yes please' },
    },
    {
      userId: coparentUserId,
      familyId,
      consentType: 'sms_service_messages',
      granted: true,
      consentScope: 'sms_coparent_invite_reply',
      policyVersion: POLICY_VERSION,
      evidence: { verbatimReply: 'hi there' },
    },
  ]);
  await db.database.insert(schema.children).values({
    familyId,
    name: 'Maya',
    dateOfBirth: '2022-04-01',
  });
  const [roster] = await db.database
    .insert(schema.linqGroupRosters)
    .values({ chatId: GROUP, familyId, source: 'added_to_existing', status: 'confirmed' })
    .returning({ id: schema.linqGroupRosters.id });
  await db.database.insert(schema.linqGroupRosterMembers).values([
    {
      rosterId: roster?.id as string,
      chatId: GROUP,
      phoneE164Hash: phoneBlindIndex(PARENT_PHONE),
      knownUserId: primaryUserId,
      status: 'known_parent',
    },
    {
      rosterId: roster?.id as string,
      chatId: GROUP,
      phoneE164Hash: phoneBlindIndex(COPARENT_PHONE),
      userId: coparentUserId,
      status: 'confirmed',
      confirmedRole: 'co_parent',
    },
  ]);
  const [primaryIntegration] = await db.database
    .insert(schema.integrations)
    .values({
      familyId,
      userId: primaryUserId,
      provider: 'gcal',
      status: 'active',
      oauthTokensEncrypted: 'opaque-primary',
    })
    .returning({ id: schema.integrations.id });
  const [coparentIntegration] = await db.database
    .insert(schema.integrations)
    .values({
      familyId,
      userId: coparentUserId,
      provider: 'gcal',
      status: 'active',
      oauthTokensEncrypted: 'opaque-coparent',
    })
    .returning({ id: schema.integrations.id });
  return {
    familyId,
    primaryUserId,
    coparentUserId,
    primaryIntegrationId: primaryIntegration?.id as string,
    coparentIntegrationId: coparentIntegration?.id as string,
  };
}

describe('household calendars', () => {
  it('holds two Google calendars on one family', async () => {
    const seeded = await seedPair();
    expect(await familyHasTwoCalendars(db.database, seeded.familyId)).toBe(true);
    const listed = await listActiveConnectorConnections(db.database);
    const mine = listed.filter(
      (row) => row.familyId === seeded.familyId && row.provider === 'gcal',
    );
    expect(mine.map((row) => row.userId).sort()).toEqual(
      [seeded.primaryUserId, seeded.coparentUserId].sort(),
    );
  });

  it('stores a non-kid event with no title, and the check rejects one that has a title', async () => {
    const seeded = await seedPair();
    await rememberCalendarChanges(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [change({ eventId: 'budget', title: 'Quarterly budget review' })],
      children: await db.database
        .select({
          id: schema.children.id,
          name: schema.children.name,
          dateOfBirth: schema.children.dateOfBirth,
        })
        .from(schema.children),
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      bothCalendars: true,
      now: DAY,
    });
    const [row] = await db.database
      .select({
        title: schema.parentCalendarBlocks.title,
        kidRelated: schema.parentCalendarBlocks.kidRelated,
      })
      .from(schema.parentCalendarBlocks);
    expect(row).toEqual({ title: null, kidRelated: false });
    await expect(
      db.database.insert(schema.parentCalendarBlocks).values({
        integrationId: seeded.primaryIntegrationId,
        eventId: 'leak',
        familyId: seeded.familyId,
        userId: seeded.primaryUserId,
        kidRelated: false,
        title: 'Quarterly budget review',
        status: 'confirmed',
        updatedStamp: 'stamp-leak',
      }),
    ).rejects.toThrow();
  });

  it('does not surface a kid-looking title when nothing has judged it', async () => {
    const seeded = await seedPair();
    await rememberCalendarChanges(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      children: await db.database
        .select({
          id: schema.children.id,
          name: schema.children.name,
          dateOfBirth: schema.children.dateOfBirth,
        })
        .from(schema.children),
      seeding: false,
      bothCalendars: true,
      now: DAY,
    });
    const [row] = await db.database
      .select({
        title: schema.parentCalendarBlocks.title,
        kidRelated: schema.parentCalendarBlocks.kidRelated,
        announcedAt: schema.parentCalendarBlocks.announcedAt,
      })
      .from(schema.parentCalendarBlocks);
    expect(row).toEqual({ title: null, kidRelated: false, announcedAt: null });
  });

  it('a stored adult verdict keeps a child-named title off the block and out of the group', async () => {
    const seeded = await seedPair();
    await db.database.insert(schema.kidRelevanceVerdicts).values({
      familyId: seeded.familyId,
      source: 'google_calendar',
      integrationId: seeded.primaryIntegrationId,
      itemKey: 'gym',
      inputHash: 'stored',
      verdict: 'adult',
      decidedBy: 'parent',
    });
    const wire = linqFetch();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
    expect(wire.texts()).toBe('[]');
    const [row] = await db.database
      .select({
        title: schema.parentCalendarBlocks.title,
        kidRelated: schema.parentCalendarBlocks.kidRelated,
      })
      .from(schema.parentCalendarBlocks)
      .where(eq(schema.parentCalendarBlocks.eventId, 'gym'));
    expect(row).toEqual({ title: null, kidRelated: false });
  });

  it('does not narrate a seeding run', async () => {
    const seeded = await seedPair();
    const wire = linqFetch();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: true,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
    expect(wire.texts()).toBe('[]');
    const [row] = await db.database
      .select({ announcedAt: schema.parentCalendarBlocks.announcedAt })
      .from(schema.parentCalendarBlocks);
    expect(row?.announcedAt).not.toBeNull();
  });

  it('tells the group about a kid event once, and holds the same news in quiet hours', async () => {
    const seeded = await seedPair();
    const wire = linqFetch();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [
        change({ eventId: 'gym', title: 'Maya gymnastics' }),
        change({ eventId: 'budget', title: 'Quarterly budget review' }),
      ],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
    expect(wire.texts()).toContain('Heads up:');
    expect(wire.texts()).toContain('gymnastics');
    expect(wire.texts()).not.toContain('Quarterly');
    expect(wire.texts()).not.toContain('budget');
    const afterFirst = wire.texts();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
    expect(wire.texts()).toBe(afterFirst);

    await db.exec('truncate table families, users cascade');
    const quietHouse = await seedPair();
    const quietWire = linqFetch();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: quietHouse.primaryIntegrationId,
      familyId: quietHouse.familyId,
      userId: quietHouse.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: QUIET,
      fetch: quietWire.fetch,
    });
    expect(quietWire.texts()).toBe('[]');
    const [held] = await db.database
      .select({ announcedAt: schema.parentCalendarBlocks.announcedAt })
      .from(schema.parentCalendarBlocks)
      .where(eq(schema.parentCalendarBlocks.eventId, 'gym'));
    expect(held?.announcedAt).toBeNull();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: quietHouse.primaryIntegrationId,
      familyId: quietHouse.familyId,
      userId: quietHouse.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: quietWire.fetch,
    });
    expect(quietWire.texts()).toContain('Heads up:');
    expect(quietWire.texts()).toContain('gymnastics');
  });

  it('keeps mailbox subjects, senders, and bodies out of the group', async () => {
    const seeded = await seedPair();
    await db.database.insert(schema.integrations).values([
      {
        familyId: seeded.familyId,
        userId: seeded.primaryUserId,
        provider: 'gmail',
        status: 'active',
        oauthTokensEncrypted: 'opaque-gmail-a',
      },
      {
        familyId: seeded.familyId,
        userId: seeded.coparentUserId,
        provider: 'gmail',
        status: 'active',
        oauthTokensEncrypted: 'opaque-gmail-b',
      },
    ]);
    const wire = linqFetch();
    const subject = 'Gymnastics registration closes Friday';
    const sender = 'office@camp-secret.test';
    const body = 'Please reply with Maya snack preferences and the waiver.';
    const suppressed = await narrateHouseholdMailbox(db.database, {
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      envelopes: [
        { messageId: 'mail-gym', subject, from: sender, body },
        { messageId: 'mail-budget', subject: 'Quarterly budget review', from: 'cfo@work.test' },
        { messageId: 'mail-from', subject: 'Maya <coach@gym.test>', body: 'See you at the gym.' },
      ],
      now: DAY,
      fetch: wire.fetch,
    });
    expect(suppressed).toEqual({ suppressed: 'mail_not_in_group' });
    expect(wire.texts()).toBe('[]');

    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
    const when = new Date('2026-09-25T19:00:00.000Z');
    const notice = await groupKidEventText('en', {
      name: 'Barton',
      kid: 'Maya',
      event: 'gymnastics',
      day: formatDay(when, 'America/Toronto', 'en'),
      time: formatTime(when, 'America/Toronto', 'en'),
    });
    expect(wire.texts()).toContain(notice);
    for (const secret of [subject, sender, body, 'Quarterly budget', 'coach@gym.test', 'snack']) {
      expect(wire.texts()).not.toContain(secret);
    }
  });

  it('sends kid-event, conflict, handoff, and post-event only to the Linq group chat', async () => {
    const start = new Date('2026-09-25T19:00:00.000Z');
    const end = new Date('2026-09-25T20:00:00.000Z');

    const kid = await seedPair();
    const kidWire = groupWire();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: kid.primaryIntegrationId,
      familyId: kid.familyId,
      userId: kid.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: kidWire.fetch,
    });
    expect(kidWire.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(kidWire.twilioUrls()).toEqual([]);
    expect(kidWire.bodies()).toContain('Heads up:');

    await db.exec('truncate table families, users cascade');
    const conflict = await seedPair();
    await db.database.insert(schema.parentCalendarBlocks).values([
      {
        integrationId: conflict.primaryIntegrationId,
        eventId: 'gym',
        familyId: conflict.familyId,
        userId: conflict.primaryUserId,
        startAt: start,
        endAt: end,
        kidRelated: true,
        title: 'Maya gymnastics',
        calendarStanding: 'organizer',
        status: 'confirmed',
        updatedStamp: 'stamp-gym',
      },
      {
        integrationId: conflict.coparentIntegrationId,
        eventId: 'busy',
        familyId: conflict.familyId,
        userId: conflict.coparentUserId,
        startAt: start,
        endAt: end,
        kidRelated: false,
        title: null,
        status: 'confirmed',
        updatedStamp: 'stamp-busy',
      },
    ]);
    const conflictWire = groupWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: conflict.familyId,
      now: DAY,
      fetch: conflictWire.fetch,
    });
    expect(conflictWire.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(conflictWire.twilioUrls()).toEqual([]);
    expect(conflictWire.bodies()).toContain("Who's taking it?");

    await db.exec('truncate table families, users cascade');
    const handoff = await seedPair();
    const tomorrow = new Date('2026-09-25T19:00:00.000Z');
    await db.database.insert(schema.parentCalendarBlocks).values({
      integrationId: handoff.primaryIntegrationId,
      eventId: 'gym',
      familyId: handoff.familyId,
      userId: handoff.primaryUserId,
      startAt: tomorrow,
      endAt: new Date('2026-09-25T20:00:00.000Z'),
      kidRelated: true,
      title: 'Maya gymnastics',
      calendarStanding: 'organizer',
      status: 'confirmed',
      updatedStamp: 'stamp-handoff',
    });
    const handoffWire = groupWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: handoff.familyId,
      now: HANDOFF_AT,
      fetch: handoffWire.fetch,
    });
    expect(handoffWire.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(handoffWire.twilioUrls()).toEqual([]);
    expect(handoffWire.bodies()).toContain('Tomorrow:');

    await db.exec('truncate table families, users cascade');
    const followup = await seedPair();
    await db.database.insert(schema.parentCalendarBlocks).values({
      integrationId: followup.primaryIntegrationId,
      eventId: 'gym',
      familyId: followup.familyId,
      userId: followup.primaryUserId,
      startAt: new Date(DAY.getTime() - 2 * 60 * 60 * 1000),
      endAt: new Date(DAY.getTime() - 60 * 60 * 1000),
      kidRelated: true,
      title: 'Maya gymnastics',
      calendarStanding: 'organizer',
      status: 'confirmed',
      updatedStamp: 'stamp-followup',
      announcedAt: new Date(DAY.getTime() - 3 * 60 * 60 * 1000),
    });
    const followupWire = groupWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: followup.familyId,
      now: DAY,
      fetch: followupWire.fetch,
    });
    expect(followupWire.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(followupWire.twilioUrls()).toEqual([]);
    expect(followupWire.bodies()).toContain('how did gymnastics go?');

    const rows = await db.database
      .select({
        channel: schema.channelMessages.channel,
        providerChatId: schema.channelMessages.providerChatId,
        templateKey: schema.channelMessages.templateKey,
        status: schema.channelMessages.status,
      })
      .from(schema.channelMessages);
    expect(rows).toEqual([
      expect.objectContaining({
        channel: 'imessage',
        providerChatId: GROUP,
        templateKey: 'linq:group_followup',
        status: 'sent',
      }),
    ]);
    expect(rows.some((row) => row.channel === 'sms')).toBe(false);
  });

  it('does not fall back to Twilio when the group notice is refused', async () => {
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', '');
    const seeded = await seedPair();
    const wire = groupWire({ status: 500 });
    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
    expect(wire.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(wire.twilioUrls()).toEqual([]);
    const rows = await db.database
      .select({
        channel: schema.channelMessages.channel,
        providerChatId: schema.channelMessages.providerChatId,
        status: schema.channelMessages.status,
      })
      .from(schema.channelMessages);
    expect(rows).toEqual([{ channel: 'imessage', providerChatId: GROUP, status: 'failed' }]);
    const [block] = await db.database
      .select({ announcedAt: schema.parentCalendarBlocks.announcedAt })
      .from(schema.parentCalendarBlocks);
    expect(block?.announcedAt).toBeNull();
  });

  it('posts a who-takes poll instead of the conflict sentence when the flag is on', async () => {
    vi.stubEnv('LINQ_POLLS', 'on');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    const seeded = await seedPair();
    const start = new Date('2026-09-25T19:00:00.000Z');
    const end = new Date('2026-09-25T20:00:00.000Z');
    await db.database.insert(schema.parentCalendarBlocks).values([
      {
        integrationId: seeded.primaryIntegrationId,
        eventId: 'gym',
        familyId: seeded.familyId,
        userId: seeded.primaryUserId,
        startAt: start,
        endAt: end,
        kidRelated: true,
        title: 'Maya gymnastics',
        calendarStanding: 'organizer',
        status: 'confirmed',
        updatedStamp: 'stamp-gym',
      },
      {
        integrationId: seeded.coparentIntegrationId,
        eventId: 'busy',
        familyId: seeded.familyId,
        userId: seeded.coparentUserId,
        startAt: start,
        endAt: end,
        kidRelated: false,
        title: null,
        status: 'confirmed',
        updatedStamp: 'stamp-busy',
      },
    ]);
    const wire = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: seeded.familyId,
      now: new Date('2026-09-23T14:00:00.000Z'),
      fetch: wire.fetch,
    });
    expect(wire.texts()).toHaveLength(1);
    expect(wire.texts()[0]).toContain(
      await whoTakesPrompt('en', {
        kid: 'Maya',
        event: 'gymnastics',
        day: formatDay(start, 'America/Toronto', 'en'),
        time: formatTime(start, 'America/Toronto', 'en'),
      }),
    );
    expect(wire.texts()[0]).not.toContain("you're both busy");
    expect(wire.texts()[0]).not.toContain("Who's taking it?");
    expect(wire.texts()[0]).not.toContain('Quarterly');
    expect(wire.pollOptions().slice(0, 2).sort()).toEqual(['Barton', 'Sam']);
    expect(wire.pollOptions().at(-1)).toBe("We'll figure it out");
    expect(wire.urls().some((url) => url.includes('/polls'))).toBe(true);
    expect(wire.urls().some((url) => url.includes('twilio.com'))).toBe(false);
    const options = await db.database
      .select({
        pollKind: schema.linqPollOptions.pollKind,
        choiceKind: schema.linqPollOptions.choiceKind,
        optionText: schema.linqPollOptions.optionText,
      })
      .from(schema.linqPollOptions);
    expect(options.map((row) => row.optionText).sort()).toEqual([
      'Barton',
      'Sam',
      "We'll figure it out",
    ]);
    expect(options.every((row) => row.pollKind === 'who_takes')).toBe(true);
    expect(options.find((row) => row.optionText === "We'll figure it out")?.choiceKind).toBe(
      'figure_it_out',
    );
  });

  it('keeps the conflict sentence and skips the poll when the flag is off', async () => {
    vi.stubEnv('LINQ_POLLS', '');
    const seeded = await seedPair();
    const start = new Date('2026-09-25T19:00:00.000Z');
    await db.database.insert(schema.parentCalendarBlocks).values([
      {
        integrationId: seeded.primaryIntegrationId,
        eventId: 'gym',
        familyId: seeded.familyId,
        userId: seeded.primaryUserId,
        startAt: start,
        endAt: new Date('2026-09-25T20:00:00.000Z'),
        kidRelated: true,
        title: 'Maya gymnastics',
        calendarStanding: 'organizer',
        status: 'confirmed',
        updatedStamp: 'stamp-gym',
      },
      {
        integrationId: seeded.coparentIntegrationId,
        eventId: 'busy',
        familyId: seeded.familyId,
        userId: seeded.coparentUserId,
        startAt: start,
        endAt: new Date('2026-09-25T20:00:00.000Z'),
        kidRelated: false,
        title: null,
        status: 'confirmed',
        updatedStamp: 'stamp-busy',
      },
    ]);
    const wire = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: seeded.familyId,
      now: new Date('2026-09-23T14:00:00.000Z'),
      fetch: wire.fetch,
    });
    expect(wire.texts()).toHaveLength(1);
    expect(wire.texts()[0]).toContain("Who's taking it?");
    expect(wire.pollOptions()).toEqual([]);
    expect(wire.urls().some((url) => url.includes('/polls'))).toBe(false);
  });

  it('does not poll a conflict during quiet hours', async () => {
    vi.stubEnv('LINQ_POLLS', 'on');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    const seeded = await seedPair();
    const start = new Date('2026-09-25T19:00:00.000Z');
    const end = new Date('2026-09-25T20:00:00.000Z');
    await db.database.insert(schema.parentCalendarBlocks).values([
      {
        integrationId: seeded.primaryIntegrationId,
        eventId: 'gym',
        familyId: seeded.familyId,
        userId: seeded.primaryUserId,
        startAt: start,
        endAt: end,
        kidRelated: true,
        title: 'Maya gymnastics',
        calendarStanding: 'organizer',
        status: 'confirmed',
        updatedStamp: 'stamp-gym',
      },
      {
        integrationId: seeded.coparentIntegrationId,
        eventId: 'busy',
        familyId: seeded.familyId,
        userId: seeded.coparentUserId,
        startAt: start,
        endAt: end,
        kidRelated: false,
        title: null,
        status: 'confirmed',
        updatedStamp: 'stamp-busy',
      },
    ]);
    const quiet = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: seeded.familyId,
      now: QUIET,
      fetch: quiet.fetch,
    });
    expect(quiet.texts()).toEqual([]);
    expect(quiet.pollOptions()).toEqual([]);
  });

  it('uses a vote at the evening handoff and does not invent a taker without one', async () => {
    vi.stubEnv('LINQ_POLLS', 'on');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    const start = new Date('2026-09-25T19:00:00.000Z');
    const end = new Date('2026-09-25T20:00:00.000Z');
    const askedAt = new Date('2026-09-23T14:00:00.000Z');

    const unanswered = await seedPair();
    await insertSharedKid(unanswered, start, end);
    const ask = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: unanswered.familyId,
      now: askedAt,
      fetch: ask.fetch,
    });
    expect(ask.pollOptions().slice(0, 2).sort()).toEqual(['Barton', 'Sam']);
    expect(ask.pollOptions().at(-1)).toBe("We'll figure it out");
    await db.database
      .update(schema.channelMessages)
      .set({ createdAt: askedAt })
      .where(eq(schema.channelMessages.familyId, unanswered.familyId));
    const later = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: unanswered.familyId,
      now: HANDOFF_AT,
      fetch: later.fetch,
    });
    expect(later.texts().join('\n')).not.toContain('Tomorrow:');

    await db.exec('truncate table families, users cascade');
    const voted = await seedPair();
    await insertSharedKid(voted, start, end);
    const first = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: voted.familyId,
      now: askedAt,
      fetch: first.fetch,
    });
    const sam = await db.database
      .select({
        subjectKey: schema.linqPollOptions.subjectKey,
        choiceKind: schema.linqPollOptions.choiceKind,
        choiceValue: schema.linqPollOptions.choiceValue,
        optionText: schema.linqPollOptions.optionText,
        pollKind: schema.linqPollOptions.pollKind,
      })
      .from(schema.linqPollOptions)
      .where(eq(schema.linqPollOptions.optionText, 'Sam'));
    const option = sam[0];
    expect(option?.subjectKey).toBeTruthy();
    await db.database
      .update(schema.channelMessages)
      .set({ createdAt: askedAt })
      .where(eq(schema.channelMessages.familyId, voted.familyId));
    await recordLogisticsVote(db.database, {
      familyId: voted.familyId,
      parentUserId: voted.coparentUserId,
      subjectKey: option?.subjectKey ?? '',
      pollKind: 'who_takes',
      choiceKind: option?.choiceKind ?? null,
      choiceValue: option?.choiceValue ?? null,
      optionText: option?.optionText ?? '',
      now: askedAt,
    });
    const handoff = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: voted.familyId,
      now: HANDOFF_AT,
      fetch: handoff.fetch,
    });
    expect(handoff.texts().join('\n')).toContain('Tomorrow: Sam has Maya');
    expect(handoff.pollOptions()).toEqual([]);

    const stored = await captureLogisticsText(db.database, {
      familyId: voted.familyId,
      parentUserId: voted.primaryUserId,
      body: "I'll take it",
      now: HANDOFF_AT,
    });
    expect(stored).toBe('stored');
    const facts = await db.database
      .select({ factValue: schema.familyMemoryFacts.factValue })
      .from(schema.familyMemoryFacts)
      .where(
        and(
          eq(schema.familyMemoryFacts.familyId, voted.familyId),
          eq(schema.familyMemoryFacts.factType, 'logistic'),
          isNull(schema.familyMemoryFacts.validUntil),
        ),
      );
    const live = facts.map((row) => row.factValue as { status?: string; takerUserId?: string });
    expect(
      live.some((row) => row.status === 'decided' && row.takerUserId === voted.primaryUserId),
    ).toBe(true);
  });

  it('stores nothing when they pass and does not ask again that day', async () => {
    vi.stubEnv('LINQ_POLLS', 'on');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    const start = new Date('2026-09-25T19:00:00.000Z');
    const end = new Date('2026-09-25T20:00:00.000Z');
    const askedAt = new Date('2026-09-23T14:00:00.000Z');
    const seeded = await seedPair();
    await insertSharedKid(seeded, start, end);
    const ask = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: seeded.familyId,
      now: askedAt,
      fetch: ask.fetch,
    });
    const pass = await db.database
      .select({
        subjectKey: schema.linqPollOptions.subjectKey,
        choiceKind: schema.linqPollOptions.choiceKind,
        choiceValue: schema.linqPollOptions.choiceValue,
        optionText: schema.linqPollOptions.optionText,
      })
      .from(schema.linqPollOptions)
      .where(eq(schema.linqPollOptions.optionText, "We'll figure it out"));
    const option = pass[0];
    expect(option?.choiceKind).toBe('figure_it_out');
    const vote = await recordLogisticsVote(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.primaryUserId,
      subjectKey: option?.subjectKey ?? '',
      pollKind: 'who_takes',
      choiceKind: option?.choiceKind ?? null,
      choiceValue: option?.choiceValue ?? null,
      optionText: option?.optionText ?? '',
      now: askedAt,
    });
    expect(vote).toBe('passed');
    const live = await db.database
      .select({ id: schema.familyMemoryFacts.id })
      .from(schema.familyMemoryFacts)
      .where(
        and(
          eq(schema.familyMemoryFacts.familyId, seeded.familyId),
          eq(schema.familyMemoryFacts.factType, 'logistic'),
          isNull(schema.familyMemoryFacts.validUntil),
        ),
      );
    expect(live).toEqual([]);
    await db.database
      .update(schema.channelMessages)
      .set({ createdAt: askedAt })
      .where(eq(schema.channelMessages.familyId, seeded.familyId));
    const again = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: seeded.familyId,
      now: new Date(askedAt.getTime() + 60 * 60 * 1000),
      fetch: again.fetch,
    });
    expect(again.texts().join('\n')).not.toContain("Who's taking");
    expect(again.pollOptions()).toEqual([]);
    const evening = pollWire();
    await narrateHouseholdCalendar(db.database, {
      familyId: seeded.familyId,
      now: HANDOFF_AT,
      fetch: evening.fetch,
    });
    expect(evening.texts().join('\n')).not.toContain('Tomorrow:');
  });
});

async function insertSharedKid(
  seeded: {
    familyId: string;
    primaryUserId: string;
    coparentUserId: string;
    primaryIntegrationId: string;
    coparentIntegrationId: string;
  },
  start: Date,
  end: Date,
): Promise<void> {
  await db.database.insert(schema.parentCalendarBlocks).values([
    {
      integrationId: seeded.primaryIntegrationId,
      eventId: 'gym-a',
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      startAt: start,
      endAt: end,
      kidRelated: true,
      title: 'Maya gymnastics',
      calendarStanding: 'organizer',
      status: 'confirmed',
      updatedStamp: 'stamp-a',
    },
    {
      integrationId: seeded.coparentIntegrationId,
      eventId: 'gym-b',
      familyId: seeded.familyId,
      userId: seeded.coparentUserId,
      startAt: start,
      endAt: end,
      kidRelated: true,
      title: 'Maya gymnastics',
      calendarStanding: 'organizer',
      status: 'confirmed',
      updatedStamp: 'stamp-b',
    },
  ]);
}

function pollWire(): {
  fetch: typeof fetch;
  texts: () => string[];
  pollOptions: () => string[];
  urls: () => string[];
} {
  const texts: string[] = [];
  const pollOptions: string[] = [];
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const read = chatRead(url, init);
    if (read) return read;
    urls.push(String(url));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const message = body?.message as { parts?: { type?: string; value?: string }[] } | undefined;
    for (const part of message?.parts ?? []) {
      if (part.type === 'text' && part.value) texts.push(part.value);
    }
    const poll = body?.poll as { options?: { text?: string }[] } | undefined;
    const options = poll?.options ?? [];
    if (options.length > 0) {
      for (const option of options) {
        if (option.text) pollOptions.push(option.text);
      }
      return new Response(
        JSON.stringify({
          message_id: `poll-${pollOptions.length}`,
          poll: {
            options: options.map((option, index) => ({
              option_id: `opt-${pollOptions.length}-${index}`,
              text: option.text,
            })),
          },
        }),
        { status: 202 },
      );
    }
    return new Response(JSON.stringify({ message: { id: `m-${texts.length}` } }), { status: 201 });
  });
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    texts: () => texts,
    pollOptions: () => pollOptions,
    urls: () => urls,
  };
}

describe("someone else's event in the household group (VIL-651)", () => {
  /** Someone else's words, naming the child, that must never reach the group. */
  const STRANGER_TITLE = 'Maya pickup moved, Ms. Vale collects at the north gate';
  const STRANGER_WORDS = ['north gate', 'Vale', 'collects', 'moved'];

  async function sweepOnce(
    seeded: Awaited<ReturnType<typeof seedPair>>,
    changes: CalendarChange[],
  ): Promise<string> {
    const wire = linqFetch();
    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes,
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
    return wire.texts();
  }

  async function storedBlock(eventId: string) {
    const [row] = await db.database
      .select({
        title: schema.parentCalendarBlocks.title,
        kidRelated: schema.parentCalendarBlocks.kidRelated,
        standing: schema.parentCalendarBlocks.calendarStanding,
        childId: schema.parentCalendarBlocks.childId,
        announcedAt: schema.parentCalendarBlocks.announcedAt,
      })
      .from(schema.parentCalendarBlocks)
      .where(eq(schema.parentCalendarBlocks.eventId, eventId));
    return row;
  }

  async function childId(familyId: string, name: string): Promise<string> {
    const [row] = await db.database
      .select({ id: schema.children.id })
      .from(schema.children)
      .where(and(eq(schema.children.familyId, familyId), eq(schema.children.name, name)));
    return row?.id as string;
  }

  it('announces an accepted invite by its kid, day and time, and stores none of its title', async () => {
    const seeded = await seedPair();
    const texts = await sweepOnce(seeded, [
      change({ eventId: 'pickup', title: STRANGER_TITLE, standing: 'accepted' }),
    ]);
    expect(texts).toContain('Heads up:');
    expect(texts).toContain('Maya');
    for (const words of STRANGER_WORDS) expect(texts).not.toContain(words);
    expect(await storedBlock('pickup')).toEqual({
      title: null,
      kidRelated: true,
      standing: 'accepted',
      childId: await childId(seeded.familyId, 'Maya'),
      announcedAt: DAY,
    });
  });

  it('says nothing about an unanswered invite, and announces it once the parent accepts', async () => {
    const seeded = await seedPair();
    const invited = change({ eventId: 'pickup', title: STRANGER_TITLE, standing: 'invited' });
    expect(await sweepOnce(seeded, [invited])).toBe('[]');
    expect(await storedBlock('pickup')).toMatchObject({
      title: null,
      kidRelated: true,
      standing: 'invited',
      announcedAt: null,
    });
    const accepted = await sweepOnce(seeded, [
      { ...invited, updated: 'stamp-2', standing: 'accepted' },
    ]);
    expect(accepted).toContain('Maya');
    for (const words of STRANGER_WORDS) expect(accepted).not.toContain(words);
  });

  it.each(['own', 'organizer'] as const)(
    "keeps and speaks the title of the parent's %s kid event",
    async (standing) => {
      const seeded = await seedPair();
      const texts = await sweepOnce(seeded, [
        change({ eventId: 'gym', title: 'Maya gymnastics', standing }),
      ]);
      expect(texts).toContain('gymnastics');
      expect(await storedBlock('gym')).toMatchObject({
        title: 'Maya gymnastics',
        kidRelated: true,
        standing,
        childId: await childId(seeded.familyId, 'Maya'),
      });
    },
  );

  it('treats an event the parent organized but let the guests edit as accepted', async () => {
    const seeded = await seedPair();
    const standing = calendarStandingOf({ organizer: { self: true }, guestsCanModify: true });
    const texts = await sweepOnce(seeded, [
      change({ eventId: 'pickup', title: STRANGER_TITLE, standing }),
    ]);
    expect(texts).toContain('Maya');
    for (const words of STRANGER_WORDS) expect(texts).not.toContain(words);
    expect(await storedBlock('pickup')).toMatchObject({ title: null, standing: 'accepted' });
  });

  it('speaks a titled row stored before standing was kept without its title', async () => {
    const seeded = await seedPair();
    await db.database.insert(schema.parentCalendarBlocks).values({
      integrationId: seeded.primaryIntegrationId,
      eventId: 'legacy',
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      startAt: new Date('2026-09-25T19:00:00.000Z'),
      endAt: new Date('2026-09-25T20:00:00.000Z'),
      kidRelated: true,
      title: STRANGER_TITLE,
      status: 'confirmed',
      updatedStamp: 'stamp-legacy',
    });
    const wire = linqFetch();
    await narrateHouseholdCalendar(db.database, {
      familyId: seeded.familyId,
      now: DAY,
      fetch: wire.fetch,
    });
    expect(wire.texts()).toContain('Heads up:');
    expect(wire.texts()).toContain('Maya');
    for (const words of STRANGER_WORDS) expect(wire.texts()).not.toContain(words);
    expect(await storedBlock('legacy')).toMatchObject({ title: STRANGER_TITLE });
  });

  it("never names a teenager from someone else's invite", async () => {
    const seeded = await seedPair();
    await db.database.insert(schema.children).values({
      familyId: seeded.familyId,
      name: 'Rowan',
      dateOfBirth: '2010-02-01',
    });
    const texts = await sweepOnce(seeded, [
      change({ eventId: 'teen', title: 'Rowan practice moved', standing: 'accepted' }),
    ]);
    expect(texts).toBe('[]');
    expect(await storedBlock('teen')).toMatchObject({
      title: null,
      kidRelated: false,
      childId: null,
    });
  });

  it("never announces someone else's invite that names a teenager beside a younger sibling", async () => {
    const seeded = await seedPair();
    await db.database.insert(schema.children).values({
      familyId: seeded.familyId,
      name: 'Jo',
      dateOfBirth: '2010-02-01',
    });
    const texts = await sweepOnce(seeded, [
      change({ eventId: 'both', title: 'Maya and Jo swim', standing: 'accepted' }),
    ]);
    expect(texts).toBe('[]');
    expect(await storedBlock('both')).toMatchObject({
      title: null,
      kidRelated: false,
      childId: null,
    });
  });

  it("still announces a younger sibling's accepted invite when the family has a teenager", async () => {
    const seeded = await seedPair();
    await db.database.insert(schema.children).values({
      familyId: seeded.familyId,
      name: 'Jo',
      dateOfBirth: '2010-02-01',
    });
    const texts = await sweepOnce(seeded, [
      change({ eventId: 'pickup', title: STRANGER_TITLE, standing: 'accepted' }),
    ]);
    expect(texts).toContain('Heads up:');
    expect(texts).toContain('Maya');
    for (const words of STRANGER_WORDS) expect(texts).not.toContain(words);
    expect(await storedBlock('pickup')).toMatchObject({
      title: null,
      kidRelated: true,
      childId: await childId(seeded.familyId, 'Maya'),
    });
  });

  it('migration 0222 applies a second time over itself', async () => {
    await expect(
      db.applyMigration('0222_parent_calendar_blocks_standing.sql'),
    ).resolves.toBeUndefined();
    const result = await db.client.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_name = 'parent_calendar_blocks'
          and column_name in ('calendar_standing', 'child_id')
        order by column_name`,
    );
    expect(result.rows.map((r) => r.column_name)).toEqual(['calendar_standing', 'child_id']);
  });
});

describe("the connector sweep's group notice under the calendar_alert lane", () => {
  async function sweep(seeded: Awaited<ReturnType<typeof seedPair>>) {
    vi.useFakeTimers({ toFake: ['Date'], now: DAY });
    try {
      const deps = connectorSyncDeps(
        db.database,
        {} as PgBoss,
        stubbedCalendarJudge(DAY).client,
      ).buildDeps();
      return await deps.alertCalendarChanges({
        connection: {
          id: seeded.primaryIntegrationId,
          familyId: seeded.familyId,
          userId: seeded.primaryUserId,
          provider: 'gcal',
          providerMetadata: {},
          tokens: { accessToken: 'ya29.test' },
        },
        seeding: false,
        changes: [change({ eventId: 'gym', title: 'Maya gymnastics' })],
      });
    } finally {
      vi.useRealTimers();
    }
  }

  async function groupNotices(familyId: string) {
    return db.database
      .select({ templateKey: schema.channelMessages.templateKey })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
  }

  it('remembers the change but sends no group notice while the lane is off', async () => {
    const seeded = await seedPair();
    const wire = groupWire();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await sweep(seeded);
    expect(wire.linqUrls()).toEqual([]);
    expect(await groupNotices(seeded.familyId)).toEqual([]);
    const [block] = await db.database
      .select({
        title: schema.parentCalendarBlocks.title,
        kidRelated: schema.parentCalendarBlocks.kidRelated,
        announcedAt: schema.parentCalendarBlocks.announcedAt,
      })
      .from(schema.parentCalendarBlocks)
      .where(eq(schema.parentCalendarBlocks.eventId, 'gym'));
    expect(block).toEqual({ title: 'Maya gymnastics', kidRelated: true, announcedAt: null });
    expect(info).toHaveBeenCalledWith(
      { integrationId: seeded.primaryIntegrationId, groupNotice: 'lane_off' },
      'household calendar: calendar_alert lane off, notice skipped',
    );
  });

  it('sends the group notice once the lane is exactly true', async () => {
    vi.stubEnv('CALENDAR_ALERT_ENABLED', 'true');
    const seeded = await seedPair();
    const wire = groupWire();
    await sweep(seeded);
    expect(wire.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(await groupNotices(seeded.familyId)).toEqual([{ templateKey: 'linq:group_kid_event' }]);
  });
});

describe('the group notice on the send receipt', () => {
  beforeEach(() => {
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
    vi.stubEnv('FAMILY_SCOPED_SEND_KEYS_ENABLED', 'true');
    vi.stubEnv('PROACTIVE_CADENCE', 'off');
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', '');
    vi.stubEnv('LINQ_POLLS', '');
    vi.stubEnv('LINQ_GROUP_CONFLICT_ALERTS_ENABLED', '');
    vi.stubEnv('CROSS_PARENT_CLASH_ENABLED', '');
  });

  /** Linq over a stubbed fetch. `answers` are used in order, and the last one repeats. */
  function linq(...answers: Array<'ok' | 'dies' | 'garbage' | number>) {
    const posted: Array<{ idempotencyKey: string; text: string }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const read = chatRead(url, init);
      if (read) return read;
      const body = JSON.parse(String(init?.body)) as {
        message: { idempotency_key: string; parts: Array<{ value: string }> };
      };
      const answer = answers[Math.min(posted.length, answers.length - 1)];
      posted.push({
        idempotencyKey: body.message.idempotency_key,
        text: body.message.parts[0]?.value ?? '',
      });
      if (answer === 'dies') return new Promise<Response>(() => {});
      if (typeof answer === 'number') {
        return Response.json({ error: { code: answer } }, { status: answer });
      }
      return Response.json({ message: { id: `accepted-${posted.length}` } }, { status: 200 });
    }) as unknown as typeof fetch;
    return { fetch: fetchImpl, posted };
  }

  type Seeded = Awaited<ReturnType<typeof seedPair>>;
  function sweep(
    seeded: Seeded,
    wire: { fetch: typeof fetch },
    eventIds = ['gym'],
    title = 'Maya gymnastics',
  ) {
    return rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: eventIds.map((eventId) => change({ eventId, title })),
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: DAY,
      fetch: wire.fetch,
    });
  }

  async function notices() {
    return db.database
      .select({
        status: schema.channelMessages.status,
        errorCode: schema.channelMessages.errorCode,
        sentAt: schema.channelMessages.sentAt,
        providerMessageId: schema.channelMessages.providerMessageId,
      })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.direction, 'out'));
  }

  async function announced(eventId = 'gym') {
    const [block] = await db.database
      .select({ at: schema.parentCalendarBlocks.announcedAt })
      .from(schema.parentCalendarBlocks)
      .where(eq(schema.parentCalendarBlocks.eventId, eventId));
    return block?.at != null;
  }

  async function sentAudits() {
    const rows = await db.database
      .select({ actor: schema.auditLog.actor, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'calendar_alert_sent'));
    return rows;
  }

  const minutesBefore = (at: Date, minutes: number) => new Date(at.getTime() - minutes * 60_000);

  /** A sweep whose process died mid-send, its claim made `minutes` before the next one. */
  async function crash(seeded: Seeded, minutes = 15) {
    const dying = linq('dies');
    void sweep(seeded, dying);
    await vi.waitFor(() => expect(dying.posted).toHaveLength(1));
    await db.database
      .update(schema.channelMessages)
      .set({ createdAt: minutesBefore(DAY, minutes) })
      .where(eq(schema.channelMessages.direction, 'out'));
    return dying;
  }

  it('a process that dies mid-send leaves nothing sent, and the next sweep sends it once', async () => {
    const seeded = await seedPair();
    const dying = await crash(seeded);
    expect(await notices()).toEqual([
      { status: 'failed', errorCode: 'send_in_flight', sentAt: null, providerMessageId: null },
    ]);
    expect(await announced()).toBe(false);

    const next = linq('ok');
    await sweep(seeded, next);

    expect(next.posted.map((post) => post.idempotencyKey)).toEqual([
      dying.posted[0]?.idempotencyKey,
    ]);
    expect(await notices()).toEqual([
      { status: 'sent', errorCode: null, sentAt: DAY, providerMessageId: 'accepted-1' },
    ]);
    expect(await announced()).toBe(true);

    await sweep(seeded, next);
    expect(next.posted).toHaveLength(1);
  });

  it('a sweep that finds the notice still in flight sends nothing', async () => {
    const seeded = await seedPair();
    await crash(seeded, 1);
    const second = linq('ok');
    await sweep(seeded, second);
    expect(second.posted).toEqual([]);
    expect(await notices()).toMatchObject([{ status: 'failed', errorCode: 'send_in_flight' }]);
  });

  for (const status of [503, 408, 409, 425]) {
    it(`after an unclear answer (${status}) it pages and no later sweep says it again`, async () => {
      const seeded = await seedPair();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const wire = linq(status, 'ok');
      await sweep(seeded, wire);
      expect(await notices()).toMatchObject([
        { status: 'failed', errorCode: `unconfirmed:${status}`, sentAt: null },
      ]);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ page: 'parent_send_unsent', reason: 'not_confirmed' }),
        expect.any(String),
      );

      await sweep(seeded, wire);
      expect(wire.posted).toHaveLength(1);

      // News that joins it makes a new notice, which must carry only the new event.
      await sweep(seeded, wire, ['gym', 'swim']);
      expect(wire.posted).toHaveLength(2);
      expect(wire.posted[1]?.text.match(/gymnastics/g)).toHaveLength(1);
    });
  }

  it('after a certain refusal it pages, and the same notice is not sent again', async () => {
    const seeded = await seedPair();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const wire = linq(400, 'ok');
    await sweep(seeded, wire);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ page: 'parent_send_unsent', reason: 'send_refused' }),
      expect.any(String),
    );
    await sweep(seeded, wire);
    expect(wire.posted).toHaveLength(1);
    expect(await notices()).toMatchObject([{ status: 'failed', errorCode: '400' }]);
  });

  it('a crash and then a refusal may have landed, so no later notice repeats its event', async () => {
    const seeded = await seedPair();
    await crash(seeded);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const wire = linq(400, 'ok');
    await sweep(seeded, wire);
    expect(await notices()).toMatchObject([{ status: 'failed', errorCode: 'unconfirmed:400' }]);
    expect(await announced()).toBe(true);

    await sweep(seeded, wire, ['gym', 'swim']);
    expect(wire.posted).toHaveLength(2);
    expect(wire.posted[1]?.text.match(/gymnastics/g)).toHaveLength(1);
  });

  async function garbledAudits() {
    return db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'channel_text_garbled'));
  }

  const GARBLED_TITLE = 'Maya gymnastics \u{FFFD}\u{FFFD}\u{FFFD}';

  for (const { title, posts, held } of [
    { title: GARBLED_TITLE, posts: 0, held: 1 },
    { title: 'Maya gymnastics', posts: 1, held: 0 },
  ]) {
    it(`two sweeps of one notice end it: ${held ? 'garbled, held once' : 'control, sent once'}`, async () => {
      const seeded = await seedPair();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const wire = linq('ok');
      await sweep(seeded, wire, ['gym'], title);
      await sweep(seeded, wire, ['gym'], title);

      expect(wire.posted).toHaveLength(posts);
      expect(await notices()).toMatchObject([
        held ? { status: 'failed', errorCode: 'garbled_text', sentAt: null } : { status: 'sent' },
      ]);
      expect(await garbledAudits()).toHaveLength(held);
      const pages = error.mock.calls.filter(([line]) => line?.page === 'parent_send_unsent');
      expect(pages.map(([line]) => line.reason)).toEqual(held ? ['garbled'] : []);
    });
  }

  it('a crash and then a garbled retry ends the notice as one that may have landed', async () => {
    const seeded = await seedPair();
    await crash(seeded);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const wire = linq('ok');
    await sweep(seeded, wire, ['gym'], GARBLED_TITLE);
    await sweep(seeded, wire, ['gym'], GARBLED_TITLE);
    expect(wire.posted).toEqual([]);
    expect(await notices()).toMatchObject([
      { status: 'failed', errorCode: 'unconfirmed:garbled_text' },
    ]);
    expect(await garbledAudits()).toHaveLength(1);
    expect(await announced()).toBe(true);
  });

  it('a notice Linq was never asked to send is sent once Linq is there', async () => {
    const seeded = await seedPair();
    const wire = linq('ok');
    vi.stubEnv('LINQ_API_KEY', '');
    await sweep(seeded, wire);
    expect(wire.posted).toEqual([]);

    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    await sweep(seeded, wire);
    expect(wire.posted).toHaveLength(1);
  });

  it('a notice the door before this one left failed is not sent again', async () => {
    const seeded = await seedPair();
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', '');
    await sweep(seeded, linq(503));
    expect(await notices()).toMatchObject([{ status: 'failed', errorCode: '503' }]);

    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
    const wire = linq('ok');
    await sweep(seeded, wire);
    expect(wire.posted).toEqual([]);
  });

  it('a retry is gated again: one that comes due in quiet hours waits', async () => {
    const seeded = await seedPair();
    await crash(seeded);
    const wire = linq('ok');
    await rememberAndNarrateCalendar(db.database, {
      integrationId: seeded.primaryIntegrationId,
      familyId: seeded.familyId,
      userId: seeded.primaryUserId,
      changes: [],
      seeding: false,
      kidJudge: stubbedCalendarJudge(DAY),
      now: QUIET,
      fetch: wire.fetch,
    });
    expect(wire.posted).toEqual([]);
    expect(await notices()).toMatchObject([{ status: 'failed', errorCode: 'send_in_flight' }]);

    await sweep(seeded, wire);
    expect(wire.posted).toHaveLength(1);
  });

  it('a retry is gated again: one whose parent opted out since is not sent', async () => {
    const seeded = await seedPair();
    await crash(seeded);
    await db.database.update(schema.parentChannels).set({ revokedAt: DAY });
    const wire = linq('ok');
    await sweep(seeded, wire);
    expect(wire.posted).toEqual([]);
  });

  it('control: an ordinary notice records sent on accept, is audited once, and is not sent again', async () => {
    const seeded = await seedPair();
    const wire = linq('ok');
    await sweep(seeded, wire);
    expect(wire.posted).toHaveLength(1);
    expect(await notices()).toEqual([
      { status: 'sent', errorCode: null, sentAt: DAY, providerMessageId: 'accepted-1' },
    ]);
    expect(await sentAudits()).toEqual([{ actor: 'system', after: { kind: 'kid_event' } }]);
    expect(await announced()).toBe(true);

    await sweep(seeded, wire);
    expect(wire.posted).toHaveLength(1);
  });

  it('with the flag off the notice is as it was: claimed as sent, and a crash stops it', async () => {
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', '');
    const seeded = await seedPair();
    await crash(seeded);
    expect(await notices()).toMatchObject([{ status: 'sent', providerMessageId: null }]);
    const wire = linq('ok');
    await sweep(seeded, wire);
    expect(wire.posted).toEqual([]);
  });
});
