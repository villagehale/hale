import { schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import { channelGroupNoteKey, channelSmsNoteKey } from '~/lib/coach/note-key';
import { buildDistillTools } from '~/lib/cron/inference-tools';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { calendarOffersIdle } from '~/lib/integrations/calendar-offer-read';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import { createDisambiguationStore } from './disambiguation';
import { FakeReplyTransport } from './reply-route';
import type { ChannelCoachRuntime, ChannelRouterDeps } from './route';
import { routeChannelMessage } from './route';
import { darkSideTurn } from './side-turn.fixture';
import { auditSmokeAlarmClaim, auditTurnLedger, loadInboundContext } from './wiring';
import { quietAckEtaPorts } from '~/lib/testing/ack-eta-ports';

/**
 * TEXT + IMESSAGE, ONE THREAD, ONE MEMORY — the journey, against a real Postgres.
 *
 * Everything else in this folder tests the router with the context read stubbed out.
 * This runs the REAL one, which is where the whole claim lives: `loadInboundContext`
 * reads the channel off the ledger row, resolves a route for THAT channel, and the
 * thread it opens is anchored to the parent rather than to the door. A stub cannot prove
 * any of that — it would return whatever route the test handed it, including the wrong
 * one, and the conversation key would be whatever the router happened to compute.
 *
 * The two messages below are the actual product promise: a parent texts, then writes on
 * iMessage, and the second turn's coach reads the first turn back out of the same
 * conversation.
 */

const NOW = new Date('2026-08-12T12:00:00.000Z');
const PHONE = '+14165551234';
const CO_PARENT_PHONE = '+14165550198';
const NANNY_PHONE = '+14165550199';
const EMAIL = 'sam@example.com';

describe('one parent, two doors, one conversation', () => {
  let db: TestDb;
  let familyId: string;
  let parentUserId: string;
  let transport: FakeReplyTransport;
  /** What the coach was shown, per turn — the memory assertion reads this. */
  let transcripts: string[][];
  /** Who each turn told the coach it was talking to. */
  let audiences: string[];

  beforeEach(async () => {
    db = await createTestDb();
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    const [family] = await db.database
      .insert(schema.families)
      .values({ displayName: 'Test Family', provinceOrState: 'ON' })
      .returning({ id: schema.families.id });
    if (!family) throw new Error('no family');
    familyId = family.id;
    const [user] = await db.database
      .insert(schema.users)
      .values({ email: EMAIL, name: 'Sam' })
      .returning({ id: schema.users.id });
    if (!user) throw new Error('no user');
    parentUserId = user.id;
    await db.database
      .insert(schema.familyMembers)
      .values({ familyId, userId: parentUserId, role: 'primary_parent' });
    await db.database.insert(schema.parentChannels).values({
      familyId,
      userId: parentUserId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(PHONE),
      phoneE164Hash: phoneBlindIndex(PHONE),
      verifiedAt: NOW,
    });
    transport = new FakeReplyTransport();
    transcripts = [];
    audiences = [];
  });

  afterEach(async () => {
    await db.close();
    vi.unstubAllEnvs();
  });

  /** A coach that answers with a fixed line and records the thread it was given. */
  function coach(reply: string): ChannelCoachRuntime {
    return {
      async respond(turn) {
        const rows = await db.database
          .select({ content: schema.messages.content })
          .from(schema.messages)
          .where(eq(schema.messages.conversationId, turn.conversationId))
          .orderBy(asc(schema.messages.createdAt));
        transcripts.push(rows.map((row) => row.content));
        audiences.push(turn.audience);
        return { reply, planOffer: null, activityPromise: null, spotWatch: null };
      },
    };
  }

  function deps(reply: string): ChannelRouterDeps {
    return {
      database: db.database,
      loadContext: loadInboundContext,
      transport,
      handlers: [],
      offDomain: { consider: async () => ({ status: 'in_domain', fallback: null }) },
      coach: coach(reply),
      smokeAlarm: auditSmokeAlarmClaim(db.database),
      turns: auditTurnLedger(db.database),
      burst: { plan: async () => ({ kind: 'lone', waitedMs: 0, why: 'flag_off' }) },
      sideTurn: darkSideTurn(),
      apology: { compose: async () => ({ status: 'composed', reply: 'sorry' }) },
      holdingLine: { compose: async () => ({ status: 'composed', line: 'on it' }) },
      holdingTapback: { compose: async () => ({ status: 'composed', reaction: { type: 'like' } }) },
      ackEta: quietAckEtaPorts(),
      sendParentReaction: async () => ({ status: 'sent' }),
      floodLine: { compose: async () => ({ status: 'composed', line: 'busy' }) },
      recordPlanOffer: async () => ({ status: 'recorded' }),
      recordCapabilityNotes: async () => ({ status: 'recorded', declined: 0, corrected: 0 }),
      recordActivityPromise: async () => ({
        status: 'recorded',
        commitmentId: '77777777-7777-4777-8777-777777777777',
      }),
      // The stages beside the thread: nothing is open, nothing was stated, nothing is
      // owed — this journey is about the doors and the memory, not the ledgers. The
      // disambiguation store is the REAL one over the same Postgres, like the context
      // read: its pending() runs on every turn, so a stub here would skip a real query
      // the deployed router makes.
      questions: { open: async () => [] },
      replyResolver: { read: async () => ({ status: 'unresolved', reason: 'no_target' }) },
      calendarOffers: calendarOffersIdle,
      weekdayCareReader: { read: async () => ({ status: 'nothing_stated' as const }) },
      schoolBreakReplyReader: { read: async () => ({ status: 'nothing_stated' as const }) },
      recordSchoolBreak: async () => {},
      disambiguation: createDisambiguationStore(),
      reconcileView: loadReconcileView,
      claimShadow: { coachTurn: () => 'off', sweep: () => 'off', dispatch: () => 'off' },
      claimEnforcer: {
        enforces: () => false,
        read: async () => {
          throw new Error('the claim reader is not enforced here');
        },
      },
      recordStatedState: async () => ({ status: 'nothing_stated' }),
      weekdayCareAnswerTarget: async () => ({ status: 'no_open_ask' as const }),
      recordWeekdayCare: async (_db, input) => ({
        status: 'recorded' as const,
        care: input.care,
        providerNamed: input.provider !== null,
      }),
      searchWeekdays: async () => ({ status: 'abstain' as const, reason: 'not_configured' }),
      recordRegistrationWatch: async () => ({ status: 'recorded' }),
      armWatchedSpot: async () => ({ status: 'armed', spotId: 'spot-1' }),
      dispatchDeepResearch: async () => ({ status: 'enqueued' }),
      limiter: new FakeRateLimiter(() => NOW.getTime()),
      now: () => NOW,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };
  }

  /** File an inbound the way its webhook does, and hand back C1's job for it. */
  async function inbound(
    channel: 'sms' | 'imessage',
    body: string,
    providerMessageId: string,
    providerChatId: string | null = null,
    senderUserId: string = parentUserId,
  ): Promise<ChannelMessageReceivedJob> {
    const [row] = await db.database
      .insert(schema.channelMessages)
      .values({
        familyId,
        parentUserId: senderUserId,
        channel,
        direction: 'in',
        category: 'reply',
        providerMessageId,
        providerChatId,
        status: 'delivered',
        body,
        sentAt: NOW,
      })
      .returning({ id: schema.channelMessages.id });
    if (!row) throw new Error('inbound: insert returned no row');
    return {
      family_id: familyId,
      parent_user_id: senderUserId,
      channel_message_id: row.id,
      provider_message_id: providerMessageId,
      received_at: NOW.toISOString(),
      in_group: false,
    };
  }

  it('answers each message on its own channel and remembers the other one', async () => {
    const texted = await inbound('sms', 'is the splash pad open saturday?', 'SM1');
    const first = await routeChannelMessage(deps('Yes — from 10.'), texted);

    const messaged = await inbound('imessage', 'and what about sunday?', 'in-1', 'chat-direct');
    const second = await routeChannelMessage(deps('Sunday it opens at 11.'), messaged);

    expect([first.status, second.status]).toEqual(['agent_replied', 'agent_replied']);

    // ONE conversation, and the second turn read the first one back out of it.
    expect(first.conversationId).toBe(second.conversationId);
    expect(transcripts[1]).toEqual([
      'is the splash pad open saturday?',
      'Yes — from 10.',
      'and what about sunday?',
    ]);

    // Each answer left by the door its question came through.
    expect(transport.sent).toEqual([
      {
        route: { channel: 'sms', to: PHONE },
        body: 'Yes — from 10.',
        sendKey: `turn-reply:${texted.channel_message_id}:0`,
      },
      {
        route: {
          channel: 'imessage',
          to: PHONE,
          chatId: 'chat-direct',
          replyToMessageId: 'in-1',
          // The row has no service: this fixture's door did not say.
          service: null,
        },
        body: 'Sunday it opens at 11.',
        sendKey: `turn-reply:${messaged.channel_message_id}:0`,
      },
    ]);
  });

  it('opens the thread under the parent anchor, whichever door came first', async () => {
    const messaged = await inbound('imessage', 'hi', 'in-2', 'chat-direct');
    await routeChannelMessage(deps('Hello.'), messaged);

    const conversations = await db.database
      .select({ noteKey: schema.conversations.noteKey })
      .from(schema.conversations);
    expect(conversations).toEqual([{ noteKey: channelSmsNoteKey(parentUserId) }]);
  });

  describe('a turn from the family group', () => {
    const GROUP = 'chat-family-group';
    const DIRECT = 'chat-direct';

    beforeEach(async () => {
      vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
      await db.database
        .update(schema.families)
        .set({ linqGroupChatId: GROUP })
        .where(eq(schema.families.id, familyId));
    });

    it('tells the coach it is in the group and keeps the group thread apart from the 1:1', async () => {
      const direct = await inbound('imessage', 'is swim on thursday?', 'in-direct', DIRECT);
      const first = await routeChannelMessage(deps('Yes, 5:15.'), direct);
      const grouped = await inbound('imessage', 'Hale what time is pickup?', 'in-group', GROUP);
      const second = await routeChannelMessage(deps('Pickup is at 3:30.'), grouped);

      expect([first.status, second.status]).toEqual(['agent_replied', 'agent_replied']);
      expect(audiences).toEqual(['direct', 'group']);
      expect(first.conversationId).not.toBe(second.conversationId);
      const keys = await db.database
        .select({ noteKey: schema.conversations.noteKey })
        .from(schema.conversations);
      expect(keys.map((row) => row.noteKey).sort()).toEqual(
        [channelSmsNoteKey(parentUserId), channelGroupNoteKey(GROUP)].sort(),
      );
      // The group turn never read the parent's 1:1 history.
      expect(transcripts[1]).toEqual(['Hale what time is pickup?']);
      expect(transport.sent.map((sent) => sent.route)).toEqual([
        {
          channel: 'imessage',
          to: PHONE,
          chatId: DIRECT,
          replyToMessageId: 'in-direct',
          service: null,
        },
        {
          channel: 'imessage',
          to: PHONE,
          chatId: GROUP,
          replyToMessageId: 'in-group',
          service: null,
        },
      ]);
    });

    it("signs the parent's group turn, so the nightly distiller reads it and not Hale's group answer", async () => {
      const grouped = await inbound(
        'imessage',
        'Hale, Wren starts swim on Tuesdays',
        'in-sig',
        GROUP,
      );
      await routeChannelMessage(deps('Got it, swim on Tuesdays.'), grouped);

      const rows = await db.database
        .select({ role: schema.messages.role, authorUserId: schema.messages.authorUserId })
        .from(schema.messages)
        .orderBy(asc(schema.messages.createdAt));
      expect(rows).toEqual([
        { role: 'user', authorUserId: parentUserId },
        { role: 'assistant', authorUserId: null },
      ]);

      const read = buildDistillTools(db.database, NOW).find(
        (tool) => tool.name === 'read_recent_conversations',
      );
      if (!read) throw new Error('no read_recent_conversations tool');
      const { turns } = (await read.handler({}, { familyId, actor: 'system' })) as {
        turns: { role: string; content: string }[];
      };
      expect(turns.map((turn) => `${turn.role}: ${turn.content}`)).toEqual([
        'user: Hale, Wren starts swim on Tuesdays',
      ]);
    });

    it("signs a co-parent's group turn with the co-parent, not the household's first parent", async () => {
      const [coParent] = await db.database
        .insert(schema.users)
        .values({ email: 'alex@example.com', name: 'Alex' })
        .returning({ id: schema.users.id });
      if (!coParent) throw new Error('no co-parent');
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId, userId: coParent.id, role: 'co_parent' });
      await db.database.insert(schema.parentChannels).values({
        familyId,
        userId: coParent.id,
        kind: 'sms',
        phoneE164Encrypted: encryptString(CO_PARENT_PHONE),
        phoneE164Hash: phoneBlindIndex(CO_PARENT_PHONE),
        verifiedAt: NOW,
      });
      const grouped = await inbound(
        'imessage',
        'Hale, Wren starts swim on Tuesdays',
        'in-co',
        GROUP,
        coParent.id,
      );
      await routeChannelMessage(deps('Got it, swim on Tuesdays.'), grouped);

      const rows = await db.database
        .select({ role: schema.messages.role, authorUserId: schema.messages.authorUserId })
        .from(schema.messages)
        .orderBy(asc(schema.messages.createdAt));
      expect(rows).toEqual([
        { role: 'user', authorUserId: coParent.id },
        { role: 'assistant', authorUserId: null },
      ]);
    });

    it("never writes a caregiver's group turn into a family thread", async () => {
      const [nanny] = await db.database
        .insert(schema.users)
        .values({ email: 'nanny@example.com', name: 'Nanny' })
        .returning({ id: schema.users.id });
      if (!nanny) throw new Error('no nanny');
      await db.database
        .insert(schema.familyMembers)
        .values({ familyId, userId: nanny.id, role: 'nanny' });
      await db.database.insert(schema.parentChannels).values({
        familyId,
        userId: nanny.id,
        kind: 'sms',
        phoneE164Encrypted: encryptString(NANNY_PHONE),
        phoneE164Hash: phoneBlindIndex(NANNY_PHONE),
        verifiedAt: NOW,
      });
      const grouped = await inbound(
        'imessage',
        'Hale, Wren is allergic to peanuts',
        'in-nanny',
        GROUP,
        nanny.id,
      );
      const routed = await routeChannelMessage(deps('Thanks, noted.'), grouped);

      expect(routed.status).toBe('not_a_parent');
      expect(await db.database.select({ id: schema.messages.id }).from(schema.messages)).toEqual(
        [],
      );
    });

    it('routes a group turn as today when the flag is dark', async () => {
      vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', '');
      const grouped = await inbound('imessage', 'Hale what time is pickup?', 'in-dark', GROUP);
      await routeChannelMessage(deps('Pickup is at 3:30.'), grouped);

      expect(audiences).toEqual(['direct']);
      const keys = await db.database
        .select({ noteKey: schema.conversations.noteKey })
        .from(schema.conversations);
      expect(keys).toEqual([{ noteKey: channelSmsNoteKey(parentUserId) }]);
    });
  });
});
