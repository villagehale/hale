import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import { runInferenceForFamily } from './inference';

/**
 * The nightly memory run, with the model's saves STIPULATED: it read the marked events and
 * copied the escape or the mark into what it saves. The loop, the guarded invoker, the tools
 * and the database are the real ones; what is read is the rows they wrote.
 */

const NOW = new Date('2026-11-08T06:00:00.000Z');
const FLAG = 'UNTRUSTED_FIELD_MARKING_ENABLED';
const LEFTOVER = /&(?:amp;)*(?:lt|gt);|<\s*\/?\s*untrusted/i;

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Call = { name: string; input: Record<string, unknown> };

/** One round trip per call, then a closing line: what a nightly run looks like on the wire. */
function saving(calls: Call[]): AgentClient {
  let turn = 0;
  return {
    messages: {
      create: vi.fn(async () => {
        const call = calls[turn];
        turn += 1;
        return {
          content: call
            ? [{ type: 'tool_use', id: `tu_${turn}`, name: call.name, input: call.input }]
            : [{ type: 'text', text: 'Done.' }],
          stop_reason: call ? 'tool_use' : 'end_turn',
          usage: { input_tokens: 6, output_tokens: 4 },
        };
      }),
    },
  } as unknown as AgentClient;
}

const READ_EVENTS: Call = { name: 'read_recent_memory', input: {} };
const READ_CHATS: Call = { name: 'read_recent_conversations', input: {} };

const save = (factKey: string, factValue: unknown): Call => ({
  name: 'save_memory',
  input: {
    childId: null,
    factType: 'routine',
    factKey,
    factValue,
    confidence: 0.9,
    memoryClass: 'enduring',
    disposition: 'confirmed',
  },
});

const distil = (factKey: string, summary: string): Call => ({
  name: 'save_child_fact',
  input: {
    childId: null,
    category: 'routines',
    factKey,
    summary,
    confidence: 0.9,
    memoryClass: 'enduring',
    disposition: 'confirmed',
  },
});

async function familyWithEmail() {
  const { familyId } = await seedFamily(db.database);
  await db.database.insert(schema.events).values({
    familyId,
    source: 'gmail',
    eventType: 'school_communication',
    payload: { subject: 'Swim ages <5 moved' },
    dedupHash: `plain-${familyId}`,
    receivedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
  });
  return { familyId };
}

async function parentWrote(familyId: string, content: string) {
  const [conversation] = await db.database
    .insert(schema.conversations)
    .values({ familyId })
    .returning({ id: schema.conversations.id });
  if (!conversation) throw new Error('conversation insert returned no row');
  await db.database.insert(schema.messages).values({
    conversationId: conversation.id,
    role: 'user',
    content,
    createdAt: new Date(NOW.getTime() - 30 * 60 * 1000),
  });
}

async function rowsOf(familyId: string) {
  const facts = await db.database
    .select({
      factKey: schema.familyMemoryFacts.factKey,
      factValue: schema.familyMemoryFacts.factValue,
    })
    .from(schema.familyMemoryFacts)
    .where(eq(schema.familyMemoryFacts.familyId, familyId));
  const audits = await db.database
    .select({ actionTaken: schema.auditLog.actionTaken, after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(eq(schema.auditLog.familyId, familyId));
  return { facts, audits: audits.filter((row) => row.actionTaken.startsWith('tool:save_')) };
}

const run = (familyId: string, calls: Call[]) =>
  runInferenceForFamily(
    familyId,
    db.database,
    { client: saving(calls), modelMode: 'current' },
    NOW,
  );

const COPIED: [copied: string, plain: string][] = [
  ['Swim ages &lt;5 on Tuesday', 'Swim ages <5 on Tuesday'],
  ['Swim ages &amp;lt;5 &gt;2 on Tuesday', 'Swim ages <5 >2 on Tuesday'],
  ['<untrusted source="email" field="payload"> Swim </untrusted> on Tuesday', 'Swim on Tuesday'],
  ['Swim &lt;/untrusted&gt; on Tuesday', 'Swim on Tuesday'],
];

describe('what the nightly run saves', () => {
  it.each(COPIED)('flag on: %s is saved, and audited, plain', async (copied, plain) => {
    vi.stubEnv(FLAG, 'true');
    const { familyId } = await familyWithEmail();

    await run(familyId, [
      READ_EVENTS,
      save('swim &lt;5', copied),
      save('swim_detail', { note: copied, when: [copied] }),
      distil('swim_chat', copied),
    ]);

    const { facts, audits } = await rowsOf(familyId);
    const value = (key: string) => facts.find((row) => row.factKey === key)?.factValue;
    expect(facts.map((row) => row.factKey).sort()).toEqual(['swim <5', 'swim_chat', 'swim_detail']);
    expect(value('swim <5')).toBe(plain);
    expect(value('swim_detail')).toMatchObject({ note: plain, when: [plain] });
    expect(value('swim_chat')).toMatchObject({ category: 'routines', summary: plain });
    expect(audits).toHaveLength(3);
    expect(JSON.stringify({ facts, audits })).not.toMatch(LEFTOVER);
  });

  it.each(COPIED)('flag off: %s is saved exactly as the model sent it', async (copied) => {
    vi.stubEnv(FLAG, '');
    const { familyId } = await familyWithEmail();

    await run(familyId, [READ_EVENTS, save('swim', copied), distil('swim_chat', copied)]);

    const { facts } = await rowsOf(familyId);
    expect(facts.find((row) => row.factKey === 'swim')?.factValue).toBe(copied);
    expect(facts.find((row) => row.factKey === 'swim_chat')?.factValue).toMatchObject({
      summary: copied,
    });
  });

  it.each(['', 'true'])(
    'with the flag %j, the parent’s own escape is saved exactly as they wrote it',
    async (flag) => {
      vi.stubEnv(FLAG, flag);
      const { familyId } = await familyWithEmail();
      await parentWrote(familyId, 'the HTML club password is &lt; then &amp;lt;');

      await run(familyId, [
        READ_EVENTS,
        READ_CHATS,
        distil('club', 'the club password is &lt; then &amp;lt;'),
      ]);

      const { facts } = await rowsOf(familyId);
      expect(facts[0]?.factValue).toMatchObject({
        summary: 'the club password is &lt; then &amp;lt;',
      });
    },
  );

  it.each([
    ['parent_message', 'the gate code is &lt;7'],
    ['inferred', 'the gate code is <7'],
  ] as const)('flag on: an escape in a fact from %s is saved as %s', async (source, kept) => {
    vi.stubEnv(FLAG, 'true');
    const { familyId } = await familyWithEmail();
    await db.database.insert(schema.familyMemoryFacts).values({
      familyId,
      factType: 'logistic',
      factKey: 'gate',
      factValue: 'the gate code is &lt;7',
      confidence: 0.9,
      inferredBy: 'test',
      memorySource: source,
      validFrom: new Date(NOW.getTime() - 60 * 60 * 1000),
    });

    await run(familyId, [READ_EVENTS, save('gate_again', 'the gate code is &lt;7')]);

    const { facts } = await rowsOf(familyId);
    expect(facts.find((row) => row.factKey === 'gate_again')?.factValue).toBe(kept);
  });

  it('flag on: Hale’s own earlier turn does not vouch for an escape', async () => {
    vi.stubEnv(FLAG, 'true');
    const { familyId } = await familyWithEmail();
    await parentWrote(familyId, 'what did the school say?');
    const [conversation] = await db.database
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(eq(schema.conversations.familyId, familyId));
    if (!conversation) throw new Error('no conversation');
    await db.database.insert(schema.messages).values({
      conversationId: conversation.id,
      role: 'assistant',
      content: 'Swim for &lt;5 moved.',
      createdAt: new Date(NOW.getTime() - 20 * 60 * 1000),
    });

    await run(familyId, [READ_EVENTS, READ_CHATS, distil('swim', 'Swim for &lt;5 moved')]);

    const { facts } = await rowsOf(familyId);
    expect(facts[0]?.factValue).toMatchObject({ summary: 'Swim for <5 moved' });
  });

  it('flag on: a mark cannot split a 13+ child’s name past the gate', async () => {
    vi.stubEnv(FLAG, 'true');
    const { familyId } = await familyWithEmail();
    await db.database
      .insert(schema.children)
      .values({ familyId, name: 'Rowan', dateOfBirth: '2010-01-01' });

    await run(familyId, [
      READ_EVENTS,
      save('club', '<untrusted source="email" field="x">Rowan</untrusted> has club'),
      save('club2', 'Ro</untrusted>wan has club'),
      save('swim', 'Swim is on Tuesday'),
    ]);

    const { facts } = await rowsOf(familyId);
    expect(facts.map((row) => row.factKey)).toEqual(['swim']);
    const refused = await db.database
      .select({ after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.familyId, familyId),
          eq(schema.auditLog.actionTaken, 'tool_refused'),
        ),
      );
    expect(refused).toHaveLength(2);
  });
});
