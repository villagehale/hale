import { createHmac } from 'node:crypto';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeRadar,
  fakeSilentAnswerComposer,
} from '~/lib/channel/intake/fakes';
import type { IntakeDeps } from '~/lib/channel/intake/machine';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import { PostgresRateLimiter } from '~/lib/rate-limit/postgres';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { fakeGroupOnboardingComposer } from './group-onboarding-voice-fake';
import type { GroupTurnReadInput, GroupTurnReader, GroupTurnReading } from './group-turn-reader';
import { handleLinqInboundRequest } from './inbound';
import type { ListChatHandles } from './roster';
import { fakeSharedGroupComposer } from './shared-group-voice-fake';

/**
 * Group onboarding v2, §4: in the family group Hale answers when it is spoken to. A
 * parent talking to the other parent is recorded as an outcome and nothing else — no
 * ledger row, no coach turn, no budget — and the turns that do reach the coach spend the
 * chat's budget rather than the sender's.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const SECRET_BYTES = Buffer.alloc(32, 9);
const HALE = '+14165550100';
const PARENT = '+14165550111';
const NOW = new Date('2026-10-06T18:00:00.000Z');
const TS = String(Math.floor(NOW.getTime() / 1000));
const OTHER = '+14165550122';
const CHAT = 'chat-family-group';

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
  vi.stubEnv('LINQ_FROM_E164', HALE);
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_WEBHOOK_SECRET', `whsec_${SECRET_BYTES.toString('base64')}`);
  vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'true');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('truncate table families, users, rate_limits cascade');
});

async function seedClaimedHousehold(): Promise<{ familyId: string; userId: string }> {
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: 'Parent', provinceOrState: 'ON', linqGroupChatId: CHAT })
    .returning({ id: schema.families.id });
  const familyId = family?.id as string;
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: 'sms:Parent', name: 'Parent' })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database
    .insert(schema.familyMembers)
    .values({ familyId, userId, role: 'primary_parent' });
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PARENT),
    phoneE164Hash: phoneBlindIndex(PARENT),
    verifiedAt: NOW,
  });
  await db.database
    .insert(schema.children)
    .values({ familyId, name: 'Maya', dateOfBirth: '2021-05-02' });
  return { familyId, userId };
}

async function seedRoster(
  familyId: string,
  userId: string,
  status: schema.LinqGroupRosterStatus,
  other: Pick<typeof schema.linqGroupRosterMembers.$inferInsert, 'status' | 'confirmedRole'>,
): Promise<void> {
  const [roster] = await db.database
    .insert(schema.linqGroupRosters)
    .values({ chatId: CHAT, familyId, source: 'new_group', status })
    .returning({ id: schema.linqGroupRosters.id });
  const rosterId = roster?.id as string;
  await db.database.insert(schema.linqGroupRosterMembers).values([
    {
      rosterId,
      chatId: CHAT,
      phoneE164Encrypted: encryptString(PARENT),
      phoneE164Hash: phoneBlindIndex(PARENT),
      knownUserId: userId,
      status: 'known_parent',
    },
    {
      rosterId,
      chatId: CHAT,
      phoneE164Encrypted: encryptString(OTHER),
      phoneE164Hash: phoneBlindIndex(OTHER),
      ...other,
    },
  ]);
}

function signed(body: unknown): Request {
  const raw = JSON.stringify(body);
  const mac = createHmac('sha256', SECRET_BYTES).update(`evt_group.${TS}.${raw}`).digest('base64');
  return new Request('https://app.villagehale.com/api/channels/linq/inbound?version=2026-02-03', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': 'evt_group',
      'webhook-timestamp': TS,
      'webhook-signature': `v1,${mac}`,
    },
    body: raw,
  });
}

function groupMessage(text: string, messageId: string) {
  return {
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'message.received',
    event_id: 'evt_group',
    created_at: NOW.toISOString(),
    data: {
      chat: { id: CHAT, is_group: true },
      id: messageId,
      direction: 'inbound',
      sender_handle: { handle: PARENT, is_me: false },
      parts: [{ type: 'text', value: text }],
      sent_at: NOW.toISOString(),
      service: 'iMessage',
    },
  };
}

/** A scripted reader: the reading is chosen by the test, never by the words. */
function scriptedReader(reading: GroupTurnReading | null) {
  const seen: GroupTurnReadInput[] = [];
  const reader: GroupTurnReader = {
    async read(input) {
      seen.push(input);
      return reading;
    },
  };
  return { reader, seen };
}

/** `present`: who the live GET says is in the chat now (Hale's own handle excluded). */
function door(reading: GroupTurnReading | null = 'chatter', present: string[] = [PARENT]) {
  const scripted = scriptedReader(reading);
  const jobs: ChannelMessageReceivedJob[] = [];
  const outcomes: string[] = [];
  const sends: Array<{ chatId: string; text: string }> = [];
  const transport = new FakeTransport();
  const listHandles: ListChatHandles = async () => ({
    status: 'ok',
    handles: present,
    isGroup: true,
  });
  const intake: IntakeDeps = {
    transport,
    threadMessage: async () => 'conv-1',
    extractor: new FakeExtractor([{ children: [], postalCode: null }]),
    intentReader: new FakeIntentReader([
      { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
    ]),
    radar: fakeRadar,
    answerComposer: fakeSilentAnswerComposer,
    openQuestions: fakeNoOpenQuestions,
    identityAsk: new FakeIdentityAsk(),
    limiter: new PostgresRateLimiter(db.database),
    now: NOW,
  };
  const deps = {
    database: db.database,
    intake: () => intake,
    enqueue: async (job: ChannelMessageReceivedJob) => {
      jobs.push(job);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    countOutcome: async (...counted: string[]) => {
      outcomes.push(counted.join(': '));
    },
    now: () => NOW,
    groupVoice: fakeGroupOnboardingComposer(),
    listChatHandles: listHandles,
    groupLimiter: new PostgresRateLimiter(db.database),
    groupTurnReader: scripted.reader,
    sendGroupText: async (input: { chatId: string; text: string }) => {
      sends.push(input);
      return { providerMessageId: `out-${sends.length}` };
    },
  } as unknown as Parameters<typeof handleLinqInboundRequest>[1];
  return { deps, jobs, outcomes, sends, transport, readerSeen: scripted.seen };
}

async function budgetRows() {
  return db.database
    .select({ identifier: schema.rateLimits.identifier, route: schema.rateLimits.route })
    .from(schema.rateLimits);
}

async function inboundRows(familyId: string) {
  return db.database
    .select({ body: schema.channelMessages.body })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.familyId, familyId));
}

describe('a message in the family group', () => {
  it('is chatter when it is not for Hale: no ledger row, no coach, no budget', async () => {
    const { familyId } = await seedClaimedHousehold();
    const { deps, jobs, outcomes, sends, transport } = door();

    const response = await handleLinqInboundRequest(
      signed(groupMessage('love you, see you tonight', 'in-chatter')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'group_chatter_ignored' });
    expect(outcomes).toEqual(['ignored: group_not_addressed']);
    expect(jobs).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([]);
    expect(await budgetRows()).toEqual([]);
    expect(sends).toEqual([]);
    expect(transport.bodies()).toEqual([]);
  });

  it('goes to the coach when it names Hale, spending the chat budget and not the sender’s', async () => {
    const { familyId } = await seedClaimedHousehold();
    const { deps, jobs } = door('addressed');

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow', 'in-addressed')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'handed_off' });
    expect(jobs).toHaveLength(1);
    expect(await inboundRows(familyId)).toEqual([{ body: 'Hale, is swim still on tomorrow' }]);
    expect(await budgetRows()).toEqual([{ identifier: CHAT, route: 'linq-group-inbound' }]);
  });

  it('goes to the coach for a question about one of the family’s kids', async () => {
    await seedClaimedHousehold();
    const { deps, jobs } = door('question_for_hale');

    const response = await handleLinqInboundRequest(
      signed(groupMessage('what time is Maya done tonight?', 'in-kid')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'handed_off' });
    expect(jobs).toHaveLength(1);
  });

  it('answers nothing into a confirmed group whose audience may hear no household facts', async () => {
    const { familyId, userId } = await seedClaimedHousehold();
    await seedRoster(familyId, userId, 'confirmed', { status: 'not_family', confirmedRole: null });
    const { deps, jobs, outcomes, sends, transport } = door('addressed', [PARENT, OTHER]);

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow', 'in-empty-audience')),
      deps,
    );

    expect(await response.json()).toEqual({
      outcome: 'group_coach_refused',
      reason: 'group_audience_empty',
    });
    expect(outcomes).toEqual(['ignored: group_coach_refused']);
    expect(jobs).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([]);
    expect(await budgetRows()).toEqual([]);
    expect(sends).toEqual([]);
    expect(transport.bodies()).toEqual([]);
    const audit = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'linq_group_coach_held'));
    expect(audit).toEqual([{ after: { reason: 'group_audience_empty' } }]);
  });

  it('answers in the group while someone has not yet said who they are, and does not run the household coach', async () => {
    const { familyId, userId } = await seedClaimedHousehold();
    await seedRoster(familyId, userId, 'roles_proposed', { status: 'asked', confirmedRole: null });
    await db.database
      .update(schema.linqGroupRosters)
      .set({ askedAt: NOW })
      .where(eq(schema.linqGroupRosters.chatId, CHAT));
    const opened = door('addressed');
    const voice = fakeSharedGroupComposer({
      body: 'Nothing in this chat for tomorrow yet.',
    });
    Object.assign(opened.deps, { sharedGroupVoice: voice });

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow', 'in-asking')),
      opened.deps,
    );

    expect(await response.json()).toMatchObject({
      outcome: 'group_safe_reply',
      reason: 'group_roles_unconfirmed',
    });
    expect(opened.jobs).toEqual([]);
    expect(opened.sends).toEqual([
      { chatId: CHAT, text: 'Nothing in this chat for tomorrow yet.' },
    ]);
  });

  it('goes to the coach in a confirmed group of parents', async () => {
    const { familyId, userId } = await seedClaimedHousehold();
    await seedRoster(familyId, userId, 'confirmed', {
      status: 'confirmed',
      confirmedRole: 'co_parent',
    });
    const { deps, jobs } = door('addressed', [PARENT, OTHER]);

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow', 'in-parents')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'handed_off' });
    expect(jobs).toHaveLength(1);
    expect(await budgetRows()).toEqual([{ identifier: CHAT, route: 'linq-group-inbound' }]);
  });

  it('answers nothing into a confirmed group of parents when an Apple-ID email is also in it', async () => {
    const { familyId, userId } = await seedClaimedHousehold();
    await seedRoster(familyId, userId, 'confirmed', {
      status: 'confirmed',
      confirmedRole: 'co_parent',
    });
    const { deps, jobs, sends, transport } = door('addressed', [
      PARENT,
      OTHER,
      'nanny@example.com',
    ]);

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow', 'in-email-present')),
      deps,
    );

    expect(await response.json()).toEqual({
      outcome: 'group_coach_refused',
      reason: 'participant_unresolved',
    });
    expect(jobs).toEqual([]);
    expect(sends).toEqual([]);
    expect(transport.bodies()).toEqual([]);
    const audit = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'linq_group_coach_held'));
    expect(audit).toEqual([{ after: { reason: 'participant_unresolved' } }]);
  });

  it(`holds the chat at ${RATE_LIMITS['linq-group-inbound'].limit} coach turns an hour, silently`, async () => {
    const { familyId } = await seedClaimedHousehold();
    const { deps, jobs, sends, transport } = door('addressed');
    const limit = RATE_LIMITS['linq-group-inbound'].limit;
    const spend = new PostgresRateLimiter(db.database);
    for (let i = 0; i < limit; i += 1) {
      await spend.check(CHAT, 'linq-group-inbound', RATE_LIMITS['linq-group-inbound']);
    }

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow', 'in-over')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'group_rate_limited' });
    expect(jobs).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([]);
    expect(sends).toEqual([]);
    expect(transport.bodies()).toEqual([]);
  });

  it('item 5: reads the turn by the model, not by the words — a message naming Hale read as chatter stays silent', async () => {
    const { familyId } = await seedClaimedHousehold();
    const { deps, jobs, sends, transport, readerSeen } = door('chatter');

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, what time is Maya done?', 'in-named-chatter')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'group_chatter_ignored' });
    expect(readerSeen.map((input) => input.text)).toEqual(['Hale, what time is Maya done?']);
    expect(jobs).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([]);
    expect(sends).toEqual([]);
    expect(transport.bodies()).toEqual([]);
  });

  it('item 5: a failed read sends nothing, records nothing and spends nothing', async () => {
    const { familyId } = await seedClaimedHousehold();
    const { deps, jobs, outcomes, sends, transport } = door(null);

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow?', 'in-unread')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'group_turn_unread' });
    expect(outcomes).toEqual(['ignored: group_turn_unread']);
    expect(jobs).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([]);
    expect(await budgetRows()).toEqual([]);
    expect(sends).toEqual([]);
    expect(transport.bodies()).toEqual([]);
  });

  it('item 5: with the reader dark there is no keyword fallback — Hale stays silent even when named', async () => {
    vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', '');
    const { familyId } = await seedClaimedHousehold();
    const { deps, jobs, sends, transport, readerSeen } = door('addressed');

    const response = await handleLinqInboundRequest(
      signed(groupMessage('Hale, is swim still on tomorrow?', 'in-reader-off')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'group_turn_reader_off' });
    expect(readerSeen).toEqual([]);
    expect(jobs).toEqual([]);
    expect(await inboundRows(familyId)).toEqual([]);
    expect(await budgetRows()).toEqual([]);
    expect(sends).toEqual([]);
    expect(transport.bodies()).toEqual([]);
  });

  it('routes chatter to the coach as today when the flag is dark', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', '');
    const { familyId } = await seedClaimedHousehold();
    const { deps, jobs } = door();

    const response = await handleLinqInboundRequest(
      signed(groupMessage('love you, see you tonight', 'in-dark')),
      deps,
    );

    expect(await response.json()).toEqual({ outcome: 'handed_off' });
    expect(jobs).toHaveLength(1);
    expect(await inboundRows(familyId)).toEqual([{ body: 'love you, see you tonight' }]);
    expect(await budgetRows()).toEqual([
      { identifier: phoneBlindIndex(PARENT), route: 'sms-inbound' },
    ]);
  });
});
