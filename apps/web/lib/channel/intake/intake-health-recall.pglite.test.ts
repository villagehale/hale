import type Anthropic from '@anthropic-ai/sdk';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeInboundText } from '~/lib/channel/inbound-route';
import { HALE_CONTACT_FIRST_NAME } from '~/lib/channel/linq/contact-card';
import { rememberFamilyFactsTurn } from '~/lib/memory/turn-extract';
import { FakeRateLimiter } from '~/lib/rate-limit/fake';
import { type TestDb, createTestDb } from '~/lib/testing/pglite';
import {
  FakeExtractor,
  FakeIdentityAsk,
  FakeIntentReader,
  fakeNoOpenQuestions,
  fakeSilentAnswerComposer,
} from './fakes';
import {
  type FriendComposeOptions,
  type FriendVoiceInput,
  friendVoiceContext,
} from './friend-voice';
import { findResult, v2Turn } from './golden-conversation-v2.fixture';
import type { IntakeDeps } from './machine';
import { FakeTransport, type InboundMessage } from './transport';

/**
 * An allergy stated at intake has to survive persist and later recall.
 *
 * The extract client is a fake at the port (rule #8): it returns the structured
 * facts the save path then validates. The walk is the real intake machine.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const PHONE = '+14165551234';
const CHAT = '8f392755-6865-4b18-880a-227f9d8b458f';
const T0 = new Date('2026-12-31T12:00:00.000Z');
const FROM = '+15555550100';

const ALLERGY_TURN =
  'Maya has a peanut allergy. She likes small groups, outdoor play, morning classes, quiet rooms, short sessions, and weekend times.';

const PREFS = [
  { key: 'small_groups', summary: 'likes small groups', said: 'small groups' },
  { key: 'outdoor_play', summary: 'likes outdoor play', said: 'outdoor play' },
  { key: 'morning_classes', summary: 'likes morning classes', said: 'morning classes' },
  { key: 'quiet_rooms', summary: 'likes quiet rooms', said: 'quiet rooms' },
  { key: 'short_sessions', summary: 'likes short sessions', said: 'short sessions' },
  { key: 'weekend_times', summary: 'likes weekend times', said: 'weekend times' },
] as const;

function usage(): Anthropic.Usage {
  return {
    input_tokens: 20,
    output_tokens: 20,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
  };
}

function extractClient(): AgentClient {
  return {
    messages: {
      create: async (params: { messages?: Array<{ content?: unknown }> }) => {
        const content = String(params.messages?.[0]?.content ?? '');
        const childId = content.match(/id=([0-9a-f-]{36})/i)?.[1] ?? null;
        const facts: Array<Record<string, unknown>> = [];
        if (/peanut allergy/i.test(content)) {
          facts.push({
            childId,
            category: 'health',
            factKey: 'peanut_allergy',
            summary: 'Maya has a peanut allergy',
            confidence: 0.95,
            memoryClass: 'enduring',
            disposition: 'confirmed',
          });
        }
        for (const pref of PREFS) {
          if (content.toLowerCase().includes(pref.said)) {
            facts.push({
              childId,
              category: 'preferences',
              factKey: pref.key,
              summary: pref.summary,
              confidence: 0.95,
              memoryClass: 'enduring',
              disposition: 'confirmed',
            });
          }
        }
        return {
          id: 'msg-tool',
          type: 'message',
          role: 'assistant',
          model: 'gemini-4-hydrogen',
          stop_reason: 'end_turn',
          stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify({ facts }) }],
          usage: usage(),
        } as Anthropic.Message;
      },
    },
  } as unknown as AgentClient;
}

describe('intake allergy persist and later recall', () => {
  let db: TestDb;

  beforeEach(async () => {
    process.env.APP_ENCRYPTION_KEY = KEY;
    db = await createTestDb();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    vi.stubEnv('FIRST_TOUCH_LADDER_ENABLED', 'on');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
    vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
    vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'false');
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'true');
    vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
    vi.stubEnv('LINQ_FROM_E164', FROM);
    vi.stubEnv('APP_URL', 'https://app.example.com');
  });

  afterEach(async () => {
    process.env.APP_ENCRYPTION_KEY = '';
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await db.close();
  });

  it('stores an allergy from intake turn 1 and hands it to the writer on a later turn, even with 6 other prefs', async () => {
    const transport = new FakeTransport();
    const seen: FriendVoiceInput[] = [];
    let clock = new Date(T0.getTime() - 60_000);
    let pending = Promise.resolve();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('/contact_card') && (init?.method ?? 'GET') === 'GET') {
          return Response.json({
            contact_cards: [
              { phone_number: FROM, first_name: HALE_CONTACT_FIRST_NAME, is_active: true },
            ],
          });
        }
        if (target.includes('/contact_card')) {
          return Response.json({
            phone_number: FROM,
            first_name: HALE_CONTACT_FIRST_NAME,
            is_active: true,
          });
        }
        return new Response(null, { status: 204 });
      }),
    );

    const deps = (): IntakeDeps => ({
      transport,
      threadMessage: async () => 'conv-1',
      openQuestions: fakeNoOpenQuestions,
      extractor: new FakeExtractor([{ children: [], postalCode: null }]),
      intentReader: new FakeIntentReader([
        { intent: 'assent', verbatim: 'yes', interpretation: 'plain yes' },
      ]),
      radar: { compose: async () => findResult() },
      answerComposer: fakeSilentAnswerComposer,
      identityAsk: new FakeIdentityAsk(),
      limiter: new FakeRateLimiter(() => clock.getTime()),
      friendVoice: {
        async compose(input: FriendVoiceInput, options?: FriendComposeOptions) {
          seen.push(input);
          return v2Turn(input, options);
        },
      },
      rememberFamilyFacts: (input) => {
        pending = rememberFamilyFactsTurn({
          database: db.database,
          ...input,
          client: extractClient(),
        }).then(() => undefined);
        return pending;
      },
      capture: async () => 'sent' as const,
      now: clock,
    });

    let sequence = 0;
    const say = async (body: string) => {
      sequence += 1;
      clock = new Date(clock.getTime() + 60_000);
      vi.setSystemTime(clock);
      const inbound: InboundMessage = {
        from: PHONE,
        body,
        providerId: `allergy-pg-${sequence}`,
        receivedAt: clock,
        transport: 'imessage',
        chatId: CHAT,
      };
      await routeInboundText(
        {
          database: db.database,
          log: { info: () => undefined, warn: () => undefined, error: () => undefined },
          countOutcome: async () => undefined,
          intake: () => ({ ...deps(), now: clock }),
          enqueue: async () => undefined,
          now: () => clock,
        },
        inbound,
      );
      await pending;
    };

    for (const words of ['hi', 'M5V 2T6', 'Maya', "she's 4"]) await say(words);
    await say(ALLERGY_TURN);
    await say('she also likes music');
    await say('and drawing');
    await say('and the park');
    await say('and the library');
    await say('and swimming');
    await say('what should we do this weekend?');

    const [family] = await db.database.select().from(schema.families);
    expect(family).toBeTruthy();
    const rows = await db.database
      .select()
      .from(schema.familyMemoryFacts)
      .where(eq(schema.familyMemoryFacts.familyId, family?.id as string));
    const live = rows.filter((row) => row.validUntil === null);
    const allergy = live.find((row) => row.factKey === 'peanut_allergy');
    expect(allergy).toMatchObject({
      factType: 'medical',
      inferredBy: 'chat_distiller',
    });
    expect(JSON.stringify(allergy?.factValue)).toMatch(/peanut allergy/i);
    for (const pref of PREFS) {
      expect(live.some((row) => row.factKey === pref.key)).toBe(true);
    }

    const later = seen.at(-1);
    expect(later?.parentWords).toBe('what should we do this weekend?');
    expect(later?.recentTurns.some((turn) => /peanut allergy/i.test(turn.body))).toBe(false);
    expect(JSON.stringify(friendVoiceContext(later as FriendVoiceInput))).toMatch(
      /peanut allergy/i,
    );
  });
});
