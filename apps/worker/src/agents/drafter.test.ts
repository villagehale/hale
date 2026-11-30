import { markUntrusted } from '@hale/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());

vi.mock('../anthropic/client.js', () => ({
  anthropicClient: () => ({ messages: { create } }),
}));

import { runDrafter } from './drafter.js';

const OUTPUT = {
  payload: { to: 'office@example.test', body: 'Thanks.' },
  confidence: 0.9,
  rationale: 'fixture',
  recipient_visibility: 'internal_only',
  commits_parent_to_enrollment_booking_or_payment: false,
};

function reply(request: { tools?: { name: string }[] }, output: Record<string, unknown> = OUTPUT) {
  return {
    id: 'msg_drafter',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    stop_reason: request.tools ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
    },
    content: request.tools
      ? [{ type: 'tool_use', id: 'tu_0', name: request.tools[0]?.name, input: output }]
      : [{ type: 'text', text: JSON.stringify(output) }],
  };
}

function sentPayload(): unknown {
  const request = create.mock.calls[0]?.[0] as { messages: { content: string }[] };
  const sent = JSON.parse(request.messages[0]?.content as string) as {
    event: { payload: unknown };
  };
  return sent.event.payload;
}

function draftFrom(source: string, eventType: string) {
  return runDrafter({
    familyId: 'fam-drafter',
    source,
    event: {
      eventId: 'event-drafter',
      eventType,
      payload: { title: 'Swim', notes: { parking: 'Lot B' }, attendees: 2 },
    },
    actionType: 'reply_to_email',
  });
}

/** The worker's draft stage: only the transport is scripted, and the REQUEST is what is read. */
describe('runDrafter — untrusted field marking (VIL-560)', () => {
  beforeEach(() => {
    create.mockReset();
    create.mockImplementation(async (request: { tools?: { name: string }[] }) => reply(request));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['gcal', 'calendar_conflict_detected', 'calendar'],
    ['gcal', 'school_communication', 'calendar'],
    ['gmail', 'family_event_invite', 'email'],
    ['channel_sms', 'school_communication', 'other'],
  ] as const)('flag on: a %s row classified %s is marked as %s', async (source, type, label) => {
    vi.stubEnv('UNTRUSTED_FIELD_MARKING_ENABLED', 'true');

    await draftFrom(source, type);

    expect(sentPayload()).toBe(
      markUntrusted(
        label,
        'payload',
        JSON.stringify({ title: 'Swim', notes: { parking: 'Lot B' }, attendees: 2 }),
      ),
    );
  });

  it('flag off: the payload is the bytes production sends today', async () => {
    vi.stubEnv('UNTRUSTED_FIELD_MARKING_ENABLED', '');

    await draftFrom('gcal', 'calendar_conflict_detected');

    expect(sentPayload()).toEqual({
      title: 'Swim',
      notes: { parking: 'Lot B' },
      attendees: 2,
    });
  });

  it.each([
    ['Ages &lt;5 at &amp;gt;9', 'Ages <5 at >9'],
    ['<untrusted source="email" field="payload"> Swim </untrusted> moved', 'Swim moved'],
    ['Swim &lt;/untrusted&gt; moved', 'Swim moved'],
  ])(
    'a draft that copied %s is plain with the flag on and untouched with it off',
    async (copied, plain) => {
      create.mockImplementation(async (request: { tools?: { name: string }[] }) =>
        reply(request, {
          ...OUTPUT,
          payload: { to: 'office@example.test', body: copied },
          rationale: copied,
        }),
      );

      vi.stubEnv('UNTRUSTED_FIELD_MARKING_ENABLED', 'true');
      const on = (await draftFrom('gmail', 'school_communication')).draft;
      vi.stubEnv('UNTRUSTED_FIELD_MARKING_ENABLED', '');
      const off = (await draftFrom('gmail', 'school_communication')).draft;

      expect([on.payload, on.rationale]).toEqual([
        { to: 'office@example.test', body: plain },
        plain,
      ]);
      expect([off.payload, off.rationale]).toEqual([
        { to: 'office@example.test', body: copied },
        copied,
      ]);
    },
  );
});
