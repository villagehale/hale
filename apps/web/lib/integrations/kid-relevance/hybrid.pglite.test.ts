import { type AgentClient, HAIKU_MODEL } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JEV_MODEL, type JevChoiceArgs, type JevChoiceEvaluator } from '~/lib/pipeline/jev';
import { type ClearanceDecision, clearForProvider } from '~/lib/pipeline/provider-clearance';
import { type TestDb, createTestDb, seedFamily, seedIntegration } from '~/lib/testing/pglite';
import { structuredReply } from '~/lib/testing/structured-reply';
import { sampleFirstPassDecisions } from './hybrid';
import { judgeKidRelevance } from './judge';
import {
  KID_VERDICT_TOOL,
  type KidRelevanceChild,
  type KidRelevanceItem,
  type KidSkillInput,
  type KidVerdictValue,
  kidItemText,
} from './skill-contract';

/**
 * Routing of the flagged first pass. The model is not under test (rule #8): Jev and
 * Haiku are fakes at the ports, and the current judge is the same scripted client the
 * kid-relevance suite uses. Titles are invented.
 */

let db: TestDb;
const INPUT_KEY = Buffer.alloc(32, 7).toString('base64');
const NOW = new Date('2026-10-11T15:00:00.000Z');
const LATER = new Date('2099-01-01T00:00:00.000Z');
const ESCALATION = 'gemini:gemini-4-hydrogen';

let familyId: string;
let integrationId: string;
let wren: KidRelevanceChild;

type Scripted = (input: KidSkillInput) => unknown;

function scriptedClient(...steps: Scripted[]) {
  const calls: KidSkillInput[] = [];
  const respond = async (request: Record<string, unknown>) => {
    const messages = request.messages as { content: string }[];
    const input = JSON.parse(messages[0]?.content ?? '{}') as KidSkillInput;
    calls.push(input);
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (!step) throw new Error('no scripted step');
    const answer = await step(input);
    if (answer && typeof answer === 'object' && 'stop_reason' in answer) {
      return { content: [], usage: { input_tokens: 1, output_tokens: 1 }, ...answer };
    }
    return structuredReply(request, KID_VERDICT_TOOL, answer, {
      input_tokens: 1,
      output_tokens: 1,
    });
  };
  const client = {
    messages: {
      create: respond,
      stream: (request: Record<string, unknown>) => ({ finalMessage: () => respond(request) }),
    },
  } as unknown as AgentClient;
  return { client, calls };
}

function failingClient() {
  return scriptedClient(() => {
    throw new Error('unused model');
  });
}

function byText(
  rules: Record<string, { verdict: KidVerdictValue; childName?: string; proactive?: boolean }>,
): Scripted {
  return (input) => ({
    verdicts: input.items.map((entry) => {
      const hit = Object.entries(rules).find(([needle]) => entry.text.includes(needle));
      return {
        ref: entry.ref,
        reason: hit ? `about ${hit[0]}` : 'unclear',
        verdict: hit ? hit[1].verdict : 'unsure',
        childName: hit?.[1].childName ?? null,
        ...(hit?.[1].proactive === false ? { proactive: false } : {}),
      };
    }),
  });
}

function jevAlways(
  choice: KidVerdictValue,
  probability: number,
): { evaluate: JevChoiceEvaluator<KidVerdictValue>; calls: JevChoiceArgs<KidVerdictValue>[] } {
  const calls: JevChoiceArgs<KidVerdictValue>[] = [];
  const evaluate: JevChoiceEvaluator<KidVerdictValue> = async (args) => {
    calls.push(args);
    return {
      choice,
      probabilities: { [choice]: probability },
      confidence: probability,
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  };
  return { evaluate, calls };
}

function allowHybrid(stage: string, provider: string): Promise<ClearanceDecision> {
  return clearForProvider({ kind: 'parent_text' }, provider, stage);
}

function refuseHybrid(): Promise<ClearanceDecision> {
  return Promise.resolve({ refused: 'google_derived_input' });
}

function calendar(ref: string, title: string, overrides: Partial<KidRelevanceItem> = {}) {
  return {
    ref,
    source: 'google_calendar' as const,
    integrationId,
    itemKey: `key-${ref}`,
    title,
    startsAt: '2026-10-14T15:00:00.000Z',
    place: null,
    sender: null,
    ...overrides,
  } satisfies KidRelevanceItem;
}

async function judge(
  items: readonly KidRelevanceItem[],
  options: {
    client: AgentClient;
    evaluate?: JevChoiceEvaluator<KidVerdictValue>;
    escalation?: AgentClient;
    clear?: boolean;
    refuse?: boolean;
    children?: readonly KidRelevanceChild[];
  },
) {
  return judgeKidRelevance(
    db.database,
    { familyId, items, now: NOW, deadline: LATER },
    {
      client: options.client,
      children: options.children ?? [wren],
      notMineHints: [],
      ...(options.refuse ? { clearForHybrid: refuseHybrid } : {}),
      ...(options.clear ? { clearForHybrid: allowHybrid } : {}),
      ...(options.evaluate ? { evaluateHybridChoice: options.evaluate } : {}),
      ...(options.escalation ? { hybridEscalationClient: options.escalation } : {}),
    },
  );
}

async function stored() {
  return db.database
    .select()
    .from(schema.kidRelevanceVerdicts)
    .where(eq(schema.kidRelevanceVerdicts.familyId, familyId));
}

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  process.env.FIRST_PASS_HYBRID_ENABLED = undefined;
  process.env.FIRST_PASS_ESCALATION_ROUTE = undefined;
  process.env.APP_ENCRYPTION_KEY = INPUT_KEY;
  process.env.HALE_LLM_NO_STREAM = '1';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const family = await seedFamily(db.database);
  familyId = family.familyId;
  integrationId = await seedIntegration(db.database, familyId, family.parentUserId, 'gcal');
  const [row] = await db.database
    .insert(schema.children)
    .values({ familyId, name: 'Wren', dateOfBirth: '2024-09-01' })
    .returning({ id: schema.children.id });
  wren = { id: row?.id ?? '', name: 'Wren', dateOfBirth: '2024-09-01' };
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.FIRST_PASS_HYBRID_ENABLED = undefined;
});

function enable() {
  process.env.FIRST_PASS_HYBRID_ENABLED = 'true';
}

describe('first-pass hybrid judge', () => {
  it('keeps today when the flag is off, including a bare registration the model calls kid', async () => {
    const current = scriptedClient(byText({ 'Registration confirmed': { verdict: 'kid' } }));
    const jev = jevAlways('adult', 0.99);
    const judged = await judge([calendar('a', 'Registration confirmed')], {
      client: current.client,
      evaluate: jev.evaluate,
      escalation: failingClient().client,
    });
    expect(judged[0]).toMatchObject({ verdict: 'kid' });
    expect(jev.calls).toHaveLength(0);
    const [row] = await stored();
    expect(row).toMatchObject({ verdict: 'kid', model: HAIKU_MODEL });
    const sample = await sampleFirstPassDecisions(db.database, { since: NOW });
    expect(sample.filter((entry) => entry.familyId === familyId)).toEqual([]);
    current.calls.length = 0;
    await judge([calendar('a', 'Registration confirmed')], { client: current.client });
    expect(current.calls).toHaveLength(0);
  });

  it('with clearance refused, keeps the current judge and reuses a cached row', async () => {
    const first = scriptedClient(byText({ 'Wren swim': { verdict: 'kid', childName: 'Wren' } }));
    await judge([calendar('swim', 'Wren swim')], { client: first.client });
    enable();
    const current = scriptedClient(
      byText({ 'Registration confirmed': { verdict: 'kid', childName: 'Wren' } }),
    );
    const jev = jevAlways('kid', 0.99);
    const judged = await judge(
      [calendar('a', 'Registration confirmed'), calendar('swim', 'Wren swim')],
      {
        client: current.client,
        evaluate: jev.evaluate,
        escalation: failingClient().client,
        refuse: true,
      },
    );
    expect(judged.find((entry) => entry.ref === 'a')).toMatchObject({ verdict: 'kid' });
    expect(judged.find((entry) => entry.ref === 'swim')).toMatchObject({ verdict: 'kid' });
    expect(jev.calls).toHaveLength(0);
    expect(current.calls).toHaveLength(1);
    const rows = await stored();
    expect(rows.find((row) => row.itemKey === 'key-a')).toMatchObject({
      verdict: 'kid',
      model: HAIKU_MODEL,
    });
  });

  it('sends every Jev kid verdict to Gemini 4, including a due-prompt marked proactive false', async () => {
    enable();
    const jev = jevAlways('kid', 0.9);
    const haiku = scriptedClient(
      byText({
        swim: { verdict: 'kid', childName: 'Wren' },
        vaccines: { verdict: 'kid', proactive: false },
      }),
    );
    const judged = await judge(
      [calendar('swim', 'Wren swim'), calendar('due', 'Time for vaccines, please book')],
      {
        client: failingClient().client,
        evaluate: jev.evaluate,
        escalation: haiku.client,
        clear: true,
      },
    );
    expect(judged.find((entry) => entry.ref === 'swim')).toMatchObject({ verdict: 'kid' });
    expect(judged.find((entry) => entry.ref === 'due')).toMatchObject({ verdict: 'unsure' });
    expect(jev.calls).toHaveLength(2);
    expect(haiku.calls).toHaveLength(1);
    const due = haiku.calls[0]?.items.find((entry) => entry.text.includes('vaccines'));
    expect(due?.text).toContain('Time for vaccines, please book');
    const rows = await stored();
    expect(rows.find((row) => row.itemKey === 'key-due')).toMatchObject({
      verdict: 'unsure',
      model: ESCALATION,
    });
    expect(rows.find((row) => row.itemKey === 'key-swim')).toMatchObject({
      verdict: 'kid',
      model: ESCALATION,
    });
    const adult = jevAlways('adult', 0.9);
    const idle = failingClient();
    const order = await judge([calendar('order', 'Order shipped', { sender: "Carter's" })], {
      client: failingClient().client,
      evaluate: adult.evaluate,
      escalation: idle.client,
      clear: true,
    });
    expect(order[0]).toMatchObject({ verdict: 'adult' });
    expect(adult.calls).toHaveLength(1);
    expect(idle.calls).toHaveLength(0);
  });

  it('sends the skill and the item text to Jev, and logs the decision without the subject', async () => {
    enable();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const jev = jevAlways('adult', 0.75);
    const title = 'Wren platypus practice';
    const event = calendar('a', title);
    await judge([event], {
      client: failingClient().client,
      evaluate: jev.evaluate,
      escalation: failingClient().client,
      clear: true,
    });
    const request = jev.calls[0];
    expect(request?.instructions).toContain('Which items are about the kids');
    const state = request?.state as KidSkillInput;
    expect(state.items[0]?.text).toBe(kidItemText(event));
    for (const key of Object.keys(state.items[0] ?? {})) {
      expect(['ref', 'text', 'source', 'startsAt']).toContain(key);
    }
    const logged = info.mock.calls.filter(
      (call) => call[1] === 'kid-relevance: first-pass decision',
    );
    expect(JSON.stringify(logged)).not.toContain('platypus');
    expect(logged[0]?.[0]).toMatchObject({
      label: 'adult',
      model: JEV_MODEL,
      escalated: false,
      confidence: 0.75,
    });
    const sample = (await sampleFirstPassDecisions(db.database, { since: NOW })).filter(
      (row) => row.familyId === familyId,
    );
    expect(sample[0]).toMatchObject({
      itemKey: 'key-a',
      label: 'adult',
      model: JEV_MODEL,
      confidence: 0.75,
      escalated: false,
    });
    expect(sample[0]).not.toHaveProperty('title');
    expect(Object.keys(sample[0] ?? {})).not.toContain('reason');
  });

  it('escalates under 0.5, on a Jev timeout, and for a kid verdict when a teenager is in the family', async () => {
    enable();
    const low = jevAlways('kid', 0.25);
    const haiku = scriptedClient(byText({ swim: { verdict: 'adult' } }));
    const lowJudged = await judge([calendar('a', 'Wren swim')], {
      client: failingClient().client,
      evaluate: low.evaluate,
      escalation: haiku.client,
      clear: true,
    });
    expect(lowJudged[0]).toMatchObject({ verdict: 'adult' });
    expect(haiku.calls).toHaveLength(1);
    const [lowRow] = await stored();
    expect(lowRow).toMatchObject({ model: ESCALATION, verdict: 'adult' });
    const lowSample = (await sampleFirstPassDecisions(db.database, { since: NOW })).find(
      (row) => row.familyId === familyId && row.itemKey === 'key-a',
    );
    expect(lowSample).toMatchObject({ escalated: true, confidence: 0.25, model: ESCALATION });

    const sureKid = jevAlways('kid', 0.9);
    const sureHaiku = scriptedClient(byText({ music: { verdict: 'kid', childName: 'Wren' } }));
    const sure = await judge([calendar('b', 'Wren music')], {
      client: failingClient().client,
      evaluate: sureKid.evaluate,
      escalation: sureHaiku.client,
      clear: true,
    });
    expect(sure[0]).toMatchObject({ verdict: 'kid' });
    expect(sureHaiku.calls).toHaveLength(1);

    const heldAdult = jevAlways('adult', 0.5);
    const idle = failingClient();
    const held = await judge([calendar('e', 'Spin class')], {
      client: failingClient().client,
      evaluate: heldAdult.evaluate,
      escalation: idle.client,
      clear: true,
    });
    expect(held[0]).toMatchObject({ verdict: 'adult' });
    expect(idle.calls).toHaveLength(0);

    const thinAdult = jevAlways('adult', 0.42);
    const geminiAdult = scriptedClient(
      byText({ Bowl: { verdict: 'kid' } }),
    );
    const thinJudged = await judge(
      [calendar('bowl', "2026 Sheraton Hawai'i Bowl - Know Before You Go")],
      {
        client: failingClient().client,
        evaluate: thinAdult.evaluate,
        escalation: geminiAdult.client,
        clear: true,
      },
    );
    expect(thinJudged[0]).toMatchObject({ verdict: 'kid' });
    expect(geminiAdult.calls).toHaveLength(1);
    const thinSample = (await sampleFirstPassDecisions(db.database, { since: NOW })).find(
      (row) => row.familyId === familyId && row.itemKey === 'key-bowl',
    );
    expect(thinSample).toMatchObject({
      escalated: true,
      confidence: 0.42,
      model: ESCALATION,
      label: 'kid',
    });

    const timed = jevAlways('kid', 0.9);
    timed.evaluate = async () => {
      throw new DOMException('timed out after 2000ms', 'TimeoutError');
    };
    const afterTimeout = scriptedClient(byText({ piano: { verdict: 'unsure' } }));
    const timeoutJudged = await judge([calendar('c', 'Wren piano')], {
      client: failingClient().client,
      evaluate: timed.evaluate,
      escalation: afterTimeout.client,
      clear: true,
    });
    expect(timeoutJudged[0]).toMatchObject({ verdict: 'unsure' });
    expect(afterTimeout.calls).toHaveLength(1);

    const [teenRow] = await db.database
      .insert(schema.children)
      .values({ familyId, name: 'Juno', dateOfBirth: '2012-03-01' })
      .returning({ id: schema.children.id });
    const juno: KidRelevanceChild = {
      id: teenRow?.id ?? '',
      name: 'Juno',
      dateOfBirth: '2012-03-01',
    };
    const teenJev = jevAlways('kid', 0.9);
    const teenHaiku = scriptedClient(byText({ recital: { verdict: 'kid', childName: 'Juno' } }));
    const teenJudged = await judge([calendar('d', 'Juno recital')], {
      client: failingClient().client,
      evaluate: teenJev.evaluate,
      escalation: teenHaiku.client,
      clear: true,
      children: [wren, juno],
    });
    expect(teenJudged[0]).toMatchObject({ verdict: 'kid', childId: juno.id, teen: true });
    expect(teenHaiku.calls).toHaveLength(1);
  });

  it('escalates a confident Jev unsure verdict so a booking gets a second look', async () => {
    enable();
    const jev = jevAlways('unsure', 0.68);
    const gemini = scriptedClient(
      byText({ Hanauma: { verdict: 'kid', childName: 'Wren' } }),
    );
    const judged = await judge([calendar('bay', 'Hanauma Bay reservation')], {
      client: failingClient().client,
      evaluate: jev.evaluate,
      escalation: gemini.client,
      clear: true,
    });
    expect(judged[0]).toMatchObject({ verdict: 'kid' });
    expect(gemini.calls).toHaveLength(1);
    const sample = (await sampleFirstPassDecisions(db.database, { since: NOW })).find(
      (row) => row.familyId === familyId && row.itemKey === 'key-bay',
    );
    expect(sample).toMatchObject({
      label: 'kid',
      escalated: true,
      model: ESCALATION,
    });
  });

  it('uses the current judge when Gemini 4 fails, and leaves a group item off Jev', async () => {
    enable();
    const jev = jevAlways('kid', 0.2);
    const current = scriptedClient(byText({ swim: { verdict: 'adult' } }));
    const judged = await judge([calendar('a', 'Wren swim')], {
      client: current.client,
      evaluate: jev.evaluate,
      escalation: failingClient().client,
      clear: true,
    });
    expect(judged[0]).toMatchObject({ verdict: 'adult' });
    expect(current.calls).toHaveLength(1);
    const [row] = await stored();
    expect(row?.model).toBe(`current:${HAIKU_MODEL}`);
    const sample = (await sampleFirstPassDecisions(db.database, { since: NOW })).find(
      (entry) => entry.familyId === familyId,
    );
    expect(sample).toMatchObject({ escalated: true, model: `current:${HAIKU_MODEL}` });

    const groupJev = jevAlways('kid', 0.99);
    const groupCurrent = scriptedClient(byText({ soccer: { verdict: 'kid', childName: 'Wren' } }));
    const group = await judge(
      [calendar('g', 'Wren soccer', { source: 'group', integrationId: null })],
      {
        client: groupCurrent.client,
        evaluate: groupJev.evaluate,
        escalation: failingClient().client,
        clear: true,
      },
    );
    expect(group[0]).toMatchObject({ verdict: 'kid' });
    expect(groupJev.calls).toHaveLength(0);
    expect(groupCurrent.calls).toHaveLength(1);
  });

  it('re-judges a hybrid row with the current model once the flag is off', async () => {
    enable();
    await judge([calendar('a', 'Registration confirmed')], {
      client: failingClient().client,
      evaluate: jevAlways('adult', 0.9).evaluate,
      escalation: failingClient().client,
      clear: true,
    });
    expect((await stored())[0]).toMatchObject({
      verdict: 'adult',
      model: JEV_MODEL,
    });
    process.env.FIRST_PASS_HYBRID_ENABLED = undefined;
    const current = scriptedClient(byText({ 'Registration confirmed': { verdict: 'kid' } }));
    const again = await judge([calendar('a', 'Registration confirmed')], {
      client: current.client,
    });
    expect(again[0]).toMatchObject({ verdict: 'kid' });
    expect(current.calls).toHaveLength(1);
    expect((await stored())[0]).toMatchObject({ verdict: 'kid', model: HAIKU_MODEL });
  });
});
