import type Anthropic from '@anthropic-ai/sdk';
import { type AgentClient, runAgent } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  augmentCoachSkillForMemorySearch,
  searchMemoryTool,
} from '~/lib/channel/coach/memory-search-tool';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import { loadCronSkill } from '~/lib/cron/skill';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { searchFamilyMemory } from './search';
import { memoryExtractEnv, rememberFamilyFactsTurn } from './turn-extract';

/**
 * A fact stated in one turn is stored after the reply, and the next turn's
 * memory search can retrieve it. The client is a fake at the port (rule #8):
 * it returns the structured fact the save path then validates.
 */

const NOW = new Date('2026-12-22T16:00:00.000Z');

function usage(): Anthropic.Usage {
  return {
    input_tokens: 20,
    output_tokens: 20,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
  };
}

function toolClient(input: unknown, seen?: { user?: string }): AgentClient {
  return {
    messages: {
      create: async (params: { messages?: Array<{ content?: unknown }> }) => {
        const content = params.messages?.[0]?.content;
        if (seen && typeof content === 'string') seen.user = content;
        return {
          id: 'msg-tool',
          type: 'message',
          role: 'assistant',
          model: 'gemini-4-hydrogen',
          stop_reason: 'end_turn',
          stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify(input) }],
          usage: usage(),
        } as Anthropic.Message;
      },
    },
  } as unknown as AgentClient;
}

const NAP = {
  facts: [
    {
      childId: null as string | null,
      category: 'routines',
      factKey: 'afternoon_nap',
      summary: 'naps once a day after lunch',
      confidence: 0.95,
      memoryClass: 'enduring',
      disposition: 'confirmed',
    },
  ],
};

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function liveFacts(familyId: string) {
  return db.database
    .select()
    .from(schema.familyMemoryFacts)
    .where(eq(schema.familyMemoryFacts.familyId, familyId));
}

describe('post-reply family facts', () => {
  it('stores a fact stated in one turn, and the next search retrieves it', async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'true');
    const { familyId, parentUserId } = await seedFamily(db.database, 'Nap family');
    const childId = await seedChild(db.database, familyId, 'Mara', 18, undefined, NOW);
    const seen: { user?: string } = {};
    const extracted = await rememberFamilyFactsTurn({
      database: db.database,
      familyId,
      parentUserId,
      parentText: 'Mara naps once a day after lunch.',
      haleText: 'Got it.',
      audience: 'direct',
      now: NOW,
      client: toolClient(
        {
          facts: [{ ...NAP.facts[0], childId }],
        },
        seen,
      ),
    });

    expect(extracted).toEqual({ saved: 1 });
    expect(seen.user).toContain('Mara naps once a day after lunch.');
    const rows = await liveFacts(familyId);
    const live = rows.filter((row) => row.validUntil === null);
    expect(live).toHaveLength(1);
    expect(live[0]?.factKey).toBe('afternoon_nap');
    expect(live[0]?.childId).toBe(childId);
    expect(live[0]?.inferredBy).toBe('chat_distiller');
    expect(live[0]?.sourceAudience).toBe('one_to_one');
    expect(live[0]?.sourceUserId).toBe(parentUserId);
    expect(live[0]?.confidence).toBeGreaterThanOrEqual(0.7);

    const found = await searchFamilyMemory(db.database, {
      familyId,
      parentUserId,
      now: NOW,
      query: 'nap',
    });
    expect(found.hits.some((hit) => hit.kind === 'fact' && hit.factKey === 'afternoon_nap')).toBe(
      true,
    );

    const tool = searchMemoryTool({
      database: db.database,
      familyId,
      parentUserId,
      now: NOW,
    });
    const viaTool = (await tool.handler(
      { query: 'afternoon nap' },
      { familyId, actor: parentUserId },
    )) as { hits: Array<{ factKey?: string }> };
    expect(viaTool.hits.some((hit) => hit.factKey === 'afternoon_nap')).toBe(true);

    const prefix = (await loadCronSkill('coach-channel-sms')).instructions;
    const skill = augmentCoachSkillForMemorySearch(
      await loadCronSkill('coach-channel-sms'),
      await loadCronSkill('coach-memory-search'),
    );
    let toolResult = '';
    let calls = 0;
    const coach: AgentClient = {
      messages: {
        create: async (params: {
          system?: Array<{ text?: string; cache_control?: unknown }>;
          messages?: Array<{ content?: unknown }>;
        }) => {
          calls += 1;
          const blocks = params.system ?? [];
          expect(blocks[0]?.text?.trimEnd()).toBe(prefix.trimEnd());
          expect(blocks[0]?.cache_control).toBeTruthy();
          expect(blocks[0]?.text).not.toContain('afternoon_nap');
          expect(blocks[1]?.text).toContain('search_memory');
          expect(blocks[1]?.cache_control).toBeUndefined();
          if (calls === 1) {
            expect(JSON.stringify(params.messages ?? [])).not.toContain('afternoon_nap');
            return {
              id: 'msg-search',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-5-5',
              stop_reason: 'tool_use',
              stop_sequence: null,
              content: [
                {
                  type: 'tool_use',
                  id: 'tu-search',
                  name: 'search_memory',
                  input: { query: 'nap' },
                },
              ],
              usage: usage(),
            } as Anthropic.Message;
          }
          const last = params.messages?.at(-1)?.content;
          toolResult = JSON.stringify(last ?? '');
          return {
            id: 'msg-answer',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            stop_sequence: null,
            content: [{ type: 'text', text: 'She naps after lunch.' }],
            usage: usage(),
          } as Anthropic.Message;
        },
      },
    } as unknown as AgentClient;

    const next = await runAgent({
      skill: {
        ...skill,
        instructions: prefix,
        meta: { ...skill.meta, tools: ['search_memory'] },
      },
      systemExtras: [skill.instructions.slice(prefix.length + 2)],
      context: { question: 'when does Mara nap?' },
      tools: [tool],
      client: coach,
      maxSteps: 3,
      toolContext: { familyId, actor: parentUserId },
      guardDeps: { async writeAudit() {} },
      strictTools: false,
    });
    expect(toolResult).toContain('afternoon_nap');
    expect(next.answer).toBe('She naps after lunch.');
  });

  it('stores a health fact and six preferences from one turn, health first', async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'true');
    const { familyId, parentUserId } = await seedFamily(db.database, 'Allergy family');
    const childId = await seedChild(db.database, familyId, 'Maya', 48, undefined, NOW);
    const prefs = [
      'small_groups',
      'outdoor_play',
      'morning_classes',
      'quiet_rooms',
      'short_sessions',
      'weekend_times',
    ];
    const extracted = await rememberFamilyFactsTurn({
      database: db.database,
      familyId,
      parentUserId,
      parentText:
        'Maya has a peanut allergy. She likes small groups, outdoor play, morning classes, quiet rooms, short sessions, and weekend times.',
      haleText: 'Got it.',
      audience: 'direct',
      now: NOW,
      client: toolClient({
        facts: [
          ...prefs.map((factKey) => ({
            childId,
            category: 'preferences',
            factKey,
            summary: factKey.replaceAll('_', ' '),
            confidence: 0.95,
            memoryClass: 'enduring',
            disposition: 'confirmed',
          })),
          {
            childId,
            category: 'health',
            factKey: 'peanut_allergy',
            summary: 'Maya has a peanut allergy',
            confidence: 0.95,
            memoryClass: 'enduring',
            disposition: 'confirmed',
          },
        ],
      }),
    });

    expect(extracted.saved).toBe(7);
    const live = (await liveFacts(familyId)).filter((row) => row.validUntil === null);
    expect(live.some((row) => row.factKey === 'peanut_allergy' && row.factType === 'medical')).toBe(
      true,
    );
    for (const factKey of prefs) {
      expect(live.some((row) => row.factKey === factKey)).toBe(true);
    }
  });

  it('writes nothing while the flag is off', async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'false');
    const { familyId, parentUserId } = await seedFamily(db.database, 'Dark family');
    const extracted = await rememberFamilyFactsTurn({
      database: db.database,
      familyId,
      parentUserId,
      parentText: 'Mara naps once a day after lunch.',
      haleText: 'Got it.',
      audience: 'direct',
      now: NOW,
      client: toolClient(NAP),
    });
    expect(extracted).toEqual({ saved: 0, skipped: 'flag_off' });
    expect(await liveFacts(familyId)).toEqual([]);
  });

  it('refuses a fact below the confidence floor', async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'true');
    const { familyId, parentUserId } = await seedFamily(db.database, 'Low confidence');
    const extracted = await rememberFamilyFactsTurn({
      database: db.database,
      familyId,
      parentUserId,
      parentText: 'Maybe Mara naps after lunch.',
      haleText: 'Okay.',
      audience: 'direct',
      now: NOW,
      client: toolClient({
        facts: [{ ...NAP.facts[0], confidence: 0.4 }],
      }),
    });
    expect(extracted.saved).toBe(0);
    expect(await liveFacts(familyId)).toEqual([]);
  });

  it('does not store a fact filed under a teenager', async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'true');
    const { familyId, parentUserId } = await seedFamily(db.database, 'Teen family');
    const teenId = await seedChild(db.database, familyId, 'Rowan', 15 * 12, undefined, NOW);
    const extracted = await rememberFamilyFactsTurn({
      database: db.database,
      familyId,
      parentUserId,
      parentText: 'Rowan has practice after school.',
      haleText: 'Noted.',
      audience: 'direct',
      now: NOW,
      client: toolClient({
        facts: [
          {
            childId: teenId,
            category: 'routines',
            factKey: 'after_school',
            summary: 'practice after school',
            confidence: 0.95,
            memoryClass: 'enduring',
            disposition: 'confirmed',
          },
        ],
      }),
    });
    expect(extracted.saved).toBe(0);
    expect(await liveFacts(familyId)).toEqual([]);
  });

  it('supersedes the live row when the same key is saved again', async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'true');
    const { familyId, parentUserId } = await seedFamily(db.database, 'Supersede family');
    const first = {
      database: db.database,
      familyId,
      parentUserId,
      parentText: 'Mara naps once a day after lunch.',
      haleText: 'Got it.',
      audience: 'direct' as const,
      now: NOW,
    };
    await rememberFamilyFactsTurn({ ...first, client: toolClient(NAP) });
    await rememberFamilyFactsTurn({
      ...first,
      parentText: 'Mara naps twice a day now.',
      client: toolClient({
        facts: [{ ...NAP.facts[0], summary: 'naps twice a day' }],
      }),
    });
    const rows = await liveFacts(familyId);
    const live = rows.filter((row) => row.validUntil === null);
    const closed = rows.filter((row) => row.validUntil !== null);
    expect(live).toHaveLength(1);
    expect(live[0]?.factValue).toMatchObject({ summary: 'naps twice a day' });
    expect(closed.some((row) => row.supersededBy === live[0]?.id)).toBe(true);
  });

  it("does not return another family's fact", async () => {
    vi.stubEnv('POST_REPLY_MEMORY_EXTRACT_ENABLED', 'true');
    const home = await seedFamily(db.database, 'Home');
    const other = await seedFamily(db.database, 'Other');
    await rememberFamilyFactsTurn({
      database: db.database,
      familyId: home.familyId,
      parentUserId: home.parentUserId,
      parentText: 'Mara naps once a day after lunch.',
      haleText: 'Got it.',
      audience: 'direct',
      now: NOW,
      client: toolClient(NAP),
    });
    const found = await searchFamilyMemory(db.database, {
      familyId: other.familyId,
      parentUserId: other.parentUserId,
      now: NOW,
      query: 'nap',
    });
    expect(found.hits).toEqual([]);
  });

  it('finds an episode, a digest, and a past line this parent may see', async () => {
    const { familyId, parentUserId } = await seedFamily(db.database, 'Search family');
    await db.database.insert(schema.familyMemoryEpisodes).values({
      familyId,
      occurredAt: NOW,
      episodeType: 'note',
      summary: 'library visit after lunch',
      payload: {},
    });
    await db.database.insert(schema.familyMemoryDigests).values({
      familyId,
      grain: 'day',
      periodStart: '2026-12-21',
      timezone: 'America/Toronto',
      summary: { note: 'library outing' },
      contentHash: 'digest-library',
      sourceCount: 1,
      generatedAt: NOW,
    });
    const [conversation] = await db.database
      .insert(schema.conversations)
      .values({ familyId, noteKey: channelSmsNoteKey(parentUserId) })
      .returning({ id: schema.conversations.id });
    await db.database.insert(schema.messages).values({
      conversationId: conversation?.id as string,
      role: 'user',
      content: 'We went to the library after lunch.',
      authorUserId: parentUserId,
    });

    const found = await searchFamilyMemory(db.database, {
      familyId,
      parentUserId,
      now: NOW,
      query: 'library',
    });
    expect(found.hits.map((hit) => hit.kind).sort()).toEqual(['conversation', 'digest', 'episode']);
  });

  it('pins the extract route to Gemini', () => {
    expect(
      memoryExtractEnv({ MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:x' }),
    ).toMatchObject({
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-4-hydrogen',
    });
  });
});
