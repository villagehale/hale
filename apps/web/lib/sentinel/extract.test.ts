import type { AgentClient } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import { isStage, structuredReply } from '~/lib/testing/structured-reply';
import { extractChildEvent } from './extract';
import type { FamilyChildRef } from './types';

/**
 * Extraction mechanics over a scripted client (rule #8). Quality is the cached
 * sentinel eval. These cases pin the Dec 15 silence: a space-offered class email
 * must extract as a real kind, and a truncated model turn must not come back as
 * `unclear`.
 */

const CHILD: FamilyChildRef = { id: 'child-sebastian', name: 'Sebastian', ageInMonths: 72 };

const SPACE_OFFERED = {
  subject: 'A space opened in Saturday soccer',
  from: 'Harbour Soccer <hello@harboursoccer.example>',
  body: 'A space is now available in Saturday soccer for Sebastian. Reply to claim the spot.',
  receivedAt: '2026-12-21T13:00:00.000Z',
  familyTimezone: 'Pacific/Honolulu',
  children: [CHILD],
};

function scriptedExtraction(answer: unknown, stopReason = 'end_turn'): AgentClient {
  const create = vi.fn().mockImplementation(async (params: unknown) => {
    if (!isStage(params, 'extraction', 'quote_evidence')) {
      throw new Error('expected an extraction request');
    }
    if (stopReason === 'max_tokens') {
      return {
        content: [{ type: 'thinking', thinking: '…' }],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 20, output_tokens: 1024 },
      };
    }
    return structuredReply(params, 'extraction', answer);
  });
  return { messages: { create } } as unknown as AgentClient;
}

describe('extractChildEvent', () => {
  it('extracts a kid soccer space-offered email as a new event, not unclear', async () => {
    const client = scriptedExtraction({
      kind: 'new_event',
      event: {
        title: 'Saturday soccer',
        child_ref: CHILD.id,
        original_time: null,
        new_time: '2026-12-26T16:00:00.000Z',
        location: 'Harbour field',
      },
      source_confidence: 0.94,
      quote_evidence: 'A space is now available in Saturday soccer for Sebastian.',
      teen_content: false,
    });

    const result = await extractChildEvent(SPACE_OFFERED, client);

    expect(result.kind).toBe('new_event');
    expect(result.kind).not.toBe('unclear');
    expect(result.event.title).toBe('Saturday soccer');
    expect(result.event.childRef).toBe(CHILD.id);
  });

  it('throws when the extraction turn is truncated instead of returning unclear', async () => {
    const client = scriptedExtraction(null, 'max_tokens');
    await expect(extractChildEvent(SPACE_OFFERED, client)).rejects.toMatchObject({
      name: 'StructuredOutputError',
      outcome: 'truncated',
    });
  });
});
