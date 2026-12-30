import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClaimEnforcer } from '~/lib/channel/reconcile/claim-enforce';
import { scriptedClaimReader } from '~/lib/testing/claim-reader';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { isStage, structuredReply } from '~/lib/testing/structured-reply';
import { foldPassportIntoOutbound } from './fold';

const NOW = new Date('2026-12-30T11:17:18Z');
const INBOUND = 'Ada also loves drawing.';
const COACH_REPLY = "Got it, I'll keep drawing in mind for Ada's Sunday afternoons.";
const EXTRA_LINE = 'The Saturday drawing class is still open.';

function allowingDoor() {
  const reader = scriptedClaimReader(() => []);
  return createClaimEnforcer({
    enforces: () => false,
    reader,
    loadContext: async () => ({
      status: 'ready',
      rows: [],
      language: 'en',
      timeZone: 'America/Toronto',
    }),
  });
}

function passportClient(line: { text: string; suggestedActivity: string | null }) {
  const lineRequests: string[] = [];
  const client = {
    messages: {
      create: async (request: { messages?: Array<{ content?: unknown }> }) => {
        const content = request.messages?.[0]?.content;
        const userMessage = typeof content === 'string' ? content : '';
        const interpret = isStage(request, 'passport_intent', 'intent');
        if (!interpret) lineRequests.push(userMessage);
        return structuredReply(
          request,
          interpret ? 'passport_intent' : 'passport_line',
          interpret
            ? {
                intent: 'declare',
                activity: 'drawing',
                level: null,
                childName: 'Ada',
                season: null,
                kind: 'activity',
                weeks: null,
                start: null,
                end: null,
              }
            : line,
          { input_tokens: 1, output_tokens: 1 },
        );
      },
    },
  } as unknown as AgentClient;
  return { client, lineRequests };
}

describe('passport fold acknowledgement', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  }, 120_000);

  afterAll(async () => {
    await db?.close();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function family() {
    const seeded = await seedFamily(db.database, 'Passport ack');
    await seedChild(db.database, seeded.familyId, 'Ada', 84, undefined, NOW);
    return seeded;
  }

  async function drawingStamp(familyId: string) {
    const rows = await db.database
      .select({
        activity: schema.kidInterests.activity,
        state: schema.kidInterests.state,
      })
      .from(schema.kidInterests)
      .where(eq(schema.kidInterests.familyId, familyId));
    return rows;
  }

  it('flag off still appends the model line and does not pass the coach reply', async () => {
    vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'true');
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', undefined);
    const { familyId, parentUserId } = await family();
    const { client, lineRequests } = passportClient({
      text: 'Noted that Ada loves drawing.',
      suggestedActivity: null,
    });
    const folded = await foldPassportIntoOutbound({
      database: db.database,
      familyId,
      parentUserId,
      inboundBody: INBOUND,
      outboundBody: COACH_REPLY,
      now: NOW,
      client,
      claimEnforcer: allowingDoor(),
    });
    expect(folded).toBe(`${COACH_REPLY}\n\nNoted that Ada loves drawing.`);
    expect(lineRequests).toHaveLength(1);
    expect(lineRequests[0]).not.toContain('outboundReply');
    expect(await drawingStamp(familyId)).toEqual([{ activity: 'drawing', state: 'confirmed' }]);
  });

  it('flag on passes the coach reply to the line writer', async () => {
    vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'true');
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', 'true');
    const { familyId, parentUserId } = await family();
    const { client, lineRequests } = passportClient({
      text: EXTRA_LINE,
      suggestedActivity: null,
    });
    await foldPassportIntoOutbound({
      database: db.database,
      familyId,
      parentUserId,
      inboundBody: INBOUND,
      outboundBody: COACH_REPLY,
      now: NOW,
      client,
      claimEnforcer: allowingDoor(),
    });
    expect(lineRequests).toHaveLength(1);
    expect(JSON.parse(lineRequests[0] ?? '{}').outboundReply).toBe(COACH_REPLY);
  });

  it('flag on with a decline sends the coach reply unchanged and still confirms the stamp', async () => {
    vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'true');
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', 'true');
    const { familyId, parentUserId } = await family();
    const { client } = passportClient({ text: '', suggestedActivity: null });
    const folded = await foldPassportIntoOutbound({
      database: db.database,
      familyId,
      parentUserId,
      inboundBody: INBOUND,
      outboundBody: COACH_REPLY,
      now: NOW,
      client,
      claimEnforcer: allowingDoor(),
    });
    expect(folded).toBe(COACH_REPLY);
    expect(await drawingStamp(familyId)).toEqual([{ activity: 'drawing', state: 'confirmed' }]);
  });

  it('flag on appends a line when the coach reply does not cover the fact', async () => {
    vi.stubEnv('INTEREST_PASSPORT_ENABLED', 'true');
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', 'true');
    const { familyId, parentUserId } = await family();
    const coachReply = 'Sunday afternoons are free after lunch.';
    const { client } = passportClient({
      text: EXTRA_LINE,
      suggestedActivity: null,
    });
    const folded = await foldPassportIntoOutbound({
      database: db.database,
      familyId,
      parentUserId,
      inboundBody: INBOUND,
      outboundBody: coachReply,
      now: NOW,
      client,
      claimEnforcer: allowingDoor(),
    });
    expect(folded).toBe(`${coachReply}\n\n${EXTRA_LINE}`);
    expect(await drawingStamp(familyId)).toEqual([{ activity: 'drawing', state: 'confirmed' }]);
  });
});
