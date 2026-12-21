import { readFileSync } from 'node:fs';
import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTransport } from '~/lib/channel/intake/transport';
import { type EmailAlertPorts, alertParentForEmail } from '~/lib/integrations/email-alert';
import { KAT_ALERT_GEMINI_MODEL } from '~/lib/integrations/kat-alert-model';
import type { GoogleFetch } from '~/lib/integrations/sync';
import type { JevChoiceArgs, JevChoiceEvaluator } from '~/lib/pipeline/jev';
import { type ClearanceDecision, clearForProvider } from '~/lib/pipeline/provider-clearance';
import type { SentinelClassification } from '~/lib/sentinel';
import { scriptedNoticeWriter } from '~/lib/testing/email-alert-notice';
import {
  type TestDb,
  createTestDb,
  seedChild,
  seedFamily,
  seedIntegration,
} from '~/lib/testing/pglite';
import { structuredReply } from '~/lib/testing/structured-reply';
import {
  FAMILY_SCREEN_CHILDREN,
  FAMILY_SCREEN_MUST_ALERT,
  SCHOOL_CAMP_SIGNAL,
} from './family-screen-fixtures';
import { judgeKidRelevance, loadKidRelevanceChildren } from './judge';
import { readGmailScreen, resetScreenMailPace } from './screen-mail';
import { KID_VERDICT_TOOL, type KidSkillInput, type KidVerdictValue } from './skill-contract';

/**
 * The family screen reads the full Gmail body, then Jev and Gemini 4 judge it.
 * Jev and the escalation client are fakes at the ports (rule #8): this file checks
 * that the body reaches them, not the model's own judgment.
 */

const OLD_SNIPPET_CAP = 500;
const NOW = new Date('2026-12-14T18:00:00.000Z');
const LATER = new Date('2099-01-01T00:00:00.000Z');
const ESCALATION = `gemini:${KAT_ALERT_GEMINI_MODEL}`;
const PHONE = '+14165551234';

let db: TestDb;

function b64url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function schoolFixture() {
  const fixture = FAMILY_SCREEN_MUST_ALERT.find((entry) => entry.id === 'school-camp-notice');
  if (!fixture) throw new Error('missing school camp fixture');
  return fixture;
}

function plainFetch(text: string, from: string): GoogleFetch {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      snippet: schoolFixture().snippet,
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'Subject', value: schoolFixture().subject },
          { name: 'From', value: from },
        ],
        body: { data: b64url(text) },
      },
    }),
  }) as unknown as GoogleFetch;
}

function jevFromBody(): {
  evaluate: JevChoiceEvaluator<KidVerdictValue>;
  calls: JevChoiceArgs<KidVerdictValue>[];
} {
  const calls: JevChoiceArgs<KidVerdictValue>[] = [];
  const evaluate: JevChoiceEvaluator<KidVerdictValue> = async (args) => {
    calls.push(args);
    const state = args.state as KidSkillInput;
    const text = state.items[0]?.text ?? '';
    const choice: KidVerdictValue = text.includes(SCHOOL_CAMP_SIGNAL) ? 'kid' : 'adult';
    return {
      choice,
      probabilities: { [choice]: 0.95 },
      confidence: 0.95,
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  };
  return { evaluate, calls };
}

function geminiEscalation() {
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
          reason: item.text.includes(SCHOOL_CAMP_SIGNAL)
            ? 'a camp week for one of the children'
            : 'not about the children',
          verdict: item.text.includes(SCHOOL_CAMP_SIGNAL) ? 'kid' : 'adult',
          childName: item.text.includes('Bram') ? 'Bram' : null,
          proactive: true,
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

function allowHybrid(stage: string, provider: string): Promise<ClearanceDecision> {
  return clearForProvider({ kind: 'parent_text' }, provider, stage);
}

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  resetScreenMailPace();
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('F14_ENABLED', 'true');
  vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
  vi.stubEnv('FIRST_PASS_HYBRID_ENABLED', '');
  vi.stubEnv('HALE_LLM_NO_STREAM', '1');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  resetScreenMailPace();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Jev reads the full Gmail body', () => {
  it('hands Jev and Gemini 4 the school camp detail that sits only in the body, then sends the alert', async () => {
    const fixture = schoolFixture();
    const family = await seedFamily(db.database, 'Screen mail');
    const child = FAMILY_SCREEN_CHILDREN[0];
    if (!child) throw new Error('missing child');
    const childId = await seedChild(db.database, family.familyId, child.name, child.ageMonths);
    const integrationId = await seedIntegration(
      db.database,
      family.familyId,
      family.parentUserId,
      'gmail',
    );
    const googleFetch = plainFetch(fixture.body, fixture.sender);
    const screen = await readGmailScreen(fixture.id, 'token', googleFetch);
    expect(screen).not.toBe('held');
    if (screen === 'held') return;

    const oldWindow = [fixture.subject, fixture.snippet]
      .filter(Boolean)
      .join(' ')
      .slice(0, OLD_SNIPPET_CAP);
    expect(oldWindow).not.toContain(SCHOOL_CAMP_SIGNAL);
    expect(screen.title).toContain(SCHOOL_CAMP_SIGNAL);
    expect(screen.title.indexOf(SCHOOL_CAMP_SIGNAL)).toBeGreaterThan(OLD_SNIPPET_CAP);

    const jev = jevFromBody();
    const gemini = geminiEscalation();
    const children = await loadKidRelevanceChildren(db.database, family.familyId);
    const [judgement] = await judgeKidRelevance(
      db.database,
      {
        familyId: family.familyId,
        now: NOW,
        deadline: LATER,
        items: [
          {
            ref: fixture.id,
            source: 'gmail',
            integrationId,
            itemKey: fixture.id,
            title: screen.title,
            startsAt: null,
            place: null,
            sender: screen.sender,
          },
        ],
      },
      {
        client: gemini.client,
        children,
        notMineHints: [],
        jevScreen: true,
        evaluateHybridChoice: jev.evaluate,
        hybridEscalationClient: gemini.client,
        clearForHybrid: allowHybrid,
      },
    );

    const jevText = (jev.calls[0]?.state as KidSkillInput | undefined)?.items[0]?.text ?? '';
    expect(jev.calls).toHaveLength(1);
    expect(jevText).toContain(SCHOOL_CAMP_SIGNAL);
    expect(jevText).toContain('Bram');
    expect(jevText.indexOf(SCHOOL_CAMP_SIGNAL)).toBeGreaterThan(OLD_SNIPPET_CAP);
    expect(jevText).not.toBe(oldWindow);
    expect(gemini.calls).toHaveLength(1);
    expect(gemini.calls[0]?.items[0]?.text).toContain(SCHOOL_CAMP_SIGNAL);
    expect(judgement).toMatchObject({ verdict: 'kid' });

    const [row] = await db.database
      .select()
      .from(schema.kidRelevanceVerdicts)
      .where(eq(schema.kidRelevanceVerdicts.familyId, family.familyId));
    expect(row).toMatchObject({ verdict: 'kid', model: ESCALATION });

    const writer = scriptedNoticeWriter({
      children: [{ id: childId, name: child.name, ageInMonths: child.ageMonths }],
    });
    const transport = new FakeTransport();
    const classified: SentinelClassification = {
      status: 'classified',
      familyId: family.familyId,
      messageId: fixture.id,
      extraction: {
        kind: 'new_event',
        event: {
          title: 'Grade 2 camp week',
          childRef: childId,
          originalTime: null,
          newTime: '2026-12-21T14:00:00.000Z',
          location: null,
        },
        sourceConfidence: 0.9,
        quoteEvidence: SCHOOL_CAMP_SIGNAL,
        teenContent: false,
        teenAttributed: false,
        matchedEventRef: null,
      },
      usage: { triage: { promptTokens: 1, completionTokens: 1 }, extract: null },
    };
    const ports: EmailAlertPorts = {
      familyChildren: writer.familyChildren,
      writeNotice: writer.writeNotice,
      judgeAppointment: async () => ({ status: 'judged', judgment: { sameAs: null, clashes: [] } }),
      parentLanguage: writer.parentLanguage,
      classify: async () => classified,
      screenFamily: async () => (judgement?.verdict === 'kid' ? 'kid' : 'adult'),
      gate: async () => ({ allowed: true, optOut: 'full' }),
      resolvePhone: async () => PHONE,
      transport,
      threadMessage: async () => 'conv-1',
      timeZone: async () => 'America/Toronto',
      rereadEnvelope: async () => null,
    };

    await expect(
      alertParentForEmail(
        db.database,
        {
          familyId: family.familyId,
          parentUserId: family.parentUserId,
          integrationId,
          messageId: fixture.id,
          threadId: `t-${fixture.id}`,
          labelIds: ['INBOX'],
          envelope: {
            subject: fixture.subject,
            from: fixture.sender,
            snippet: fixture.snippet,
            receivedAt: NOW.toISOString(),
          },
          timeZone: 'America/Toronto',
          now: NOW,
        },
        ports,
      ),
    ).resolves.toMatchObject({ alert: 'sent' });
    expect(transport.sent).toHaveLength(1);
  });

  it('does not treat the subject and snippet as enough when the camp detail is only in the body', async () => {
    const fixture = schoolFixture();
    const family = await seedFamily(db.database, 'Snippet only');
    const child = FAMILY_SCREEN_CHILDREN[0];
    if (!child) throw new Error('missing child');
    await seedChild(db.database, family.familyId, child.name, child.ageMonths);
    const integrationId = await seedIntegration(
      db.database,
      family.familyId,
      family.parentUserId,
      'gmail',
    );
    const snippetTitle = [fixture.subject, fixture.snippet]
      .filter(Boolean)
      .join(' ')
      .slice(0, OLD_SNIPPET_CAP);
    expect(snippetTitle).not.toContain(SCHOOL_CAMP_SIGNAL);

    const jev = jevFromBody();
    const gemini = geminiEscalation();
    const children = await loadKidRelevanceChildren(db.database, family.familyId);
    const [judgement] = await judgeKidRelevance(
      db.database,
      {
        familyId: family.familyId,
        now: NOW,
        deadline: LATER,
        items: [
          {
            ref: fixture.id,
            source: 'gmail',
            integrationId,
            itemKey: fixture.id,
            title: snippetTitle,
            startsAt: null,
            place: null,
            sender: fixture.sender,
          },
        ],
      },
      {
        client: gemini.client,
        children,
        notMineHints: [],
        jevScreen: true,
        evaluateHybridChoice: jev.evaluate,
        hybridEscalationClient: gemini.client,
        clearForHybrid: allowHybrid,
      },
    );

    expect((jev.calls[0]?.state as KidSkillInput | undefined)?.items[0]?.text).not.toContain(
      SCHOOL_CAMP_SIGNAL,
    );
    expect(judgement).toMatchObject({ verdict: 'adult' });
    expect(gemini.calls).toHaveLength(0);
  });

  it('wires the sweep screen to the full-message read and keeps Gemini 4 hydrogen', () => {
    const sync = readFileSync(new URL('../../cron/connector-sync.ts', import.meta.url), 'utf8');
    const hybrid = readFileSync(new URL('./hybrid.ts', import.meta.url), 'utf8');
    expect(sync).toContain('readGmailScreen');
    expect(sync).toContain('gmailScreenInput');
    expect(sync).toContain('katAlertRouteEnv()');
    expect(sync).toContain('failover: false');
    expect(sync).not.toContain("join(' ').slice(0, 500)");
    expect(hybrid).toContain('gemini:gemini-4-hydrogen');
    expect(hybrid).not.toContain('No body is sent');
    expect(KAT_ALERT_GEMINI_MODEL).toBe('gemini-4-hydrogen');
  });
});
