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
import { PostgresRateLimiter } from '~/lib/rate-limit/postgres';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { fakeGroupOnboardingComposer } from './group-onboarding-voice-fake';
import type { GroupTurnReader, GroupTurnReading } from './group-turn-reader';
import { handleLinqInboundRequest } from './inbound';
import type { ListChatHandles } from './roster';
import type { RosterReading } from './roster-reading';
import type { SharedGroupLine } from './shared-group-line-input';
import type { SharedGroupReader, SharedGroupReading } from './shared-group-reading';
import { fakeSharedGroupComposer } from './shared-group-voice-fake';

/**
 * Preview, 4 Dec 2026, main 4c339c12. Two group asks went nowhere:
 * a mixed-family weekend and driving ask (`group_mixed_family`, `hold: not_sent`),
 * and a same-family role claim plus the next weekend ask (`seat_needs_parent_grant`,
 * then `group_coach_refused` / `group_roles_unconfirmed`). These drive the real
 * inbound door. A scripted reader and composer stand in for the model.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const SECRET_BYTES = Buffer.alloc(32, 9);
const HALE = '+14165550100';
const SAM = '+14375550701';
const ALEX = '+14375550813';
const JO = '+14375550814';
const NANA = '+14375550815';
const STRANGER = '+14375550999';
const NOW = new Date('2026-12-04T15:00:00.000Z');
const TS = String(Math.floor(NOW.getTime() / 1000));
const PRIVATE_SAM = 'Zephyrina';
const PRIVATE_ALEX = 'Quillon';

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
  vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'false');
  vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'false');
  vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'false');
  vi.stubEnv('LINQ_GROUP_MEMBERS_ENABLED', 'false');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('truncate table families, users, rate_limits cascade');
});

async function seedParent(phone: string, name: string, childName: string) {
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: name, provinceOrState: 'ON' })
    .returning({ id: schema.families.id });
  const familyId = family?.id as string;
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `sms:${name}:${phone}`, name })
    .returning({ id: schema.users.id });
  const userId = user?.id as string;
  await db.database.insert(schema.familyMembers).values({
    familyId,
    userId,
    role: 'primary_parent',
  });
  await db.database.insert(schema.parentChannels).values({
    userId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: NOW,
  });
  await db.database.insert(schema.children).values({
    familyId,
    name: childName,
    dateOfBirth: '2022-04-04',
  });
  return { familyId, userId };
}

function signed(body: unknown, webhookId: string): Request {
  const raw = JSON.stringify(body);
  const mac = createHmac('sha256', SECRET_BYTES)
    .update(`${webhookId}.${TS}.${raw}`)
    .digest('base64');
  return new Request('https://app.villagehale.com/api/channels/linq/inbound?version=2026-02-03', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': webhookId,
      'webhook-timestamp': TS,
      'webhook-signature': `v1,${mac}`,
    },
    body: raw,
  });
}

function groupMessage(input: {
  chatId: string;
  text: string;
  messageId: string;
  sender: string;
  handles: string[];
}) {
  return {
    api_version: 'v3',
    webhook_version: '2026-02-03',
    event_type: 'message.received',
    event_id: input.messageId,
    created_at: NOW.toISOString(),
    data: {
      chat: {
        id: input.chatId,
        is_group: true,
        handles: [
          { handle: HALE, is_me: true },
          ...input.handles.map((handle) => ({ handle, is_me: false })),
        ],
      },
      id: input.messageId,
      direction: 'inbound',
      sender_handle: { handle: input.sender, is_me: false },
      parts: [{ type: 'text', value: input.text }],
      sent_at: NOW.toISOString(),
      service: 'iMessage',
    },
  };
}

function sharedReading(intent: SharedGroupReading['intent']): SharedGroupReader {
  return {
    async read() {
      return {
        intent,
        role: 'unclear',
        familyLabel: null,
        kidName: null,
        confidence: 'high',
      };
    },
  };
}

/** Declines while it may, then writes from the facts it was given. A private name in those facts is repeated, so a leak fails the send. */
function leakingComposer() {
  return fakeSharedGroupComposer({
    decline: true,
    body: (input: SharedGroupLine) => {
      const blob = JSON.stringify(input);
      if (blob.includes(PRIVATE_SAM) || blob.includes(PRIVATE_ALEX)) {
        return `${PRIVATE_SAM} is free and ${PRIVATE_ALEX} is not.`;
      }
      const grant = input.facts.needsGrant;
      if (grant && typeof grant === 'object') {
        return 'Sam, is it ok that Jo is the other parent?';
      }
      return 'Nothing in this chat for the weekend yet, from what was said here. Sunday stays open if someone wants it there. I can keep the driving note in this chat. Say who is taking Saturday morning when you know.';
    },
  });
}

function door(input: {
  chatId: string;
  present: string[];
  sharedIntent?: SharedGroupReading['intent'];
  groupReading?: GroupTurnReading;
  rosterReading?: RosterReading;
}) {
  const voice = leakingComposer();
  const jobs: ChannelMessageReceivedJob[] = [];
  const direct: Array<{ chatId: string; text: string }> = [];
  const sends: Array<{ chatId: string; text: string }> = [];
  const listHandles: ListChatHandles = async () => ({
    status: 'ok',
    handles: input.present,
    isGroup: true,
  });
  const groupTurnReader: GroupTurnReader = {
    async read() {
      return input.groupReading ?? 'question_for_hale';
    },
  };
  const intake: IntakeDeps = {
    transport: new FakeTransport(),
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
    countOutcome: async () => {},
    now: () => NOW,
    groupVoice: fakeGroupOnboardingComposer(),
    sharedGroupVoice: voice,
    sharedGroupReader: sharedReading(input.sharedIntent ?? 'question'),
    readGroupReply: async () =>
      input.rosterReading ?? {
        kind: 'role' as const,
        role: 'parent' as const,
        parentRole: null,
        relation: null,
      },
    listChatHandles: listHandles,
    groupLimiter: new PostgresRateLimiter(db.database),
    groupTurnReader,
    oneToOne: async (notice: { chatId: string; text: string }) => {
      direct.push(notice);
      return { providerMessageId: `direct-${direct.length}` };
    },
    sendGroupText: async (notice: { chatId: string; text: string }) => {
      sends.push(notice);
      return { providerMessageId: `out-${sends.length}` };
    },
  } as unknown as Parameters<typeof handleLinqInboundRequest>[1];
  return { deps, jobs, direct, sends, voice };
}

function bubblesOf(text: string): string[] {
  return text
    .split(/\n\n/)
    .map((bubble) => bubble.trim())
    .filter((bubble) => bubble.length > 0);
}

function assertGroupBubbles(text: string) {
  const bubbles = bubblesOf(text);
  expect(bubbles.length).toBeGreaterThan(0);
  for (const bubble of bubbles) {
    expect(bubble.length).toBeLessThanOrEqual(160);
    expect((bubble.match(/\?/g) ?? []).length).toBeLessThanOrEqual(1);
  }
}

async function post(
  deps: Parameters<typeof handleLinqInboundRequest>[1],
  message: ReturnType<typeof groupMessage>,
) {
  const response = await handleLinqInboundRequest(signed(message, message.event_id), deps);
  return response.json() as Promise<Record<string, unknown>>;
}

describe('group asks are never silent', () => {
  it('answers a mixed-family weekend ask instead of holding the chat', async () => {
    vi.stubEnv('LINQ_MULTI_FAMILY_GROUPS_ENABLED', 'true');
    await seedParent(SAM, 'Sam', PRIVATE_SAM);
    await seedParent(ALEX, 'Alex', PRIVATE_ALEX);
    const chatId = 'chat-mixed-weekend';
    const { deps, sends, direct, voice } = door({
      chatId,
      present: [SAM, ALEX],
      sharedIntent: 'question',
    });

    const body = await post(
      deps,
      groupMessage({
        chatId,
        text: "what's on this weekend?",
        messageId: 'in-weekend',
        sender: SAM,
        handles: [SAM, ALEX],
      }),
    );

    expect(body).not.toEqual({ outcome: 'group_mixed_family', hold: 'not_sent' });
    expect(sends.map((send) => send.chatId)).toEqual([chatId]);
    expect(direct).toEqual([]);
    const text = sends.map((send) => send.text).join('\n');
    expect(text).not.toContain(PRIVATE_SAM);
    expect(text).not.toContain(PRIVATE_ALEX);
    assertGroupBubbles(text);
    expect(voice.calls.some((call) => JSON.stringify(call.input).includes(PRIVATE_SAM))).toBe(
      false,
    );
    expect(voice.calls.some((call) => !call.input.mayDecline)).toBe(true);
  });

  it('answers a mixed-family driving ask in the group when the shared-group flag is off', async () => {
    await seedParent(SAM, 'Sam', PRIVATE_SAM);
    await seedParent(ALEX, 'Alex', PRIVATE_ALEX);
    const chatId = 'chat-mixed-driving';
    const { deps, sends, direct } = door({ chatId, present: [SAM, ALEX] });

    const body = await post(
      deps,
      groupMessage({
        chatId,
        text: "who's driving Saturday? remind whoever's driving, in this chat",
        messageId: 'in-driving',
        sender: ALEX,
        handles: [SAM, ALEX],
      }),
    );

    expect(body).not.toEqual({ outcome: 'group_mixed_family', hold: 'not_sent' });
    expect(sends.map((send) => send.chatId)).toEqual([chatId]);
    expect(direct).toEqual([]);
    const text = sends.map((send) => send.text).join('\n');
    expect(text).not.toContain(PRIVATE_SAM);
    expect(text).not.toContain(PRIVATE_ALEX);
    assertGroupBubbles(text);
  });

  it('keeps an unknown sender on the silent hold', async () => {
    await seedParent(SAM, 'Sam', PRIVATE_SAM);
    const chatId = 'chat-stranger';
    const { deps, sends, direct } = door({ chatId, present: [SAM, STRANGER] });

    const body = await post(
      deps,
      groupMessage({
        chatId,
        text: "what's on this weekend?",
        messageId: 'in-stranger',
        sender: STRANGER,
        handles: [SAM, STRANGER],
      }),
    );

    expect(body).toMatchObject({ outcome: 'group_unknown_sender', hold: 'not_sent' });
    expect(sends).toEqual([]);
    expect(direct).toEqual([]);
  });

  it('asks the parent to grant Jo in the group and does not seat Jo', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'true');
    const sam = await seedParent(SAM, 'Sam', PRIVATE_SAM);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-same-family' })
      .where(eq(schema.families.id, sam.familyId));
    const [roster] = await db.database
      .insert(schema.linqGroupRosters)
      .values({
        chatId: 'chat-same-family',
        familyId: sam.familyId,
        source: 'new_group',
        status: 'roles_proposed',
        askedAt: NOW,
      })
      .returning({ id: schema.linqGroupRosters.id });
    const rosterId = roster?.id as string;
    await db.database.insert(schema.linqGroupRosterMembers).values([
      {
        rosterId,
        chatId: 'chat-same-family',
        phoneE164Encrypted: encryptString(SAM),
        phoneE164Hash: phoneBlindIndex(SAM),
        knownUserId: sam.userId,
        status: 'known_parent',
      },
      {
        rosterId,
        chatId: 'chat-same-family',
        phoneE164Encrypted: encryptString(JO),
        phoneE164Hash: phoneBlindIndex(JO),
        status: 'asked',
      },
      {
        rosterId,
        chatId: 'chat-same-family',
        phoneE164Encrypted: encryptString(NANA),
        phoneE164Hash: phoneBlindIndex(NANA),
        status: 'asked',
      },
    ]);
    const { deps, sends, direct, jobs } = door({
      chatId: 'chat-same-family',
      present: [SAM, JO, NANA],
    });

    const body = await post(
      deps,
      groupMessage({
        chatId: 'chat-same-family',
        text: "I'm Jo, the kids' other parent",
        messageId: 'in-jo',
        sender: JO,
        handles: [SAM, JO, NANA],
      }),
    );

    expect(body.outcome).toBe('seat_needs_parent_grant');
    expect(sends.map((send) => send.chatId)).toEqual(['chat-same-family']);
    expect(direct).toEqual([]);
    expect(jobs).toEqual([]);
    const text = sends[0]?.text ?? '';
    expect((text.match(/\?/g) ?? []).length).toBe(1);
    expect(text).not.toContain(PRIVATE_SAM);
    assertGroupBubbles(text);
    const roles = await db.database
      .select({ role: schema.familyMembers.role })
      .from(schema.familyMembers);
    expect(roles.map((row) => row.role)).toEqual(['primary_parent']);
    const refused = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'linq_group_member_refused'));
    expect(refused.map((row) => row.after)).toEqual([
      { reason: 'seat_needs_parent_grant', claimedRole: 'co_parent', via: 'own_reply' },
    ]);
  });

  it('answers the next weekend ask while roles are still unconfirmed, without the household coach', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('LINQ_GROUP_TURN_AI_ENABLED', 'true');
    const sam = await seedParent(SAM, 'Sam', PRIVATE_SAM);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: 'chat-same-weekend' })
      .where(eq(schema.families.id, sam.familyId));
    const [roster] = await db.database
      .insert(schema.linqGroupRosters)
      .values({
        chatId: 'chat-same-weekend',
        familyId: sam.familyId,
        source: 'new_group',
        status: 'roles_proposed',
        askedAt: NOW,
      })
      .returning({ id: schema.linqGroupRosters.id });
    const rosterId = roster?.id as string;
    await db.database.insert(schema.linqGroupRosterMembers).values([
      {
        rosterId,
        chatId: 'chat-same-weekend',
        phoneE164Encrypted: encryptString(SAM),
        phoneE164Hash: phoneBlindIndex(SAM),
        knownUserId: sam.userId,
        status: 'known_parent',
      },
      {
        rosterId,
        chatId: 'chat-same-weekend',
        phoneE164Encrypted: encryptString(JO),
        phoneE164Hash: phoneBlindIndex(JO),
        status: 'refused',
      },
      {
        rosterId,
        chatId: 'chat-same-weekend',
        phoneE164Encrypted: encryptString(NANA),
        phoneE164Hash: phoneBlindIndex(NANA),
        status: 'asked',
      },
    ]);
    const { deps, sends, direct, jobs } = door({
      chatId: 'chat-same-weekend',
      present: [SAM, JO, NANA],
      groupReading: 'question_for_hale',
    });

    const body = await post(
      deps,
      groupMessage({
        chatId: 'chat-same-weekend',
        text: "what's on this weekend?",
        messageId: 'in-same-weekend',
        sender: SAM,
        handles: [SAM, JO, NANA],
      }),
    );

    expect(body).not.toEqual({
      outcome: 'group_coach_refused',
      reason: 'group_roles_unconfirmed',
    });
    expect(jobs).toEqual([]);
    expect(direct).toEqual([]);
    expect(sends.map((send) => send.chatId)).toEqual(['chat-same-weekend']);
    const text = sends.map((send) => send.text).join('\n');
    expect(text).not.toContain(PRIVATE_SAM);
    assertGroupBubbles(text);
  });
});
