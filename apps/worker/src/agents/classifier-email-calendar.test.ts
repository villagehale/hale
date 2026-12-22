import { readFileSync } from 'node:fs';
import type Anthropic from '@anthropic-ai/sdk';
import { SONNET_MODEL } from '@hale/agent';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runClassifier } from './classifier.js';

/**
 * The production Gmail and calendar classifier. The transport is scripted (rule #8:
 * this proves the host and the recorded id, not the model's judgment). A Claude
 * lane id is what the skill still names. The HTTP call and `model_used` must not
 * keep it, and a 503 must not continue on Bedrock.
 */

const FAMILY_ID = 'fam-email-calendar';
const HOSTILE = {
  GEMINI_API_KEY: 'AQ.test-no-network',
  AI_GATEWAY_API_KEY: 'gateway-must-not-be-used',
  MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-5-5',
  MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
  MODEL_FALLBACK_PARENT_REPLY: 'bedrock:claude-sonnet-5-5',
  MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-opus-4-6',
  LLM_PROVIDER: 'bedrock',
  MODEL_CIRCUIT_FAILURES: '1000000',
} as const;

const CLASSIFICATION = {
  event_type: 'unclassified',
  confidence: 0.4,
  rationale: 'not a kid item',
  payload: {},
  suggested_action: { kind: 'surface_only' },
  teen_content: false,
  concerns_child_id: null,
};

function geminiClassification() {
  return {
    candidates: [
      {
        content: {
          parts: [{ functionCall: { id: 'c1', name: 'classification', args: CLASSIFICATION } }],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, thoughtsTokenCount: 0 },
  };
}

function forbidden(url: string): boolean {
  return /claude|anthropic|amazonaws|ai-gateway|gemini-3\.8-flash/.test(url);
}

describe('gmail and calendar classifier', () => {
  const urls: string[] = [];
  // The Gemini client captures fetch when it is built. One stub, switched per test,
  // so a later 503 is the call the cached client actually makes.
  let fail = false;

  beforeAll(() => {
    for (const [key, value] of Object.entries(HOSTILE)) vi.stubEnv(key, value);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        urls.push(String(url));
        if (fail) return new Response('unavailable', { status: 503 });
        return Response.json(geminiClassification());
      }),
    );
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('serves Gemini 4 on GCP and records that provider', async () => {
    fail = false;
    urls.length = 0;

    const gmail = await runClassifier({
      familyId: FAMILY_ID,
      source: 'gmail',
      payload: { subject: 'Saturday soccer', body: 'A space opened' },
      childNames: ['Robin'],
    });
    const gcal = await runClassifier({
      familyId: FAMILY_ID,
      source: 'gcal',
      payload: { summary: 'Saturday soccer' },
      childNames: ['Robin'],
    });

    for (const result of [gmail, gcal]) {
      expect(result.runMetrics.modelUsed).toBe('gemini-4-hydrogen');
      expect(result.runMetrics.modelUsed).not.toBe('claude-sonnet-5-5');
      expect(result.runMetrics.servedCalls?.[0]).toMatchObject({
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        outcome: 'ok',
      });
      expect(result.eventType).toBe('unclassified');
    }
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(urls.every((url) => url.includes('gemini-4-hydrogen'))).toBe(true);
    expect(urls.some(forbidden)).toBe(false);
  });

  it('does not fail a Gemini 503 over to Bedrock', async () => {
    fail = true;
    urls.length = 0;

    await expect(
      runClassifier({
        familyId: FAMILY_ID,
        source: 'gmail',
        payload: { subject: 'Saturday soccer' },
        childNames: [],
      }),
    ).rejects.toThrow();
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(urls.every((url) => url.includes('gemini-4-hydrogen'))).toBe(true);
    expect(urls.some(forbidden)).toBe(false);
    fail = false;
  });

  it('keeps an injected gmail client, and does not call Gemini for it', async () => {
    fail = false;
    urls.length = 0;
    const create = vi.fn(
      async () =>
        ({
          id: 'msg_injected',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
          },
          content: [
            {
              type: 'tool_use',
              id: 'tu_0',
              name: 'classification',
              input: CLASSIFICATION,
            },
          ],
        }) as Anthropic.Message,
    );

    const result = await runClassifier(
      {
        familyId: FAMILY_ID,
        source: 'gmail',
        payload: { subject: 'Saturday soccer' },
        childNames: [],
      },
      { client: { messages: { create } } as unknown as Pick<Anthropic, 'messages'> },
    );

    expect(create).toHaveBeenCalled();
    expect(urls).toEqual([]);
    expect(result.runMetrics.modelUsed).toBe(SONNET_MODEL);
    expect(result.runMetrics.servedCalls).toBeUndefined();
  });

  it('builds the worker classifier with failover off', () => {
    const classifier = readFileSync(new URL('./classifier.ts', import.meta.url), 'utf8');
    const client = readFileSync(new URL('../anthropic/client.ts', import.meta.url), 'utf8');
    expect(classifier).toContain('emailCalendarClassifierClient()');
    expect(client).toContain('failover: false');
    expect(client).toContain('emailCalendarRouteEnv()');
  });
});
