import type { AgentClient } from '@hale/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import { structuredReply } from '~/lib/testing/structured-reply';
import { composePassportLine, interpretPassportReply, lineViolations } from './copy';
import type { PassportLineFacts } from './copy';

const facts: PassportLineFacts = {
  job: 'confirm',
  acknowledgment: null,
  language: 'en',
  childName: 'Mia',
  activity: 'Karate',
  seasonLabel: 'Fall 2026',
  sourceLabel: 'Seen in your Gmail receipt',
  nextStep: null,
};

describe('passport copy', () => {
  it('rejects a line that says Hale enrolled the child', () => {
    expect(lineViolations('I booked karate for Mia.', null, facts).length).toBeGreaterThan(0);
    expect(lineViolations('Hale enrolled Mia in karate.', null, facts).length).toBeGreaterThan(0);
    expect(lineViolations('I saw a karate receipt for the fall session.', null, facts)).toEqual([]);
  });

  it('does not suggest an activity the child already has', () => {
    const adjacent: PassportLineFacts = {
      ...facts,
      nextStep: { mode: 'adjacent', forbiddenActivityKeys: ['soccer'] },
    };
    expect(
      lineViolations('Want me to watch for swimming?', 'Soccer', adjacent).length,
    ).toBeGreaterThan(0);
    expect(
      lineViolations('Want me to watch for swimming?', 'Karate', adjacent).length,
    ).toBeGreaterThan(0);
    expect(lineViolations('Want me to watch for swimming?', 'Swimming', adjacent)).toEqual([]);
  });

  it('does not treat a bare yes as a confirm when there is no model', async () => {
    const intent = await interpretPassportReply(null, 'yes');
    expect(intent.intent).toBe('none');
    const line = await composePassportLine(null, facts);
    expect(line).toEqual({ ok: false, reason: 'copy_unavailable' });
  });

  it('drops a model line that claims a booking instead of sending a fallback', async () => {
    const client = {
      messages: {
        create: async () => ({
          stop_reason: 'end_turn',
          content: [
            {
              type: 'tool_use',
              id: 'tool',
              name: 'passport_line',
              input: { text: 'I enrolled Mia in karate.', suggestedActivity: null },
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      },
    } as unknown as AgentClient;
    const line = await composePassportLine(client, facts);
    expect(line.ok).toBe(false);
    if (!line.ok) expect(line.reason).toBe('copy_unavailable');
  });
});

const acknowledgeFacts: PassportLineFacts = {
  job: 'acknowledge',
  acknowledgment: 'declare',
  language: 'en',
  parentWords: 'Ada also loves drawing.',
  childName: null,
  activity: null,
  seasonLabel: null,
  sourceLabel: null,
  nextStep: null,
};

const MIRROR =
  "\n\nparentWords are the parent's latest words. Write in that language. The language field does not choose it. Never use 您.";

function systemText(system: unknown): string {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system
    .map((block) =>
      block && typeof block === 'object' && 'text' in block && typeof block.text === 'string'
        ? block.text
        : '',
    )
    .join('');
}

function recordingClient(answer: { text: string; suggestedActivity: string | null }) {
  const requests: Array<{ system: unknown; userMessage: string }> = [];
  const client = {
    messages: {
      create: async (request: {
        system?: unknown;
        messages?: Array<{ content?: unknown }>;
      }) => {
        const content = request.messages?.[0]?.content;
        requests.push({
          system: request.system,
          userMessage: typeof content === 'string' ? content : '',
        });
        return structuredReply(request, 'passport_line', answer, {
          input_tokens: 1,
          output_tokens: 1,
        });
      },
    },
  } as unknown as AgentClient;
  return { client, requests };
}

describe('passport line composer bytes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the flag-off composer payload and prompt bytes unchanged', async () => {
    vi.stubEnv('HALE_PASSPORT_ACK_SEES_REPLY', undefined);
    const skill = await loadCronSkill('interest-passport-voice');
    const { client, requests } = recordingClient({
      text: 'Noted that Ada loves drawing.',
      suggestedActivity: null,
    });
    const line = await composePassportLine(client, acknowledgeFacts);
    expect(line).toEqual({
      ok: true,
      text: 'Noted that Ada loves drawing.',
      suggestedActivity: null,
    });
    expect(requests).toHaveLength(1);
    expect(systemText(requests[0]?.system)).toBe(`${skill.instructions}${MIRROR}`);
    expect(requests[0]?.userMessage).toBe(JSON.stringify({ ...acknowledgeFacts, violation: null }));
    expect(requests[0]?.userMessage).not.toContain('outboundReply');
  });

  it('passes the outgoing reply and the sees-reply addendum when the flag path is on', async () => {
    const skill = await loadCronSkill('interest-passport-voice');
    const addendum = await loadCronSkill('interest-passport-ack-sees-reply');
    const coachReply = "Got it, I'll keep drawing in mind for Ada's Sunday afternoons.";
    const { client, requests } = recordingClient({
      text: '',
      suggestedActivity: null,
    });
    const line = await composePassportLine(client, acknowledgeFacts, {
      outboundReply: coachReply,
    });
    expect(line).toEqual({ ok: false, reason: 'declined' });
    expect(requests).toHaveLength(1);
    expect(systemText(requests[0]?.system)).toBe(
      `${skill.instructions}${MIRROR}\n\n${addendum.instructions}`,
    );
    expect(JSON.parse(requests[0]?.userMessage ?? '{}')).toEqual({
      ...acknowledgeFacts,
      outboundReply: coachReply,
      violation: null,
    });
  });
});
