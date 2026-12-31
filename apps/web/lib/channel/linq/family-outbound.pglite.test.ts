import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { type TestDb, createTestDb, seedChild } from '~/lib/testing/pglite';
import { queueActivityDecisionFromReply } from './activity-decision';
import {
  deliverFamilyOutbound,
  familyOutboundTarget,
  familySpeech,
  flushGroupDecisionSyncs,
  noteGroupSyncConversation,
  queueGroupActivityDecision,
} from './family-outbound';
import { LINQ_GROUP_TRIGGER_PHRASE } from './group';
import type { ListChatHandles } from './roster';
import { createLinqPhoneTransport } from './transport';

/**
 * A claimed group is the home channel. No group keeps the caller's door.
 * A 1:1 decision posts one sync bubble into the group and does not text SMS.
 */

const GROUP = 'chat-home';
const PERSONAL = 'chat-one-to-one';
const GROUP_MESSAGES = `https://api.linqapp.com/api/partner/v3/chats/${GROUP}/messages`;
const NOW = new Date('2026-09-24T15:00:00.000Z');
const KEY = Buffer.alloc(32, 5).toString('base64');
const HALE = '+15555550120';
const PARENT = '+15555550121';
const DAD = '+15555550122';
const GRANDMA = '+15555550123';
const FRIEND = '+15555550124';
const NANNY_EMAIL = 'nanny@example.com';

function present(...handles: string[]): ListChatHandles {
  return async () => ({ status: 'ok', handles, isGroup: true });
}

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
  vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  vi.stubEnv('LINQ_FROM_E164', HALE);
  // No test reaches the network: a send or read without its own wire() lands here.
  wire();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db.exec('truncate table families, users cascade');
});

function wire(): {
  fetch: typeof fetch;
  linqUrls: () => string[];
  twilioUrls: () => string[];
  bodies: () => string;
} {
  const linqUrls: string[] = [];
  const twilioUrls: string[] = [];
  const bodies: string[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const target = String(url);
    // The floor's live read: the household's two parents are in the chat.
    if (init?.method === 'GET' && target.endsWith(`/chats/${GROUP}`)) {
      return Response.json({
        chat: { id: GROUP, is_group: true, handles: [{ handle: PARENT }, { handle: DAD }] },
      });
    }
    if (target.includes('twilio.com')) twilioUrls.push(target);
    else linqUrls.push(target);
    if (init?.body) bodies.push(String(init.body));
    return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
  });
  // Paths with no fetch seam (the decision queue) read the chat through the global fetch.
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetch: fetchMock as unknown as typeof fetch,
    linqUrls: () => linqUrls,
    twilioUrls: () => twilioUrls,
    bodies: () => bodies.join('\n'),
  };
}

async function seed(chatId: string | null): Promise<{ familyId: string; parentUserId: string }> {
  const [family] = await db.database
    .insert(schema.families)
    .values({
      displayName: 'Barton + kids',
      provinceOrState: 'ON',
      postalCode: 'M6H2H9',
      linqGroupChatId: chatId,
    })
    .returning({ id: schema.families.id });
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `imessage:${family?.id}`, name: 'Barton' })
    .returning({ id: schema.users.id });
  const familyId = family?.id as string;
  const parentUserId = user?.id as string;
  await db.database.insert(schema.familyMembers).values({
    familyId,
    userId: parentUserId,
    role: 'primary_parent',
  });
  return { familyId, parentUserId };
}

async function seedParentsRoster(familyId: string, chatId: string): Promise<void> {
  const [roster] = await db.database
    .insert(schema.linqGroupRosters)
    .values({ chatId, familyId, source: 'added_to_existing', status: 'confirmed' })
    .returning({ id: schema.linqGroupRosters.id });
  for (const [phone, status, confirmedRole] of [
    [PARENT, 'known_parent', null],
    [DAD, 'confirmed', 'co_parent'],
  ] as const) {
    await db.database.insert(schema.linqGroupRosterMembers).values({
      rosterId: roster?.id as string,
      chatId,
      phoneE164Hash: phoneBlindIndex(phone),
      status,
      confirmedRole,
    });
  }
}

/** A claimed chat whose confirmed roster is the two parents. */
async function seedHousehold(chatId: string): Promise<{ familyId: string; parentUserId: string }> {
  const seeded = await seed(chatId);
  await seedParentsRoster(seeded.familyId, chatId);
  return seeded;
}

describe('familyOutboundTarget', () => {
  it('returns the group when one is claimed', async () => {
    const seeded = await seedHousehold(GROUP);
    await expect(
      familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
        listChatHandles: present(PARENT, DAD),
      }),
    ).resolves.toEqual({
      channel: 'group',
      chatId: GROUP,
      familyId: seeded.familyId,
    });
  });

  it('stays on the legacy door when the family has no group', async () => {
    const seeded = await seed(null);
    await expect(familyOutboundTarget(db.database, seeded.familyId)).resolves.toEqual({
      channel: 'legacy',
    });
  });
});

describe('deliverFamilyOutbound with Kat bubbles', () => {
  const PAGE = 'https://www.toronto.ca/fixture/parent-and-tot-swim';
  const BODY = `Parent and tot swim at Wellesley has room Saturday 9:30. ${PAGE}\n\nWant the Sunday one too?`;

  it('lit, sends the page as a bubble of its own right after its words, keyed per bubble', async () => {
    vi.stubEnv('KAT_PROACTIVE_BUBBLES_ENABLED', 'true');
    const seeded = await seed(null);
    const legacy = new FakeTransport();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: BODY,
      to: '+14165550100',
      legacy,
      sendKey: 'nudge-1',
      pages: [PAGE],
    });
    expect(delivered.status).toBe('sent');
    expect(legacy.bodies()).toEqual([
      'Parent and tot swim at Wellesley has room Saturday 9:30.',
      PAGE,
      'Want the Sunday one too?',
    ]);
    expect(legacy.sent.map((sent) => sent.sendKey)).toEqual([
      'nudge-1:0',
      'nudge-1:1',
      'nudge-1:2',
    ]);
  });

  it('lit, threads and carries media on the first bubble only', async () => {
    vi.stubEnv('KAT_PROACTIVE_BUBBLES_ENABLED', 'true');
    const seeded = await seed(null);
    const legacy = new FakeTransport();
    await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: `Swim has room Saturday. ${PAGE}`,
      to: '+14165550100',
      legacy,
      replyIn: { chatId: PERSONAL, messageId: 'msg-ask' },
      pages: [PAGE],
    });
    expect(legacy.sent).toHaveLength(2);
    expect(legacy.sent[0]).toMatchObject({
      body: 'Swim has room Saturday.',
      replyIn: { chatId: PERSONAL },
    });
    expect(legacy.sent[1]?.body).toBe(PAGE);
    expect(legacy.sent[1]?.replyIn).toBeUndefined();
  });

  it('dark, sends the body whole as one text, as before', async () => {
    const seeded = await seed(null);
    const legacy = new FakeTransport();
    await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: BODY,
      to: '+14165550100',
      legacy,
      sendKey: 'nudge-1',
      pages: [PAGE],
    });
    expect(legacy.bodies()).toEqual([BODY]);
    expect(legacy.sent[0]?.sendKey).toBe('nudge-1');
  });

  it('lit, a body carrying none of its pages goes out as one text', async () => {
    vi.stubEnv('KAT_PROACTIVE_BUBBLES_ENABLED', 'true');
    const seeded = await seed(null);
    const legacy = new FakeTransport();
    await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: 'Swim has room Saturday.',
      to: '+14165550100',
      legacy,
      sendKey: 'nudge-2',
      pages: [PAGE],
    });
    expect(legacy.bodies()).toEqual(['Swim has room Saturday.']);
    expect(legacy.sent[0]?.sendKey).toBe('nudge-2');
  });
});

describe('deliverFamilyOutbound URL bubbles', () => {
  const PAGE = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
  const SENTENCE =
    "I hit an unexpected field on the form for Ada's Gymnastics - Beginner registration, so I stopped and nothing was charged. You can finish registering at the link.";

  it('lit, a registration URL joined by a line break goes out as its own bubble, and the first send keeps its key', async () => {
    vi.stubEnv('URL_OWN_BUBBLE_ENABLED', 'true');
    const seeded = await seed(null);
    const legacy = new FakeTransport();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: `${SENTENCE}\n${PAGE}`,
      to: '+14165550100',
      legacy,
      sendKey: 'plan-notice-1',
    });
    expect(delivered.status).toBe('sent');
    expect(legacy.bodies()).toEqual([SENTENCE, PAGE]);
    expect(legacy.sent.map((sent) => sent.sendKey)).toEqual(['plan-notice-1', 'plan-notice-1:url']);
  });

  it('dark, the same body stays one text, as today', async () => {
    const seeded = await seed(null);
    const legacy = new FakeTransport();
    await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: `${SENTENCE}\n${PAGE}`,
      to: '+14165550100',
      legacy,
      sendKey: 'plan-notice-1',
    });
    expect(legacy.bodies()).toEqual([`${SENTENCE}\n${PAGE}`]);
    expect(legacy.sent[0]?.sendKey).toBe('plan-notice-1');
  });
});

describe('deliverFamilyOutbound', () => {
  it('sends a scheduled-style body to the group and not to SMS', async () => {
    const seeded = await seedHousehold(GROUP);
    const legacy = new FakeTransport();
    const http = wire();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: 'Richmond Hill rec opens Tuesday.',
      to: '+14165550100',
      legacy,
      fetch: http.fetch,
      shareGroupCap: false,
      target: await familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
      }),
    });
    expect(delivered).toMatchObject({ status: 'sent', channel: 'imessage', chatId: GROUP });
    expect(legacy.sent).toEqual([]);
    expect(http.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(http.twilioUrls()).toEqual([]);
    expect(http.bodies()).toContain('Richmond Hill rec opens Tuesday.');
  });

  it('keeps a family without a group on the legacy transport', async () => {
    const seeded = await seed(null);
    const legacy = new FakeTransport();
    const http = wire();
    vi.stubGlobal('fetch', http.fetch);
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: 'Same nudge as before.',
      to: '+14165550100',
      legacy,
      fetch: http.fetch,
    });
    expect(delivered.status).toBe('sent');
    if (delivered.status === 'sent') expect(delivered.channel).toBe('sms');
    expect(legacy.bodies()).toEqual(['Same nudge as before.']);
    expect(http.linqUrls()).toEqual([]);
    expect(http.twilioUrls()).toEqual([]);
  });

  it('a later answer to a 1:1 ask stays in that chat, threaded, though the household has a group', async () => {
    const seeded = await seedHousehold(GROUP);
    const target = await familyOutboundTarget(db.database, seeded.familyId, {
      contentClass: 'schedule',
      listChatHandles: present(PARENT, DAD),
    });
    // Positive control: this household's sends go to the group.
    expect(target).toMatchObject({ channel: 'group', chatId: GROUP });

    const legacy = new FakeTransport();
    const http = wire();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: 'Tiny Gym runs Sundays 9:30.',
      to: '+14165550100',
      legacy,
      fetch: http.fetch,
      target,
      replyIn: { chatId: PERSONAL, messageId: 'msg-carried-promise' },
      now: NOW,
    });

    expect(delivered.status).toBe('sent');
    expect(legacy.sent).toEqual([
      expect.objectContaining({
        body: 'Tiny Gym runs Sundays 9:30.',
        replyIn: { chatId: PERSONAL, messageId: 'msg-carried-promise' },
      }),
    ]);
    expect(http.linqUrls()).toEqual([]);
  });
});

/**
 * VIL-683 · a Hale-initiated text the send seam refuses as garbled, on the real Linq doors
 * (the group chat send and the 1:1 phone transport, fetch spied). Its writer was already
 * asked once more: nothing is sent, the delivery is skipped by name, and the family's
 * audit trail says so by surface and reason only.
 */
describe('a garbled family text is skipped and on the audit trail', () => {
  const GARBLED = 'Natation prรฉscolaire sam. 9h00';

  async function garbledAudits(familyId: string) {
    const rows = await db.database
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, familyId));
    return rows.filter((row) => row.actionTaken === 'channel_text_garbled');
  }

  it('in the household group', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seeded = await seedHousehold(GROUP);
    const http = wire();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: GARBLED,
      to: '+14165550100',
      legacy: new FakeTransport(),
      fetch: http.fetch,
      shareGroupCap: false,
      target: await familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
        listChatHandles: present(PARENT, DAD),
      }),
    });
    expect(delivered).toEqual({ status: 'skipped', reason: 'garbled_text' });
    expect(http.linqUrls()).toEqual([]);
    expect(await garbledAudits(seeded.familyId)).toEqual([
      expect.objectContaining({
        actor: 'system',
        audience: null,
        after: { surface: 'family_outbound', reason: 'garbled_text' },
      }),
    ]);
  });

  it('on the 1:1 door', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seeded = await seed(null);
    const http = wire();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: GARBLED,
      to: '+14165550100',
      legacy: createLinqPhoneTransport({ fetch: http.fetch }),
      fetch: http.fetch,
    });
    expect(delivered).toEqual({ status: 'skipped', reason: 'garbled_text' });
    expect(http.linqUrls()).toEqual([]);
    expect(await garbledAudits(seeded.familyId)).toHaveLength(1);
  });

  it('the same text spelled right is sent, with no such row (positive control)', async () => {
    const seeded = await seedHousehold(GROUP);
    const http = wire();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: 'Natation préscolaire sam. 9h00',
      to: '+14165550100',
      legacy: new FakeTransport(),
      fetch: http.fetch,
      shareGroupCap: false,
      target: await familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
        listChatHandles: present(PARENT, DAD),
      }),
    });
    expect(delivered).toMatchObject({ status: 'sent', chatId: GROUP });
    expect(http.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(await garbledAudits(seeded.familyId)).toEqual([]);
  });
});

describe('a 1:1 decision syncs the group', () => {
  it('waits until the 1:1 is quiet, then posts one picked line and not SMS', async () => {
    const seeded = await seedHousehold(GROUP);
    const http = wire();
    const queued = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'swim',
        kid: 'Maya',
        day: 'Tuesday',
        time: '4:00',
      },
      now: NOW,
    });
    expect(queued).toBe('queued');
    const early = await flushGroupDecisionSyncs(db.database, { now: NOW, fetch: http.fetch });
    expect(early.sent).toBe(0);
    expect(http.linqUrls()).toEqual([]);
    const settled = new Date(NOW.getTime() + 10 * 60 * 1000);
    const flushed = await flushGroupDecisionSyncs(db.database, {
      now: settled,
      fetch: http.fetch,
    });
    expect(flushed.sent).toBe(1);
    expect(http.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(http.twilioUrls()).toEqual([]);
    expect(http.bodies()).toContain('Quick sync: Barton picked swim for Maya, Tuesday at 4:00.');
    expect(http.bodies()).not.toMatch(/inbox|subject|@|booked/i);
    const [row] = await db.database
      .select({
        channel: schema.channelMessages.channel,
        providerChatId: schema.channelMessages.providerChatId,
        templateKey: schema.channelMessages.templateKey,
      })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, seeded.familyId));
    expect(row).toMatchObject({
      channel: 'imessage',
      providerChatId: GROUP,
      templateKey: 'linq:group_sync',
    });
  });

  it('does not post a second bubble when the decision was already in the group', async () => {
    const seeded = await seedHousehold(GROUP);
    const http = wire();
    const result = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: GROUP,
      decision: {
        decision: 'passed',
        activity: 'swim',
        kid: 'Maya',
      },
      now: NOW,
    });
    expect(result).toBe('skipped');
    expect(http.linqUrls()).toEqual([]);
  });

  it('posts one bubble with every due line, including a pass', async () => {
    const seeded = await seedHousehold(GROUP);
    const http = wire();
    const decisions = [
      { decision: 'picked' as const, activity: 'swim', kid: 'Maya', day: 'Tuesday', time: '4:00' },
      { decision: 'passed' as const, activity: 'art', kid: 'Maya' },
      {
        decision: 'picked' as const,
        activity: 'music',
        kid: 'Leo',
        day: 'Wednesday',
        time: '5:00',
      },
      { decision: 'picked' as const, activity: 'dance', kid: 'Leo', day: 'Thursday', time: '6:00' },
    ];
    for (const [index, decision] of decisions.entries()) {
      await queueGroupActivityDecision(db.database, {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        originChatId: PERSONAL,
        decision,
        now: new Date(NOW.getTime() + index * 1000),
      });
    }
    const flushed = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 3 * 1000 + 10 * 60 * 1000),
      fetch: http.fetch,
    });
    expect(flushed.sent).toBe(1);
    expect(http.linqUrls()).toEqual([GROUP_MESSAGES]);
    const body = http.bodies();
    expect(body).toContain('Quick sync: Barton picked swim for Maya, Tuesday at 4:00.');
    expect(body).toContain('Quick sync: Barton passed on art for Maya.');
    expect(body).toContain('Quick sync: Barton picked music for Leo, Wednesday at 5:00.');
    expect(body).toContain('Quick sync: Barton picked dance for Leo, Thursday at 6:00.');
    expect(body).not.toMatch(/booked/i);
    const waiting = await db.database
      .select({
        activity: schema.groupDecisionSync.activity,
        flushedAt: schema.groupDecisionSync.flushedAt,
      })
      .from(schema.groupDecisionSync);
    expect(waiting).toHaveLength(4);
    expect(waiting.every((row) => row.flushedAt !== null)).toBe(true);
  });

  it('writes the sync in the named parent stored language after one off-language turn', async () => {
    const seeded = await seedHousehold(GROUP);
    await db.database
      .update(schema.families)
      .set({ primaryLanguage: 'fr' })
      .where(eq(schema.families.id, seeded.familyId));
    await db.database
      .update(schema.users)
      .set({ locale: 'zh', proactiveLanguage: 'en' })
      .where(eq(schema.users.id, seeded.parentUserId));
    await db.database.insert(schema.channelMessages).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      body: '今天中文',
    });
    expect(await familySpeech(db.database, seeded.familyId, seeded.parentUserId)).toMatchObject({
      language: 'en',
    });

    const http = wire();
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: { decision: 'picked', activity: 'swim', kid: 'Maya', day: 'Tuesday', time: '4:00' },
      now: NOW,
    });
    const flushed = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000),
      fetch: http.fetch,
    });
    expect(flushed.sent).toBe(1);
    expect(http.bodies()).toContain('Quick sync:');
    expect(http.bodies()).not.toContain('Pour info:');
  });

  it('uses the French template and waits out a later 1:1 reply', async () => {
    const seeded = await seedHousehold(GROUP);
    await db.database
      .update(schema.families)
      .set({ primaryLanguage: 'fr' })
      .where(eq(schema.families.id, seeded.familyId));
    const http = wire();
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: { decision: 'picked', activity: 'swim', kid: 'Maya', day: 'mardi', time: '16 h' },
      now: NOW,
    });
    const later = new Date(NOW.getTime() + 5 * 60 * 1000);
    await noteGroupSyncConversation(db.database, {
      familyId: seeded.familyId,
      originChatId: PERSONAL,
      now: later,
    });
    const early = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000),
      fetch: http.fetch,
    });
    expect(early.sent).toBe(0);
    const flushed = await flushGroupDecisionSyncs(db.database, {
      now: new Date(later.getTime() + 10 * 60 * 1000),
      fetch: http.fetch,
    });
    expect(flushed.sent).toBe(1);
    expect(http.bodies()).toContain('Pour info: Barton a choisi swim pour Maya, mardi a 16 h.');
  });

  it('does not queue a question or an incomplete pick', async () => {
    const seeded = await seedHousehold(GROUP);
    const skipped = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: { decision: 'picked', activity: 'swim', kid: 'Maya' },
      now: NOW,
    });
    expect(skipped).toBe('skipped');
  });

  it("never names a 13+ child in the group, at queue or at flush, while a younger child's pick still goes", async () => {
    const seeded = await seedHousehold(GROUP);
    await seedChild(db.database, seeded.familyId, 'Noor', 14 * 12, undefined, NOW);
    await seedChild(db.database, seeded.familyId, 'Maya', 4 * 12, undefined, NOW);
    const http = wire();
    const teen = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'hockey',
        kid: 'Noor',
        day: 'Monday',
        time: '6:00',
      },
      now: NOW,
    });
    expect(teen).toBe('skipped');
    // A row already waiting — queued before the gate, or before a birthday — is still held back.
    await db.database.insert(schema.groupDecisionSync).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: 'passed',
      activity: 'debate',
      kid: 'Noor',
      flushAfter: NOW,
      createdAt: NOW,
    });
    const younger = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: { decision: 'picked', activity: 'swim', kid: 'Maya', day: 'Tuesday', time: '4:00' },
      now: NOW,
    });
    expect(younger).toBe('queued');
    const flushed = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000),
      fetch: http.fetch,
    });
    expect(flushed.sent).toBe(1);
    const body = http.bodies();
    expect(body).toContain('Quick sync: Barton picked swim for Maya, Tuesday at 4:00.');
    expect(body).not.toContain('Noor');
    expect(body).not.toMatch(/hockey|debate/);
  });

  it("a teen-withheld close writes one body-free closed-unsent row, beside the younger child's sent line", async () => {
    const seeded = await seedHousehold(GROUP);
    await seedChild(db.database, seeded.familyId, 'Noor', 14 * 12, undefined, NOW);
    await seedChild(db.database, seeded.familyId, 'Maya', 4 * 12, undefined, NOW);
    const http = wire();
    await db.database.insert(schema.groupDecisionSync).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: 'passed',
      activity: 'debate',
      kid: 'Noor',
      flushAfter: NOW,
      createdAt: NOW,
    });
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: { decision: 'picked', activity: 'swim', kid: 'Maya', day: 'Tuesday', time: '4:00' },
      now: NOW,
    });

    const flushed = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000),
      fetch: http.fetch,
    });

    expect(flushed.sent).toBe(1);
    const rows = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, seeded.familyId));
    expect(rows.filter((row) => row.actionTaken === 'group_decision_sync_closed_unsent')).toEqual([
      {
        actionTaken: 'group_decision_sync_closed_unsent',
        after: { reason: 'teen_withheld', count: 1 },
      },
    ]);
    expect(rows.map((row) => row.actionTaken)).toContain('group_decision_sync_sent');
    expect(JSON.stringify(rows)).not.toMatch(/Noor|debate/);
  });

  it('a sync closed unsent on the legacy channel names why: the kill switch, or the chat cleared after queueing', async () => {
    const off = await seedHousehold(GROUP);
    const cleared = await seedHousehold('chat-home-cleared');
    const http = wire();
    const waitingFor = (seeded: { familyId: string; parentUserId: string }) =>
      db.database.insert(schema.groupDecisionSync).values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        originChatId: PERSONAL,
        decision: 'passed',
        activity: 'swim',
        kid: 'Maya',
        flushAfter: NOW,
        createdAt: NOW,
      });
    const closedRows = (familyId: string) =>
      db.database
        .select({ actionTaken: schema.auditLog.actionTaken, after: schema.auditLog.after })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, familyId));
    const legacyClose = [
      {
        actionTaken: 'group_decision_sync_closed_unsent',
        after: { reason: 'legacy_channel', count: 1 },
      },
    ];

    await waitingFor(off);
    vi.stubEnv('LINQ_GROUP_COPARENT', 'off');
    await flushGroupDecisionSyncs(db.database, { now: NOW, fetch: http.fetch });
    expect(await closedRows(off.familyId)).toEqual(legacyClose);

    vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
    await waitingFor(cleared);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: null })
      .where(eq(schema.families.id, cleared.familyId));
    await flushGroupDecisionSyncs(db.database, { now: NOW, fetch: http.fetch });
    expect(await closedRows(cleared.familyId)).toEqual(legacyClose);
    expect(http.linqUrls()).toEqual([]);
  });

  it("on Preview a sweep touches only allowlisted families: another family's queued sync stays queued, unaudited", async () => {
    const testFamily = await seedHousehold(GROUP);
    const prodFamily = await seedHousehold('chat-home-cleared');
    // With no chat claimed now, a sweep that reached this family would close its sync unsent.
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: null })
      .where(eq(schema.families.id, prodFamily.familyId));
    for (const seeded of [testFamily, prodFamily]) {
      await db.database.insert(schema.groupDecisionSync).values({
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        originChatId: PERSONAL,
        decision: 'passed',
        activity: 'swim',
        kid: 'Maya',
        flushAfter: NOW,
        createdAt: NOW,
      });
    }
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', testFamily.familyId);
    const http = wire();

    const flushed = await flushGroupDecisionSyncs(db.database, { now: NOW, fetch: http.fetch });

    expect(flushed).toEqual({ sent: 1, held: 0 });
    expect(http.linqUrls()).toEqual([GROUP_MESSAGES]);
    const prodRows = await db.database
      .select({ flushedAt: schema.groupDecisionSync.flushedAt })
      .from(schema.groupDecisionSync)
      .where(eq(schema.groupDecisionSync.familyId, prodFamily.familyId));
    expect(prodRows).toEqual([{ flushedAt: null }]);
    const prodAudit = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, prodFamily.familyId));
    expect(prodAudit).toEqual([]);
  });

  it('queues one row for a repeated pick, and does not sync it again the same day', async () => {
    const seeded = await seedHousehold(GROUP);
    const http = wire();
    const decision = {
      decision: 'picked' as const,
      activity: 'swim',
      kid: 'Maya',
      day: 'Tuesday',
      time: '4:00',
    };
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision,
      now: NOW,
    });
    const again = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision,
      now: new Date(NOW.getTime() + 60 * 1000),
    });
    expect(again).toBe('queued');
    const rows = await db.database
      .select({ id: schema.groupDecisionSync.id })
      .from(schema.groupDecisionSync);
    expect(rows).toHaveLength(1);
    const settled = new Date(NOW.getTime() + 11 * 60 * 1000);
    await flushGroupDecisionSyncs(db.database, { now: settled, fetch: http.fetch });
    const repeat = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision,
      now: new Date(settled.getTime() + 60 * 1000),
    });
    expect(repeat).toBe('skipped');
    const later = await flushGroupDecisionSyncs(db.database, {
      now: new Date(settled.getTime() + 20 * 60 * 1000),
      fetch: http.fetch,
    });
    expect(later.sent).toBe(0);
    expect(http.linqUrls()).toEqual([GROUP_MESSAGES]);
  });

  it('holds through quiet hours, then retries a failed send once', async () => {
    const seeded = await seedHousehold(GROUP);
    const quiet = new Date('2026-09-25T02:30:00.000Z');
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'passed',
        activity: 'art',
        kid: 'Maya',
      },
      now: new Date(quiet.getTime() - 11 * 60 * 1000),
    });
    const http = wire();
    const heldQuiet = await flushGroupDecisionSyncs(db.database, { now: quiet, fetch: http.fetch });
    expect(heldQuiet.sent).toBe(1);
    expect(http.linqUrls().length).toBeGreaterThan(0);
    const morning = new Date('2026-09-25T12:30:00.000Z');
    const sent = await flushGroupDecisionSyncs(db.database, { now: morning, fetch: http.fetch });
    expect(sent.sent).toBe(0);
    expect(http.bodies()).toContain('Quick sync: Barton passed on art for Maya.');

    const failing = vi.fn(async () => {
      throw new Error('linq down');
    });
    await db.exec('delete from channel_messages');
    await db.exec('delete from group_decision_sync');
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'swim',
        kid: 'Maya',
        day: 'Friday',
        time: '3:00',
      },
      now: NOW,
    });
    const failed = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000),
      fetch: failing as unknown as typeof fetch,
    });
    expect(failed.sent).toBe(0);
    const [unflushed] = await db.database
      .select({ flushedAt: schema.groupDecisionSync.flushedAt })
      .from(schema.groupDecisionSync);
    expect(unflushed?.flushedAt).toBeNull();
    const retry = wire();
    const recovered = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 20 * 60 * 1000),
      fetch: retry.fetch,
    });
    expect(recovered.sent).toBe(1);
    expect(retry.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(retry.bodies()).toContain('Quick sync: Barton picked swim for Maya, Friday at 3:00.');
  });

  it('a participant read Linq refuses for now keeps the sync queued for the next sweep', async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'swim',
        kid: 'Maya',
        day: 'Tuesday',
        time: '4:00',
      },
      now: NOW,
    });
    const linqUrls: string[] = [];
    const rateLimited = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') return Response.json({}, { status: 429 });
      linqUrls.push(String(url));
      return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
    });
    vi.stubGlobal('fetch', rateLimited);

    const held = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000),
      fetch: rateLimited as unknown as typeof fetch,
    });
    expect(held).toEqual({ sent: 0, held: 1 });
    expect(linqUrls).toEqual([]);
    const [waiting] = await db.database
      .select({ flushedAt: schema.groupDecisionSync.flushedAt })
      .from(schema.groupDecisionSync);
    expect(waiting?.flushedAt).toBeNull();

    const recovered = wire();
    const sent = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 20 * 60 * 1000),
      fetch: recovered.fetch,
    });
    expect(sent.sent).toBe(1);
    expect(recovered.linqUrls()).toEqual([GROUP_MESSAGES]);
    expect(recovered.bodies()).toContain(
      'Quick sync: Barton picked swim for Maya, Tuesday at 4:00.',
    );
  });

  it('a participant read Linq refuses for good (404, Linq 2001) closes the sync unsent, named participants_unreadable', async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'pottery',
        kid: 'Juniper',
        day: 'Wednesday',
        time: '5:00',
      },
      now: NOW,
    });
    const linqUrls: string[] = [];
    const gone = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') return Response.json({ error: { code: 2001 } }, { status: 404 });
      linqUrls.push(String(url));
      return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
    });
    vi.stubGlobal('fetch', gone);
    const info = vi.spyOn(console, 'info');
    const sweptAt = new Date(NOW.getTime() + 10 * 60 * 1000);

    const closed = await flushGroupDecisionSyncs(db.database, {
      now: sweptAt,
      fetch: gone as unknown as typeof fetch,
    });
    expect(closed).toEqual({ sent: 0, held: 0 });
    expect(linqUrls).toEqual([]);
    const [done] = await db.database
      .select({ flushedAt: schema.groupDecisionSync.flushedAt })
      .from(schema.groupDecisionSync);
    expect(done?.flushedAt).toEqual(sweptAt);
    expect(info).toHaveBeenCalledWith(
      { familyId: seeded.familyId, queued: 1, reason: 'participants_unreadable' },
      'family outbound: sync closed unsent',
    );
    info.mockRestore();
    expect(
      await db.database
        .select({
          actor: schema.auditLog.actor,
          actionTaken: schema.auditLog.actionTaken,
          targetId: schema.auditLog.targetId,
          after: schema.auditLog.after,
        })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, seeded.familyId)),
    ).toEqual([
      {
        actor: 'system',
        actionTaken: 'group_decision_sync_closed_unsent',
        targetId: null,
        after: { reason: 'participants_unreadable', count: 1 },
      },
    ]);

    const later = wire();
    expect(
      await flushGroupDecisionSyncs(db.database, {
        now: new Date(NOW.getTime() + 20 * 60 * 1000),
        fetch: later.fetch,
      }),
    ).toEqual({ sent: 0, held: 0 });
    expect(later.linqUrls()).toEqual([]);
  });

  it('the closed-unsent audit row counts every row the close settled, a not-yet-due one included', async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'pottery',
        kid: 'Juniper',
        day: 'Wednesday',
        time: '5:00',
      },
      now: NOW,
    });
    const sweptAt = new Date(NOW.getTime() + 10 * 60 * 1000);
    await db.database.insert(schema.groupDecisionSync).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: 'passed',
      activity: 'swimming',
      kid: 'Juniper',
      flushAfter: new Date(sweptAt.getTime() + 5 * 60 * 1000),
      createdAt: sweptAt,
    });
    const gone = vi.fn(async () => Response.json({ error: { code: 2001 } }, { status: 404 }));
    vi.stubGlobal('fetch', gone);

    await flushGroupDecisionSyncs(db.database, {
      now: sweptAt,
      fetch: gone as unknown as typeof fetch,
    });
    expect(
      await db.database
        .select({ flushedAt: schema.groupDecisionSync.flushedAt })
        .from(schema.groupDecisionSync),
    ).toEqual([{ flushedAt: sweptAt }, { flushedAt: sweptAt }]);
    expect(
      await db.database
        .select({ after: schema.auditLog.after })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, seeded.familyId)),
    ).toEqual([{ after: { reason: 'participants_unreadable', count: 2 } }]);
  });

  it('a close whose audit row cannot be written leaves the sync queued, and the next sweep closes it with its row', async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'pottery',
        kid: 'Juniper',
        day: 'Wednesday',
        time: '5:00',
      },
      now: NOW,
    });
    const gone = vi.fn(async () => Response.json({ error: { code: 2001 } }, { status: 404 }));
    vi.stubGlobal('fetch', gone);
    const sweptAt = new Date(NOW.getTime() + 10 * 60 * 1000);

    await db.exec(`
      create or replace function refuse_closed_unsent_audit() returns trigger as $$
      begin raise exception 'audit write refused'; end;
      $$ language plpgsql;
      create trigger refuse_closed_unsent_audit_trg before insert on audit_log
        for each row when (new.action_taken = 'group_decision_sync_closed_unsent')
        execute function refuse_closed_unsent_audit();
    `);
    try {
      await expect(
        flushGroupDecisionSyncs(db.database, {
          now: sweptAt,
          fetch: gone as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/audit write refused/);
      expect(
        await db.database
          .select({ flushedAt: schema.groupDecisionSync.flushedAt })
          .from(schema.groupDecisionSync),
      ).toEqual([{ flushedAt: null }]);
    } finally {
      await db.exec('drop trigger if exists refuse_closed_unsent_audit_trg on audit_log');
    }

    const retriedAt = new Date(NOW.getTime() + 20 * 60 * 1000);
    await flushGroupDecisionSyncs(db.database, {
      now: retriedAt,
      fetch: gone as unknown as typeof fetch,
    });
    expect(
      await db.database
        .select({ flushedAt: schema.groupDecisionSync.flushedAt })
        .from(schema.groupDecisionSync),
    ).toEqual([{ flushedAt: retriedAt }]);
    expect(
      await db.database
        .select({ after: schema.auditLog.after })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, seeded.familyId)),
    ).toEqual([{ after: { reason: 'participants_unreadable', count: 1 } }]);
  });

  it("a participant read refused for Hale's own credential (401), or with no Linq key, keeps the sync queued and writes no audit row", async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'pottery',
        kid: 'Juniper',
        day: 'Wednesday',
        time: '5:00',
      },
      now: NOW,
    });
    const unauthorized = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') return Response.json({}, { status: 401 });
      return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
    });
    vi.stubGlobal('fetch', unauthorized);
    const waitingRow = async () =>
      (
        await db.database
          .select({ flushedAt: schema.groupDecisionSync.flushedAt })
          .from(schema.groupDecisionSync)
      )[0];

    expect(
      await flushGroupDecisionSyncs(db.database, {
        now: new Date(NOW.getTime() + 10 * 60 * 1000),
        fetch: unauthorized as unknown as typeof fetch,
      }),
    ).toEqual({ sent: 0, held: 1 });
    expect(await waitingRow()).toEqual({ flushedAt: null });

    vi.stubEnv('LINQ_API_KEY', '');
    expect(
      await flushGroupDecisionSyncs(db.database, {
        now: new Date(NOW.getTime() + 15 * 60 * 1000),
        fetch: unauthorized as unknown as typeof fetch,
      }),
    ).toEqual({ sent: 0, held: 1 });
    expect(await waitingRow()).toEqual({ flushedAt: null });
    expect(
      await db.database
        .select({ actionTaken: schema.auditLog.actionTaken })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.familyId, seeded.familyId)),
    ).toEqual([]);

    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    const recovered = wire();
    const sent = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 20 * 60 * 1000),
      fetch: recovered.fetch,
    });
    expect(sent.sent).toBe(1);
    expect(recovered.linqUrls()).toEqual([GROUP_MESSAGES]);
  });

  it('a participant read that times out (408) keeps the sync queued, and the next sweep sends it', async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'pottery',
        kid: 'Juniper',
        day: 'Wednesday',
        time: '5:00',
      },
      now: NOW,
    });
    const timedOut = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') return Response.json({}, { status: 408 });
      return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
    });
    vi.stubGlobal('fetch', timedOut);

    expect(
      await flushGroupDecisionSyncs(db.database, {
        now: new Date(NOW.getTime() + 10 * 60 * 1000),
        fetch: timedOut as unknown as typeof fetch,
      }),
    ).toEqual({ sent: 0, held: 1 });
    const [waiting] = await db.database
      .select({ flushedAt: schema.groupDecisionSync.flushedAt })
      .from(schema.groupDecisionSync);
    expect(waiting?.flushedAt).toBeNull();

    const recovered = wire();
    const sent = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 20 * 60 * 1000),
      fetch: recovered.fetch,
    });
    expect(sent.sent).toBe(1);
    expect(recovered.linqUrls()).toEqual([GROUP_MESSAGES]);
  });

  it("Linq's own rate limit (400, error 1007) on the participant read keeps the sync queued, with cadence off", async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'pottery',
        kid: 'Juniper',
        day: 'Wednesday',
        time: '5:00',
      },
      now: NOW,
    });
    vi.stubEnv('PROACTIVE_CADENCE', '');
    const rateLimited = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') return Response.json({ error: { code: 1007 } }, { status: 400 });
      return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
    });
    vi.stubGlobal('fetch', rateLimited);

    expect(
      await flushGroupDecisionSyncs(db.database, {
        now: new Date(NOW.getTime() + 10 * 60 * 1000),
        fetch: rateLimited as unknown as typeof fetch,
      }),
    ).toEqual({ sent: 0, held: 1 });
    const [waiting] = await db.database
      .select({ flushedAt: schema.groupDecisionSync.flushedAt })
      .from(schema.groupDecisionSync);
    expect(waiting?.flushedAt).toBeNull();
  });

  it('positive control: someone Hale cannot identify at the sweep still closes the sync unsent', async () => {
    const seeded = await seedHousehold(GROUP);
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'swim',
        kid: 'Maya',
        day: 'Tuesday',
        time: '4:00',
      },
      now: NOW,
    });
    const linqUrls: string[] = [];
    const strangerPresent = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return Response.json({
          chat: {
            id: GROUP,
            is_group: true,
            handles: [{ handle: PARENT }, { handle: DAD }, { handle: FRIEND }],
          },
        });
      }
      linqUrls.push(String(url));
      return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
    });
    vi.stubGlobal('fetch', strangerPresent);
    const sweptAt = new Date(NOW.getTime() + 10 * 60 * 1000);

    const closed = await flushGroupDecisionSyncs(db.database, {
      now: sweptAt,
      fetch: strangerPresent as unknown as typeof fetch,
    });
    expect(closed).toEqual({ sent: 0, held: 0 });
    expect(linqUrls).toEqual([]);
    const [done] = await db.database
      .select({ flushedAt: schema.groupDecisionSync.flushedAt })
      .from(schema.groupDecisionSync);
    expect(done?.flushedAt).toEqual(sweptAt);

    const later = wire();
    expect(
      await flushGroupDecisionSyncs(db.database, {
        now: new Date(NOW.getTime() + 20 * 60 * 1000),
        fetch: later.fetch,
      }),
    ).toEqual({ sent: 0, held: 0 });
    expect(later.linqUrls()).toEqual([]);
  });

  it('queues a decision made while Linq refuses the participant read, and waits out the 1:1 as usual', async () => {
    const seeded = await seedHousehold(GROUP);
    const rateLimited = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') return Response.json({}, { status: 429 });
      return new Response(JSON.stringify({ message: { id: 'msg-1' } }), { status: 201 });
    });
    vi.stubGlobal('fetch', rateLimited);

    expect(
      await queueGroupActivityDecision(db.database, {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        originChatId: PERSONAL,
        decision: { decision: 'passed', activity: 'art', kid: 'Maya' },
        now: NOW,
      }),
    ).toBe('queued');
    const laterLine = new Date(NOW.getTime() + 5 * 60 * 1000);
    await noteGroupSyncConversation(db.database, {
      familyId: seeded.familyId,
      originChatId: PERSONAL,
      now: laterLine,
    });
    const [waiting] = await db.database
      .select({ flushAfter: schema.groupDecisionSync.flushAfter })
      .from(schema.groupDecisionSync);
    expect(waiting?.flushAfter).toEqual(new Date(laterLine.getTime() + 10 * 60 * 1000));

    const recovered = wire();
    const sent = await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 16 * 60 * 1000),
      fetch: recovered.fetch,
    });
    expect(sent.sent).toBe(1);
    expect(recovered.bodies()).toContain('Quick sync: Barton passed on art for Maya.');
  });

  it('positive control: does not queue a decision while someone Hale cannot identify is in the chat', async () => {
    const seeded = await seedHousehold(GROUP);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          chat: {
            id: GROUP,
            is_group: true,
            handles: [{ handle: PARENT }, { handle: DAD }, { handle: FRIEND }],
          },
        }),
      ),
    );

    expect(
      await queueGroupActivityDecision(db.database, {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        originChatId: PERSONAL,
        decision: { decision: 'passed', activity: 'art', kid: 'Maya' },
        now: NOW,
      }),
    ).toBe('skipped');
    expect(await db.database.select().from(schema.groupDecisionSync)).toEqual([]);
  });

  it('does not mark a not-yet-due row flushed with the sitting', async () => {
    const seeded = await seedHousehold(GROUP);
    const http = wire();
    await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'passed',
        activity: 'art',
        kid: 'Maya',
      },
      now: NOW,
    });
    await db.database.insert(schema.groupDecisionSync).values({
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: 'picked',
      activity: 'music',
      kid: 'Leo',
      day: 'Thursday',
      time: '6:00',
      flushAfter: new Date(NOW.getTime() + 2 * 60 * 60 * 1000),
      createdAt: new Date(NOW.getTime() + 1000),
    });
    await flushGroupDecisionSyncs(db.database, {
      now: new Date(NOW.getTime() + 10 * 60 * 1000),
      fetch: http.fetch,
    });
    const rows = await db.database
      .select({
        activity: schema.groupDecisionSync.activity,
        flushedAt: schema.groupDecisionSync.flushedAt,
      })
      .from(schema.groupDecisionSync);
    const art = rows.find((row) => row.activity === 'art');
    const music = rows.find((row) => row.activity === 'music');
    expect(art?.flushedAt).not.toBeNull();
    expect(music?.flushedAt).toBeNull();
    expect(http.bodies()).not.toContain('music');
  });

  it('reads a 1:1 sentence only when the kid is on the family', async () => {
    const seeded = await seedHousehold(GROUP);
    await db.database.insert(schema.children).values({
      familyId: seeded.familyId,
      name: 'Maya',
      dateOfBirth: '2022-04-01',
    });
    const queued = await queueActivityDecisionFromReply(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      body: 'picked swim for maya, Tuesday at 4:00',
      now: NOW,
    });
    expect(queued).toBe('queued');
    const [row] = await db.database
      .select({ kid: schema.groupDecisionSync.kid, activity: schema.groupDecisionSync.activity })
      .from(schema.groupDecisionSync);
    expect(row).toEqual({ kid: 'Maya', activity: 'swim' });
    const unknown = await queueActivityDecisionFromReply(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      body: 'picked swim for Tuesday, Tuesday at 4:00',
      now: NOW,
    });
    expect(unknown).toBe('skipped');
    const question = await queueActivityDecisionFromReply(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      body: 'picked swim for Maya, Tuesday at 4:00?',
      now: NOW,
    });
    expect(question).toBe('skipped');
  });
});

describe('quiet hours and co-parent asks', () => {
  const QUIET = new Date('2026-09-25T02:30:00.000Z');

  it('holds a discretionary send in quiet hours and still sends rec-morning', async () => {
    const seeded = await seedHousehold(GROUP);
    const legacy = new FakeTransport();
    const http = wire();
    const held = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: "Heads up: Barton added Maya's swim, Tuesday at 4:00.",
      to: '+14165550100',
      legacy,
      fetch: http.fetch,
      now: QUIET,
      bubbleKind: 'discretionary',
      target: await familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
      }),
    });
    expect(held).toMatchObject({ status: 'sent', chatId: GROUP });
    const morning = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: 'Richmond Hill opens at 6:30.',
      to: '+14165550100',
      legacy,
      fetch: http.fetch,
      now: QUIET,
      bubbleKind: 'rec_morning',
      target: await familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
      }),
    });
    expect(morning).toMatchObject({ status: 'sent', chatId: GROUP });
    expect(legacy.sent).toEqual([]);
  });

  it('does not send the co-parent ask into a claimed group', async () => {
    const seeded = await seedHousehold(GROUP);
    const legacy = new FakeTransport();
    const http = wire();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      // The model writes the ask; code appends the trigger phrase the hold reads.
      body: `Group chat with the other parent? (test fixture) send: ${LINQ_GROUP_TRIGGER_PHRASE.en}`,
      to: '+14165550100',
      legacy,
      fetch: http.fetch,
      now: NOW,
      bubbleKind: 'uncapped',
      target: await familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
      }),
    });
    expect(delivered).toEqual({ status: 'held', reason: 'coparent_ask' });
    expect(http.linqUrls()).toEqual([]);
    expect(legacy.sent).toEqual([]);
  });
});

describe('a family without a group does not sync', () => {
  it('does nothing for a family without a group', async () => {
    const seeded = await seed(null);
    const http = wire();
    const result = await queueGroupActivityDecision(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      originChatId: PERSONAL,
      decision: {
        decision: 'picked',
        activity: 'swim',
        kid: 'Maya',
        day: 'Tuesday',
        time: '4:00',
      },
      now: NOW,
    });
    expect(result).toBe('skipped');
    expect(http.linqUrls()).toEqual([]);
  });
});

describe('group onboarding v2: the roster decides what the group may hear', () => {
  type MemberSeed = {
    phone: string;
    status: (typeof schema.linqGroupRosterMembers.$inferInsert)['status'];
    confirmedRole?: (typeof schema.linqGroupRosterMembers.$inferInsert)['confirmedRole'];
  };

  async function seedRoster(
    familyId: string,
    status: (typeof schema.linqGroupRosters.$inferInsert)['status'],
    members: MemberSeed[],
  ): Promise<string> {
    const [roster] = await db.database
      .insert(schema.linqGroupRosters)
      .values({ chatId: GROUP, familyId, source: 'added_to_existing', status })
      .returning({ id: schema.linqGroupRosters.id });
    const rosterId = roster?.id as string;
    for (const member of members) {
      await db.database.insert(schema.linqGroupRosterMembers).values({
        rosterId,
        chatId: GROUP,
        phoneE164Hash: phoneBlindIndex(member.phone),
        status: member.status,
        confirmedRole: member.confirmedRole ?? null,
      });
    }
    return rosterId;
  }

  async function heldAudits(familyId: string) {
    const rows = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken, targetId: schema.auditLog.targetId })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, familyId));
    return rows.filter((row) => row.actionTaken === 'linq_group_sends_held');
  }

  beforeEach(() => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
  });

  it('keeps a proactive send 1:1 while anyone in the chat has not said who they are, and audits the hold once', async () => {
    const seeded = await seed(GROUP);
    const rosterId = await seedRoster(seeded.familyId, 'partial', [
      { phone: PARENT, status: 'known_parent' },
      { phone: DAD, status: 'confirmed', confirmedRole: 'co_parent' },
      { phone: FRIEND, status: 'asked' },
    ]);

    const first = await familyOutboundTarget(db.database, seeded.familyId, {
      contentClass: 'schedule',
    });
    const second = await familyOutboundTarget(db.database, seeded.familyId, {
      contentClass: 'pickup_duty',
    });

    expect(first).toEqual({ channel: 'legacy', reason: 'group_roles_unconfirmed' });
    expect(second).toEqual({ channel: 'legacy', reason: 'group_roles_unconfirmed' });
    expect(await heldAudits(seeded.familyId)).toEqual([
      { actionTaken: 'linq_group_sends_held', targetId: rosterId },
    ]);
  });

  it('with a grandparent confirmed, lets schedule into the group and keeps registration 1:1', async () => {
    const seeded = await seed(GROUP);
    await seedRoster(seeded.familyId, 'confirmed', [
      { phone: PARENT, status: 'known_parent' },
      { phone: GRANDMA, status: 'confirmed', confirmedRole: 'grandparent' },
    ]);

    await expect(
      familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
        listChatHandles: present(PARENT, GRANDMA),
      }),
    ).resolves.toEqual({ channel: 'group', chatId: GROUP, familyId: seeded.familyId });
    await expect(
      familyOutboundTarget(db.database, seeded.familyId, { contentClass: 'registration' }),
    ).resolves.toEqual({ channel: 'legacy', reason: 'group_audience_refused' });
    await expect(
      familyOutboundTarget(db.database, seeded.familyId, { contentClass: 'health' }),
    ).resolves.toEqual({ channel: 'legacy', reason: 'group_audience_refused' });
    expect(await heldAudits(seeded.familyId)).toEqual([]);
  });

  it('keeps a send that names no content class out of a confirmed group', async () => {
    const seeded = await seed(GROUP);
    await seedRoster(seeded.familyId, 'confirmed', [
      { phone: PARENT, status: 'known_parent' },
      { phone: DAD, status: 'confirmed', confirmedRole: 'co_parent' },
    ]);

    await expect(familyOutboundTarget(db.database, seeded.familyId)).resolves.toEqual({
      channel: 'legacy',
      reason: 'group_audience_refused',
    });
    await expect(
      familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'event_logistics',
        listChatHandles: present(PARENT, DAD),
      }),
    ).resolves.toEqual({ channel: 'group', chatId: GROUP, familyId: seeded.familyId });
  });

  it('goes quiet when someone who is not family stays in a confirmed chat', async () => {
    const seeded = await seed(GROUP);
    await seedRoster(seeded.familyId, 'confirmed', [
      { phone: PARENT, status: 'known_parent' },
      { phone: GRANDMA, status: 'confirmed', confirmedRole: 'grandparent' },
      { phone: FRIEND, status: 'not_family' },
    ]);

    await expect(
      familyOutboundTarget(db.database, seeded.familyId, {
        contentClass: 'schedule',
        listChatHandles: present(PARENT, GRANDMA, FRIEND),
      }),
    ).resolves.toEqual({ channel: 'legacy', reason: 'group_audience_empty' });
  });

  it('an Apple-ID email in a confirmed chat of parents sends the schedule line 1:1, never into the group', async () => {
    const seeded = await seed(GROUP);
    await seedRoster(seeded.familyId, 'confirmed', [
      { phone: PARENT, status: 'known_parent' },
      { phone: DAD, status: 'confirmed', confirmedRole: 'co_parent' },
    ]);
    const target = await familyOutboundTarget(db.database, seeded.familyId, {
      contentClass: 'schedule',
      listChatHandles: present(PARENT, DAD, NANNY_EMAIL),
    });
    expect(target).toEqual({ channel: 'legacy', reason: 'participant_unresolved' });

    const legacy = new FakeTransport();
    const http = wire();
    const delivered = await deliverFamilyOutbound(db.database, {
      familyId: seeded.familyId,
      body: 'Swim moved to Thursday.',
      to: PARENT,
      legacy,
      fetch: http.fetch,
      target,
    });
    expect(delivered.status).toBe('sent');
    expect(http.linqUrls()).toEqual([]);
    expect(legacy.bodies()).toEqual(['Swim moved to Thursday.']);
  });

  describe('V2 unset (VIL-565): no flag lets a household line skip the floor', () => {
    beforeEach(() => {
      vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', '');
    });

    it('a claimed chat with no roster keeps a schedule line 1:1', async () => {
      const seeded = await seed(GROUP);
      await expect(
        familyOutboundTarget(db.database, seeded.familyId, {
          contentClass: 'schedule',
          listChatHandles: present(PARENT, DAD),
        }),
      ).resolves.toEqual({ channel: 'legacy', reason: 'group_roles_unconfirmed' });
    });

    it('a confirmed roster still refuses an unclassified line, and takes a classified one', async () => {
      const seeded = await seed(GROUP);
      await seedRoster(seeded.familyId, 'confirmed', [
        { phone: PARENT, status: 'known_parent' },
        { phone: DAD, status: 'confirmed', confirmedRole: 'co_parent' },
      ]);

      await expect(
        familyOutboundTarget(db.database, seeded.familyId, {
          listChatHandles: present(PARENT, DAD),
        }),
      ).resolves.toEqual({ channel: 'legacy', reason: 'group_audience_refused' });
      await expect(
        familyOutboundTarget(db.database, seeded.familyId, {
          contentClass: 'event_logistics',
          listChatHandles: present(PARENT, DAD),
        }),
      ).resolves.toEqual({ channel: 'group', chatId: GROUP, familyId: seeded.familyId });
      expect(await heldAudits(seeded.familyId)).toEqual([]);
    });
  });
});
