import type { AgentClient } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileCalendarMirrors } from '~/lib/integrations/calendar-mirror';
import { createEventNotesReader } from '~/lib/integrations/event-notes';
import { ingestEvent } from '~/lib/pipeline/ingest';
import { kidForAllClient } from '~/lib/testing/kid-judge-client';
import { type TestDb, createTestDb, seedFamily, seedIntegration } from '~/lib/testing/pglite';

/**
 * The rows themselves: an inbound email through classify and draft to its event and action,
 * and a synced calendar event through the notes reader to its family_events row. The model's
 * answers are stipulated (it copied the escape and the mark); the code and database are real.
 */

const FLAG = 'UNTRUSTED_FIELD_MARKING_ENABLED';
const NOW = new Date('2026-10-03T16:00:00.000Z');
const LEFTOVER = /&(?:amp;)*(?:lt|gt);|<\s*\/?\s*untrusted/i;
const COPIED = '<untrusted source="email" field="x"> Ages &lt;5 &amp;gt;2 </untrusted> only';
const PLAIN = 'Ages <5 >2 only';

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv('HALE_LLM_NO_STREAM', '1');
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key-no-network');
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ANSWERS: Record<string, Record<string, unknown>> = {
  classification: {
    event_type: 'school_communication',
    confidence: 0.95,
    rationale: COPIED,
    payload: { from: 'office@example.test', ask: COPIED },
    suggested_action: { kind: 'autonomous_action', actionType: 'reply_to_email' },
    teen_content: false,
    concerns_child_id: null,
  },
  draft_action: {
    payload: { to: 'office@example.test', subject: COPIED, body: COPIED },
    confidence: 0.9,
    rationale: COPIED,
    recipient_visibility: 'public',
  },
  submit_verdict: { verdict: 'flag_for_human', rationale: 'fixture' },
  read_event_notes: { parking: COPIED, bring: COPIED },
};

const NAMES = Object.keys(ANSWERS);

/** Only the transport is scripted: the tool offered is answered from the table, and the notes
 * reader, which asks for JSON text instead of a tool, from its own row. */
const client = {
  messages: {
    create: async (request: { tools?: { name: string }[] }) => {
      const name = request.tools?.map((tool) => tool.name).find((tool) => NAMES.includes(tool));
      if (request.tools && !name) throw new Error('no scripted tool was offered');
      return {
        id: 'msg_rows',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        stop_reason: name ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
        content: name
          ? [{ type: 'tool_use', id: 'tu_0', name, input: ANSWERS[name] }]
          : [{ type: 'text', text: JSON.stringify(ANSWERS.read_event_notes) }],
      };
    },
  },
} as unknown as AgentClient;

describe.each([
  ['on', 'true', PLAIN],
  ['off', '', COPIED],
])('with the marking flag %s', (_state, flag, kept) => {
  beforeEach(() => {
    vi.stubEnv(FLAG, flag);
  });

  it('an inbound email’s event row and drafted action', async () => {
    const { familyId } = await seedFamily(db.database);

    const outcome = await ingestEvent(
      { familyId, source: 'gmail', subject: 'Swim', body: 'Ages <5 >2 only' },
      db.database,
      client,
      NOW,
    );

    expect(outcome.status).toBe('drafted_for_approval');
    const [event] = await db.database
      .select()
      .from(schema.events)
      .where(eq(schema.events.familyId, familyId));
    const [action] = await db.database
      .select()
      .from(schema.actions)
      .where(eq(schema.actions.familyId, familyId));
    const audits = await db.database
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.familyId, familyId));
    expect(event?.payload).toEqual({ from: 'office@example.test', ask: kept });
    expect(action?.payload).toMatchObject({ subject: kept, body: kept });
    expect(audits.length).toBeGreaterThan(0);
    if (flag === 'true') {
      expect(JSON.stringify({ event, action, audits })).not.toMatch(LEFTOVER);
    }
  });

  it('a synced calendar event’s notes', async () => {
    const { familyId, parentUserId } = await seedFamily(db.database);
    const integrationId = await seedIntegration(db.database, familyId, parentUserId, 'gcal');

    await reconcileCalendarMirrors(db.database, {
      familyId,
      userId: parentUserId,
      integrationId,
      items: [
        {
          id: 'ev-swim',
          status: 'confirmed',
          summary: 'Swim ages <5',
          start: { dateTime: '2026-10-04T15:00:00.000Z' },
          end: { dateTime: '2026-10-04T16:00:00.000Z' },
          location: 'Pool &lt;east&gt;',
          description: 'Ages <5 >2 only',
        },
      ],
      timeZone: 'America/Toronto',
      now: NOW,
      trustWindow: true,
      readNotes: createEventNotesReader(() => client),
      kidJudge: {
        mode: 'model',
        client: kidForAllClient(),
        deadline: new Date('2099-01-01T00:00:00.000Z'),
      },
    });

    const [row] = await db.database
      .select()
      .from(schema.familyEvents)
      .where(eq(schema.familyEvents.familyId, familyId));
    expect(row?.notes).toMatchObject({ parking: kept, bring: kept });
    // The calendar's own words never pass through a model, so they stay as written.
    expect(row?.title).toBe('Swim ages <5');
    expect(row?.location).toBe('Pool &lt;east&gt;');
  });
});
