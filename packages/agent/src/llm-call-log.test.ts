import { afterEach, describe, expect, it, vi } from 'vitest';
import { BEDROCK_FAILOVER_MODEL, createClaudeClient } from './claude-provider.mjs';
import { createGeminiClient } from './gemini-provider.mjs';
import { withLlmCallContext } from './llm-call-log.mjs';
import { createRoutedClient, resetProviderCircuits } from './model-router.mjs';

const PHRASE = 'PARENT-SECRET-PHRASE';
const PHONE = '+14155550134';
const GEMINI_KEY = 'AQ.test-key';
const AWS_SECRET = 'aws-secret-do-not-log';

const PRIVATE = {
  model: 'gemini-4-neon',
  max_tokens: 8,
  messages: [{ role: 'user' as const, content: `call ${PHONE} about ${PHRASE}` }],
};

function llmLines(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls
    .map((args) => args[0])
    .filter(
      (value): value is string => typeof value === 'string' && value.includes('"event":"llm_call"'),
    )
    .map((value) => JSON.parse(value) as Record<string, unknown>);
}

function assertPrivate(spy: { mock: { calls: unknown[][] } }) {
  const dumped = JSON.stringify(spy.mock.calls);
  expect(dumped).not.toContain(PHRASE);
  expect(dumped).not.toContain(PHONE);
  expect(dumped).not.toContain(GEMINI_KEY);
  expect(dumped).not.toContain(AWS_SECRET);
}

describe('llm_call', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetProviderCircuits();
  });

  it('logs the served Gemini model on success', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const client = createGeminiClient({
      apiKey: GEMINI_KEY,
      model: 'gemini-4-hydrogen',
      maxRetries: 0,
      fetch: async () =>
        new Response(
          JSON.stringify({
            modelVersion: 'gemini-4-hydrogen',
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    await withLlmCallContext({ stage: 'coach' }, () => client.messages.create(PRIVATE));
    const lines = llmLines(info);
    expect(lines).toEqual([
      expect.objectContaining({
        event: 'llm_call',
        stage: 'coach',
        provider: 'gemini',
        requested_model: 'gemini-4-neon',
        served_model: 'gemini-4-hydrogen',
        outcome: 'success',
      }),
    ]);
    expect(lines[0]?.latency_ms).toEqual(expect.any(Number));
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual([
      'event',
      'latency_ms',
      'outcome',
      'provider',
      'requested_model',
      'served_model',
      'stage',
    ]);
    assertPrivate(info);
  });

  it('logs the served Bedrock model on success', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const client = createClaudeClient({
      timeout: 1000,
      maxRetries: 0,
      env: {
        LLM_PROVIDER: 'bedrock',
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'AKIATEST',
        AWS_SECRET_ACCESS_KEY: AWS_SECRET,
      },
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'us.anthropic.claude-sonnet-4-6',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    await withLlmCallContext({ stage: 'spoken_line' }, () =>
      client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 8,
        messages: [{ role: 'user', content: `call ${PHONE} about ${PHRASE}` }],
      }),
    );
    const lines = llmLines(info);
    expect(lines).toEqual([
      expect.objectContaining({
        event: 'llm_call',
        stage: 'spoken_line',
        provider: 'bedrock',
        requested_model: 'claude-sonnet-4-6',
        served_model: 'us.anthropic.claude-sonnet-4-6',
        outcome: 'success',
      }),
    ]);
    expect(lines[0]?.latency_ms).toEqual(expect.any(Number));
    assertPrivate(info);
  });

  it('logs the failed primary and the Bedrock model that answered', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1000,
      maxRetries: 0,
      env: {
        GEMINI_API_KEY: GEMINI_KEY,
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
        BEDROCK_AWS_SECRET_ACCESS_KEY: AWS_SECRET,
      },
      fetch: (async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({ error: { message: PHRASE } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: BEDROCK_FAILOVER_MODEL,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    await withLlmCallContext({ stage: 'coach' }, () =>
      client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 8,
        messages: [{ role: 'user', content: `call ${PHONE} about ${PHRASE}` }],
      }),
    );
    const lines = llmLines(info);
    expect(lines.map((line) => [line.provider, line.outcome, line.served_model])).toEqual([
      ['gemini', 'failure', null],
      ['bedrock', 'success', BEDROCK_FAILOVER_MODEL],
    ]);
    expect(lines[0]).toMatchObject({
      stage: 'coach',
      requested_model: 'gemini-4-hydrogen',
    });
    expect(lines[1]).toMatchObject({
      stage: 'coach',
      requested_model: BEDROCK_FAILOVER_MODEL,
    });
    assertPrivate(info);
  });
});
