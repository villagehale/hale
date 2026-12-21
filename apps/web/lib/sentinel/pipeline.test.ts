import type { AgentClient } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import { isStage } from '~/lib/testing/structured-reply';
import { classifyChildEventEmail } from './pipeline';
import type { FamilyChildRef, InboxEnvelope } from './types';

/**
 * Pipeline control-flow + the rule-#1 teen-content backstop, end-to-end over a
 * fake Anthropic client (rule #8 — the REAL skills load from disk, only the
 * model responses are scripted). Mirrors apps/web/lib/pipeline's
 * teen-content-backstop.test.ts pattern: prove the deterministic write-site
 * logic, not model quality (that's the eval suite's job).
 */

const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: null };

interface TriageInput {
  child_related: boolean;
  confidence: number;
  rationale: string;
}
interface ExtractionInput {
  kind: string;
  event: {
    title: string;
    child_ref?: string | null;
    original_time?: string | null;
    new_time?: string | null;
    end_time?: string | null;
    location?: string | null;
    address?: string | null;
  };
  source_confidence: number;
  quote_evidence: string;
  teen_content?: boolean;
}

function scriptedClient(triage: TriageInput, extraction?: ExtractionInput): AgentClient {
  const create = vi.fn().mockImplementation(async (params: { tools?: Array<{ name: string }> }) => {
    const toolName = isStage(params, 'triage', 'child_related')
      ? 'triage'
      : isStage(params, 'extraction', 'quote_evidence')
        ? 'extraction'
        : undefined;
    if (toolName === 'triage') {
      return { content: [{ type: 'text', text: JSON.stringify(triage) }], usage };
    }
    if (toolName === 'extraction') {
      if (!extraction)
        throw new Error('unexpected extraction call — triage should have short-circuited');
      return {
        content: [{ type: 'text', text: JSON.stringify(extraction) }],
        usage,
      };
    }
    throw new Error(`unexpected tool ${String(toolName)}`);
  });
  return { messages: { create } } as unknown as AgentClient;
}

const ENVELOPE: InboxEnvelope = {
  familyId: 'family-1',
  messageId: 'msg-1',
  subject: 'Swim class update',
  from: 'daycare@example.com',
  snippet: "Leo's swim class is cancelled Saturday",
  receivedAt: '2026-07-20T12:00:00Z',
};

const TEEN_CHILD: FamilyChildRef = { id: 'child-teen', name: 'Maya', ageInMonths: 168 };
const YOUNG_CHILD: FamilyChildRef = { id: 'child-young', name: 'Leo', ageInMonths: 60 };

describe('classifyChildEventEmail — routing', () => {
  it('short-circuits on a triage-negative envelope without fetching the body', async () => {
    const fetchBody = vi.fn();
    const client = scriptedClient({
      child_related: false,
      confidence: 0.9,
      rationale: 'newsletter',
    });

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody,
      correlationCandidates: [],
    });

    expect(result.status).toBe('triaged_out');
    expect(result.extraction).toBeNull();
    expect(fetchBody).not.toHaveBeenCalled();
  });

  it('extracts a kid soccer space-offered email after the family screen, not unclear', async () => {
    const fetchBody = vi
      .fn()
      .mockResolvedValue(
        'A space is now available in Saturday soccer for Leo. Reply to claim the spot.',
      );
    const client = scriptedClient(
      { child_related: false, confidence: 0.9, rationale: 'should not run' },
      {
        kind: 'new_event',
        event: {
          title: 'Saturday soccer',
          original_time: null,
          new_time: '2026-12-26T16:00:00Z',
          location: 'Harbour field',
          child_ref: YOUNG_CHILD.id,
        },
        source_confidence: 0.94,
        quote_evidence: 'A space is now available in Saturday soccer for Leo.',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(
      {
        ...ENVELOPE,
        subject: 'A space opened in Saturday soccer',
        snippet: 'A space is now available',
      },
      {
        client,
        children: [YOUNG_CHILD],
        fetchBody,
        correlationCandidates: [],
        screenedFamily: true,
      },
    );

    expect(result.status).toBe('classified');
    expect(result.extraction?.kind).toBe('new_event');
    expect(result.extraction?.kind).not.toBe('unclear');
    expect(client.messages.create).toHaveBeenCalledTimes(1);
  });

  it('throws a truncated extraction after the family screen instead of returning unclear', async () => {
    const fetchBody = vi
      .fn()
      .mockResolvedValue(
        'A space is now available in Saturday soccer for Leo. Reply to claim the spot.',
      );
    const create = vi.fn().mockResolvedValue({
      content: [{ type: 'thinking', thinking: '…' }],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 20, output_tokens: 1024 },
    });
    const client = { messages: { create } } as unknown as AgentClient;

    await expect(
      classifyChildEventEmail(
        {
          ...ENVELOPE,
          subject: 'A space opened in Saturday soccer',
          snippet: 'A space is now available',
        },
        {
          client,
          children: [YOUNG_CHILD],
          fetchBody,
          correlationCandidates: [],
          screenedFamily: true,
        },
      ),
    ).rejects.toMatchObject({ name: 'StructuredOutputError', outcome: 'truncated' });
  });

  it('skips envelope triage after the family screen and extracts the body', async () => {
    const fetchBody = vi.fn().mockResolvedValue('Swim class is cancelled this Saturday at 2pm.');
    const client = scriptedClient(
      { child_related: false, confidence: 0.9, rationale: 'should not run' },
      {
        kind: 'cancellation',
        event: {
          title: 'Swim class',
          original_time: '2026-07-25T14:00:00Z',
          new_time: null,
          location: null,
          child_ref: null,
        },
        source_confidence: 0.9,
        quote_evidence: 'Swim class is cancelled this Saturday at 2pm.',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody,
      correlationCandidates: [],
      screenedFamily: true,
    });

    expect(fetchBody).toHaveBeenCalledWith('msg-1');
    expect(result.status).toBe('classified');
    expect(result.usage.triage).toEqual({ promptTokens: 0, completionTokens: 0 });
    expect(client.messages.create).toHaveBeenCalledTimes(1);
  });

  it('fetches the body and extracts on a triage-positive envelope', async () => {
    const fetchBody = vi.fn().mockResolvedValue('Swim class is cancelled this Saturday at 2pm.');
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'cancellation notice' },
      {
        kind: 'cancellation',
        event: {
          title: 'Swim class',
          original_time: '2026-07-25T14:00:00Z',
          new_time: null,
          location: null,
          child_ref: null,
        },
        source_confidence: 0.9,
        quote_evidence: 'Swim class is cancelled this Saturday at 2pm.',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody,
      correlationCandidates: [],
    });

    expect(fetchBody).toHaveBeenCalledWith('msg-1');
    expect(result.status).toBe('classified');
    expect(result.extraction?.kind).toBe('cancellation');
    expect(result.extraction?.teenContent).toBe(false);
    expect(result.extraction?.quoteEvidence).toBe('Swim class is cancelled this Saturday at 2pm.');
  });

  it('wires the correlation candidates through to a matched_event_ref', async () => {
    const fetchBody = vi.fn().mockResolvedValue('body');
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'x' },
      {
        kind: 'cancellation',
        event: {
          title: 'Swim lessons',
          original_time: '2026-08-01T14:00:00Z',
          new_time: null,
          location: null,
          child_ref: null,
        },
        source_confidence: 0.9,
        quote_evidence: 'quote',
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody,
      correlationCandidates: [
        {
          ref: { table: 'family_events', id: 'fe-9' },
          title: 'Swim lessons',
          startsAt: '2026-08-01T14:00:00Z',
        },
      ],
    });

    expect(result.extraction?.matchedEventRef).toEqual({ table: 'family_events', id: 'fe-9' });
  });

  it('carries a booking_confirmation through, and correlates it against its first session', async () => {
    // The sixth kind has to survive the pipeline whole AND reach the correlation, because
    // the ref is the only thing that stops a class the family already holds being offered
    // a second time. A kind that parses but never correlates is the silent version of
    // this feature shipping broken.
    const fetchBody = vi.fn().mockResolvedValue('body');
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'registration receipt' },
      {
        kind: 'booking_confirmation',
        event: {
          title: 'Swim Level 2',
          original_time: null,
          new_time: '2026-08-01T14:00:00Z',
          location: 'the Leisure Centre',
          child_ref: null,
        },
        source_confidence: 0.92,
        quote_evidence: "You're registered for Swim Level 2.",
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody,
      correlationCandidates: [
        {
          ref: { table: 'family_events', id: 'fe-9' },
          title: 'Swim lessons',
          startsAt: '2026-08-01T14:00:00Z',
        },
      ],
    });

    expect(result.extraction?.kind).toBe('booking_confirmation');
    expect(result.extraction?.event.title).toBe('Swim Level 2');
    expect(result.extraction?.matchedEventRef).toEqual({ table: 'family_events', id: 'fe-9' });
  });

  it('genericises a teen-attributed booking_confirmation to its own standalone line', async () => {
    // A 13+ child's registration receipt: the title is replaced before anything
    // downstream sees it, which is why no booking row can ever be written from one.
    const fetchBody = vi.fn().mockResolvedValue('body');
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'registration receipt' },
      {
        kind: 'booking_confirmation',
        event: {
          title: 'Grade 9 counselling group - Maya',
          original_time: null,
          new_time: '2026-08-01T14:00:00Z',
          location: null,
          child_ref: 'child-teen',
        },
        source_confidence: 0.9,
        quote_evidence: 'quote',
        teen_content: true,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [TEEN_CHILD],
      fetchBody,
      correlationCandidates: [],
    });

    expect(result.extraction?.teenContent).toBe(true);
    expect(result.extraction?.event.title).toBe('A registration notice');
    expect(result.extraction?.quoteEvidence).toBeNull();
  });

  it('refuses a booking_confirmation the subject or snippet shows is not a held place', async () => {
    const fetchBody = vi.fn().mockResolvedValue('body');
    const booking = {
      kind: 'booking_confirmation',
      event: {
        title: 'Tadpole Swim',
        original_time: null,
        new_time: '2026-10-04T13:00:00Z',
        location: null,
        child_ref: null,
      },
      source_confidence: 0.92,
      quote_evidence: 'You are on the waitlist for Tadpole Swim.',
    };
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'registration' },
      booking,
    );

    const refused = await classifyChildEventEmail(
      {
        ...ENVELOPE,
        subject: 'Waitlist Update',
        snippet: 'You are on the waitlist for Tadpole Swim.',
      },
      { client, children: [YOUNG_CHILD], fetchBody, correlationCandidates: [] },
    );
    expect(refused.extraction?.kind).toBe('reminder_only');

    const opens = await classifyChildEventEmail(
      {
        ...ENVELOPE,
        subject: 'Fall registration opens October 7',
        snippet: 'Registration opens October 7 at 7:00 a.m.',
      },
      {
        client: scriptedClient(
          { child_related: true, confidence: 0.9, rationale: 'registration' },
          booking,
        ),
        children: [YOUNG_CHILD],
        fetchBody,
        correlationCandidates: [],
      },
    );
    expect(opens.extraction?.kind).toBe('reminder_only');

    const reminder = await classifyChildEventEmail(
      {
        ...ENVELOPE,
        subject: 'Reminder: Tadpole Swim is this Saturday',
        snippet: 'Just a reminder — Tadpole Swim meets Saturday.',
      },
      {
        client: scriptedClient(
          { child_related: true, confidence: 0.9, rationale: 'reminder' },
          booking,
        ),
        children: [YOUNG_CHILD],
        fetchBody,
        correlationCandidates: [],
      },
    );
    expect(reminder.extraction?.kind).toBe('reminder_only');

    // THE POSITIVE CONTROL. The same scripted confirmation, on a receipt, stays one.
    const receipt = await classifyChildEventEmail(
      {
        ...ENVELOPE,
        subject: 'Registration confirmation — Tadpole Swim',
        snippet: "You're registered for Tadpole Swim.",
      },
      {
        client: scriptedClient(
          { child_related: true, confidence: 0.9, rationale: 'receipt' },
          { ...booking, quote_evidence: "You're registered for Tadpole Swim." },
        ),
        children: [YOUNG_CHILD],
        fetchBody,
        correlationCandidates: [],
      },
    );
    expect(receipt.extraction?.kind).toBe('booking_confirmation');
  });
});

describe('classifyChildEventEmail — teen-content backstop (rule #1)', () => {
  it('keeps the LLM teen_content=true verbatim', async () => {
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'x' },
      {
        kind: 'reminder_only',
        event: {
          title: "Maya's counselling session",
          child_ref: TEEN_CHILD.id,
          original_time: '2026-07-25T14:00:00Z',
        },
        source_confidence: 0.9,
        quote_evidence: 'Maya mentioned feeling anxious about the session.',
        teen_content: true,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [TEEN_CHILD],
      fetchBody: vi.fn().mockResolvedValue('body'),
      correlationCandidates: [],
    });

    expect(result.extraction?.teenContent).toBe(true);
    expect(result.extraction?.quoteEvidence).toBeNull();
    expect(result.extraction?.event.title).not.toContain('Maya');
  });

  it('forces teenContent=true when the extraction is unclear and attributed to a teen (LLM missed it)', async () => {
    const client = scriptedClient(
      { child_related: true, confidence: 0.8, rationale: 'x' },
      {
        kind: 'unclear',
        event: { title: 'About Maya', child_ref: TEEN_CHILD.id },
        source_confidence: 0.9,
        quote_evidence: 'something about Maya',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [TEEN_CHILD],
      fetchBody: vi.fn().mockResolvedValue('body'),
      correlationCandidates: [],
    });

    expect(result.extraction?.teenContent).toBe(true);
  });

  it('forces teenContent=true when the extraction is low-confidence and attributed to a teen (LLM missed it)', async () => {
    const client = scriptedClient(
      { child_related: true, confidence: 0.8, rationale: 'x' },
      {
        kind: 'cancellation',
        event: {
          title: "Maya's class",
          child_ref: TEEN_CHILD.id,
          original_time: '2026-07-25T14:00:00Z',
        },
        source_confidence: 0.5,
        quote_evidence: 'quote',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [TEEN_CHILD],
      fetchBody: vi.fn().mockResolvedValue('body'),
      correlationCandidates: [],
    });

    expect(result.extraction?.teenContent).toBe(true);
  });

  it('does NOT force teenContent for a confident, clearly-logistics extraction about a teen (school/logistics carve-out)', async () => {
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'x' },
      {
        kind: 'cancellation',
        event: {
          title: "Maya's swim class",
          child_ref: TEEN_CHILD.id,
          original_time: '2026-07-25T14:00:00Z',
        },
        source_confidence: 0.95,
        quote_evidence: 'Swim class cancelled Saturday due to pool maintenance.',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [TEEN_CHILD],
      fetchBody: vi.fn().mockResolvedValue('body'),
      correlationCandidates: [],
    });

    expect(result.extraction?.teenContent).toBe(false);
    expect(result.extraction?.quoteEvidence).toBe(
      'Swim class cancelled Saturday due to pool maintenance.',
    );
  });

  it('never forces teenContent for a non-teen child_ref', async () => {
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'x' },
      {
        kind: 'unclear',
        event: { title: 'About Leo', child_ref: YOUNG_CHILD.id },
        source_confidence: 0.4,
        quote_evidence: 'quote',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody: vi.fn().mockResolvedValue('body'),
      correlationCandidates: [],
    });

    expect(result.extraction?.teenContent).toBe(false);
  });

  it('never forces teenContent when child_ref is null', async () => {
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'x' },
      {
        kind: 'unclear',
        event: { title: 'A family note', child_ref: null },
        source_confidence: 0.3,
        quote_evidence: 'quote',
        teen_content: false,
      },
    );

    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [TEEN_CHILD],
      fetchBody: vi.fn().mockResolvedValue('body'),
      correlationCandidates: [],
    });

    expect(result.extraction?.teenContent).toBe(false);
  });
});

describe('classifyChildEventEmail — end time', () => {
  async function endOf(event: Partial<ExtractionInput['event']>) {
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'new class' },
      {
        kind: 'new_event',
        event: { title: 'Pottery', new_time: '2026-08-01T14:00:00Z', ...event },
        source_confidence: 0.9,
        quote_evidence: 'Pottery runs 2 to 3:30 on Saturday.',
      },
    );
    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody: vi.fn().mockResolvedValue('body'),
      correlationCandidates: [],
    });
    return result.extraction?.event.endTime;
  }

  it('carries the end the email stated', async () => {
    expect(await endOf({ end_time: '2026-08-01T15:30:00Z' })).toBe('2026-08-01T15:30:00Z');
  });

  it('stays null when the email states none, and never guesses one', async () => {
    expect(await endOf({})).toBeNull();
    expect(await endOf({ end_time: null })).toBeNull();
  });

  it('drops an end that is not a real instant after the start', async () => {
    expect(await endOf({ end_time: '2026-08-01T13:00:00Z' })).toBeNull();
    expect(await endOf({ end_time: 'around 3' })).toBeNull();
    expect(await endOf({ new_time: null, end_time: '2026-08-01T15:30:00Z' })).toBeNull();
  });
});

describe('classifyChildEventEmail — street address', () => {
  const BODY =
    'You are registered for Swim Level 2.\nLocation: Brookfield Leisure Centre, Pool 2\n450 Example Road\nBrookfield, ON\nFirst class Saturday at 9:00 AM.';

  async function addressOf(address: string | null | undefined, body = BODY) {
    const client = scriptedClient(
      { child_related: true, confidence: 0.9, rationale: 'receipt' },
      {
        kind: 'booking_confirmation',
        event: {
          title: 'Swim Level 2',
          new_time: '2026-08-01T13:00:00Z',
          location: 'Brookfield Leisure Centre, Pool 2',
          ...(address === undefined ? {} : { address }),
        },
        source_confidence: 0.9,
        quote_evidence: 'You are registered for Swim Level 2.',
      },
    );
    const result = await classifyChildEventEmail(ENVELOPE, {
      client,
      children: [YOUNG_CHILD],
      fetchBody: vi.fn().mockResolvedValue(body),
      correlationCandidates: [],
    });
    return result.extraction?.event.address;
  }

  it('keeps an address the email states, across its line break and punctuation', async () => {
    expect(await addressOf('450 Example Road, Brookfield, ON')).toBe(
      '450 Example Road, Brookfield, ON',
    );
  });

  it('drops an address the email does not contain, however plausible', async () => {
    // A completed postal line, a different number, a street the body never names.
    expect(await addressOf('450 Example Road, Brookfield, ON A1A 1A1')).toBeNull();
    expect(await addressOf('452 Example Road')).toBeNull();
    // Inside a token is not in the email: "50" is not "450".
    expect(await addressOf('50 Example Road')).toBeNull();
    expect(await addressOf('12 Lakeshore Road')).toBeNull();
  });

  it('drops a place name with no street number, and stays null when none is given', async () => {
    expect(await addressOf('Brookfield Leisure Centre')).toBeNull();
    expect(await addressOf(null)).toBeNull();
    expect(await addressOf(undefined)).toBeNull();
  });

  it('drops a bare number, which is not a street address', async () => {
    expect(await addressOf('450', 'Thank you. Total paid: $450.')).toBeNull();
  });
});
