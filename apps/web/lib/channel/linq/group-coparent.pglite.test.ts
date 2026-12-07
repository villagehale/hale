import { schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_SIGNIN_TTL_MS, consumeChannelSigninToken } from '~/lib/auth/channel-signin';
import { loadOpenInviteByPhone } from '~/lib/channel/caregiver/invites';
import { GOOGLE_UNVERIFIED_APP_FACT } from '~/lib/channel/connect/text-connect';
import type { SaidLineInput, SaidLineWriter } from '~/lib/channel/voice/said-line';
import { scriptedSaidLine } from '~/lib/channel/voice/scripted-said-line.fixture';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { recordSeatGrant } from '~/lib/testing/seat-grant';
import {
  LINQ_GROUP_TRIGGER_PHRASE,
  claimHouseholdLinqGroup,
  formatLinqLineForParent,
  linqGroupMakeInstruction,
} from './group';
import {
  considerGroupCoparent,
  labelAppearingCoparent,
  sendCoparentGroupCalendarReceipt,
  steerNotedCoparentOneToOne,
} from './group-coparent';
import { groupCalendarReceipt, groupGmailReceipt, groupWelcome } from './group-coparent-copy';
import type { LinqInboundText } from './payload';

/**
 * THE ASK IS MODEL-WRITTEN, so these tests use the scripted line writer: it echoes the
 * facts it was handed, which is how a test sees that the caution travelled as a fact.
 * `ASK` is the scripted writer's purpose tag, never copy anyone receives.
 */
const saidCalls: SaidLineInput[] = [];
const saidLine = scriptedSaidLine(saidCalls);
const ASK = '[group_connect_ask/en]';

/**
 * A noted number speaking in the claimed group becomes the co-parent of the
 * same family. Children and postal code are not collected again. Connector
 * links are minted for that parent.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PARENT_PHONE = '+14165550111';
const COPARENT_PHONE = '+19055550182';
const FROM = '+16462352164';
const POSTAL = 'M5V2T6';
const NOW = new Date('2026-09-24T18:00:00.000Z');
const GROUP = 'chat-household-group';
const GROUP_MESSAGES = `https://api.linqapp.com/api/partner/v3/chats/${GROUP}/messages`;
const ONE_TO_ONE = 'chat-coparent-1to1';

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
  vi.stubEnv('LINQ_FROM_E164', FROM);
  vi.stubEnv('LINQ_GROUP_COPARENT', 'on');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.env.APP_ENCRYPTION_KEY = KEY;
  await db.exec('truncate table families, users cascade');
});

function linqFetch(opts?: { failCreate?: boolean; failMessages?: boolean }): {
  fetch: typeof fetch;
  texts: () => string[];
  urls: () => string[];
  twilioUrls: () => string[];
  groupTexts: () => string[];
  groupLinks: () => string[];
  privateTexts: () => string[];
  createdChats: () => number;
} {
  const sent: { url: string; type: string; value: string }[] = [];
  const urls: string[] = [];
  const twilioUrls: string[] = [];
  let created = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes('twilio.com')) twilioUrls.push(target);
      return new Response('{}', { status: 500 });
    }),
  );
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const target = String(url);
    urls.push(target);
    if (target.includes('twilio.com')) twilioUrls.push(target);
    if (target.endsWith('/chats') && !target.includes('/messages')) created += 1;
    if (opts?.failCreate && target.endsWith('/chats') && !target.includes('/messages')) {
      return new Response(JSON.stringify({ error: { code: 1006 } }), { status: 400 });
    }
    if (opts?.failMessages && target.includes('/messages')) {
      return new Response(JSON.stringify({ error: { code: 5001 } }), { status: 500 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const parts =
      (body as { message?: { parts?: { type?: string; value?: string }[] } } | null)?.message
        ?.parts ?? [];
    for (const part of parts) {
      if (part.value) sent.push({ url: target, type: part.type ?? 'text', value: part.value });
    }
    const id = `m-${sent.length}`;
    if (target.endsWith('/chats')) {
      return new Response(
        JSON.stringify({ chat: { id: 'chat-coparent-private', message: { id } } }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ message: { id } }), { status: 200 });
  });
  const values = (pred: (row: { url: string; type: string }) => boolean) => () =>
    sent.filter(pred).map((row) => row.value);
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    texts: () => sent.map((row) => row.value),
    urls: () => [...urls],
    twilioUrls: () => [...twilioUrls],
    groupTexts: values((row) => row.type === 'text' && row.url.includes(GROUP)),
    groupLinks: values((row) => row.type === 'link' && row.url.includes(GROUP)),
    privateTexts: values((row) => !row.url.includes(GROUP)),
    createdChats: () => created,
  };
}

function expectLinqGroupOnly(wire: { urls: () => string[]; twilioUrls: () => string[] }): void {
  expect(wire.urls().length).toBeGreaterThan(0);
  expect(wire.urls().every((url) => url === GROUP_MESSAGES)).toBe(true);
  expect(wire.twilioUrls()).toEqual([]);
}

function inbound(
  over: Partial<LinqInboundText> & Pick<LinqInboundText, 'messageId' | 'senderHandle' | 'text'>,
): LinqInboundText {
  return {
    chatId: GROUP,
    mediaCount: 0,
    receivedAt: NOW,
    sentAt: NOW,
    otherHandles: [],
    mentions: [],
    ...over,
  };
}

async function recordInbound(
  message: LinqInboundText,
  owner: { familyId: string; userId: string },
): Promise<string | null> {
  const [row] = await db.database
    .insert(schema.channelMessages)
    .values({
      familyId: owner.familyId,
      parentUserId: owner.userId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: message.messageId,
      providerChatId: message.chatId,
      status: 'delivered',
      body: message.text,
      sentAt: message.receivedAt,
      handedOffAt: NOW,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  return row?.id ?? null;
}

async function seedHousehold(): Promise<{ familyId: string; parentUserId: string }> {
  const [family] = await db.database
    .insert(schema.families)
    .values({ displayName: 'Barton + kids', provinceOrState: 'ON', postalCode: POSTAL })
    .returning({ id: schema.families.id });
  const [user] = await db.database
    .insert(schema.users)
    .values({ externalAuthId: `imessage:barton-${family?.id}`, name: 'Barton' })
    .returning({ id: schema.users.id });
  const familyId = family?.id as string;
  const parentUserId = user?.id as string;
  await db.database.insert(schema.familyMembers).values({
    familyId,
    userId: parentUserId,
    role: 'primary_parent',
  });
  await db.database.insert(schema.parentChannels).values({
    userId: parentUserId,
    familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(PARENT_PHONE),
    phoneE164Hash: phoneBlindIndex(PARENT_PHONE),
    verifiedAt: NOW,
  });
  await db.database.insert(schema.children).values({
    familyId,
    name: 'Maya',
    dateOfBirth: '2022-04-01',
  });
  return { familyId, parentUserId };
}

async function noteCoparent(
  seeded: { familyId: string; parentUserId: string },
  expiresAt = new Date(NOW.getTime() + 72 * 60 * 60 * 1000),
): Promise<void> {
  await db.database.insert(schema.caregiverInvites).values({
    familyId: seeded.familyId,
    invitedByUserId: seeded.parentUserId,
    role: 'co_parent',
    displayName: 'Sam',
    phoneE164Encrypted: encryptString(COPARENT_PHONE),
    phoneE164Hash: phoneBlindIndex(COPARENT_PHONE),
    state: 'identity_noted',
    expiresAt,
    createdAt: NOW,
  });
}

/** VIL-582: the household parent's recorded 1:1 yes for this number as a co-parent. */
async function grantCoparent(seeded: { familyId: string; parentUserId: string }) {
  return recordSeatGrant(db.database, {
    familyId: seeded.familyId,
    parentUserId: seeded.parentUserId,
    phoneE164: COPARENT_PHONE,
    role: 'co_parent',
    now: NOW,
  });
}

async function familyCount(): Promise<number> {
  const rows = await db.database.select({ id: schema.families.id }).from(schema.families);
  return rows.length;
}

async function childNames(): Promise<string[]> {
  const rows = await db.database.select({ name: schema.children.name }).from(schema.children);
  return rows.flatMap((row) => (row.name ? [row.name] : []));
}

describe('group co-parent seating', () => {
  it('does nothing while the flag is off', async () => {
    vi.stubEnv('LINQ_GROUP_COPARENT', 'off');
    const seeded = await seedHousehold();
    await noteCoparent(seeded);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const wire = linqFetch();
    const effect = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-off', senderHandle: COPARENT_PHONE, text: 'hi' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(effect).toEqual({ type: 'none' });
    expect(wire.texts()).toEqual([]);
    expect(await familyCount()).toBe(1);
    const members = await db.database
      .select({ role: schema.familyMembers.role })
      .from(schema.familyMembers);
    expect(members.map((row) => row.role)).toEqual(['primary_parent']);
  });

  it('lets the parent claim a group that already holds the noted number', async () => {
    const seeded = await seedHousehold();
    await noteCoparent(seeded);
    const effect = await considerGroupCoparent(
      db.database,
      inbound({
        messageId: 'm-claim',
        senderHandle: PARENT_PHONE,
        text: LINQ_GROUP_TRIGGER_PHRASE.en,
        otherHandles: [COPARENT_PHONE],
      }),
      { now: NOW, fetch: linqFetch().fetch, recordInbound, saidLine },
    );
    expect(effect).toMatchObject({
      type: 'claim',
      familyId: seeded.familyId,
      userId: seeded.parentUserId,
    });

    const unnoted = await considerGroupCoparent(
      db.database,
      inbound({
        messageId: 'm-claim-plain',
        senderHandle: PARENT_PHONE,
        text: LINQ_GROUP_TRIGGER_PHRASE.en,
        otherHandles: ['+14165550999', 'not-a-phone'],
      }),
      { now: NOW, fetch: linqFetch().fetch, recordInbound, saidLine },
    );
    expect(unnoted).toMatchObject({ type: 'claim', familyId: seeded.familyId });
    const claim = await claimHouseholdLinqGroup(db.database, {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      chatId: GROUP,
      now: NOW,
    });
    expect(claim.status).toBe('claimed');
  });

  it('does not seat a bot or a phone that already belongs to another family', async () => {
    const seeded = await seedHousehold();
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const bot = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-bot', senderHandle: 'camp-bot@example.com', text: 'hi' }),
      { now: NOW, fetch: linqFetch().fetch, recordInbound, saidLine },
    );
    expect(bot).toEqual({ type: 'none' });

    const [otherFamily] = await db.database
      .insert(schema.families)
      .values({ displayName: 'Other household' })
      .returning({ id: schema.families.id });
    const [otherUser] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: `imessage:other-${otherFamily?.id}`, name: 'Other' })
      .returning({ id: schema.users.id });
    await db.database.insert(schema.familyMembers).values({
      familyId: otherFamily?.id as string,
      userId: otherUser?.id as string,
      role: 'primary_parent',
    });
    await db.database.insert(schema.parentChannels).values({
      userId: otherUser?.id as string,
      familyId: otherFamily?.id as string,
      kind: 'sms',
      phoneE164Encrypted: encryptString(COPARENT_PHONE),
      phoneE164Hash: phoneBlindIndex(COPARENT_PHONE),
      verifiedAt: NOW,
    });
    const taken = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-taken', senderHandle: COPARENT_PHONE, text: 'hi' }),
      { now: NOW, fetch: linqFetch().fetch, recordInbound, saidLine },
    );
    expect(taken).toEqual({ type: 'none' });
    const members = await db.database
      .select({ familyId: schema.familyMembers.familyId, role: schema.familyMembers.role })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.familyId, seeded.familyId));
    expect(members.some((row) => row.role === 'co_parent')).toBe(false);
  });

  it('labels a possible co-parent without the chat id, and names and logs each refusal', async () => {
    const seeded = await seedHousehold();
    const info = vi.spyOn(console, 'info');
    const label = (handle: string) =>
      labelAppearingCoparent(db.database, {
        familyId: seeded.familyId,
        handle,
        via: 'participant_added',
      });

    expect(await label('camp-bot@example.com')).toEqual({
      status: 'refused',
      reason: 'not_a_person',
    });
    expect(await label(FROM)).toEqual({ status: 'refused', reason: 'not_a_person' });
    expect(await label(PARENT_PHONE)).toEqual({ status: 'refused', reason: 'number_verified' });
    expect(await label(COPARENT_PHONE)).toEqual({ status: 'needs_own_reply' });

    const [coparent] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: `imessage:coparent-${seeded.familyId}`, name: 'Sam' })
      .returning({ id: schema.users.id });
    await db.database.insert(schema.familyMembers).values({
      familyId: seeded.familyId,
      userId: coparent?.id as string,
      role: 'co_parent',
    });
    expect(await label(COPARENT_PHONE)).toEqual({
      status: 'refused',
      reason: 'family_has_coparent',
    });

    const rows = await db.database
      .select({ actionTaken: schema.auditLog.actionTaken, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, seeded.familyId));
    expect(rows).toEqual([
      {
        actionTaken: 'linq_group_member_refused',
        after: { reason: 'seat_needs_own_reply', via: 'participant_added' },
      },
    ]);
    const refusals = info.mock.calls
      .map(([fields]) => fields as { outcome?: string; reason?: string })
      .filter((fields) => fields?.outcome === 'label_refused')
      .map((fields) => fields.reason);
    expect(refusals).toEqual([
      'not_a_person',
      'not_a_person',
      'number_verified',
      'family_has_coparent',
    ]);
  });

  it('does not seat the noted number without a parent grant', async () => {
    const seeded = await seedHousehold();
    await noteCoparent(seeded);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const wire = linqFetch();
    const effect = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-seat', senderHandle: COPARENT_PHONE, text: 'hi there' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(effect).toEqual({ type: 'none' });
    expect(wire.texts()).toEqual([]);
    expect(
      await db.database.select({ role: schema.familyMembers.role }).from(schema.familyMembers),
    ).toEqual([{ role: 'primary_parent' }]);
    expect(
      await db.database
        .select()
        .from(schema.parentChannels)
        .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(COPARENT_PHONE))),
    ).toEqual([]);
    expect(await db.database.select().from(schema.consentRecords)).toEqual([]);
  });

  it('seats a granted co-parent on the same family and asks only for a name', async () => {
    const seeded = await seedHousehold();
    await grantCoparent(seeded);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const wire = linqFetch();
    const effect = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-seat', senderHandle: COPARENT_PHONE, text: 'hi there' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(effect).toMatchObject({ type: 'done', outcome: 'group_coparent_seated' });
    expect(wire.groupTexts()).toEqual([await groupWelcome('en')]);
    expect(wire.texts().join('\n')).not.toContain('Maya');
    expect(await familyCount()).toBe(1);
    expect(await childNames()).toEqual(['Maya']);
    const [family] = await db.database
      .select({ postalCode: schema.families.postalCode })
      .from(schema.families);
    expect(family?.postalCode).toBe(POSTAL);
    const members = await db.database
      .select({
        userId: schema.familyMembers.userId,
        role: schema.familyMembers.role,
        familyId: schema.familyMembers.familyId,
      })
      .from(schema.familyMembers);
    const coparent = members.find((row) => row.role === 'co_parent');
    expect(coparent?.familyId).toBe(seeded.familyId);
    expect(members).toHaveLength(2);
    const [invite] = await db.database
      .select({ state: schema.caregiverInvites.state, closedAt: schema.caregiverInvites.closedAt })
      .from(schema.caregiverInvites);
    expect(invite?.state).toBe('accepted');
    expect(invite?.closedAt).not.toBeNull();
    for (const text of wire.texts()) {
      expect(text).not.toContain(POSTAL);
      expect(text.toLowerCase()).not.toContain('postal');
      expect(text.toLowerCase()).not.toContain('how old');
    }

    const sentBefore = wire.texts().length;
    const named = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-name', senderHandle: COPARENT_PHONE, text: 'Sam' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(named).toMatchObject({ type: 'done', outcome: 'group_coparent_named' });
    // VIL-504 · no fixed name ack is sent.
    expect(wire.texts().length).toBe(sentBefore);
    const [namedUser] = await db.database
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, coparent?.userId as string));
    expect(namedUser?.name).toBe('Sam');
    const [step] = await db.database
      .select({ step: schema.linqGroupOnboarding.step })
      .from(schema.linqGroupOnboarding);
    expect(step?.step).toBe('awaiting_calendar');
    expect(wire.groupTexts().join('\n')).not.toContain('/connect?t=');

    const calendar = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-cal', senderHandle: COPARENT_PHONE, text: 'ready' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(calendar).toMatchObject({ type: 'done', outcome: 'group_coparent_gcal' });
    const afterCalendar = wire.groupTexts();
    const calendarBubble = afterCalendar.at(-1) ?? '';
    expect(calendarBubble.startsWith(ASK)).toBe(true);
    expect(
      afterCalendar.filter((text) => text.startsWith(ASK) && text.includes('to=gcal')),
    ).toHaveLength(1);
    expect(calendarBubble).toContain('\n');
    expect(calendarBubble).toContain('to=gcal');
    // The caution reached the writer as a fact for the model to word, never pasted in.
    expect(saidCalls.at(-1)).toMatchObject({
      purpose: 'group_connect_ask',
      facts: { name: 'Sam', googleCaution: GOOGLE_UNVERIFIED_APP_FACT },
    });
    expect(wire.groupLinks()).toEqual([]);
    expect(afterCalendar.join('\n')).not.toContain('to=gmail');
    expect(wire.createdChats()).toBe(0);
    expect(wire.privateTexts()).toEqual([]);
    const calendarToken = new URL(
      calendarBubble.match(/https?:\/\/\S+/)?.[0] ?? '',
    ).searchParams.get('t');
    expect(calendarToken).toBeTruthy();
    const [afterAsk] = await db.database
      .select({ step: schema.linqGroupOnboarding.step })
      .from(schema.linqGroupOnboarding);
    expect(afterAsk?.step).toBe('awaiting_gmail');

    const groupBeforeGmail = wire.groupTexts().length;
    const declined = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-no', senderHandle: COPARENT_PHONE, text: 'no thanks' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(declined).toMatchObject({ type: 'done', outcome: 'group_coparent_gmail' });
    const gmailBubbles = wire.groupTexts().slice(groupBeforeGmail);
    expect(gmailBubbles).toHaveLength(1);
    expect(gmailBubbles[0]?.startsWith(ASK)).toBe(true);
    expect(gmailBubbles[0]).toContain('to=gmail');
    expect(wire.groupLinks()).toEqual([]);
    expect(wire.createdChats()).toBe(0);
    expect(wire.privateTexts()).toEqual([]);
    const gmailToken = new URL(
      (gmailBubbles[0] ?? '').match(/https?:\/\/\S+/)?.[0] ?? '',
    ).searchParams.get('t');
    expect(gmailToken).toBeTruthy();

    const beforeIgnore = wire.groupTexts().length;
    const ignored = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-ignore', senderHandle: COPARENT_PHONE, text: 'maybe later' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(ignored).toMatchObject({ type: 'route_member' });
    expect(wire.groupTexts()).toHaveLength(beforeIgnore);
    expect(
      wire.groupTexts().filter((text) => text.startsWith(ASK) && text.includes('to=gmail')),
    ).toHaveLength(1);

    const tokens = await db.database
      .select({
        userId: schema.channelSigninTokens.userId,
        consumedAt: schema.channelSigninTokens.consumedAt,
      })
      .from(schema.channelSigninTokens);
    const live = tokens.filter((row) => row.consumedAt === null);
    expect(live).toHaveLength(2);
    expect(live.every((row) => row.userId === coparent?.userId)).toBe(true);
    expect(live.some((row) => row.userId === seeded.parentUserId)).toBe(false);
    const seats = await db.database
      .select({
        familyId: schema.familyMembers.familyId,
        userId: schema.familyMembers.userId,
        role: schema.familyMembers.role,
      })
      .from(schema.familyMembers);
    const seat = seats.find((row) => row.role === 'co_parent');
    expect(seat?.familyId).toBe(seeded.familyId);
    expect(seat?.userId).toBe(coparent?.userId);
    expect(live.every((row) => row.userId === seat?.userId)).toBe(true);
    const stamped = await db.database
      .select({
        userId: schema.channelSigninTokens.userId,
        expiresAt: schema.channelSigninTokens.expiresAt,
        consumedAt: schema.channelSigninTokens.consumedAt,
      })
      .from(schema.channelSigninTokens);
    expect(
      stamped
        .filter((row) => row.consumedAt === null)
        .every((row) => row.expiresAt.getTime() === NOW.getTime() + CHANNEL_SIGNIN_TTL_MS),
    ).toBe(true);
    const used = await consumeChannelSigninToken(gmailToken ?? '', db.database, { now: NOW });
    expect(used.ok).toBe(true);
    const reused = await consumeChannelSigninToken(gmailToken ?? '', db.database, { now: NOW });
    expect(reused.ok).toBe(false);
    const expired = await consumeChannelSigninToken(calendarToken ?? '', db.database, {
      now: new Date(NOW.getTime() + CHANNEL_SIGNIN_TTL_MS),
    });
    expect(expired.ok).toBe(false);
    const after = await db.database
      .select({ consumedAt: schema.channelSigninTokens.consumedAt })
      .from(schema.channelSigninTokens);
    expect(after.filter((row) => row.consumedAt === null)).toHaveLength(1);
    expect(after.filter((row) => row.consumedAt !== null)).toHaveLength(1);
    const mints = await db.database
      .select({ actor: schema.auditLog.actor, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.actionTaken, 'connector_link_minted'));
    expect(mints).toHaveLength(2);
    expect(mints.every((row) => row.actor === coparent?.userId)).toBe(true);
    const [done] = await db.database
      .select({ step: schema.linqGroupOnboarding.step })
      .from(schema.linqGroupOnboarding);
    expect(done?.step).toBe('done');
    expect(await childNames()).toEqual(['Maya']);
    expectLinqGroupOnly(wire);
  });

  it('points an unclaimed group and a 1:1 at the locked instruction and does not open a family', async () => {
    const seeded = await seedHousehold();
    await noteCoparent(seeded);
    const wire = linqFetch();
    const expected = await linqGroupMakeInstruction(formatLinqLineForParent(FROM), 'en');
    const unclaimed = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-unclaimed', senderHandle: COPARENT_PHONE, text: 'hello' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(unclaimed).toMatchObject({ type: 'done', outcome: 'group_coparent_unclaimed' });
    expect(wire.texts()).toEqual([expected]);
    expect(await familyCount()).toBe(1);

    const steered = await steerNotedCoparentOneToOne(
      db.database,
      inbound({
        messageId: 'm-1to1',
        chatId: ONE_TO_ONE,
        senderHandle: COPARENT_PHONE,
        text: 'hello',
      }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(steered).toMatchObject({ type: 'done', outcome: 'group_coparent_steered' });
    expect(wire.texts().at(-1)).toBe(expected);
    const users = await db.database.select({ id: schema.users.id }).from(schema.users);
    expect(users).toHaveLength(1);
    expect(await childNames()).toEqual(['Maya']);
  });

  it('seats a real phone in a claimed group only with a grant, and not another family', async () => {
    const seeded = await seedHousehold();
    await noteCoparent(seeded, new Date(NOW.getTime() - 1000));
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const wire = linqFetch();
    const ungranted = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-expired', senderHandle: COPARENT_PHONE, text: 'hi' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(ungranted).toEqual({ type: 'none' });
    expect(wire.groupTexts()).toEqual([]);
    expect(
      (
        await db.database.select({ role: schema.familyMembers.role }).from(schema.familyMembers)
      ).map((row) => row.role),
    ).toEqual(['primary_parent']);

    // The lapsed note closes on read; then the parent records the grant 1:1.
    expect(await loadOpenInviteByPhone(db.database, COPARENT_PHONE, NOW)).toBeNull();
    const grantId = await grantCoparent(seeded);
    const granted = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-granted', senderHandle: COPARENT_PHONE, text: 'hi' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(granted).toMatchObject({ type: 'done', outcome: 'group_coparent_seated' });
    expect(wire.groupTexts()).toEqual([await groupWelcome('en')]);
    const [invite] = await db.database
      .select({ state: schema.caregiverInvites.state })
      .from(schema.caregiverInvites)
      .where(eq(schema.caregiverInvites.id, grantId));
    expect(invite?.state).toBe('accepted');

    await db.exec('truncate table families, users cascade');
    const home = await seedHousehold();
    await noteCoparent(home);
    const [other] = await db.database
      .insert(schema.families)
      .values({ displayName: 'Other', linqGroupChatId: 'chat-other' })
      .returning({ id: schema.families.id });
    const leaked = await considerGroupCoparent(
      db.database,
      inbound({
        messageId: 'm-other',
        chatId: 'chat-other',
        senderHandle: COPARENT_PHONE,
        text: 'hi',
      }),
      { now: NOW, fetch: linqFetch().fetch, recordInbound, saidLine },
    );
    expect(leaked).toEqual({ type: 'none' });
    const members = await db.database
      .select({ familyId: schema.familyMembers.familyId, role: schema.familyMembers.role })
      .from(schema.familyMembers);
    expect(members.some((row) => row.familyId === other?.id)).toBe(false);
    expect(members.some((row) => row.role === 'co_parent')).toBe(false);
  });

  it('sends the gmail group receipt on its own and names no mailbox content', async () => {
    const seeded = await seedHousehold();
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const [coparent] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: `imessage:sam-${seeded.familyId}`, name: 'Sam' })
      .returning({ id: schema.users.id });
    const coparentId = coparent?.id as string;
    await db.database.insert(schema.familyMembers).values({
      familyId: seeded.familyId,
      userId: coparentId,
      role: 'co_parent',
    });
    await db.database.insert(schema.parentChannels).values({
      userId: coparentId,
      familyId: seeded.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(COPARENT_PHONE),
      phoneE164Hash: phoneBlindIndex(COPARENT_PHONE),
      verifiedAt: NOW,
    });
    await db.database.insert(schema.linqGroupOnboarding).values({
      familyId: seeded.familyId,
      userId: coparentId,
      providerChatId: GROUP,
      step: 'awaiting_gmail',
    });
    const wire = linqFetch();
    const primary = await sendCoparentGroupCalendarReceipt(db.database, {
      familyId: seeded.familyId,
      userId: seeded.parentUserId,
      provider: 'gmail',
      connectId: 'connect-primary',
      now: NOW,
      fetch: wire.fetch,
      saidLine,
    });
    expect(primary).toBe('skipped');
    expect(wire.texts()).toEqual([]);

    const calendar = await sendCoparentGroupCalendarReceipt(db.database, {
      familyId: seeded.familyId,
      userId: coparentId,
      provider: 'gcal',
      connectId: 'connect-cal',
      now: NOW,
      fetch: wire.fetch,
      saidLine,
    });
    expect(calendar).toBe('sent');
    expect(wire.groupTexts()[0]).toBe(await groupCalendarReceipt('en', 'Sam'));
    expect(wire.groupTexts()[1]?.startsWith(ASK)).toBe(true);
    expect(wire.groupTexts()[1]).toContain('to=gmail');
    expect(wire.groupLinks()).toEqual([]);
    expect(wire.groupTexts()[0]).not.toContain('Gmail link');
    expect(wire.groupTexts()[1]).not.toContain('calendar is connected');
    expect(wire.createdChats()).toBe(0);
    expect(wire.privateTexts()).toEqual([]);
    const [asked] = await db.database
      .select({ step: schema.linqGroupOnboarding.step })
      .from(schema.linqGroupOnboarding);
    expect(asked?.step).toBe('done');

    const again = await sendCoparentGroupCalendarReceipt(db.database, {
      familyId: seeded.familyId,
      userId: coparentId,
      provider: 'gcal',
      connectId: 'connect-cal-again',
      now: NOW,
      fetch: wire.fetch,
      saidLine,
    });
    expect(again).toBe('sent');
    expect(
      wire.groupTexts().filter((text) => text.startsWith(ASK) && text.includes('to=gmail')),
    ).toHaveLength(1);

    const sent = await sendCoparentGroupCalendarReceipt(db.database, {
      familyId: seeded.familyId,
      userId: coparentId,
      provider: 'gmail',
      connectId: 'connect-sam',
      now: NOW,
      fetch: wire.fetch,
      saidLine,
    });
    expect(sent).toBe('sent');
    expect(wire.groupTexts().at(-1)).toBe(await groupGmailReceipt('en', 'Sam'));
    expect(wire.groupTexts().at(-1)).not.toContain('want me to catch');
    expect(
      wire.groupTexts().filter((text) => text.startsWith(ASK) && text.includes('to=gmail')),
    ).toHaveLength(1);
    expect(wire.groupTexts().at(-1)).not.toMatch(/@|subject:|snippet/);
    const [step] = await db.database
      .select({ step: schema.linqGroupOnboarding.step })
      .from(schema.linqGroupOnboarding);
    expect(step?.step).toBe('done');
    expectLinqGroupOnly(wire);
  });

  it('does not fall back to Twilio when a group receipt or connect card is refused', async () => {
    const seeded = await seedHousehold();
    await grantCoparent(seeded);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const open = linqFetch();
    await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-seat', senderHandle: COPARENT_PHONE, text: 'hi there' }),
      { now: NOW, fetch: open.fetch, recordInbound, saidLine },
    );
    await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-name', senderHandle: COPARENT_PHONE, text: 'Sam' }),
      { now: NOW, fetch: open.fetch, recordInbound, saidLine },
    );
    const refused = linqFetch({ failMessages: true });
    const card = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-cal', senderHandle: COPARENT_PHONE, text: 'ready' }),
      { now: NOW, fetch: refused.fetch, recordInbound, saidLine },
    );
    expect(card).toMatchObject({ type: 'done', outcome: 'group_coparent_link_held' });
    expect(refused.urls().length).toBeGreaterThan(0);
    expect(refused.urls().every((url) => url === GROUP_MESSAGES)).toBe(true);
    expect(refused.twilioUrls()).toEqual([]);
    expect(refused.privateTexts()).toEqual([]);

    const [coparent] = await db.database
      .select({ userId: schema.familyMembers.userId })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.role, 'co_parent'));
    const receiptWire = linqFetch({ failMessages: true });
    const receipt = await sendCoparentGroupCalendarReceipt(db.database, {
      familyId: seeded.familyId,
      userId: coparent?.userId as string,
      provider: 'gcal',
      connectId: 'connect-refused',
      now: NOW,
      fetch: receiptWire.fetch,
      saidLine,
    });
    expect(receipt).toBe('skipped');
    expect(receiptWire.urls()).toEqual([GROUP_MESSAGES]);
    expect(receiptWire.twilioUrls()).toEqual([]);

    const rows = await db.database
      .select({
        channel: schema.channelMessages.channel,
        providerChatId: schema.channelMessages.providerChatId,
      })
      .from(schema.channelMessages);
    expect(rows.every((row) => row.channel === 'imessage')).toBe(true);
    expect(rows.every((row) => row.providerChatId === GROUP)).toBe(true);
    expect(rows.some((row) => row.channel === 'sms')).toBe(false);
  });

  it('keeps a later calendar connect as a link card in the group', async () => {
    const seeded = await seedHousehold();
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    await db.database.insert(schema.linqGroupOnboarding).values({
      familyId: seeded.familyId,
      userId: seeded.parentUserId,
      providerChatId: GROUP,
      step: 'done',
    });
    const wire = linqFetch();
    const asked = await considerGroupCoparent(
      db.database,
      inbound({
        messageId: 'm-connect-cal',
        senderHandle: PARENT_PHONE,
        text: 'connect my calendar',
      }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(asked).toMatchObject({ type: 'done', outcome: 'group_coparent_gcal' });
    expect(wire.groupTexts()).toEqual([]);
    expect(wire.groupLinks()).toHaveLength(1);
    expect(wire.groupLinks()[0]).toContain('https://');
    expect(wire.groupLinks()[0]).toContain('to=gcal');
    expect(wire.privateTexts()).toEqual([]);
    expect(wire.twilioUrls()).toEqual([]);
    expectLinqGroupOnly(wire);
  });

  it('keeps the both-free sentence and does not attach a poll when the flag is off', async () => {
    const seeded = await seedHousehold();
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    await db.database.insert(schema.linqGroupOnboarding).values({
      familyId: seeded.familyId,
      userId: seeded.parentUserId,
      providerChatId: GROUP,
      step: 'done',
    });

    vi.stubEnv('LINQ_POLLS', '');
    const wire = pollAwareFetch();
    const textOnly = await considerGroupCoparent(
      db.database,
      inbound({
        messageId: 'm-both-free',
        senderHandle: PARENT_PHONE,
        text: 'when are we both free',
      }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(textOnly).toMatchObject({ type: 'done', outcome: 'group_coparent_both_free' });
    expect(wire.texts()).toHaveLength(1);
    expect(wire.texts()[0]).toMatch(
      /^You're both free .+ or .+\. Want the sign-up page for one\?$/,
    );
    expect(wire.pollOptions()).toEqual([]);
    expect(wire.urls().some((url) => url.includes('/polls'))).toBe(false);
    expect(wire.urls().every((url) => url === GROUP_MESSAGES)).toBe(true);
  });

  it('polls up to three shared slots when a parent asks and the flag is on', async () => {
    const seeded = await seedHousehold();
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    await db.database.insert(schema.linqGroupOnboarding).values({
      familyId: seeded.familyId,
      userId: seeded.parentUserId,
      providerChatId: GROUP,
      step: 'done',
    });
    // The poll passes the family-chat floor: a confirmed roster, and the live list is it.
    const [roster] = await db.database
      .insert(schema.linqGroupRosters)
      .values({
        chatId: GROUP,
        familyId: seeded.familyId,
        source: 'added_to_existing',
        status: 'confirmed',
      })
      .returning({ id: schema.linqGroupRosters.id });
    await db.database.insert(schema.linqGroupRosterMembers).values({
      rosterId: roster?.id as string,
      chatId: GROUP,
      phoneE164Hash: phoneBlindIndex(PARENT_PHONE),
      status: 'known_parent',
    });

    vi.stubEnv('LINQ_POLLS', 'on');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    const wire = pollAwareFetch();
    const polled = await considerGroupCoparent(
      db.database,
      inbound({
        messageId: 'm-both-free-poll',
        senderHandle: PARENT_PHONE,
        text: 'when are we both free',
      }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );
    expect(polled).toMatchObject({ type: 'done', outcome: 'group_coparent_both_free' });
    expect(wire.texts()).toEqual(['Which time works for both of you?']);
    expect(wire.pollOptions().length).toBeGreaterThanOrEqual(3);
    expect(wire.pollOptions().at(-1)).toBe('None of these');
    expect(wire.texts().join('\n')).not.toMatch(/Want the sign-up page/);
    expect(wire.urls().some((url) => url.includes('/polls'))).toBe(true);

    const again = pollAwareFetch();
    const repeat = await considerGroupCoparent(
      db.database,
      inbound({
        messageId: 'm-both-free-again',
        senderHandle: PARENT_PHONE,
        text: 'when are we both free',
      }),
      { now: NOW, fetch: again.fetch, recordInbound, saidLine },
    );
    expect(repeat).toMatchObject({ type: 'done', outcome: 'group_coparent_both_free_none' });
    expect(again.pollOptions()).toEqual([]);
  });
});

function pollAwareFetch(): {
  fetch: typeof fetch;
  texts: () => string[];
  pollOptions: () => string[];
  urls: () => string[];
} {
  const texts: string[] = [];
  const pollOptions: string[] = [];
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    urls.push(String(url));
    if ((init?.method ?? 'GET') === 'GET') {
      return Response.json({
        chat: { id: GROUP, is_group: true, handles: [{ handle: PARENT_PHONE }] },
      });
    }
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
          message_id: 'poll-1',
          poll: {
            options: options.map((option, index) => ({
              option_id: `opt-${index}`,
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

/**
 * VIL-582 security P2: the grant is read before the seat's transaction, so the seat
 * re-reads it inside, with the invite row locked. A grant that ended in between rolls
 * the seat back.
 */
describe('a co-parent seat whose grant ends between the read and the seat', () => {
  /** The same database, with `before` run once, as the first transaction opens. */
  function interleaved(before: () => Promise<void>): TestDb['database'] {
    const target = db.database;
    let fired = false;
    return new Proxy(target, {
      get(object, property) {
        if (property === 'transaction') {
          return async (...args: Parameters<typeof target.transaction>) => {
            if (!fired) {
              fired = true;
              await before();
            }
            return object.transaction(...args);
          };
        }
        const value = Reflect.get(object, property, object);
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
  }

  async function grantedInClaimedGroup() {
    const seeded = await seedHousehold();
    const inviteId = await grantCoparent(seeded);
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    return { ...seeded, inviteId };
  }

  it('seats nobody when the invite closes in between', async () => {
    const { inviteId } = await grantedInClaimedGroup();
    const closing = interleaved(async () => {
      await db.database
        .update(schema.caregiverInvites)
        .set({ state: 'declined', closedAt: NOW })
        .where(eq(schema.caregiverInvites.id, inviteId));
    });
    const wire = linqFetch();

    const effect = await considerGroupCoparent(
      closing,
      inbound({ messageId: 'm-race', senderHandle: COPARENT_PHONE, text: 'hi there' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );

    expect(effect).toEqual({ type: 'none' });
    expect(
      await db.database.select({ role: schema.familyMembers.role }).from(schema.familyMembers),
    ).toEqual([{ role: 'primary_parent' }]);
    expect(
      await db.database
        .select()
        .from(schema.parentChannels)
        .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(COPARENT_PHONE))),
    ).toEqual([]);
    expect(
      await db.database
        .select()
        .from(schema.consentRecords)
        .where(eq(schema.consentRecords.consentScope, 'sms_coparent_invite_reply')),
    ).toEqual([]);
    expect(wire.groupTexts()).toEqual([]);
  });

  it("seats nobody when the open grant's inviter stops being a parent in between", async () => {
    const { parentUserId, inviteId } = await grantedInClaimedGroup();
    const leaving = interleaved(async () => {
      await db.database
        .delete(schema.familyMembers)
        .where(eq(schema.familyMembers.userId, parentUserId));
    });
    const wire = linqFetch();

    const effect = await considerGroupCoparent(
      leaving,
      inbound({ messageId: 'm-race', senderHandle: COPARENT_PHONE, text: 'hi there' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );

    expect(effect).toEqual({ type: 'none' });
    expect(await db.database.select().from(schema.familyMembers)).toEqual([]);
    expect(
      await db.database
        .select()
        .from(schema.parentChannels)
        .where(eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(COPARENT_PHONE))),
    ).toEqual([]);
    expect(
      await db.database
        .select()
        .from(schema.consentRecords)
        .where(eq(schema.consentRecords.consentScope, 'sms_coparent_invite_reply')),
    ).toEqual([]);
    const [invite] = await db.database
      .select({ state: schema.caregiverInvites.state })
      .from(schema.caregiverInvites)
      .where(eq(schema.caregiverInvites.id, inviteId));
    expect(invite?.state).toBe('awaiting_caregiver_reply');
    expect(wire.groupTexts()).toEqual([]);
  });

  it('seats through the same interleaving when nothing changes the grant', async () => {
    await grantedInClaimedGroup();
    const wire = linqFetch();

    const effect = await considerGroupCoparent(
      interleaved(async () => {}),
      inbound({ messageId: 'm-race', senderHandle: COPARENT_PHONE, text: 'hi there' }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );

    expect(effect).toMatchObject({ type: 'done', outcome: 'group_coparent_seated' });
  });

  it('seats nobody from a message with no words, even with the grant held', async () => {
    await grantedInClaimedGroup();
    const wire = linqFetch();

    const effect = await considerGroupCoparent(
      db.database,
      inbound({ messageId: 'm-photo', senderHandle: COPARENT_PHONE, text: '', mediaCount: 1 }),
      { now: NOW, fetch: wire.fetch, recordInbound, saidLine },
    );

    expect(effect).toEqual({ type: 'none' });
    expect(
      await db.database.select({ role: schema.familyMembers.role }).from(schema.familyMembers),
    ).toEqual([{ role: 'primary_parent' }]);
    expect(
      await db.database
        .select()
        .from(schema.consentRecords)
        .where(eq(schema.consentRecords.consentScope, 'sms_coparent_invite_reply')),
    ).toEqual([]);
  });
});

describe('the calendar ask on the send receipt', () => {
  const ASK_KEY = 'linq:coparent_calendar_ask';

  beforeEach(() => {
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', '');
  });

  /** Linq over a stubbed fetch. `answers` are used in order, and the last one repeats. */
  function linq(...answers: Array<'ok' | 'dies' | number>) {
    const posted: Array<{ idempotencyKey: string; text: string }> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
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

  async function seatedAndNamed() {
    const seeded = await seedHousehold();
    await db.database
      .update(schema.families)
      .set({ linqGroupChatId: GROUP })
      .where(eq(schema.families.id, seeded.familyId));
    const [user] = await db.database
      .insert(schema.users)
      .values({ externalAuthId: `imessage:sam-${seeded.familyId}`, name: 'Sam' })
      .returning({ id: schema.users.id });
    const userId = user?.id as string;
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId: seeded.familyId, userId, role: 'co_parent' });
    await db.database.insert(schema.parentChannels).values({
      userId,
      familyId: seeded.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(COPARENT_PHONE),
      phoneE164Hash: phoneBlindIndex(COPARENT_PHONE),
      verifiedAt: NOW,
    });
    await db.database.insert(schema.linqGroupOnboarding).values({
      familyId: seeded.familyId,
      userId,
      providerChatId: GROUP,
      step: 'awaiting_calendar',
    });
    return { familyId: seeded.familyId, userId };
  }

  let texts = 0;
  function say(wire: { fetch: typeof fetch }, now: Date, writer: SaidLineWriter = saidLine) {
    texts += 1;
    return considerGroupCoparent(
      db.database,
      inbound({ messageId: `m-ask-${texts}`, senderHandle: COPARENT_PHONE, text: 'ready' }),
      { now, fetch: wire.fetch, recordInbound, saidLine: writer },
    );
  }

  async function askRow() {
    const [row] = await db.database
      .select({
        status: schema.channelMessages.status,
        errorCode: schema.channelMessages.errorCode,
        sentAt: schema.channelMessages.sentAt,
        providerMessageId: schema.channelMessages.providerMessageId,
        dedupeKey: schema.channelMessages.dedupeKey,
      })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.templateKey, ASK_KEY));
    return row ?? null;
  }

  async function stepNow() {
    const [row] = await db.database
      .select({ step: schema.linqGroupOnboarding.step })
      .from(schema.linqGroupOnboarding);
    return row?.step;
  }

  async function liveLinks(userId: string) {
    const rows = await db.database
      .select({ id: schema.channelSigninTokens.id })
      .from(schema.channelSigninTokens)
      .where(
        and(
          eq(schema.channelSigninTokens.userId, userId),
          isNull(schema.channelSigninTokens.consumedAt),
        ),
      );
    return rows.map((row) => row.id);
  }

  async function mintedCount() {
    const rows = await db.database
      .select({ id: schema.channelSigninTokens.id })
      .from(schema.channelSigninTokens);
    return rows.length;
  }

  // The claim is stamped by the database clock, so these turns run on it too.
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  const linkIn = (text: string | undefined) =>
    new URL(text?.match(/https?:\/\/\S+/)?.[0] ?? '').searchParams.get('t') ?? '';

  it('a turn that finds the ask in flight mints nothing, sends nothing and revokes nothing', async () => {
    const { userId } = await seatedAndNamed();
    const dying = linq('dies');
    void say(dying, at(0));
    await vi.waitFor(() => expect(dying.posted).toHaveLength(1));
    const links = await liveLinks(userId);
    expect(links).toHaveLength(1);

    const second = linq('ok');
    await expect(say(second, at(0))).resolves.toMatchObject({
      outcome: 'group_coparent_link_held',
    });

    expect(second.posted).toEqual([]);
    expect(await mintedCount()).toBe(1);
    expect(await liveLinks(userId)).toEqual(links);
  });

  it('a process that dies mid-send leaves nothing sent, and the next text sends it once', async () => {
    const { userId } = await seatedAndNamed();
    const dying = linq('dies');
    void say(dying, at(0));
    await vi.waitFor(() => expect(dying.posted).toHaveLength(1));
    expect(await askRow()).toMatchObject({
      status: 'failed',
      errorCode: 'send_in_flight',
      sentAt: null,
    });
    expect(await stepNow()).toBe('awaiting_calendar');
    const [firstLink] = await liveLinks(userId);

    const next = linq('ok');
    await expect(say(next, at(10))).resolves.toMatchObject({ outcome: 'group_coparent_gcal' });

    expect(next.posted.map((post) => post.idempotencyKey)).toEqual([
      dying.posted[0]?.idempotencyKey,
    ]);
    expect(await askRow()).toMatchObject({ status: 'sent', providerMessageId: 'accepted-1' });
    // The dead try may have landed, and then its link is the one in the chat.
    expect(await liveLinks(userId)).toContain(firstLink);
    expect(await stepNow()).toBe('awaiting_gmail');
  });

  it('after an unclear answer it pages, and the retry keeps the key and the link already out', async () => {
    await seatedAndNamed();
    const wire = linq(503, 'ok');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(say(wire, at(0))).resolves.toMatchObject({ outcome: 'group_coparent_link_held' });
    expect(await askRow()).toMatchObject({ status: 'failed', errorCode: 'unconfirmed:503' });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ page: 'parent_send_unsent', reason: 'not_confirmed' }),
      expect.any(String),
    );

    await say(wire, at(1));

    expect(wire.posted).toHaveLength(2);
    expect(wire.posted[1]?.idempotencyKey).toBe(wire.posted[0]?.idempotencyKey);
    expect(await askRow()).toMatchObject({ status: 'sent' });
    const used = await consumeChannelSigninToken(linkIn(wire.posted[0]?.text), db.database, {
      now: at(1),
    });
    expect(used).toMatchObject({ ok: true });
  });

  it('after a certain refusal the retry is a new key, and the link nobody got is revoked', async () => {
    const { userId } = await seatedAndNamed();
    const wire = linq(400, 'ok');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await say(wire, at(0));
    const [refusedLink] = await liveLinks(userId);

    await say(wire, at(1));

    expect(wire.posted).toHaveLength(2);
    expect(wire.posted[1]?.idempotencyKey).not.toBe(wire.posted[0]?.idempotencyKey);
    expect(await askRow()).toMatchObject({ status: 'sent' });
    const live = await liveLinks(userId);
    expect(live).toHaveLength(1);
    expect(live).not.toContain(refusedLink);
  });

  for (const first of [503, 'dies'] as const) {
    for (const refusal of [400, 403, 422]) {
      it(`a refused retry (${first}, then ${refusal}) is still one key, and the first link works`, async () => {
        await seatedAndNamed();
        const wire = linq(first, refusal, 'ok');
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const firstTurn = say(wire, at(0));
        if (first === 'dies') await vi.waitFor(() => expect(wire.posted).toHaveLength(1));
        else await firstTurn;
        error.mockClear();

        await expect(say(wire, at(10))).resolves.toMatchObject({
          outcome: 'group_coparent_link_held',
        });
        expect(await askRow()).toMatchObject({
          status: 'failed',
          errorCode: `unconfirmed:${refusal}`,
        });
        expect(error).toHaveBeenCalledWith(
          expect.objectContaining({ page: 'parent_send_unsent', reason: 'not_confirmed' }),
          expect.any(String),
        );
        const unsent = await db.database
          .select({ after: schema.auditLog.after })
          .from(schema.auditLog)
          .where(eq(schema.auditLog.actionTaken, 'parent_send_unsent'));
        expect(unsent.at(-1)?.after).toEqual({ surface: 'group_line', failure: 'not_confirmed' });

        await say(wire, at(11));

        expect(wire.posted).toHaveLength(3);
        expect(new Set(wire.posted.map((post) => post.idempotencyKey)).size).toBe(1);
        expect(await askRow()).toMatchObject({ status: 'sent' });
        await expect(
          consumeChannelSigninToken(linkIn(wire.posted[0]?.text), db.database, { now: at(11) }),
        ).resolves.toMatchObject({ ok: true });
      });
    }
  }

  it('a retry the model cannot write still says the first try may have landed', async () => {
    await seatedAndNamed();
    const wire = linq(503, 'ok');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await say(wire, at(0));

    await say(wire, at(1), { write: async () => null });

    expect(wire.posted).toHaveLength(1);
    expect(await askRow()).toMatchObject({
      status: 'failed',
      errorCode: 'unconfirmed:503',
      dedupeKey: expect.stringContaining(ASK_KEY),
    });
  });

  it('a retry the send seam refuses as garbled still says the first try may have landed', async () => {
    await seatedAndNamed();
    const wire = linq(503, 'ok');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await say(wire, at(0));

    await say(wire, at(1), {
      write: async (input) => `${await saidLine.write(input)} \u{1F469}���`,
    });

    expect(wire.posted).toHaveLength(1);
    expect(await askRow()).toMatchObject({
      status: 'failed',
      errorCode: 'unconfirmed:503',
      dedupeKey: expect.stringContaining(ASK_KEY),
    });
  });

  it('an ask the model cannot write frees its claim, so the next text asks', async () => {
    await seatedAndNamed();
    const wire = linq('ok');
    await say(wire, at(0), { write: async () => null });
    expect(wire.posted).toEqual([]);

    await expect(say(wire, at(0))).resolves.toMatchObject({ outcome: 'group_coparent_gcal' });
    expect(wire.posted).toHaveLength(1);
  });

  it('a parent who leaves while the ask is written is not texted', async () => {
    const { userId } = await seatedAndNamed();
    const wire = linq('ok');
    await say(wire, at(0), {
      write: async (input) => {
        await db.database
          .update(schema.parentChannels)
          .set({ revokedAt: at(0) })
          .where(eq(schema.parentChannels.userId, userId));
        return saidLine.write(input);
      },
    });
    expect(wire.posted).toEqual([]);
    expect(await stepNow()).toBe('awaiting_calendar');
  });

  it('control: an ordinary ask records sent on accept, and is never minted or sent again', async () => {
    const { userId } = await seatedAndNamed();
    const wire = linq('ok');
    await expect(say(wire, at(0))).resolves.toMatchObject({ outcome: 'group_coparent_gcal' });
    expect(await askRow()).toMatchObject({ status: 'sent', providerMessageId: 'accepted-1' });
    expect(wire.posted).toHaveLength(1);
    expect(await mintedCount()).toBe(1);

    // The process died after Linq took it and before the step moved.
    await db.database
      .update(schema.linqGroupOnboarding)
      .set({ step: 'awaiting_calendar' })
      .where(eq(schema.linqGroupOnboarding.userId, userId));
    await say(wire, at(1));

    expect(wire.posted).toHaveLength(1);
    expect(await mintedCount()).toBe(1);
    expect(await stepNow()).toBe('awaiting_gmail');
  });

  it('with the flag off the ask is as it was: claimed as sent, minted again, step unmoved', async () => {
    vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', '');
    await seatedAndNamed();
    const dying = linq('dies');
    void say(dying, at(0));
    await vi.waitFor(() => expect(dying.posted).toHaveLength(1));
    expect(await askRow()).toMatchObject({ status: 'sent', providerMessageId: null });

    const second = linq('ok');
    await say(second, at(0));

    expect(second.posted).toEqual([]);
    expect(await mintedCount()).toBe(2);
    expect(await stepNow()).toBe('awaiting_calendar');
  });
});
