import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ClaimCandidateRow, buildClaimCandidates } from './candidates';
import { claimRowLabel } from './claim-label';
import {
  CLAIM_READ_MAX_BUDGET_MS,
  CLAIM_READ_WARM_BUDGET_MS,
  defaultClaimReader,
  warmClaimReader,
} from './claim-reader';

/**
 * Request mechanics only. The fake fetch times Gemini out and, if asked, answers as
 * Bedrock. It does not stand in for the model's judgement (rule #8).
 */

const FAM = 'probe';
const TZ = 'America/Denver';
const NOW = new Date('2026-11-03T17:00:00Z');
const SWIM: ClaimCandidateRow = {
  familyId: FAM,
  source: 'calendar',
  kind: 'scheduled_event',
  what: claimRowLabel(
    {
      from: 'calendar',
      title: 'Swim lesson',
      childId: null,
      childDateOfBirth: null,
      sensitive: false,
    },
    NOW,
  ),
  startsAt: new Date('2026-11-07T17:00:00Z'),
};

const BEDROCK_READ = {
  id: 'msg_bedrock',
  type: 'message',
  role: 'assistant',
  model: 'us.anthropic.claude-sonnet-4-6',
  content: [{ type: 'text', text: JSON.stringify({ reason: 'r', claims: [] }) }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 94, output_tokens: 8 },
};

function hrefOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function geminiTimeout(): never {
  const err = new Error('timed out');
  err.name = 'TimeoutError';
  throw err;
}

function isBedrock(href: string): boolean {
  return href.includes('bedrock') || href.includes('sonnet-4-6');
}

function readInput(budgetMs: number) {
  return {
    body: 'Your dentist visit is booked.',
    language: 'en' as const,
    timeZone: TZ,
    now: NOW,
    candidates: buildClaimCandidates(FAM, [SWIM], TZ),
    signal: new AbortController().signal,
    budgetMs,
  };
}

describe('claim-read warm stays on Gemini after a timeout', () => {
  const hosts: string[] = [];

  beforeEach(() => {
    hosts.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    process.env.GEMINI_API_KEY = 'AQ.test-vitest-placeholder';
    process.env.BEDROCK_AWS_REGION = 'us-east-1';
    process.env.BEDROCK_AWS_ACCESS_KEY_ID = 'AKIATEST';
    process.env.BEDROCK_AWS_SECRET_ACCESS_KEY = 'secret';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(process.env, 'BEDROCK_AWS_REGION');
    Reflect.deleteProperty(process.env, 'BEDROCK_AWS_ACCESS_KEY_ID');
    Reflect.deleteProperty(process.env, 'BEDROCK_AWS_SECRET_ACCESS_KEY');
  });

  const fetchTimeoutThenBedrock: typeof fetch = async (input) => {
    const href = hrefOf(input);
    hosts.push(href);
    if (href.includes('generativelanguage.googleapis.com')) geminiTimeout();
    return json(BEDROCK_READ);
  };

  it('does not call Bedrock when the warm Gemini read times out', async () => {
    const outcome = await warmClaimReader('adaptive', { fetch: fetchTimeoutThenBedrock }).read(
      readInput(CLAIM_READ_WARM_BUDGET_MS),
    );
    expect(hosts.some((href) => href.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(hosts.some(isBedrock)).toBe(false);
    expect(outcome).toMatchObject({ status: 'failed', reason: 'unreachable' });
  });

  it('still fails a parent-turn claim read over to Bedrock on a Gemini timeout', async () => {
    const outcome = await defaultClaimReader('adaptive', { fetch: fetchTimeoutThenBedrock }).read(
      readInput(CLAIM_READ_MAX_BUDGET_MS),
    );
    expect(hosts.some((href) => href.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(hosts.some(isBedrock)).toBe(true);
    expect(outcome.status).toBe('read');
  });
});
