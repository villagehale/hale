import { pickLane } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { ingestEvent } from '~/lib/pipeline/ingest';
import { classifyChildEventEmail } from '~/lib/sentinel';
import {
  type TestDb,
  createTestDb,
  seedChild,
  seedFamily,
  seedIntegration,
} from '~/lib/testing/pglite';
import { type EmailAlertPorts, alertParentForEmail } from './email-alert';
import { composeEmailAlertNotice } from './email-alert-notice';
import { katEmailAlertClient } from './kat-alert-model';
import { googleFirstPassClearance, runFirstPass } from './kid-relevance/hybrid';
import type { KidRelevanceItem } from './kid-relevance/skill-contract';

/**
 * A kid-activity email produces an alert, and the Gmail classifier records who
 * served it. The model transport is scripted (rule #8). What is proved is the
 * host: Jev for the kid screen, Gemini 4 on GCP for the verdict, the extraction
 * and the notice, and the same Gemini host for the classifier row. No Claude
 * and no Bedrock.
 */

const NOW = new Date('2026-09-17T15:00:00.000Z');
const PHONE = '+14165551234';
const ENVELOPE = {
  subject: 'A space opened in Saturday soccer',
  from: 'Harbour Soccer <hello@harboursoccer.example>',
  snippet: 'A space is now available in Saturday soccer',
  receivedAt: '2026-09-17T14:00:00.000Z',
};

const HOSTILE = {
  GEMINI_API_KEY: 'AQ.test-no-network',
  AI_GATEWAY_API_KEY: 'gateway-test-no-network',
  MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-5-5',
  MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
  MODEL_FALLBACK_PARENT_REPLY: 'bedrock:claude-sonnet-5-5',
  MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-opus-4-6',
  LLM_PROVIDER: 'bedrock',
  F14_ENABLED: 'true',
  EMAIL_ALERT_ENABLED: 'true',
  EMAIL_ALERT_ONCE_ENABLED: '',
  EMAIL_ALERT_BODY_ENABLED: '',
  TEAM_SCHEDULE_CHANGES_ENABLED: '',
  UNTRUSTED_FIELD_MARKING_ENABLED: '',
  BOOKED_DETECTION_ENABLED: '',
} as const;

interface Call {
  url: string;
  body: string;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function bodyOf(input: RequestInfo | URL, init?: RequestInit): string {
  if (typeof init?.body === 'string') return init.body;
  if (typeof input !== 'string' && !(input instanceof URL) && typeof input.body === 'string') {
    return input.body;
  }
  return '';
}

const USAGE = { promptTokenCount: 24, candidatesTokenCount: 12, thoughtsTokenCount: 0 };

function geminiTool(name: string, args: unknown) {
  return {
    candidates: [
      {
        content: { parts: [{ functionCall: { id: 'c1', name, args } }] },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: USAGE,
  };
}

function geminiJson(value: unknown) {
  return {
    candidates: [
      {
        content: { parts: [{ text: JSON.stringify(value) }] },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: USAGE,
  };
}

function sse(payload: unknown): Response {
  return new Response(`data: ${JSON.stringify(payload)}\r\n\r\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const KID_VERDICT = {
  verdicts: [
    {
      ref: 'i0',
      reason: 'A class a child in this family can join',
      verdict: 'kid',
      childName: 'Robin',
      proactive: true,
    },
  ],
};

const EXTRACTION = {
  kind: 'new_event',
  event: {
    title: 'Saturday soccer',
    child_ref: null,
    original_time: null,
    new_time: '2026-12-26T16:00:00.000Z',
    location: null,
  },
  source_confidence: 0.9,
  quote_evidence: 'A space is now available',
  teen_content: false,
};

const NOTICE = {
  reason: 'A space opened in Saturday soccer',
  about_the_kids: 'yes',
  clear: true,
  text: 'Saturday soccer has a space. Want me to add it?',
  asks_to_add: true,
};

const CLASSIFICATION = {
  event_type: 'unclassified',
  confidence: 0.9,
  rationale: 'recorded for the served route',
  payload: {},
  suggested_action: { kind: 'surface_only' },
  teen_content: false,
  concerns_child_id: null,
};

/** JSON-schema calls come back as text. An open schema still goes out as a tool. */
function geminiAnswer(body: string): unknown {
  if (body === '') return null;
  const parsed = JSON.parse(body) as {
    generationConfig?: { responseJsonSchema?: { properties?: Record<string, unknown> } };
    tools?: { functionDeclarations?: { name?: string }[] }[];
  };
  const props = parsed.generationConfig?.responseJsonSchema?.properties ?? {};
  if ('verdicts' in props) return geminiJson(KID_VERDICT);
  if ('kind' in props && 'quote_evidence' in props) return geminiJson(EXTRACTION);
  if ('about_the_kids' in props) return geminiJson(NOTICE);
  if ('event_type' in props) return geminiJson(CLASSIFICATION);
  for (const tool of parsed.tools ?? []) {
    const name = tool.functionDeclarations?.find((fn) => fn.name)?.name;
    if (name === 'classification') return geminiTool(name, CLASSIFICATION);
    if (name === 'extraction') return geminiTool(name, EXTRACTION);
    if (name === 'kid_verdicts') return geminiTool(name, KID_VERDICT);
    if (name === 'email_alert_notice') return geminiTool(name, NOTICE);
  }
  return null;
}

let db: TestDb;
let family: { familyId: string; parentUserId: string };
let childId: string;
let integrationId: string;
const calls: Call[] = [];

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  family = await seedFamily(db.database);
  childId = await seedChild(db.database, family.familyId, 'Robin', 48, undefined, NOW);
  integrationId = await seedIntegration(db.database, family.familyId, family.parentUserId, 'gmail');
  calls.length = 0;
  for (const [key, value] of Object.entries(HOSTILE)) vi.stubEnv(key, value);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      const body = bodyOf(input, init);
      calls.push({ url, body });
      if (url.includes('ai-gateway.vercel.sh/v1/evaluate')) {
        const sent = JSON.parse(body) as { model?: string };
        if (sent.model !== 'typesafe-ai/jev') {
          return new Response('wrong jev model', { status: 400 });
        }
        return Response.json({
          answers: {
            verdict: { choice: 'kid', probabilities: { kid: 0.96, adult: 0.02, unsure: 0.02 } },
          },
        });
      }
      if (url.includes('generativelanguage.googleapis.com') && url.includes('gemini-4-')) {
        const answer = geminiAnswer(body);
        if (answer) {
          if (url.includes('streamGenerateContent')) return sse(answer);
          return Response.json(answer);
        }
      }
      return new Response(`unexpected ${url}`, { status: 400 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function hostsAreJevOrGemini(): void {
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    const jev = call.url.includes('ai-gateway.vercel.sh/v1/evaluate');
    const geminiHost =
      call.url.includes('generativelanguage.googleapis.com') && call.url.includes('gemini-4-');
    expect(jev || geminiHost, call.url).toBe(true);
    expect(call.url).not.toMatch(/claude|anthropic\.com|amazonaws|gemini-3\.8-flash/);
  }
}

describe('email and calendar lanes on Jev and Gemini 4', () => {
  it('sends a kid-activity email alert without Claude or Bedrock', async () => {
    const item: KidRelevanceItem = {
      ref: 'm-soccer',
      source: 'gmail',
      integrationId: null,
      itemKey: 'm-soccer',
      title: ENVELOPE.subject,
      startsAt: null,
      place: null,
      sender: 'Harbour Soccer',
    };
    const transport = new FakeTransport();
    const ports: EmailAlertPorts = {
      familyChildren: async () => [{ id: childId, name: 'Robin', ageInMonths: 48 }],
      parentLanguage: async () => 'en',
      screenFamily: async () => {
        const screened = await runFirstPass({
          items: [{ ref: item.ref, item }],
          instructions: 'Is this item about the children?',
          lane: pickLane('classify'),
          children: [{ id: childId, name: 'Robin', dateOfBirth: '2022-09-17' }],
          notMineHints: [],
          now: NOW,
          currentModel: 'unused',
          clear: googleFirstPassClearance,
          callCurrent: async () => {
            throw new Error('current judge must not run');
          },
        });
        if (screened.kind !== 'answered') return 'held';
        const verdict = screened.answer.get(item.ref)?.verdict;
        if (verdict === 'kid' || verdict === 'adult' || verdict === 'unsure') return verdict;
        return 'held';
      },
      classify: (envelope, timezone, options) =>
        classifyChildEventEmail(envelope, {
          client: katEmailAlertClient(),
          children: [{ id: childId, name: 'Robin', ageInMonths: 48 }],
          fetchBody: async () => 'A space is now available in Saturday soccer.',
          familyTimezone: timezone,
          correlationCandidates: [],
          screenedFamily: options?.screenedFamily === true,
        }),
      writeNotice: (facts, familyId) =>
        composeEmailAlertNotice(katEmailAlertClient(), facts, familyId),
      gate: async () => ({ allowed: true, optOut: 'full' }),
      resolvePhone: async () => PHONE,
      transport,
      threadMessage: async () => 'conv-1',
      timeZone: async () => 'America/Toronto',
      rereadEnvelope: async (messageId) => ({
        messageId,
        threadId: `t-${messageId}`,
        labelIds: ['INBOX'],
        ...ENVELOPE,
      }),
    };

    const result = await alertParentForEmail(
      db.database,
      {
        familyId: family.familyId,
        parentUserId: family.parentUserId,
        integrationId,
        messageId: 'm-soccer',
        threadId: 't-m-soccer',
        labelIds: ['INBOX'],
        envelope: ENVELOPE,
        timeZone: 'America/Toronto',
        now: NOW,
      },
      ports,
    );

    expect(result.alert).toBe('sent');
    expect(transport.sent).toHaveLength(1);
    hostsAreJevOrGemini();
    expect(calls.some((call) => call.url.includes('/v1/evaluate'))).toBe(true);
    expect(calls.some((call) => call.url.includes('gemini-4-hydrogen'))).toBe(true);
  });

  it('records the gmail classifier served route on the agent run', async () => {
    const outcome = await ingestEvent(
      {
        familyId: family.familyId,
        source: 'gmail',
        subject: 'Saturday soccer',
        body: 'A space opened',
      },
      db.database,
      katEmailAlertClient(),
      NOW,
    );

    expect(outcome.status).toBe('surfaced_only');
    const [run] = await db.database
      .select({
        agentName: schema.agentRuns.agentName,
        modelUsed: schema.agentRuns.modelUsed,
        servedProvider: schema.agentRuns.servedProvider,
        servedModel: schema.agentRuns.servedModel,
      })
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.familyId, family.familyId));
    expect(run).toMatchObject({
      agentName: 'classifier',
      modelUsed: 'gemini-4-hydrogen',
      servedProvider: 'gemini',
      servedModel: 'gemini-4-hydrogen',
    });
    expect(run?.modelUsed).not.toBe('claude-sonnet-5-5');
    hostsAreJevOrGemini();
  });
});
