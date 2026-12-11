import { schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WATCH_CONSENT_SCOPE } from '~/lib/channel/intake/watch-consent';
import { databaseGroupCaptureSink } from '~/lib/channel/preview-linq-capture';
import type { ContentClass } from '~/lib/channel/role-scope';
import { POLICY_VERSION } from '~/lib/consent';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { QUEUED_LINE_CONTENT_CLASS_ENV } from './flag';
import { handOffProactive } from './queue';

/**
 * VIL-842 · the hourly review on Preview, through its own cron route, for allowlisted fake
 * families only. The route, its gates, the reviewer, its default ports and both capture doors
 * are the real ones; only the two model readers (decider and writer) are scripted.
 */

const asked = vi.hoisted(() => ({ families: [] as string[] }));
const store = vi.hoisted(() => ({ database: null as unknown }));
vi.mock('~/lib/db', () => ({ db: () => store.database }));
vi.mock('./decide', async (original) => ({
  ...(await original<typeof import('./decide')>()),
  decideForFamily: async ({ snapshot }: { snapshot: { candidates: { id: string }[] } }) => {
    asked.families.push(...snapshot.candidates.map((candidate) => candidate.id));
    return {
      decision: {
        reason: 'it fits this afternoon',
        action: 'send_now',
        itemIds: snapshot.candidates.map((candidate) => candidate.id),
        holdUntil: null,
        frequencyPreference: null,
      },
      skipped: null,
    };
  },
}));
vi.mock('./compose', async (original) => ({
  ...(await original<typeof import('./compose')>()),
  composeProactiveBatch: async ({ items }: { items: { what: string }[] }) => ({
    message: items.map((item) => item.what).join(' and '),
  }),
}));

const { GET } = await import('~/app/api/cron/proactive-review/route');
const { defaultProactiveReviewDeps, readLineHold, runProactiveReview } = await import('./review');

const KEY = Buffer.alloc(32, 5).toString('base64');
const SECRET = 'cron-test-secret';
/** 14:00 America/Toronto. */
const DAY = new Date('2026-09-25T18:00:00.000Z');
const FAKE_CHAT = 'preview-chat-queued-lines';
const FAKE = { primary: '+14375550131', coparent: '+14375550132' };
const REAL_CHAT = 'chat-household-real';
const REAL = { primary: '+15555550131', coparent: '+15555550132' };
const EVENT = 'FAKE swim is at 4 on Saturday';
const HEALTH = 'FAKE the clinic moved the visit';

let t: TestDb;

beforeAll(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  t = await createTestDb();
  store.database = t.database;
}, 120_000);

afterAll(async () => {
  await t.close();
});

const wire = vi.fn(async (url: string | URL) => {
  throw new Error(`nothing leaves a Preview run: ${String(url)}`);
});

beforeEach(() => {
  asked.families = [];
  wire.mockClear();
  vi.stubGlobal('fetch', wire);
  vi.useFakeTimers({ toFake: ['Date'], now: DAY });
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('CRON_SECRET', SECRET);
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('PREVIEW_CAPTURE_TRANSPORT', 'on');
  vi.stubEnv('PREVIEW_CAPTURE_GROUPS', 'on');
  for (const name of ['LINQ_API_KEY', 'LINQ_FROM_E164', 'LINQ_WEBHOOK_SECRET']) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
  vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('PROACTIVE_CADENCE', 'live');
  vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'false');
  vi.stubEnv('PROACTIVE_REVIEW_GUARDS_ENABLED', 'true');
  vi.stubEnv(QUEUED_LINE_CONTENT_CLASS_ENV, 'true');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await t.exec(
    'truncate table families, users, linq_group_rosters, preview_captured_sends, preview_captured_linq_calls, cron_heartbeats cascade',
  );
});

/** A two-parent household with a claimed, confirmed group and two queued lines. */
async function household(chatId: string, phones: typeof FAKE): Promise<string> {
  const [family] = await t.database
    .insert(schema.families)
    .values({ displayName: 'Household', provinceOrState: 'ON', linqGroupChatId: chatId })
    .returning({ id: schema.families.id });
  const familyId = family?.id as string;
  const users = await t.database
    .insert(schema.users)
    .values(
      ['primary', 'coparent'].map((seat) => ({
        externalAuthId: `sms:${seat}-${familyId}`,
        name: seat,
        timezone: 'America/Toronto',
      })),
    )
    .returning({ id: schema.users.id });
  const [primary, coparent] = users.map((user) => user.id) as [string, string];
  const people = [
    { userId: primary, role: 'primary_parent' as const, phone: phones.primary },
    { userId: coparent, role: 'co_parent' as const, phone: phones.coparent },
  ];
  for (const { userId, role, phone } of people) {
    await t.database.insert(schema.familyMembers).values({ familyId, userId, role });
    await t.database.insert(schema.parentChannels).values({
      userId,
      familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneBlindIndex(phone),
      verifiedAt: DAY,
    });
    await t.database.insert(schema.consentRecords).values({
      userId,
      familyId,
      consentType: 'proactive_watch',
      granted: true,
      consentScope: WATCH_CONSENT_SCOPE,
      policyVersion: POLICY_VERSION,
      evidence: { verbatimReply: 'yes please' },
    });
  }
  await t.database
    .insert(schema.children)
    .values([{ familyId, name: 'Maya', dateOfBirth: '2022-04-01' }]);
  const [roster] = await t.database
    .insert(schema.linqGroupRosters)
    .values({ chatId, familyId, source: 'added_to_existing', status: 'confirmed' })
    .returning({ id: schema.linqGroupRosters.id });
  const rosterId = roster?.id as string;
  await t.database.insert(schema.linqGroupRosterMembers).values([
    {
      rosterId,
      chatId,
      phoneE164Hash: phoneBlindIndex(phones.primary),
      knownUserId: primary,
      status: 'known_parent',
    },
    {
      rosterId,
      chatId,
      phoneE164Hash: phoneBlindIndex(phones.coparent),
      userId: coparent,
      status: 'confirmed',
      confirmedRole: 'co_parent',
    },
  ]);
  const line = (what: string, contentClass: ContentClass) => ({
    familyId,
    parentUserId: primary,
    kind: 'calendar_alert' as const,
    category: 'calendar_alert' as const,
    templateKey: 'linq:group_kid_event',
    what,
    why: 'calendar_alert',
    sourceUrl: null,
    worthlessAfter: null,
    parentRequested: false,
    dedupeKey: `${familyId}:${contentClass}`,
    payload: { auditVerb: 'calendar_alert_sent' },
    contentClass,
  });
  await handOffProactive(
    t.database,
    [line(EVENT, 'event_logistics'), line(HEALTH, 'health')],
    'candidate',
  );
  return familyId;
}

async function fakeHousehold(): Promise<string> {
  await databaseGroupCaptureSink(t.database).record({
    chatId: FAKE_CHAT,
    kind: 'chat_create',
    method: 'POST',
    path: '/chats',
    body: { to: [FAKE.primary, FAKE.coparent] },
    handles: [FAKE.primary, FAKE.coparent],
    providerMessageId: 'preview-gcapture-seed',
  });
  return household(FAKE_CHAT, FAKE);
}

async function run(): Promise<Record<string, unknown>> {
  const response = await GET(
    new Request('https://preview.example/api/cron/proactive-review', {
      headers: { authorization: `Bearer ${SECRET}` },
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

/** Everything the database holds about one household that a review could write. */
async function rowsOf(familyId: string) {
  return {
    queued: await t.database
      .select()
      .from(schema.proactiveCandidates)
      .where(eq(schema.proactiveCandidates.familyId, familyId))
      .orderBy(asc(schema.proactiveCandidates.dedupeKey)),
    audit: await t.database
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, familyId)),
    messages: await t.database
      .select()
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId)),
  };
}

const statuses = async (familyId: string) =>
  Object.fromEntries((await rowsOf(familyId)).queued.map((row) => [row.contentClass, row.status]));

async function captured() {
  const texts = await t.database.select().from(schema.previewCapturedSends);
  const calls = await t.database
    .select()
    .from(schema.previewCapturedLinqCalls)
    .where(eq(schema.previewCapturedLinqCalls.kind, 'message'));
  return {
    oneToOne: texts.map((row) => [row.toE164, row.body]),
    group: calls.map((row) => [
      row.chatId,
      (row.body as { message: { parts: { value: string }[] } }).message.parts[0]?.value,
    ]),
  };
}

describe('the hourly review on Preview', () => {
  it('sends an allowlisted family its lines, through the capture doors only', async () => {
    const familyId = await fakeHousehold();
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', familyId);

    expect(await run()).toMatchObject({ ok: true, mode: 'live', families: 1, sent: 2, failed: 0 });

    const { oneToOne, group } = await captured();
    expect(group).toEqual([[FAKE_CHAT, expect.stringContaining(EVENT)]]);
    expect(oneToOne).toEqual([[FAKE.primary, expect.stringContaining(HEALTH)]]);
    expect(await statuses(familyId)).toEqual({ event_logistics: 'sent', health: 'sent' });
    expect(wire).not.toHaveBeenCalled();
  });

  it('touches no row of a family that is not allowlisted', async () => {
    const fake = await fakeHousehold();
    const real = await household(REAL_CHAT, REAL);
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', fake);
    const before = await rowsOf(real);
    expect(before.queued).toHaveLength(2);

    expect(await run()).toMatchObject({ families: 1, sent: 2, failed: 0 });

    expect(await rowsOf(real)).toEqual(before);
    expect(asked.families.sort()).toEqual((await rowsOf(fake)).queued.map((row) => row.id).sort());
    expect(wire).not.toHaveBeenCalled();
  });

  it.each([
    ['preview_no_test_families', { PREVIEW_FAMILY_ALLOWLIST: 'not-a-family' }],
    ['preview_capture_off', { PREVIEW_CAPTURE_TRANSPORT: '' }],
  ])('does nothing while the gate says %s', async (reason, env) => {
    const familyId = await fakeHousehold();
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', familyId);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const before = await rowsOf(familyId);

    expect(await run()).toEqual({ ok: true, skipped: reason });

    expect(await rowsOf(familyId)).toEqual(before);
    expect(await captured()).toEqual({ oneToOne: [], group: [] });
    expect(asked.families).toEqual([]);
  });

  it('reads nobody when it is called past the gate with no allowlist', async () => {
    const familyId = await fakeHousehold();
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', '');
    const before = await rowsOf(familyId);

    const summary = await runProactiveReview(t.database, defaultProactiveReviewDeps(), DAY);

    expect(summary).toMatchObject({ families: 0, sent: 0 });
    expect(await rowsOf(familyId)).toEqual(before);
    expect(asked.families).toEqual([]);
  });

  it('puts nothing on a phone when a real household is allowlisted by mistake', async () => {
    const real = await household(REAL_CHAT, REAL);
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', real);

    expect(await run()).toMatchObject({ families: 1, sent: 0 });

    expect(asked.families).toHaveLength(2);
    expect(await captured()).toEqual({ oneToOne: [], group: [] });
    expect((await rowsOf(real)).messages).toEqual([]);
    expect(wire).not.toHaveBeenCalled();
  });

  it('lends the stand-in line to this review alone', async () => {
    expect(await readLineHold(t.database)).toBe('no_sending_line');
    expect(await defaultProactiveReviewDeps().lineHold(t.database)).toBeNull();
  });
});

describe('the hourly review off Preview', () => {
  it('reads every due family, whatever the allowlist names', async () => {
    const fake = await fakeHousehold();
    const real = await household(REAL_CHAT, REAL);
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('PREVIEW_CAPTURE_TRANSPORT', '');
    vi.stubEnv('PREVIEW_CAPTURE_GROUPS', '');
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', fake);
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');

    expect(await run()).toMatchObject({ ok: true, mode: 'shadow', families: 2 });

    const due = [...(await rowsOf(fake)).queued, ...(await rowsOf(real)).queued];
    expect(asked.families.sort()).toEqual(due.map((row) => row.id).sort());
  });

  it('has no stand-in line there, nor on Preview with the capture door shut', async () => {
    const { lineHold } = defaultProactiveReviewDeps();
    expect(await lineHold(t.database)).toBeNull();
    vi.stubEnv('VERCEL_ENV', 'production');
    expect(await lineHold(t.database)).toBe('no_sending_line');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('PREVIEW_CAPTURE_TRANSPORT', '');
    expect(await lineHold(t.database)).toBe('no_sending_line');
  });
});
