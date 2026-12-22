import { randomUUID } from 'node:crypto';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily, seedIntegration } from '~/lib/testing/pglite';
import { structuredReply } from '~/lib/testing/structured-reply';
import { rejudgeGmailVerdicts } from './rejudge-gmail';
import { KID_VERDICT_TOOL, type KidSkillInput } from './skill-contract';

/**
 * The manual Gmail re-judge against real Postgres. The model is a scripted client
 * at the AgentClient port (rule #8). No parent text is sent.
 */

const NOW = new Date('2026-12-14T18:00:00.000Z');
const SINCE = new Date('2026-12-01T00:00:00.000Z');
const DEADLINE = new Date('2099-01-01T00:00:00.000Z');

let db: TestDb;

function scriptedJudge() {
  const calls: KidSkillInput[] = [];
  const respond = async (request: Record<string, unknown>) => {
    const messages = request.messages as { content: string }[];
    const input = JSON.parse(messages[0]?.content ?? '{}') as KidSkillInput;
    calls.push(input);
    return structuredReply(
      request,
      KID_VERDICT_TOOL,
      {
        verdicts: input.items.map((item) => ({
          ref: item.ref,
          reason: 'about the children',
          verdict: 'kid',
          childName: null,
        })),
      },
      { input_tokens: 1, output_tokens: 1 },
    );
  };
  const client = {
    messages: {
      create: respond,
      stream: (request: Record<string, unknown>) => ({ finalMessage: () => respond(request) }),
    },
  } as unknown as AgentClient;
  return { client, calls };
}

async function familyWithGmail() {
  const family = await seedFamily(db.database, 'Rejudge');
  const integrationId = await seedIntegration(
    db.database,
    family.familyId,
    family.parentUserId,
    'gmail',
  );
  return { ...family, integrationId };
}

async function gmailEvent(
  familyId: string,
  id: string,
  receivedAt: Date,
  payload: Record<string, unknown> = {},
) {
  await db.database.insert(schema.events).values({
    familyId,
    source: 'gmail',
    sourceExternalId: id,
    eventType: 'email',
    payload: { id, ...payload },
    dedupHash: `${familyId}:${id}:${receivedAt.toISOString()}`,
    receivedAt,
  });
}

function screenedBody(messageId: string) {
  return {
    title: `screened body for ${messageId}`,
    sender: 'clerk@example.test',
  };
}

function run(
  client: AgentClient,
  familyId: string,
  over: Partial<Parameters<typeof rejudgeGmailVerdicts>[1]> = {},
  ports: Partial<Parameters<typeof rejudgeGmailVerdicts>[2]> = {},
) {
  return rejudgeGmailVerdicts(
    db.database,
    { since: SINCE, cap: 40, now: NOW, deadline: DEADLINE, familyId, ...over },
    {
      client,
      readMessage: async ({ messageId }) => screenedBody(messageId),
      ...ports,
    },
  );
}

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('FIRST_PASS_HYBRID_ENABLED', '');
  // The re-judge forces Jev. Empty keys make that pass fail before any fetch,
  // and the scripted current judge answers. A set key here would be a live call.
  vi.stubEnv('AI_GATEWAY_API_KEY', '');
  vi.stubEnv('VERCEL_KEY', '');
  vi.stubEnv('JEV_KEY', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  db = await createTestDb();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await db.close();
});

describe('rejudgeGmailVerdicts', () => {
  it('does not judge a stored subject and snippet when the body cannot be read', async () => {
    const family = await familyWithGmail();
    await gmailEvent(family.familyId, 'm-stored-only', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      from: 'coach@example.test',
      snippet: 'bring shoes',
    });
    const judge = scriptedJudge();

    const counts = await run(judge.client, family.familyId, {}, { readMessage: undefined });

    expect(counts.judged).toBe(0);
    expect(counts.noText).toBe(1);
    expect(judge.calls).toEqual([]);
  });

  it('a second run judges nothing and does not call the client', async () => {
    const family = await familyWithGmail();
    await gmailEvent(family.familyId, 'm-old', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      from: 'coach@example.test',
      snippet: 'bring shoes',
    });
    const judge = scriptedJudge();

    const first = await run(judge.client, family.familyId);
    const callsAfterFirst = judge.calls.length;
    const second = await run(judge.client, family.familyId);

    expect(first.judged).toBe(1);
    expect(first.kid).toBe(1);
    expect(judge.calls[0]?.items.map((item) => item.text).join(' ')).toContain(
      'screened body for m-old',
    );
    expect(judge.calls[0]?.items.map((item) => item.text).join(' ')).not.toContain(
      'Saturday practice',
    );
    expect(judge.calls[0]?.items.map((item) => item.text).join(' ')).not.toContain('bring shoes');
    expect(callsAfterFirst).toBe(1);
    expect(second.judged).toBe(0);
    expect(second.considered).toBe(0);
    expect(judge.calls).toHaveLength(callsAfterFirst);
    const messages = await db.database
      .select()
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, family.familyId));
    expect(messages).toEqual([]);
  });

  it('cap 1 judges the oldest and the next run continues', async () => {
    const family = await familyWithGmail();
    await gmailEvent(family.familyId, 'm-newer', new Date('2026-12-10T12:00:00.000Z'), {
      subject: 'Piano lesson',
      snippet: 'bring shoes',
    });
    await gmailEvent(family.familyId, 'm-older', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      snippet: 'bring shoes',
    });
    const judge = scriptedJudge();

    const first = await run(judge.client, family.familyId, { cap: 1 });
    const second = await run(judge.client, family.familyId, { cap: 1 });

    expect(first.judged).toBe(1);
    expect(judge.calls[0]?.items.map((item) => item.text).join(' ')).toContain(
      'screened body for m-older',
    );
    expect(judge.calls[0]?.items.map((item) => item.text).join(' ')).not.toContain(
      'Saturday practice',
    );
    expect(second.judged).toBe(1);
    expect(judge.calls[1]?.items.map((item) => item.text).join(' ')).toContain(
      'screened body for m-newer',
    );
    expect(judge.calls[1]?.items.map((item) => item.text).join(' ')).not.toContain('Piano lesson');
    const keys = await db.database
      .select({ itemKey: schema.kidRelevanceVerdicts.itemKey })
      .from(schema.kidRelevanceVerdicts)
      .where(eq(schema.kidRelevanceVerdicts.familyId, family.familyId));
    expect(keys.map((row) => row.itemKey).sort()).toEqual(['m-newer', 'm-older']);
  });

  it('a stored verdict is not asked again', async () => {
    const family = await familyWithGmail();
    await gmailEvent(family.familyId, 'm-stored', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      snippet: 'bring shoes',
    });
    await gmailEvent(family.familyId, 'm-new', new Date('2026-12-09T12:00:00.000Z'), {
      subject: 'Piano lesson',
      snippet: 'bring shoes',
    });
    const first = scriptedJudge();
    await run(first.client, family.familyId, { cap: 1 });
    const second = scriptedJudge();

    const again = await run(second.client, family.familyId, { cap: 1 });

    expect(again.judged).toBe(1);
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]?.items.map((item) => item.text).join(' ')).toContain(
      'screened body for m-new',
    );
    expect(second.calls[0]?.items.map((item) => item.text).join(' ')).not.toContain(
      'screened body for m-stored',
    );
    expect(second.calls[0]?.items.map((item) => item.text).join(' ')).not.toContain(
      'Saturday practice',
    );
  });

  it('a passed deadline judges nothing and names the run deferred', async () => {
    const family = await familyWithGmail();
    await gmailEvent(family.familyId, 'm-late', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      snippet: 'bring shoes',
    });
    const judge = scriptedJudge();

    const counts = await run(judge.client, family.familyId, { deadline: new Date(0) });

    expect(counts.deferred).toBe(1);
    expect(counts.judged).toBe(0);
    expect(judge.calls).toEqual([]);
  });

  it('a throttled read stops the run and leaves the rest unjudged', async () => {
    const family = await familyWithGmail();
    await gmailEvent(family.familyId, 'm-a', new Date('2026-12-08T12:00:00.000Z'));
    await gmailEvent(family.familyId, 'm-b', new Date('2026-12-09T12:00:00.000Z'));
    const judge = scriptedJudge();
    let reads = 0;

    const counts = await run(
      judge.client,
      family.familyId,
      {},
      {
        readMessage: async () => {
          reads += 1;
          return 'throttled';
        },
      },
    );

    expect(counts.throttled).toBe(true);
    expect(counts.judged).toBe(0);
    expect(reads).toBe(1);
    expect(judge.calls).toEqual([]);
    const verdicts = await db.database
      .select()
      .from(schema.kidRelevanceVerdicts)
      .where(eq(schema.kidRelevanceVerdicts.familyId, family.familyId));
    expect(verdicts).toEqual([]);
  });

  it('a family scheduled for erasure is skipped', async () => {
    const family = await familyWithGmail();
    await db.database
      .update(schema.families)
      .set({ scheduledDeletionAt: NOW })
      .where(eq(schema.families.id, family.familyId));
    await gmailEvent(family.familyId, 'm-erased', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      snippet: 'bring shoes',
    });
    const judge = scriptedJudge();

    const counts = await run(judge.client, family.familyId);

    expect(counts.skippedErasure).toBe(1);
    expect(counts.judged).toBe(0);
    expect(judge.calls).toEqual([]);
  });

  it('no channel message is written', async () => {
    const family = await familyWithGmail();
    await gmailEvent(family.familyId, 'm-quiet', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      snippet: 'bring shoes',
    });

    await run(scriptedJudge().client, family.familyId);

    const messages = await db.database
      .select()
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, family.familyId));
    expect(messages).toEqual([]);
  });

  it('lists a mailbox id the events table does not have', async () => {
    const family = await familyWithGmail();
    const judge = scriptedJudge();

    const counts = await run(
      judge.client,
      family.familyId,
      {},
      {
        listMessages: async () => ({ ids: ['from-list'], truncated: false }),
        readMessage: async () => ({
          title: 'the body only, past any snippet',
          sender: 'clerk@example.test',
        }),
      },
    );

    expect(counts.judged).toBe(1);
    expect(judge.calls[0]?.items.map((item) => item.text).join(' ')).toContain(
      'the body only, past any snippet',
    );
    expect(judge.calls[0]?.items.map((item) => item.text).join(' ')).not.toContain(
      'Saturday practice',
    );
    const [verdict] = await db.database
      .select({ itemKey: schema.kidRelevanceVerdicts.itemKey })
      .from(schema.kidRelevanceVerdicts)
      .where(eq(schema.kidRelevanceVerdicts.familyId, family.familyId));
    expect(verdict?.itemKey).toBe('from-list');
  });

  it('two active gmail connections are not guessed from an event', async () => {
    const family = await familyWithGmail();
    const email = `rejudge-${randomUUID()}@example.test`;
    const inserted = (await db.database.execute(
      sql`insert into users (email, name) values (${email}, 'Other Parent') returning id`,
    )) as unknown as { rows?: Array<{ id: string }> } | Array<{ id: string }>;
    const other = (Array.isArray(inserted) ? inserted : (inserted.rows ?? []))[0];
    if (!other) throw new Error('no user');
    await seedIntegration(db.database, family.familyId, other.id, 'gmail');
    await gmailEvent(family.familyId, 'm-which', new Date('2026-12-08T12:00:00.000Z'), {
      subject: 'Saturday practice',
      snippet: 'bring shoes',
    });
    const judge = scriptedJudge();

    const counts = await run(judge.client, family.familyId);

    expect(counts.ambiguousIntegration).toBe(1);
    expect(counts.judged).toBe(0);
    expect(judge.calls).toEqual([]);
  });
});
