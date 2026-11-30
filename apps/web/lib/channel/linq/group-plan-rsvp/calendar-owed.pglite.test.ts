import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { STOP_PENDING_HOLD, placeHold } from '~/lib/channel/intake/opt-out-hold';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { considerGroupExperience } from '../group-experience/inbound';
import { createPostgresGroupExperienceStore } from '../group-experience/store';
import { fakeGroupExperienceComposer } from '../group-experience/voice-fake';
import { leaveFamilyFromSharedGroup, unseatMultiFamilyMember } from '../multi-family';
import {
  considerCalendarTapback,
  considerGroupPlanRsvp,
  considerPrivateCalendarReply,
  retryOwedCalendars,
  settleOwedCalendar,
} from './inbound';
import { createPostgresGroupPlanRsvpStore, listOwedCalendars } from './store';
import type { GroupLineInput } from './voice';
import { fakeGroupPlanRsvpComposer } from './voice-fake';

/**
 * What a time lock owes each household, and who it may say it to. Only `fetch` is stubbed:
 * Linq (which remembers an idempotency key) and Slack. The readers and the composers are
 * the model's ports; nothing here judges their words.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const CHAT = 'chat-owed';
const A_PHONE = '+14375550181';
const B_PHONE = '+14375550182';
const S_PHONE = '+14375550183';
const HALE = '+16465550100';
const SLACK = 'https://hooks.slack.test/ops';
/** 11:00 in Toronto: the retry run is inside its hours for a good while. */
const NOW = new Date('2026-11-14T16:00:00.000Z');
const OLD_START = new Date('2026-11-20T17:00:00.000Z');
const NEW_START = new Date('2026-11-30T17:00:00.000Z');
const THIRD_START = new Date('2026-12-04T17:00:00.000Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const HOUR = 60;

let db: TestDb;
let net: ReturnType<typeof network>;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('VERCEL_ENV', '');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_FROM_E164', HALE);
  vi.stubEnv('OPS_SLACK_WEBHOOK_URL', SLACK);
  vi.stubEnv('LINQ_GROUP_PLAN_RSVP_ENABLED', 'true');
  vi.stubEnv('LINQ_GROUP_PLAN_RSVP_CALENDAR_ENABLED', 'true');
  vi.stubEnv('GROUP_POLLS_ENABLED', 'true');
  vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
  net = network();
  vi.stubGlobal('fetch', net.fetch);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('drop trigger if exists refuse_rows on channel_messages');
  await db.exec('truncate table families, users, rate_limits, opt_out_held_messages cascade');
});

const dm = (phone: string) => `dm-${phone.slice(-4)}`;

type Answer = 'ok' | 'lands_then_500' | 'refuse' | 'lookup_500';

/** Linq and Slack. A reused idempotency key answers with its first message and no bubble. */
function network() {
  const bubbles: { to: string; body: string; key: string; id: string }[] = [];
  const tries: { to: string; key: string | undefined }[] = [];
  const groupLines: string[] = [];
  const pages: string[] = [];
  const byKey = new Map<string, string>();
  const answers = new Map<string, Answer>();
  const state = {
    slack: 'ok' as 'ok' | 'down',
    /** What Slack waits for before it answers. */
    slackHeld: null as Promise<void> | null,
    noThread: new Set<string>(),
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchStub = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === SLACK) {
      await state.slackHeld;
      if (state.slack === 'down') return new Response('no', { status: 500 });
      pages.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return new Response('ok');
    }
    const { pathname, searchParams } = new URL(target);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && pathname.endsWith('/chats')) {
      const to = searchParams.get('to') ?? '';
      if (answers.get(to) === 'lookup_500') return json({ error: { code: 5001 } }, 500);
      return json({ chats: state.noThread.has(to) ? [] : [{ id: dm(to), is_group: false }] });
    }
    if (method === 'GET') {
      return json({
        id: CHAT,
        is_group: true,
        handles: [HALE, A_PHONE, B_PHONE, S_PHONE].map((handle) => ({ handle, is_me: false })),
      });
    }
    const body = JSON.parse(String(init?.body)) as {
      to?: string[];
      message: { parts: { value: string }[]; idempotency_key?: string };
    };
    const text = body.message.parts.map((part) => part.value).join(' ');
    if (pathname.endsWith('/messages')) {
      groupLines.push(text);
      return json({ message: { id: `group-${groupLines.length}` } });
    }
    const to = body.to?.[0] ?? '';
    const key = body.message.idempotency_key;
    tries.push({ to, key });
    const answer = answers.get(to) ?? 'ok';
    if (answer === 'refuse') return json({ error: { code: 1006 } }, 400);
    let id = key ? byKey.get(key) : undefined;
    if (!id) {
      id = `priv-${bubbles.length + 1}`;
      bubbles.push({ to, body: text, key: key ?? 'none', id });
      if (key) byKey.set(key, id);
    }
    if (answer === 'lands_then_500') return json({ error: { code: 5001 } }, 500);
    return json({ chat: { id: dm(to), message: { id } } });
  });
  return {
    fetch: fetchStub as unknown as typeof fetch,
    state,
    answers,
    pages,
    groupLines,
    tries,
    bubbles,
    to: (phone: string, kind?: string) =>
      bubbles.filter((b) => b.to === phone && (!kind || b.body.startsWith(`${kind} `))),
  };
}

async function family(name: string): Promise<string> {
  const [row] = await db.database
    .insert(schema.families)
    .values({ displayName: name, provinceOrState: 'ON', primaryLanguage: 'en' })
    .returning({ id: schema.families.id });
  return row?.id as string;
}

/** A parent with a verified number who texted Hale 1:1 before. */
async function person(
  familyId: string,
  name: string,
  phone: string,
  role: 'primary_parent' | 'co_parent',
) {
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `imessage:${phone}`, name, timezone: 'America/Toronto' })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database.insert(schema.familyMembers).values({ familyId, userId, role });
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
  await db.database.insert(schema.channelMessages).values({
    familyId,
    parentUserId: userId,
    channel: 'imessage',
    direction: 'in',
    category: 'reply',
    status: 'delivered',
    providerChatId: dm(phone),
    inGroup: false,
    sentAt: at(-600),
    createdAt: at(-600),
  });
  return userId;
}

async function joinShared(familyId: string, userId: string, phone: string, chatId = CHAT) {
  const [consent] = await db.database
    .insert(schema.consentRecords)
    .values({
      userId,
      familyId,
      consentType: 'multi_family_group',
      granted: true,
      consentScope: chatId,
      policyVersion: 'test',
    })
    .returning({ id: schema.consentRecords.id });
  await db.database.insert(schema.linqMultiFamilyJoins).values({
    chatId,
    familyId,
    joinedByUserId: userId,
    consentRecordId: consent?.id,
    joinedAt: new Date(),
  });
  await seat(familyId, userId, phone, chatId);
}

async function seat(familyId: string, userId: string, phone: string, chatId = CHAT) {
  await db.database.insert(schema.linqMultiFamilyMembers).values({
    chatId,
    familyId,
    userId,
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    role: 'parent',
    seatedAt: NOW,
  });
}

/** A group two families share: A (parents A and B, who started the plan) and S. */
async function world() {
  const famA = await family('A');
  const a = await person(famA, 'Asha', A_PHONE, 'primary_parent');
  const b = await person(famA, 'Bo', B_PHONE, 'co_parent');
  const famS = await family('S');
  const s = await person(famS, 'Sol', S_PHONE, 'primary_parent');
  await joinShared(famA, a, A_PHONE);
  await seat(famA, b, B_PHONE);
  await joinShared(famS, s, S_PHONE);
  const plan = await createPostgresGroupPlanRsvpStore(db.database).createPlan({
    chatId: CHAT,
    familyId: famA,
    title: 'Saturday picnic',
    startsAt: OLD_START,
    location: 'the park',
    rsvpDeadlineAt: null,
    createdByUserId: a,
    expected: [],
    now: NOW,
  });
  return { famA, a, b, famS, s, plan };
}

type World = Awaited<ReturnType<typeof world>>;
type Composer = ReturnType<typeof fakeGroupPlanRsvpComposer>;

const readerOf = (response: 'yes' | 'no') => ({
  read: async () => ({
    intent: 'rsvp' as const,
    planTitle: null,
    startsAt: null,
    location: null,
    deadline: null,
    response,
    headcount: 1,
    householdLabel: null,
    coversNames: [],
    confidence: 'high' as const,
  }),
});

const okReader = {
  read: async () => ({ decision: 'ok' as const, confidence: 'high' as const }),
};

function ports(now: Date, extra: Record<string, unknown> = {}) {
  vi.setSystemTime(now);
  return {
    database: db.database,
    now,
    reader: readerOf('yes'),
    composer: fakeGroupPlanRsvpComposer(),
    consentReader: okReader,
    ...extra,
  };
}

async function says(
  response: 'yes' | 'no',
  who: { userId: string; phone: string },
  now: Date,
  extra: Record<string, unknown> = {},
) {
  return considerGroupPlanRsvp(ports(now, { reader: readerOf(response), ...extra }), {
    chatId: CHAT,
    senderHandle: who.phone,
    senderUserId: who.userId,
    text: response === 'yes' ? 'we are in' : 'we cannot come',
    tapback: null,
  });
}

async function oks(
  who: { userId: string; phone: string },
  now: Date,
  extra: Record<string, unknown> = {},
) {
  return considerPrivateCalendarReply(ports(now, extra), {
    senderUserId: who.userId,
    senderName: 'Parent',
    chatId: dm(who.phone),
    text: 'a reply in their own 1:1',
  });
}

const readsAs = (
  decision: 'ok' | 'decline' | 'reopen',
  first: () => unknown = () => undefined,
): Record<string, unknown> => ({
  consentReader: {
    read: async () => {
      await first();
      return { decision, confidence: 'high' as const };
    },
  },
});

async function taps(who: { userId: string }, messageId: string | undefined, now: Date) {
  return considerCalendarTapback(ports(now), {
    senderUserId: who.userId,
    senderName: 'Parent',
    messageId: messageId ?? 'none',
    tapback: 'like',
  });
}

/** The group votes on one start. */
async function vote(w: World, now: Date, start = NEW_START) {
  vi.setSystemTime(now);
  await createPostgresGroupExperienceStore(db.database).upsertLive({
    chatId: CHAT,
    familyId: w.famA,
    kind: 'time_poll',
    subjectKey: w.plan.id,
    payload: {
      planId: w.plan.id,
      options: [{ key: 'a', text: start.toISOString() }],
      votes: { [A_PHONE]: 'a' },
    },
    now,
  });
}

/** The group votes on one start and locks it. */
async function lock(
  w: World,
  now: Date,
  start = NEW_START,
  composer: Composer = fakeGroupPlanRsvpComposer(),
) {
  await vote(w, now, start);
  return sayLock(w, now, composer);
}

function sayLock(
  w: World,
  now: Date,
  composer: Composer = fakeGroupPlanRsvpComposer(),
  extra: Partial<Parameters<typeof considerGroupExperience>[0]> = {},
) {
  vi.setSystemTime(now);
  return considerGroupExperience(
    {
      database: db.database,
      now,
      ...extra,
      reader: {
        read: async () => ({
          kind: 'time_lock' as const,
          title: null,
          response: null,
          optionKey: null,
          options: [],
          confidence: 'high' as const,
        }),
      },
      composer: fakeGroupExperienceComposer(),
      calendar: { composer },
    },
    {
      chatId: CHAT,
      senderHandle: A_PHONE,
      senderUserId: w.a,
      senderFamilyId: w.famA,
      coveringFamilyId: w.famA,
      text: 'lock it',
    },
  );
}

/** The hourly group-plan run. */
async function run(now: Date, composer: Composer = fakeGroupPlanRsvpComposer()) {
  vi.setSystemTime(now);
  return retryOwedCalendars({ database: db.database, now, composer });
}

async function consentOf(familyId: string) {
  const [row] = await db.database
    .select()
    .from(schema.linqGroupPlanCalendarConsents)
    .where(eq(schema.linqGroupPlanCalendarConsents.familyId, familyId));
  return row;
}

async function week(familyId: string) {
  const rows = await db.database
    .select({ startsAt: schema.familyEvents.startsAt, deletedAt: schema.familyEvents.deletedAt })
    .from(schema.familyEvents)
    .where(eq(schema.familyEvents.familyId, familyId));
  return rows.filter((row) => row.deletedAt === null).map((row) => row.startsAt.toISOString());
}

async function audits(familyId: string, actionTaken: string) {
  return db.database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(eq(schema.auditLog.familyId, familyId), eq(schema.auditLog.actionTaken, actionTaken)),
    );
}

/** The ledger row this family's ask is claimed on is refused: a real throw. */
async function refuseLedgerRowsOf(familyId: string) {
  await db.exec(`
    create or replace function refuse_rows() returns trigger language plpgsql as $$
    begin
      if new.family_id = '${familyId}' and new.template_key = 'linq:group_plan_calendar_ask' then
        raise exception 'ledger row refused';
      end if;
      return new;
    end $$;
    create trigger refuse_rows before insert on channel_messages
    for each row execute function refuse_rows();
  `);
}
const acceptLedgerRows = () => db.exec('drop trigger if exists refuse_rows on channel_messages');

const page = (failure: string, ref: string | undefined) =>
  `Hale: ops page. site group_plan_calendar_${
    ['given_up', 'no_recipient', 'not_moved'].includes(failure) ? 'over' : 'move'
  }. failure ${failure}. ref ${ref}.`;

const asksFor = (phone: string, day: string) =>
  net.to(phone, 'calendar_ask').filter((line) => line.body.includes(day));

const hung = (): Composer => ({ calls: [], compose: () => new Promise<never>(() => {}) });

describe('a lock owes every household it touched one line, whatever happens to another', () => {
  it('a household whose work throws is paged, then asked once by the next run; the other is asked in the turn', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', A, NOW);
    await says('yes', S, at(1));
    await refuseLedgerRowsOf(w.famA);

    expect(await lock(w, at(2))).toMatchObject({ outcome: 'group_experience_spoken' });
    expect(asksFor(S_PHONE, 'Nov 30')).toHaveLength(1);
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    const owed = await consentOf(w.famA);
    expect(owed).toMatchObject({ status: 'asked', askProviderMessageId: null });
    expect(net.pages).toEqual([page('follow_up_failed', owed?.id)]);

    await acceptLedgerRows();
    await run(at(2 + HOUR));
    await run(at(2 + 2 * HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    expect(asksFor(S_PHONE, 'Nov 30')).toHaveLength(1);
    await taps(A, asksFor(A_PHONE, 'Nov 30')[0]?.id, at(3 + 2 * HOUR));
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
  });

  it('a process that ends inside the follow-up leaves every household to the next run', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', A, NOW);
    await says('yes', S, at(1));
    await oks(S, at(2));
    expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);

    // The lock's composer never answers, which is the process ending mid-send.
    void lock(w, at(3), NEW_START, hung());
    await vi.waitFor(async () => {
      const [row] = await db.database.select().from(schema.linqGroupPlans);
      expect(row?.startsAt?.toISOString()).toBe(NEW_START.toISOString());
    });
    await run(at(3 + HOUR));
    await run(at(3 + 2 * HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
    expect(net.to(S_PHONE, 'calendar_moved')).toHaveLength(1);
    expect(await audits(w.famS, 'linq_group_plan_calendar_moved')).toHaveLength(1);
    // Nothing is owed any more: no day-old debt is left to page about.
    expect(await run(at(4 + 2 * HOUR))).toEqual({ owed: 0 });
  });

  it('a turn still at work is left alone: the run takes a row only once it has stood a while', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    void lock(w, at(3), NEW_START, hung());
    await vi.waitFor(async () => {
      expect(await consentOf(w.famA)).toMatchObject({ askProviderMessageId: null });
    });
    await run(at(4));
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    await run(at(3 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it('two copies of one lock at once ask and move each household once', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    await says('yes', S, at(1));
    await oks(S, at(2));
    await vote(w, at(3));
    await Promise.all([sayLock(w, at(3)), sayLock(w, at(3))]);
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    expect(net.to(S_PHONE, 'calendar_moved')).toHaveLength(1);
  });
});

describe('each line goes out on one Linq key, and is sent only once Linq took it', () => {
  it('an ask Linq took and answered 500 is one bubble: the run repeats its key and the tap on it counts', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    net.answers.set(A_PHONE, 'lands_then_500');
    await lock(w, at(2));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    const unsure = await consentOf(w.famA);
    expect(unsure).toMatchObject({ status: 'asked', askProviderMessageId: null });
    expect(net.pages).toEqual([page('line_unsent', unsure?.id)]);

    net.answers.delete(A_PHONE);
    await run(at(2 + HOUR));
    const asks = asksFor(A_PHONE, 'Nov 30');
    expect(asks).toHaveLength(1);
    const keys = net.tries.filter((t) => t.to === A_PHONE).map((t) => t.key);
    // The first ask, the lock's ask, and its retry on the same key.
    expect(new Set(keys).size).toBe(2);
    expect(keys[1]).toBe(keys[2]);
    expect(keys[1]).toMatch(/^[0-9a-f]{64}$/);
    await taps(A, asks[0]?.id, at(3 + HOUR));
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
  });

  it('a first ask Linq took and answered 500 is kept for the run, on its key', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    net.answers.set(A_PHONE, 'lands_then_500');
    await says('yes', A, NOW);
    net.answers.delete(A_PHONE);
    await says('yes', A, at(1));
    await run(at(HOUR));
    const asks = net.to(A_PHONE, 'calendar_ask');
    expect(asks).toHaveLength(1);
    await taps(A, asks[0]?.id, at(HOUR + 1));
    expect(await week(w.famA)).toEqual([OLD_START.toISOString()]);
  });

  it('an ask that may have landed keeps its place in the thread: a later yes answers what Hale asked after it', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    net.answers.set(A_PHONE, 'lands_then_500');
    await lock(w, at(2));
    const ledger = schema.channelMessages;
    const unsure = and(
      eq(ledger.parentUserId, w.a),
      eq(ledger.templateKey, 'linq:group_plan_calendar_ask'),
      eq(ledger.status, 'failed'),
    );
    // The ledger stamps rows with the database's clock; put both tries on this test's.
    await db.database
      .update(ledger)
      .set({ createdAt: at(1) })
      .where(eq(ledger.direction, 'out'));
    await db.database
      .update(ledger)
      .set({ createdAt: at(2) })
      .where(unsure);
    const laterLine = {
      familyId: w.famA,
      parentUserId: w.a,
      channel: 'imessage' as const,
      direction: 'out' as const,
      category: 'reply' as const,
      providerMessageId: 'later-question',
      providerChatId: dm(A_PHONE),
      status: 'sent' as const,
      sentAt: at(30),
      createdAt: at(30),
    };
    await db.database.insert(ledger).values(laterLine);
    await run(at(2 + HOUR));
    await run(at(2 + 2 * HOUR));
    net.answers.delete(A_PHONE);
    await run(at(2 + 3 * HOUR));
    expect((await consentOf(w.famA))?.askProviderMessageId).toBe(asksFor(A_PHONE, 'Nov 30')[0]?.id);
    expect(await oks(A, at(3 + 3 * HOUR))).toEqual({ handled: false });
    expect(await week(w.famA)).toEqual([]);

    // Positive control: without the later question the same yes is the ask's.
    await db.database.delete(ledger).where(eq(ledger.providerMessageId, 'later-question'));
    await oks(A, at(4 + 3 * HOUR));
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
  });

  it('an ask Linq refused is not recorded as sent, and the run asks again', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    net.answers.set(A_PHONE, 'refuse');
    await lock(w, at(2));
    const rows = await db.database
      .select({
        status: schema.channelMessages.status,
        id: schema.channelMessages.providerMessageId,
      })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.templateKey, 'linq:group_plan_calendar_ask'),
          eq(schema.channelMessages.parentUserId, w.a),
        ),
      );
    expect(rows.filter((row) => row.id === null)).toEqual([{ status: 'failed', id: null }]);
    expect(await audits(w.famA, 'linq_group_plan_calendar_asked')).toHaveLength(1);

    net.answers.delete(A_PHONE);
    await run(at(2 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    expect(await audits(w.famA, 'linq_group_plan_calendar_asked')).toHaveLength(2);
  });

  it('an ask whose record could not be written after Linq took it is recorded by the run, with no second bubble', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    await db.exec(`
      create function refuse_asked() returns trigger language plpgsql as $$
      begin
        if new.action_taken = 'linq_group_plan_calendar_asked' then
          raise exception 'asked audit refused';
        end if;
        return new;
      end $$;
      create trigger refuse_asked before insert on audit_log
      for each row execute function refuse_asked();
    `);
    try {
      await lock(w, at(2));
    } finally {
      await db.exec('drop trigger refuse_asked on audit_log; drop function refuse_asked()');
    }
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    await run(at(2 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    await taps(A, asksFor(A_PHONE, 'Nov 30')[0]?.id, at(3 + HOUR));
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
  });

  it('a moved line Linq took and answered 500 is one bubble, and a later move has a key of its own', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    net.answers.set(S_PHONE, 'lands_then_500');
    await lock(w, at(2));
    net.answers.delete(S_PHONE);
    await run(at(2 + HOUR));
    await run(at(2 + 2 * HOUR));
    expect(net.to(S_PHONE, 'calendar_moved')).toHaveLength(1);

    // Moved away and back: the parent hears each move, the same start twice included.
    await lock(w, at(200), THIRD_START);
    await lock(w, at(210), NEW_START);
    expect(net.to(S_PHONE, 'calendar_moved').map((line) => line.body)).toEqual([
      expect.stringContaining('Nov 30'),
      expect.stringContaining('Dec 4'),
      expect.stringContaining('Nov 30'),
    ]);
    expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
  });

  it('a start locked a second time after another start asks again about it', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    await lock(w, at(2));
    await lock(w, at(3), THIRD_START);
    await lock(w, at(4));
    expect(net.to(A_PHONE, 'calendar_ask').map((line) => line.body)).toEqual([
      expect.stringContaining('Nov 20'),
      expect.stringContaining('Nov 30'),
      expect.stringContaining('Dec 4'),
      expect.stringContaining('Nov 30'),
    ]);
  });

  it('locking the start the plan already has asks nobody again and moves nothing', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    await says('yes', S, at(1));
    await oks(S, at(2));
    await lock(w, at(3), OLD_START);
    expect(net.to(A_PHONE, 'calendar_ask')).toHaveLength(1);
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    // Positive control: the ask that was open still answers.
    await taps({ userId: w.a }, net.to(A_PHONE, 'calendar_ask')[0]?.id, at(4));
    expect(await week(w.famA)).toEqual([OLD_START.toISOString()]);
  });
});

describe('who a line may go to is read as it leaves', () => {
  const leaving = (userId: string) =>
    fakeGroupPlanRsvpComposer({
      body: (input: GroupLineInput) =>
        `${input.kind} x${input.questions === 1 ? '?' : '.'}${leave(userId)}`,
    });
  // The line is written by now; they leave the household before it is sent.
  function leave(userId: string): string {
    pending.push(
      db.database.delete(schema.familyMembers).where(eq(schema.familyMembers.userId, userId)),
    );
    return '';
  }
  const pending: Promise<unknown>[] = [];
  const slowLeaving = (userId: string): Composer => {
    const inner = leaving(userId);
    return {
      calls: inner.calls,
      compose: async (input, options) => {
        const line = await inner.compose(input, options);
        await Promise.all(pending.splice(0));
        return line;
      },
    };
  };

  it('a parent who left the household while the ask was written is not asked; #ops hears the household was not', async () => {
    const w = await world();
    await says('yes', { userId: w.b, phone: B_PHONE }, NOW);
    await lock(w, at(2), NEW_START, slowLeaving(w.b));
    expect(net.to(B_PHONE)).toHaveLength(1);
    expect(net.pages).toEqual([
      expect.stringContaining('group_plan_calendar_over. failure no_recipient.'),
    ]);
    expect(await consentOf(w.famA)).toBeUndefined();
    await run(at(2 + HOUR));
    expect(net.to(B_PHONE)).toHaveLength(1);

    // Positive control: the household's other parent, still here, is asked on their own yes.
    await says('yes', { userId: w.a, phone: A_PHONE }, at(90));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it('a parent who left while the moved line was written hears nothing; the copy still moves', async () => {
    const w = await world();
    const B = { userId: w.b, phone: B_PHONE };
    await says('yes', B, NOW);
    await oks(B, at(1));
    await lock(w, at(2), NEW_START, slowLeaving(w.b));
    expect(net.to(B_PHONE, 'calendar_moved')).toEqual([]);
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
    expect(net.pages).toEqual([
      expect.stringContaining('group_plan_calendar_over. failure no_recipient.'),
    ]);
    await run(at(2 + HOUR));
    expect(net.to(B_PHONE, 'calendar_moved')).toEqual([]);
  });

  it('a parent who left the group chat, or whose 1:1 thread is gone, is not asked', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    await says('yes', { userId: w.s, phone: S_PHONE }, at(1));
    await db.database
      .update(schema.linqMultiFamilyMembers)
      .set({ removedAt: at(2) })
      .where(eq(schema.linqMultiFamilyMembers.userId, w.s));
    net.state.noThread.add(A_PHONE);
    await lock(w, at(3));
    expect(asksFor(S_PHONE, 'Nov 30')).toEqual([]);
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    expect(net.pages).toHaveLength(2);
    expect(net.pages.every((text) => text.includes('failure no_recipient.'))).toBe(true);
  });

  it('a parent who stopped while the line was written is not texted', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    const stopping: Composer = {
      calls: [],
      compose: async () => {
        await db.database
          .update(schema.parentChannels)
          .set({ revokedAt: at(2) })
          .where(eq(schema.parentChannels.userId, w.a));
        return { line: 'calendar_ask late?' };
      },
    };
    await lock(w, at(2), NEW_START, stopping);
    expect(net.to(A_PHONE)).toHaveLength(1);
  });

  /** Asha is asked and drops out; Bo's own yes opens the ask that is owed now. */
  async function bosOwnAsk(answer: Answer | 'ended') {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const B = { userId: w.b, phone: B_PHONE };
    await says('yes', A, NOW);
    await says('no', A, at(1));
    if (answer === 'ended') {
      void says('yes', B, at(2), { composer: hung() });
      await vi.waitFor(async () => expect(await consentOf(w.famA)).toBeDefined());
    } else {
      net.answers.set(B_PHONE, answer);
      await says('yes', B, at(2));
      net.answers.delete(B_PHONE);
    }
    await run(at(HOUR));
    await run(at(2 * HOUR));
    return { ...w, B };
  }

  it('the retry of an ask goes to the parent whose yes it is, never one asked before them', async () => {
    const { famA, B } = await bosOwnAsk('ended');
    expect(net.to(A_PHONE)).toHaveLength(1);
    expect(net.to(B_PHONE)).toHaveLength(1);
    await taps(B, net.to(B_PHONE)[0]?.id, at(3 * HOUR));
    expect(await week(famA)).toEqual([OLD_START.toISOString()]);
  });

  it("one parent's Linq key never carries a line to another's number", async () => {
    await bosOwnAsk('lands_then_500');
    const [first, ...bos] = net.tries;
    expect(first?.to).toBe(A_PHONE);
    expect(bos.map((t) => t.to)).toEqual([B_PHONE, B_PHONE]);
    expect(new Set(bos.map((t) => t.key)).size).toBe(1);
  });

  it('a reopened ask is the parent who reopened it, through a retry and a lock', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const B = { userId: w.b, phone: B_PHONE };
    await says('yes', A, NOW);
    await oks(A, at(1), readsAs('decline'));
    expect(await consentOf(w.famA)).toMatchObject({ status: 'declined' });
    net.answers.set(B_PHONE, 'lands_then_500');
    // More than a day after the first ask: the reopened one has a day of its own.
    await considerPrivateCalendarReply(ports(at(26 * HOUR), readsAs('reopen')), {
      senderUserId: w.b,
      senderName: 'Bo',
      chatId: dm(B_PHONE),
      text: 'put it on after all',
    });
    net.answers.delete(B_PHONE);
    await run(at(27 * HOUR));
    const [, ...after] = net.tries;
    expect(after.map((t) => t.to)).toEqual([B_PHONE, B_PHONE]);
    expect(net.to(B_PHONE)).toHaveLength(1);

    const composer = fakeGroupPlanRsvpComposer();
    await lock(w, at(28 * HOUR), NEW_START, composer);
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    expect(composer.calls.map((call) => call.input.facts)).toEqual([
      expect.objectContaining({ displayName: 'Bo' }),
    ]);
    await taps(B, asksFor(B_PHONE, 'Nov 30')[0]?.id, at(29 * HOUR));
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
  });

  it('a household that said no while the ask was written is not asked', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    const declining: Composer = {
      calls: [],
      compose: async () => {
        await db.database
          .delete(schema.linqGroupPlanCalendarConsents)
          .where(eq(schema.linqGroupPlanCalendarConsents.familyId, w.famA));
        return { line: 'calendar_ask late?' };
      },
    };
    await lock(w, at(2), NEW_START, declining);
    expect(net.to(A_PHONE)).toHaveLength(1);
    expect(net.pages).toEqual([]);
  });

  it('a lock that lands while the first ask is being written: the old start is never asked, the new one is, once', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const slow: Composer = {
      calls: [],
      compose: async (input) => {
        if (input.kind === 'calendar_ask' && input.facts.startsAt?.includes('Nov 20')) {
          await lock(w, at(2));
        }
        return fakeGroupPlanRsvpComposer().compose(input);
      },
    };
    await says('yes', A, at(1), { composer: slow });
    expect(asksFor(A_PHONE, 'Nov 20')).toEqual([]);
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    await run(at(2 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it('a lock that lands while the yes is being read: the ask is about the new start', async () => {
    const w = await world();
    const reader = {
      read: async () => {
        await lock(w, at(2));
        return readerOf('yes').read();
      },
    };
    await says('yes', { userId: w.a, phone: A_PHONE }, at(1), { reader });
    expect(net.to(A_PHONE, 'calendar_ask').map((line) => line.body)).toEqual([
      expect.stringContaining('Nov 30'),
    ]);
  });
});

describe('a line nobody texted for reads what else Hale holds unprompted texts for', () => {
  const whileSolsLineIsWritten = (happens: () => Promise<unknown>): Composer => {
    const inner = fakeGroupPlanRsvpComposer();
    return {
      calls: inner.calls,
      compose: async (input, options) => {
        const line = await inner.compose(input, options);
        if ('displayName' in input.facts && input.facts.displayName === 'Sol') await happens();
        return line;
      },
    };
  };

  const holdSol = async () => {
    await placeHold(db.database, {
      phoneHash: phoneBlindIndex(S_PHONE),
      providerMessageId: 'sols-text',
      heldAt: NOW,
      nextReadAt: NOW,
    });
    await db.database.update(schema.optOutHeldMessages).set({ kind: STOP_PENDING_HOLD });
  };
  const releaseSol = () => db.database.delete(schema.optOutHeldMessages);

  const eraseFamily = (familyId: string, at: Date | null) =>
    db.database
      .update(schema.families)
      .set({ scheduledDeletionAt: at })
      .where(eq(schema.families.id, familyId));

  /** Both households owe a line of this kind after a lock, sent by the turn or by the run. */
  async function owedLines(
    kind: 'calendar_ask' | 'calendar_moved',
    door: 'turn' | 'run',
    happens: (w: World) => Promise<unknown>,
  ) {
    const w = await world();
    const parents = [
      { userId: w.a, phone: A_PHONE },
      { userId: w.s, phone: S_PHONE },
    ];
    for (const parent of parents) {
      await says('yes', parent, NOW);
      if (kind === 'calendar_moved') await oks(parent, at(1));
    }
    const composer = whileSolsLineIsWritten(() => happens(w));
    if (door === 'turn') {
      await lock(w, at(2), NEW_START, composer);
    } else {
      await lock(w, at(2), NEW_START, fakeGroupPlanRsvpComposer({ fail: true }));
      net.pages.length = 0;
      await run(at(2 + HOUR), composer);
    }
    const lines = (phone: string) =>
      net
        .to(phone, kind)
        .filter((line) => kind === 'calendar_moved' || line.body.includes('Nov 30'));
    expect(composer.calls.filter((call) => call.input.kind === kind)).toHaveLength(2);
    // Positive control: the same line, to the household nothing happened to.
    expect(lines(A_PHONE)).toHaveLength(1);
    return { ...w, lines };
  }

  const everyLine = [
    ['calendar_ask', 'turn'],
    ['calendar_ask', 'run'],
    ['calendar_moved', 'turn'],
    ['calendar_moved', 'run'],
  ] as const;

  it.each(everyLine)(
    'a parent whose stop is not recorded yet is not sent the %s by the %s: no page, and it goes once the hold is off',
    async (kind, door) => {
      const { famS, lines } = await owedLines(kind, door, holdSol);
      expect(lines(S_PHONE)).toEqual([]);
      const { id } = (await consentOf(famS)) ?? {};
      await run(at(2 + 2 * HOUR));
      expect(lines(S_PHONE)).toEqual([]);
      expect(net.pages).toEqual([]);
      expect(await week(famS)).toEqual(kind === 'calendar_moved' ? [NEW_START.toISOString()] : []);

      await releaseSol();
      await run(at(2 + 3 * HOUR));
      await run(at(2 + 4 * HOUR));
      expect(lines(S_PHONE)).toHaveLength(1);
      expect(await consentOf(famS)).toMatchObject({ id });
      expect(lines(A_PHONE)).toHaveLength(1);
    },
  );

  it('a hold that outlasts the day ends with the debt', async () => {
    const { famS, lines } = await owedLines('calendar_ask', 'turn', holdSol);
    const { id } = (await consentOf(famS)) ?? {};
    for (let hour = 1; hour < 24; hour += 1) await run(at(2 + hour * HOUR));
    expect(net.pages).toEqual([]);
    expect(await consentOf(famS)).toMatchObject({ id });
    await run(at(2 + 24 * HOUR));
    expect(net.pages).toEqual([page('given_up', id)]);
    expect(await consentOf(famS)).toBeUndefined();
    await releaseSol();
    await run(at(2 + 25 * HOUR));
    expect(lines(S_PHONE)).toEqual([]);
  });

  it('a held parent still hears the line that answers their own message', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await holdSol();
    await says('yes', S, NOW);
    expect(net.to(S_PHONE, 'calendar_ask')).toHaveLength(1);
    await oks(S, at(1), readsAs('decline'));
    await oks(S, at(2), readsAs('reopen'));
    expect(net.to(S_PHONE, 'calendar_ask')).toHaveLength(2);
    await oks(S, at(3));
    expect(net.to(S_PHONE, 'calendar_written')).toHaveLength(1);
    await says('no', S, at(4));
    expect(net.to(S_PHONE, 'calendar_removed')).toHaveLength(1);
  });

  it.each(everyLine)(
    'a family that asked to be erased is not sent the %s by the %s: the debt is over, and nobody is paged',
    async (kind, door) => {
      const { famS, lines } = await owedLines(kind, door, (w) => eraseFamily(w.famS, at(60_000)));
      expect(lines(S_PHONE)).toEqual([]);
      const reasons = (await audits(famS, 'linq_group_plan_calendar_withdrawn')).map(
        (row) => (row.after as { reason: string }).reason,
      );
      if (kind === 'calendar_ask') {
        expect(await consentOf(famS)).toBeUndefined();
        expect(reasons).toEqual(['plan_changed', 'erasure_scheduled']);
      } else {
        expect(await consentOf(famS)).toMatchObject({ status: 'written' });
        expect((await consentOf(famS))?.decidedAt).not.toBeNull();
        expect(await week(famS)).toEqual([NEW_START.toISOString()]);
        expect(await audits(famS, 'linq_group_plan_calendar_moved')).toHaveLength(1);
      }
      // It is over, not waiting: an erasure taken back does not bring the line.
      await eraseFamily(famS, null);
      await run(at(2 + 2 * HOUR));
      expect(lines(S_PHONE)).toEqual([]);
      expect(net.pages).toEqual([]);
    },
  );

  it('paused sends hold the lines after a lock; the copy still moves', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', A, NOW);
    await says('yes', S, NOW);
    await oks(S, at(1));
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    await lock(w, at(2));
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(net.pages).toEqual([]);
    expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
    await run(at(2 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    expect(net.to(S_PHONE, 'calendar_moved')).toHaveLength(1);
  });
});

describe('an answer is to the ask it was read against', () => {
  async function declinedWhile(composer: Composer) {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    const locking = async () => {
      const locked = lock(w, at(2), NEW_START, composer);
      await vi.waitFor(async () => {
        const [row] = await db.database.select().from(schema.linqGroupPlans);
        expect(row?.startsAt?.toISOString()).toBe(NEW_START.toISOString());
      });
      if (composer !== ended) await locked;
    };
    const said = await oks(A, at(1), readsAs('decline', locking));
    expect(said).toMatchObject({ outcome: 'group_plan_calendar_unwritten' });
    expect(await audits(w.famA, 'linq_group_plan_calendar_declined')).toEqual([]);
    return { w, A };
  }
  const ended = hung();

  it('a no to the old start, read while a lock landed, leaves the new ask to be answered', async () => {
    const { w, A } = await declinedWhile(fakeGroupPlanRsvpComposer());
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
    await taps(A, asksFor(A_PHONE, 'Nov 30')[0]?.id, at(3));
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
  });

  it('a no to the old start, read while a lock landed and its process ended, leaves the new ask owed', async () => {
    const { w } = await declinedWhile(ended);
    expect(await consentOf(w.famA)).toMatchObject({ status: 'asked' });
    await run(at(2 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it('a no to the ask that stands is that no, once', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    expect(await oks(A, at(1), readsAs('decline'))).toMatchObject({
      outcome: 'group_plan_calendar_declined',
    });
    expect(await audits(w.famA, 'linq_group_plan_calendar_declined')).toHaveLength(1);
    await lock(w, at(2));
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
  });

  it("an OK read while the household's other parent said no to that ask writes nothing", async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    const ask = net.to(A_PHONE, 'calendar_ask')[0]?.id;
    const coParentDeclines = () =>
      considerCalendarTapback(ports(at(1)), {
        senderUserId: w.b,
        senderName: 'Bo',
        messageId: ask ?? 'none',
        tapback: 'dislike',
      });
    expect(await oks(A, at(1), readsAs('ok', coParentDeclines))).toMatchObject({
      outcome: 'group_plan_calendar_unwritten',
    });
    expect(await consentOf(w.famA)).toMatchObject({ status: 'declined' });
    expect(await week(w.famA)).toEqual([]);
    expect(await audits(w.famA, 'linq_group_plan_calendar_written')).toEqual([]);
    expect(await audits(w.famA, 'linq_group_plan_calendar_declined')).toHaveLength(1);
    // Positive control: with no such no, the same reply writes it.
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, at(2));
    await oks(
      S,
      at(3),
      readsAs('ok', async () => undefined),
    );
    expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);
  });

  it('a no read while that ask was answered OK changes nothing: the copy stays and a lock moves it', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    const okCommits = () => taps(A, net.to(A_PHONE, 'calendar_ask')[0]?.id, at(1));
    expect(await oks(A, at(1), readsAs('decline', okCommits))).toMatchObject({
      outcome: 'group_plan_calendar_unwritten',
    });
    expect(await consentOf(w.famA)).toMatchObject({ status: 'written' });
    expect(await audits(w.famA, 'linq_group_plan_calendar_declined')).toEqual([]);
    expect(await week(w.famA)).toEqual([OLD_START.toISOString()]);
    await lock(w, at(2));
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
  });

  it.each([
    ['and said no again', true],
    ['(control: nobody else did)', false],
  ])(
    'a reopen chosen among two noes, while the other parent reopened it %s',
    async (_what, raced) => {
      const w = await world();
      const A = { userId: w.a, phone: A_PHONE };
      const B = { userId: w.b, phone: B_PHONE };
      await says('yes', A, NOW);
      await oks(A, at(1), readsAs('decline'));
      const other = 'chat-owed-other';
      await joinShared(w.famA, w.a, A_PHONE, other);
      const otherPlan = await createPostgresGroupPlanRsvpStore(db.database).createPlan({
        chatId: other,
        familyId: w.famA,
        title: 'Another plan',
        startsAt: OLD_START,
        location: null,
        rsvpDeadlineAt: null,
        createdByUserId: w.a,
        expected: [],
        now: NOW,
      });
      await db.database.insert(schema.linqGroupPlanCalendarConsents).values({
        planId: otherPlan.id,
        familyId: w.famA,
        memberKey: phoneBlindIndex(A_PHONE),
        displayName: 'Parent',
        status: 'declined',
        askedAt: NOW,
        decidedAt: NOW,
      });
      const bosTurn = async () => {
        await oks(B, at(2), readsAs('reopen'));
        await oks(B, at(3), readsAs('decline'));
      };
      const titles: string[] = [];
      const reopensThePicnic = {
        read: async ({ ask }: { ask: { title: string } }) => {
          titles.push(ask.title);
          const picnic = ask.title === 'Saturday picnic';
          if (picnic && raced) await bosTurn();
          const decision = picnic ? ('reopen' as const) : ('not_this' as const);
          return { decision, confidence: 'high' as const };
        },
      };
      const said = await oks(A, at(4), { consentReader: reopensThePicnic });
      expect(titles.sort()).toEqual(['Another plan', 'Saturday picnic']);
      expect(said).toMatchObject({ handled: !raced });
      expect(net.to(B_PHONE, 'calendar_ask')).toHaveLength(raced ? 1 : 0);
      expect(net.to(A_PHONE, 'calendar_ask')).toHaveLength(raced ? 1 : 2);
    },
  );

  it('a reopen of a no that another parent already reopened and answered asks nobody again', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const B = { userId: w.b, phone: B_PHONE };
    await says('yes', A, NOW);
    await oks(A, at(1), readsAs('decline'));
    const bosTurn = async () => {
      await oks(B, at(2), readsAs('reopen'));
      await oks(B, at(3), readsAs('decline'));
    };
    expect(await oks(A, at(2), readsAs('reopen', bosTurn))).toEqual({ handled: false });
    expect(net.to(B_PHONE)).toHaveLength(1);
    expect(net.to(A_PHONE)).toHaveLength(1);
    expect(await consentOf(w.famA)).toMatchObject({ status: 'declined' });
  });

  it('a reopened ask Linq refuses is the no again, and the next reopen asks', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    await oks(A, at(1), readsAs('decline'));
    net.answers.set(A_PHONE, 'refuse');
    await oks(A, at(2), readsAs('reopen'));
    expect(await consentOf(w.famA)).toMatchObject({ status: 'declined' });
    net.answers.delete(A_PHONE);
    await run(at(HOUR));
    expect(net.to(A_PHONE)).toHaveLength(1);
    await oks(A, at(HOUR + 1), readsAs('reopen'));
    expect(net.to(A_PHONE)).toHaveLength(2);
  });

  /** Plans held as strongly as `share` by the transaction that is about to run `statement`. */
  function plansHeldBefore(statement: RegExp): string[][] {
    const held: string[][] = [];
    const real = db.client.transaction.bind(db.client);
    vi.spyOn(db.client, 'transaction').mockImplementation((run) =>
      real((tx) => {
        const query = tx.query.bind(tx);
        tx.query = (async (text: string, ...rest: unknown[]) => {
          if (statement.test(text)) {
            await query('savepoint look');
            await query('select id from linq_group_plans for share');
            const { rows } = await query<{ id: string }>(
              'select id from linq_group_plans where xmax = pg_current_xact_id()::xid order by id',
            );
            await query('rollback to savepoint look');
            held.push(rows.map(({ id }) => id));
          }
          return (query as (...args: unknown[]) => unknown)(text, ...rest);
        }) as typeof tx.query;
        return run(tx);
      }),
    );
    return held;
  }

  it.each([
    ['an ask is opened', /^insert into "linq_group_plan_calendar_consents"/, 'claim'],
    ['a no is reopened', /^update "linq_group_plan_calendar_consents"/, 'reopen'],
    ['an OK is written', /^update "linq_group_plan_calendar_consents" set "status"/, 'write'],
  ] as const)(
    'a lock and a household take turns on the plan: it is held before %s',
    async (_what, statement, step) => {
      const w = await world();
      // Negative control: a plan nothing below has a reason to hold.
      await createPostgresGroupPlanRsvpStore(db.database).createPlan({
        chatId: 'chat-other',
        familyId: w.famS,
        title: 'Another plan',
        startsAt: OLD_START,
        location: null,
        rsvpDeadlineAt: null,
        createdByUserId: w.s,
        expected: [],
        now: NOW,
      });
      const S = { userId: w.s, phone: S_PHONE };
      if (step !== 'claim') await says('yes', S, NOW);
      if (step === 'reopen') await oks(S, at(1), readsAs('decline'));
      const held = plansHeldBefore(statement);
      if (step === 'claim') await says('yes', S, NOW);
      if (step === 'reopen') await oks(S, at(2), readsAs('reopen'));
      if (step === 'write') await oks(S, at(1));
      expect(held[0]).toEqual([w.plan.id]);
    },
  );
});

describe('every owed line ends', () => {
  it('the run waits out the night, and asks in the morning', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    net.answers.set(A_PHONE, 'lookup_500');
    await lock(w, at(2));
    net.answers.delete(A_PHONE);
    await run(new Date('2026-11-15T04:26:00.000Z'));
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    await run(new Date('2026-11-15T14:26:00.000Z'));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it('only the line waits for morning; the lock moved the copy', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    void lock(w, at(2), NEW_START, hung());
    await vi.waitFor(async () => expect((await consentOf(w.famS))?.decidedAt).toBeNull());
    await run(new Date('2026-11-15T04:26:00.000Z'));
    expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    await run(new Date('2026-11-15T14:26:00.000Z'));
    expect(net.to(S_PHONE, 'calendar_moved')).toHaveLength(1);
  });

  it('paused sends hold the run', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    net.answers.set(A_PHONE, 'lookup_500');
    await lock(w, at(2));
    net.answers.delete(A_PHONE);
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    await run(at(2 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
    await run(at(2 + 2 * HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it('a day of failing ends it: #ops is paged and the household can be asked again by its own yes', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await says('yes', A, NOW);
    const mute = fakeGroupPlanRsvpComposer({ fail: true });
    await lock(w, at(2), NEW_START, mute);
    const { id } = (await consentOf(w.famA)) ?? {};
    for (let hour = 1; hour < 24; hour += 1) await run(at(2 + hour * HOUR), mute);
    // One while it is tried, each UTC day.
    expect(net.pages).toEqual([page('line_unwritten', id), page('line_unwritten', id)]);
    expect(await consentOf(w.famA)).toMatchObject({ id, status: 'asked' });

    for (let hour = 24; hour < 27; hour += 1) await run(at(2 + hour * HOUR), mute);
    expect(net.pages.slice(2)).toEqual([page('given_up', id)]);
    expect(await consentOf(w.famA)).toBeUndefined();
    await run(at(2 + 27 * HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    await says('yes', A, at(3 + 27 * HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it.each([
    [
      'no_recipient',
      'the parent leaves the household',
      (w: World) =>
        db.database.delete(schema.familyMembers).where(eq(schema.familyMembers.userId, w.a)),
    ],
    [
      'given_up',
      'the plan closes',
      () => db.database.update(schema.linqGroupPlans).set({ closedAt: at(30) }),
    ],
  ])('%s is paged the same day a try already was: %s', async (failure, _what, over) => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    await lock(w, at(2), NEW_START, fakeGroupPlanRsvpComposer({ fail: true }));
    const { id } = (await consentOf(w.famA)) ?? {};
    await over(w);
    await run(at(2 + HOUR));
    expect(net.pages).toEqual([page('line_unwritten', id), page(failure, id)]);
    expect(await consentOf(w.famA)).toBeUndefined();
  });

  it('a page another run is still sending has not left: the debt stands until one has', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    const mute = fakeGroupPlanRsvpComposer({ fail: true });
    await lock(w, at(2), NEW_START, mute);
    const { id } = (await consentOf(w.famA)) ?? {};
    net.pages.length = 0;
    let slackAnswers = () => {};
    net.state.slackHeld = new Promise((resolve) => {
      slackAnswers = resolve;
    });
    net.state.slack = 'down';
    const over = at(3 + 24 * HOUR);
    const claimed = () =>
      db.database
        .select({ id: schema.rateLimits.identifier })
        .from(schema.rateLimits)
        .where(eq(schema.rateLimits.identifier, `group_plan_calendar_over:${id}`));
    const first = run(over, mute);
    await vi.waitFor(async () => expect(await claimed()).toHaveLength(1));
    await run(over, mute);
    expect(await consentOf(w.famA)).toMatchObject({ id });
    slackAnswers();
    await first;
    net.state.slack = 'ok';
    await run(at(4 + 24 * HOUR), mute);
    expect(net.pages).toEqual([page('given_up', id)]);
    expect(await consentOf(w.famA)).toBeUndefined();
  });

  it('a first ask that did not go, whose page Slack did not take, is left to the run', async () => {
    const w = await world();
    net.state.slack = 'down';
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW, {
      composer: fakeGroupPlanRsvpComposer({
        body: (input: GroupLineInput) => {
          if (input.kind === 'calendar_ask') throw new Error('fake voice: model failed');
          return `${input.kind}.`;
        },
      }),
    });
    expect(net.to(A_PHONE)).toEqual([]);
    net.state.slack = 'ok';
    await run(at(HOUR));
    expect(asksFor(A_PHONE, 'Nov 20')).toHaveLength(1);
  });

  it('a page Slack did not take is tried again before the debt is dropped', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    const mute = fakeGroupPlanRsvpComposer({ fail: true });
    net.state.slack = 'down';
    await lock(w, at(2), NEW_START, mute);
    const { id } = (await consentOf(w.famA)) ?? {};
    await run(at(3 + 24 * HOUR), mute);
    expect(await consentOf(w.famA)).toMatchObject({ id });
    net.state.slack = 'ok';
    await run(at(3 + 25 * HOUR), mute);
    expect(net.pages).toEqual([page('given_up', id)]);
    expect(await consentOf(w.famA)).toBeUndefined();
  });

  it('a plan whose start has passed is over: nothing is asked about it', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    net.answers.set(A_PHONE, 'lookup_500');
    await lock(w, at(2), at(90));
    net.answers.delete(A_PHONE);
    await run(at(120));
    expect(net.to(A_PHONE, 'calendar_ask')).toHaveLength(1);
    expect(await consentOf(w.famA)).toBeUndefined();
  });

  it('with the calendar flag off the run does nothing', async () => {
    const w = await world();
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    net.answers.set(A_PHONE, 'lookup_500');
    await lock(w, at(2));
    net.answers.delete(A_PHONE);
    vi.stubEnv('LINQ_GROUP_PLAN_RSVP_CALENDAR_ENABLED', '');
    await run(at(2 + HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toEqual([]);
    vi.stubEnv('LINQ_GROUP_PLAN_RSVP_CALENDAR_ENABLED', 'true');
    await run(at(2 + 2 * HOUR));
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  it('the run asks a first ask that never left, and a first ask the model could not write is paged', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await refuseLedgerRowsOf(w.famS);
    await says('yes', { userId: w.s, phone: S_PHONE }, NOW).catch((err: unknown) => err);
    await acceptLedgerRows();
    expect(net.to(S_PHONE)).toEqual([]);
    await run(at(HOUR));
    expect(asksFor(S_PHONE, 'Nov 20')).toHaveLength(1);

    const pagesBefore = net.pages.length;
    const mute = fakeGroupPlanRsvpComposer({
      body: (input: GroupLineInput) => {
        if (input.kind === 'calendar_ask') throw new Error('fake voice: model failed');
        return `${input.kind}.`;
      },
    });
    await says('yes', A, at(HOUR + 1), { composer: mute });
    expect(net.pages.slice(pagesBefore)).toEqual([
      expect.stringContaining('failure line_unwritten.'),
    ]);
  });
});

describe("an occasion goes on a household's week once", () => {
  async function byHand(familyId: string, startsAt: Date) {
    await db.database.insert(schema.familyEvents).values({
      familyId,
      title: ' saturday PICNIC ',
      startsAt,
      source: 'parent',
    });
  }

  it('an OK to a plan the week already holds places nothing again', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const S = { userId: w.s, phone: S_PHONE };
    await byHand(w.famA, OLD_START);
    await says('yes', A, NOW);
    await says('yes', S, at(1));
    expect(await oks(A, at(2))).toMatchObject({ outcome: 'group_plan_calendar_written' });
    expect(await oks(S, at(3))).toMatchObject({ outcome: 'group_plan_calendar_written' });
    expect(await week(w.famA)).toEqual([OLD_START.toISOString()]);
    expect(await audits(w.famA, 'linq_group_plan_calendar_written')).toHaveLength(1);
    // Positive control: a household without it gets Hale's copy.
    expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);
  });

  it('a lock leaves the row the parent made alone and asks about the new start', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    await byHand(w.famA, OLD_START);
    await says('yes', A, NOW);
    await oks(A, at(1));
    await lock(w, at(2));
    expect(await week(w.famA)).toEqual([OLD_START.toISOString()]);
    expect(net.to(A_PHONE, 'calendar_moved')).toEqual([]);
    expect(asksFor(A_PHONE, 'Nov 30')).toHaveLength(1);
  });

  const bothRows = [OLD_START.toISOString(), NEW_START.toISOString()];

  it.each<[string, (w: World) => Promise<unknown>]>([
    ['the turn', (w) => lock(w, at(2))],
    [
      'the run, when the turn refused its lines',
      async (w) => {
        net.answers.set(S_PHONE, 'refuse');
        net.answers.set(A_PHONE, 'refuse');
        await lock(w, at(2));
        net.answers.clear();
      },
    ],
    [
      'the run, when the process ended',
      async (w) => {
        void lock(w, at(2), NEW_START, hung());
        await vi.waitFor(async () => expect((await consentOf(w.famA))?.decidedAt).toBeNull());
      },
    ],
    [
      'the run, when the line was held for the night',
      async (w) => {
        void lock(w, at(2), NEW_START, hung());
        await vi.waitFor(async () => expect((await consentOf(w.famA))?.decidedAt).toBeNull());
        await run(new Date('2026-11-15T04:26:00.000Z'));
      },
    ],
    [
      'the run, when sends were paused',
      async (w) => {
        vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
        await lock(w, at(2));
        // A page is nobody's unprompted text: it does not wait.
        expect(net.pages).toEqual([page('not_moved', (await consentOf(w.famS))?.id)]);
        vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
      },
    ],
    [
      'the run, when Slack was down',
      async (w) => {
        net.state.slack = 'down';
        await lock(w, at(2));
        net.state.slack = 'ok';
      },
    ],
  ])(
    'a lock onto a time the week already holds changes neither row, and #ops is told: %s',
    async (_by, locked) => {
      const w = await world();
      const A = { userId: w.a, phone: A_PHONE };
      const S = { userId: w.s, phone: S_PHONE };
      // Positive control: a household whose week does not hold it is moved and told. It is
      // first in line, so a process that ends in its line never reaches the other.
      await says('yes', A, NOW);
      await oks(A, at(0.2));
      await says('yes', S, at(0.4));
      await oks(S, at(0.6));
      await byHand(w.famS, NEW_START);
      await locked(w);
      for (const day of [15, 16]) await run(new Date(`2026-11-${day}T14:26:00.000Z`));

      expect((await week(w.famS)).sort()).toEqual(bothRows);
      expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
      expect(await audits(w.famS, 'linq_group_plan_calendar_moved')).toEqual([]);
      const row = await consentOf(w.famS);
      const ended = net.pages.filter((text) => text.includes('group_plan_calendar_over'));
      expect(ended).toEqual([page('not_moved', row?.id)]);
      expect(row?.decidedAt).not.toBeNull();

      expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
      expect(net.to(A_PHONE, 'calendar_moved')).toHaveLength(1);
    },
  );

  it('a move no write could land leaves that copy alone, and the household after it is moved', async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', A, NOW);
    await oks(A, at(1));
    await says('yes', S, at(2));
    await oks(S, at(3));
    await db.exec(`
      create or replace function refuse_move() returns trigger language plpgsql as $$
      begin
        if new.family_id = '${w.famS}' then raise exception 'copy move refused'; end if;
        return new;
      end $$;
      create trigger refuse_move before update on family_events
      for each row execute function refuse_move();
    `);
    try {
      await lock(w, at(4));
    } finally {
      await db.exec('drop trigger refuse_move on family_events; drop function refuse_move()');
    }
    await run(at(4 + HOUR));
    expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(net.pages).toEqual([page('not_moved', (await consentOf(w.famS))?.id)]);
    expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
    expect(net.to(A_PHONE, 'calendar_moved')).toHaveLength(1);
  });

  it("the run never moves a copy: a parent's own change after the lock stands, and #ops is told", async () => {
    const w = await world();
    const A = { userId: w.a, phone: A_PHONE };
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', A, NOW);
    await oks(A, at(0.2));
    await says('yes', S, at(0.4));
    await oks(S, at(0.6));
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    await lock(w, at(2));
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
    expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
    const theirs = new Date('2026-11-30T17:30:00.000Z');
    await db.database
      .update(schema.familyEvents)
      .set({ startsAt: theirs })
      .where(eq(schema.familyEvents.familyId, w.famS));
    await run(at(2 + HOUR));
    await run(at(2 + 2 * HOUR));
    expect(await week(w.famS)).toEqual([theirs.toISOString()]);
    expect(await audits(w.famS, 'linq_group_plan_calendar_moved')).toHaveLength(1);
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(net.pages).toEqual([page('not_moved', (await consentOf(w.famS))?.id)]);
    // Positive control: a copy still where the lock put it is told.
    expect(net.to(A_PHONE, 'calendar_moved')).toHaveLength(1);
  });

  it('a copy read before a second lock and judged after it: only the second lock is told about', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    await lock(w, at(2));
    const [first] = await listOwedCalendars(db.database, { planId: w.plan.id });
    await lock(w, at(3), THIRD_START);
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
    if (!first) throw new Error('the first lock owes a line');
    const composer = fakeGroupPlanRsvpComposer();
    await settleOwedCalendar({ database: db.database, now: at(4), composer }, first, false);
    expect(net.pages).toEqual([]);
    await run(at(3 + HOUR));
    expect(net.to(S_PHONE, 'calendar_moved').map((line) => line.body)).toEqual([
      expect.stringContaining('Dec 4'),
    ]);
    expect(net.pages).toEqual([]);
  });

  it("a lock of one plan leaves another plan's copy of the same occasion alone, and asks", async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    const elsewhere = 'chat-owed-2';
    await joinShared(w.famS, w.s, S_PHONE, elsewhere);
    await createPostgresGroupPlanRsvpStore(db.database).createPlan({
      chatId: elsewhere,
      familyId: w.famS,
      title: w.plan.title,
      startsAt: OLD_START,
      location: null,
      rsvpDeadlineAt: null,
      createdByUserId: w.s,
      expected: [],
      now: NOW,
    });
    await considerGroupPlanRsvp(ports(NOW), {
      chatId: elsewhere,
      senderHandle: S_PHONE,
      senderUserId: w.s,
      text: 'we are in',
      tapback: null,
    });
    await oks(S, at(1));
    expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);

    await says('yes', S, at(2));
    await oks(S, at(3));
    await lock(w, at(4));
    expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(asksFor(S_PHONE, 'Nov 30')).toHaveLength(1);
    await run(at(4 + HOUR));
    expect(net.pages).toEqual([]);
  });

  it('a copy taken off the calendar after the lock moved it is not spoken about', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    await lock(w, at(2));
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
    expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
    await db.database
      .update(schema.familyEvents)
      .set({ deletedAt: at(3) })
      .where(eq(schema.familyEvents.familyId, w.famS));
    await run(at(2 + HOUR));
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(net.pages).toEqual([]);
    expect(await run(at(2 + 2 * HOUR))).toEqual({ owed: 0 });
  });

  it.each([
    ['a minute later, where only the copy itself is near', null, 1],
    ['where the parent had already put the copy', new Date('2026-11-20T18:00:00.000Z'), 0],
  ] as const)('a lock to a start %s is told once', async (_where, theirs, audited) => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    if (theirs) {
      await db.database
        .update(schema.familyEvents)
        .set({ startsAt: theirs })
        .where(eq(schema.familyEvents.familyId, w.famS));
    }
    const start = theirs ?? new Date(OLD_START.getTime() + 60_000);
    await lock(w, at(2), start);
    expect(await week(w.famS)).toEqual([start.toISOString()]);
    expect(net.to(S_PHONE, 'calendar_moved')).toHaveLength(1);
    expect(await audits(w.famS, 'linq_group_plan_calendar_moved')).toHaveLength(audited);
    expect(net.pages).toEqual([]);
  });

  it('a copy the parent took off their calendar is not put back by a lock', async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    await db.database
      .update(schema.familyEvents)
      .set({ deletedAt: at(2) })
      .where(eq(schema.familyEvents.familyId, w.famS));
    await lock(w, at(3));
    await run(at(3 + HOUR));
    expect(await week(w.famS)).toEqual([]);
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(net.pages).toEqual([]);
  });
});

describe("a lock moves a household's copy only while that household is in the group", () => {
  const left = (w: World) =>
    leaveFamilyFromSharedGroup(db.database, {
      chatId: CHAT,
      familyId: w.famS,
      userId: w.s,
      verbatim: 'take us out of this group',
      now: at(4),
    });

  it.each<[string, (w: World) => Promise<unknown>]>([
    ['they left it', async (w) => expect(await left(w)).toMatchObject({ outcome: 'left' })],
    [
      'Linq removed their one parent',
      async () =>
        expect(
          await unseatMultiFamilyMember(db.database, {
            chatId: CHAT,
            participantHandle: S_PHONE,
            now: at(4),
          }),
        ).toMatchObject({ outcome: 'linq_multi_family_unseated' }),
    ],
    [
      'their consent to it was revoked and the seat stayed',
      (w) =>
        db.database
          .update(schema.consentRecords)
          .set({ revokedAt: at(4) })
          .where(eq(schema.consentRecords.familyId, w.famS)),
    ],
    [
      'their join ended and the seat stayed',
      (w) =>
        db.database
          .update(schema.linqMultiFamilyJoins)
          .set({ leftAt: at(4) })
          .where(eq(schema.linqMultiFamilyJoins.familyId, w.famS)),
    ],
    [
      'their one parent is no longer a parent',
      (w) =>
        db.database
          .update(schema.familyMembers)
          .set({ role: 'nanny' })
          .where(eq(schema.familyMembers.userId, w.s)),
    ],
    [
      'their one parent is now their caregiver, and a parent of another family',
      async (w) => {
        await db.database
          .update(schema.familyMembers)
          .set({ role: 'nanny' })
          .where(eq(schema.familyMembers.userId, w.s));
        await db.database
          .insert(schema.familyMembers)
          .values({ familyId: w.famA, userId: w.s, role: 'co_parent' });
      },
    ],
    [
      'the consent of their join is to another chat',
      (w) =>
        db.database
          .update(schema.consentRecords)
          .set({ consentScope: 'chat-owed-2' })
          .where(eq(schema.consentRecords.familyId, w.famS)),
    ],
    [
      'Linq removed their one parent, and their caregiver sits there as a parent of another family',
      async (w) => {
        await unseatMultiFamilyMember(db.database, {
          chatId: CHAT,
          participantHandle: S_PHONE,
          now: at(4),
        });
        await db.database
          .insert(schema.familyMembers)
          .values({ familyId: w.famS, userId: w.a, role: 'nanny' });
      },
    ],
    [
      'Linq removed their one parent, and a co-parent of theirs sits there as a parent of another family',
      async (w) => {
        await unseatMultiFamilyMember(db.database, {
          chatId: CHAT,
          participantHandle: S_PHONE,
          now: at(4),
        });
        await db.database
          .insert(schema.familyMembers)
          .values({ familyId: w.famS, userId: w.a, role: 'co_parent' });
      },
    ],
    [
      'Linq removed their one parent, who still sits in another group',
      async (w) => {
        await seat(w.famS, w.s, S_PHONE, 'chat-owed-2');
        await unseatMultiFamilyMember(db.database, {
          chatId: CHAT,
          participantHandle: S_PHONE,
          now: at(4),
        });
      },
    ],
    [
      'their one parent sits there only in a household seat',
      async (w) => {
        await left(w);
        await joinShared(w.famS, w.s, S_PHONE);
        await db.database
          .update(schema.linqMultiFamilyMembers)
          .set({ removedAt: at(4) })
          .where(eq(schema.linqMultiFamilyMembers.familyId, w.famS));
        await householdSeat(w.famS, w.s, S_PHONE);
      },
    ],
  ])(
    '%s: nothing of theirs changes, #ops is told, and the one that stayed is moved and told',
    async (_how, gone) => {
      vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
      const w = await world();
      const A = { userId: w.a, phone: A_PHONE };
      const S = { userId: w.s, phone: S_PHONE };
      await says('yes', A, NOW);
      await oks(A, at(1));
      await says('yes', S, at(2));
      await oks(S, at(3));
      await gone(w);
      await lock(w, at(5));
      const { id } = (await consentOf(w.famS)) ?? {};
      await run(at(5 + HOUR));
      await run(at(5 + 2 * HOUR));

      expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);
      expect(await audits(w.famS, 'linq_group_plan_calendar_moved')).toEqual([]);
      expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
      expect(net.pages).toEqual([page('not_moved', id)]);

      expect(await week(w.famA)).toEqual([NEW_START.toISOString()]);
      expect(await audits(w.famA, 'linq_group_plan_calendar_moved')).toHaveLength(1);
      expect(net.to(A_PHONE, 'calendar_moved')).toHaveLength(1);
    },
  );

  it('a family that leaves after the lock moved its copy hears nothing more, and #ops is told', async () => {
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    net.answers.set(S_PHONE, 'refuse');
    await lock(w, at(2));
    net.answers.delete(S_PHONE);
    expect(await left(w)).toMatchObject({ outcome: 'left' });
    const { id } = (await consentOf(w.famS)) ?? {};
    await run(at(2 + HOUR));
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(net.pages.at(-1)).toEqual(page('no_recipient', id));
    expect((await consentOf(w.famS))?.decidedAt).not.toBeNull();
  });

  it.each([
    ['an ask', false],
    ['the moved line', true],
  ] as const)(
    'consent to the group revoked with the seat still there: %s does not go after a lock, and #ops is told',
    async (_line, written) => {
      const w = await world();
      const A = { userId: w.a, phone: A_PHONE };
      const S = { userId: w.s, phone: S_PHONE };
      for (const [who, minute] of [
        [A, 0.1],
        [S, 0.3],
      ] as const) {
        await says('yes', who, at(minute));
        if (written) await oks(who, at(minute + 0.1));
      }
      vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
      await lock(w, at(2));
      vi.stubEnv('PROACTIVE_SENDS_PAUSED', '');
      const { id } = (await consentOf(w.famS)) ?? {};
      await db.database
        .update(schema.consentRecords)
        .set({ revokedAt: at(3) })
        .where(eq(schema.consentRecords.familyId, w.famS));
      await run(at(2 + HOUR));
      const about = (phone: string) =>
        written ? net.to(phone, 'calendar_moved') : asksFor(phone, 'Nov 30');
      expect(about(S_PHONE)).toEqual([]);
      expect(net.pages).toEqual([page('no_recipient', id)]);
      expect(about(A_PHONE)).toHaveLength(1);
    },
  );

  it('a seat with no join row yet: their own yes is answered with the ask, a lock says nothing', async () => {
    const w = await world();
    await db.database
      .delete(schema.linqMultiFamilyJoins)
      .where(eq(schema.linqMultiFamilyJoins.familyId, w.famS));
    await says('yes', { userId: w.s, phone: S_PHONE }, NOW);
    expect(net.to(S_PHONE, 'calendar_ask')).toHaveLength(1);
    await lock(w, at(2));
    expect(net.to(S_PHONE, 'calendar_ask')).toHaveLength(1);
    expect(net.pages).toEqual([expect.stringContaining('failure no_recipient.')]);
  });

  async function householdSeat(familyId: string, userId: string, phone: string) {
    await db.database.insert(schema.linqGroupMembers).values({
      chatId: CHAT,
      familyId,
      userId,
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      role: 'parent',
      seatedAt: new Date(),
    });
  }

  const unjoined = (w: World) =>
    db.database
      .delete(schema.linqMultiFamilyJoins)
      .where(eq(schema.linqMultiFamilyJoins.familyId, w.famS));

  it.each<[string, (w: World) => Promise<unknown>, boolean]>([
    [
      'left it, and their other parent was never seated',
      async (w) => {
        expect(await left(w)).toMatchObject({ outcome: 'left' });
        await person(w.famS, 'Sky', '+14375550184', 'co_parent');
      },
      false,
    ],
    [
      'left it, and their parent still holds a household seat there',
      async (w) => {
        await householdSeat(w.famS, w.s, S_PHONE);
        expect(await left(w)).toMatchObject({ outcome: 'left' });
      },
      false,
    ],
    [
      'stayed, but Linq removed the one parent who sat there',
      async (w) => {
        await person(w.famS, 'Sky', '+14375550184', 'co_parent');
        await unseatMultiFamilyMember(db.database, {
          chatId: CHAT,
          participantHandle: S_PHONE,
          now: at(4),
        });
      },
      false,
    ],
    ['still sits there by its join', async () => undefined, true],
    ['never joined: it is there by its claim', unjoined, true],
    [
      'never joined this one, only another it has left: it is there by its claim',
      async (w) => {
        await unjoined(w);
        await joinShared(w.famS, w.s, S_PHONE, 'chat-owed-2');
        await db.database
          .update(schema.linqMultiFamilyJoins)
          .set({ leftAt: at(4) })
          .where(eq(schema.linqMultiFamilyJoins.chatId, 'chat-owed-2'));
      },
      true,
    ],
    [
      'never joined, and has claimed another chat since',
      async (w) => {
        await unjoined(w);
        await db.database
          .update(schema.families)
          .set({ linqGroupChatId: 'chat-owed-2' })
          .where(eq(schema.families.id, w.famS));
      },
      false,
    ],
    [
      'never joined, and only its caregiver, a parent of another family, sits there',
      async (w) => {
        await unjoined(w);
        await unseatMultiFamilyMember(db.database, {
          chatId: CHAT,
          participantHandle: S_PHONE,
          now: at(4),
        });
        await db.database
          .insert(schema.familyMembers)
          .values({ familyId: w.famS, userId: w.a, role: 'nanny' });
      },
      false,
    ],
  ])('a family that claimed the chat and %s', async (_how, gone, moved) => {
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: CHAT })
      .where(eq(schema.families.id, w.famS));
    await gone(w);
    await vote(w, at(5));
    await sayLock(w, at(5), fakeGroupPlanRsvpComposer(), {
      send: async () => ({ providerMessageId: 'group-line' }),
    });
    const { id } = (await consentOf(w.famS)) ?? {};
    expect(await week(w.famS)).toEqual([(moved ? NEW_START : OLD_START).toISOString()]);
    expect(net.to(S_PHONE, 'calendar_moved')).toHaveLength(moved ? 1 : 0);
    expect(net.pages).toEqual(moved ? [] : [page('not_moved', id)]);
  });

  it.each([
    ['a lock found them gone', true],
    ['no lock landed while they were away', false],
  ] as const)(
    'a family that left and came back: its old OK moves nothing, its new one does (%s)',
    async (_when, lockedAway) => {
      vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
      const w = await world();
      const A = { userId: w.a, phone: A_PHONE };
      const S = { userId: w.s, phone: S_PHONE };
      await says('yes', A, NOW);
      await oks(A, at(0.2));
      await says('yes', S, at(0.4));
      await oks(S, at(0.6));
      vi.setSystemTime(at(4));
      expect(await left(w)).toMatchObject({ outcome: 'left' });
      if (lockedAway) await lock(w, at(5));
      vi.setSystemTime(at(20));
      await joinShared(w.famS, w.s, S_PHONE);
      net.pages.length = 0;
      await lock(w, at(30), THIRD_START);

      expect(await week(w.famS)).toEqual([OLD_START.toISOString()]);
      expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
      expect(asksFor(S_PHONE, 'Dec 4')).toEqual([]);
      expect(net.pages).toEqual([page('not_moved', (await consentOf(w.famS))?.id)]);
      // Positive control: the family that stayed.
      expect(await week(w.famA)).toEqual([THIRD_START.toISOString()]);

      // Their no takes Hale's copy off, their yes asks again, and that OK is one row.
      await says('no', S, at(31));
      expect(await week(w.famS)).toEqual([]);
      await says('yes', S, at(32));
      await taps(S, asksFor(S_PHONE, 'Dec 4')[0]?.id, at(33));
      expect(await week(w.famS)).toEqual([THIRD_START.toISOString()]);
      await lock(w, at(40));
      expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
    },
  );

  it('an ask a lock asked again after they came back: that OK is since they joined, and moves', async () => {
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await left(w);
    vi.setSystemTime(at(20));
    await joinShared(w.famS, w.s, S_PHONE);
    await lock(w, at(30));
    await taps(S, asksFor(S_PHONE, 'Nov 30')[0]?.id, at(31));
    expect(await week(w.famS)).toEqual([NEW_START.toISOString()]);
    await lock(w, at(40), THIRD_START);
    expect(await week(w.famS)).toEqual([THIRD_START.toISOString()]);
    expect(net.pages).toEqual([]);
  });

  it("a row that names another family's event moves nothing of theirs", async () => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    const [theirs] = await db.database
      .insert(schema.familyEvents)
      .values({ familyId: w.famA, title: 'A swim', startsAt: OLD_START, source: 'parent' })
      .returning({ id: schema.familyEvents.id });
    await db.database
      .update(schema.linqGroupPlanCalendarConsents)
      .set({ familyEventId: theirs?.id })
      .where(eq(schema.linqGroupPlanCalendarConsents.familyId, w.famS));
    await lock(w, at(2));
    expect(await week(w.famA)).toEqual([OLD_START.toISOString()]);
    expect(await audits(w.famS, 'linq_group_plan_calendar_moved')).toEqual([]);
  });
});

describe('a copy a lock could not move is still the copy that household agreed to', () => {
  type Who = { userId: string; phone: string };
  const refuseMoves = (familyId: string) =>
    db.exec(`
      create or replace function refuse_move() returns trigger language plpgsql as $$
      begin
        if new.family_id = '${familyId}' and new.deleted_at is null then
          raise exception 'copy move refused';
        end if;
        return new;
      end $$;
      create trigger refuse_move before update on family_events
      for each row execute function refuse_move();
    `);
  const holds = (familyId: string, startsAt: Date) =>
    db.database
      .insert(schema.familyEvents)
      .values({ familyId, title: 'Saturday picnic', startsAt, source: 'parent' });
  const leaves = async (w: World) =>
    expect(
      await leaveFamilyFromSharedGroup(db.database, {
        chatId: CHAT,
        familyId: w.famS,
        userId: w.s,
        verbatim: 'take us out of this group',
        now: at(4),
      }),
    ).toMatchObject({ outcome: 'left' });
  const returns = async (w: World) => {
    vi.setSystemTime(at(20));
    await joinShared(w.famS, w.s, S_PHONE);
  };
  const nothing = async () => undefined;

  const own = [NEW_START.toISOString()];
  /** Why the first lock left it, what stops being so before the second, and their own rows. */
  const reasons: [
    string,
    (w: World) => Promise<unknown>,
    (w: World) => Promise<unknown>,
    string[],
  ][] = [
    ['their week already held it', (w) => holds(w.famS, NEW_START), nothing, own],
    ['they had left, and came back', leaves, returns, []],
    ['they had left, and come back after a second lock', leaves, nothing, []],
    [
      'the write was refused',
      (w) => refuseMoves(w.famS),
      () => db.exec('drop trigger refuse_move on family_events'),
      [],
    ],
  ];
  const answers: [string, (w: World, who: Who) => Promise<unknown>][] = [
    ['the group no', nothing],
    [
      'a decline in their 1:1, then the group no',
      (_w, who) => oks(who, at(41), readsAs('decline')),
    ],
    ['a yes in their 1:1, then the group no', (_w, who) => oks(who, at(41))],
  ];
  const rows = reasons.flatMap((reason) =>
    answers.flatMap((answer) =>
      (['one lock', 'two locks', 'two locks, the second onto a start they hold'] as const).map(
        (locks) => [reason[0], locks, answer[0], reason, answer] as const,
      ),
    ),
  );

  afterEach(() => db.exec('drop trigger if exists refuse_move on family_events'));

  it.each(rows)('%s; %s; %s takes it off', async (_why, locks, _how, reason, [, answer]) => {
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
    const [why, left, undone, theirs] = reason;
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    await left(w);
    await lock(w, at(5));
    expect(net.to(S_PHONE, 'calendar_moved')).toEqual([]);
    expect(await week(w.famS)).toContain(OLD_START.toISOString());
    expect(net.pages).toEqual([page('not_moved', (await consentOf(w.famS))?.id)]);
    await undone(w);
    const held = locks === 'two locks, the second onto a start they hold';
    if (held) await holds(w.famS, THIRD_START);
    if (locks !== 'one lock') await lock(w, at(30), THIRD_START);
    if (why === 'they had left, and come back after a second lock') await returns(w);

    await answer(w, S);
    await says('no', S, at(42));
    expect((await week(w.famS)).sort()).toEqual(
      held ? [...theirs, THIRD_START.toISOString()] : theirs,
    );
    expect(await audits(w.famS, 'linq_group_plan_calendar_removed')).toHaveLength(1);
    expect(await consentOf(w.famS)).toBeUndefined();
    // No lock asked about a plan whose copy Hale has on their calendar.
    expect(net.to(S_PHONE, 'calendar_ask')).toHaveLength(1);
  });

  it.each([
    ['their week already held the first start', (w: World) => holds(w.famS, NEW_START), nothing],
    [
      'the first write was refused',
      (w: World) => refuseMoves(w.famS),
      () => db.exec('drop trigger refuse_move on family_events'),
    ],
  ])('the next lock moves it and tells them: %s', async (_why, stuck, undone) => {
    const w = await world();
    const S = { userId: w.s, phone: S_PHONE };
    await says('yes', S, NOW);
    await oks(S, at(1));
    await stuck(w);
    await lock(w, at(5));
    await undone();
    await lock(w, at(30), THIRD_START);
    expect(await week(w.famS)).toContain(THIRD_START.toISOString());
    expect(await week(w.famS)).not.toContain(OLD_START.toISOString());
    expect(net.to(S_PHONE, 'calendar_moved').map((line) => line.body)).toEqual([
      expect.stringContaining('Dec 4'),
    ]);
    expect(net.pages).toHaveLength(1);
  });
});

describe("a withdrawn ask tells the family nothing about one adult's own 1:1", () => {
  const withdrawnRows = (familyId: string) =>
    db.database
      .select({ after: schema.auditLog.after, audience: schema.auditLog.audience })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, familyId),
          eq(schema.auditLog.actionTaken, 'linq_group_plan_calendar_withdrawn'),
        ),
      );

  it('a parent with no 1:1 thread is the only one who reads that row', async () => {
    const w = await world();
    net.state.noThread.add(A_PHONE);
    await says('yes', { userId: w.a, phone: A_PHONE }, NOW);
    expect(await withdrawnRows(w.famA)).toEqual([
      { after: { familyId: w.famA, reason: 'no_thread' }, audience: w.a },
    ]);

    // Positive control: what the household itself said is the family's to read.
    await says('yes', { userId: w.s, phone: S_PHONE }, at(1));
    await says('no', { userId: w.s, phone: S_PHONE }, at(2));
    expect(await withdrawnRows(w.famS)).toEqual([
      { after: { familyId: w.famS, reason: 'household_said_no' }, audience: null },
    ]);
  });
});
