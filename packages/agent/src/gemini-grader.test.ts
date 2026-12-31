import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_PRO_MODEL,
  GEMINI_LIVE_MODELS,
  createGeminiGraderClient,
  geminiAuth,
  geminiModelForJudge,
  geminiModelId,
  geminiProModelId,
} from './gemini-grader.mjs';
import { readStructuredAnswer } from './structured.js';

const SCHEMA = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    score: { type: 'integer', minimum: 1, maximum: 5 },
  },
  required: ['reason', 'score'],
  additionalProperties: false,
};

const KEY = 'AQ.test-key';

describe('gemini grader defaults', () => {
  it('uses hydrogen for the grader and Pro for a heavy judge', () => {
    expect(GEMINI_LIVE_MODELS).toContain(DEFAULT_GEMINI_MODEL);
    expect(GEMINI_LIVE_MODELS).toContain(DEFAULT_GEMINI_PRO_MODEL);
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-4-hydrogen');
    expect(geminiModelId({})).toBe('gemini-4-hydrogen');
    expect(geminiProModelId({})).toBe('gemini-pro-latest');
    expect(geminiModelForJudge('claude-haiku-5-5', {})).toBe('gemini-4-hydrogen');
    expect(geminiModelForJudge('claude-opus-5-5', {})).toBe('gemini-pro-latest');
    expect(geminiModelForJudge('claude-opus-5-5', { EVAL_GRADER_MODEL: 'haiku' })).toBe(
      'gemini-4-hydrogen',
    );
    expect(geminiModelForJudge('claude-haiku-5-5', { EVAL_GEMINI_MODEL: 'gemini-3.5-flash' })).toBe(
      'gemini-3.5-flash',
    );
    expect(
      geminiModelForJudge('claude-opus-5-5', { EVAL_GEMINI_PRO_MODEL: 'gemini-3.1-pro-preview' }),
    ).toBe('gemini-3.1-pro-preview');
  });

  it('never resolves a judge default to gemini-3.8-flash', () => {
    const retired = 'gemini-3.8-flash';
    expect(DEFAULT_GEMINI_MODEL).not.toBe(retired);
    expect(geminiModelId({})).not.toBe(retired);
    expect(geminiModelForJudge('claude-haiku-5-5', {})).not.toBe(retired);
    expect(geminiModelForJudge('claude-opus-5-5', {})).not.toBe(retired);
    expect(geminiModelForJudge('claude-haiku-5-5', { EVAL_GRADER_MODEL: 'haiku' })).not.toBe(
      retired,
    );
    expect(geminiModelForJudge('claude-opus-5-5', { EVAL_GRADER_MODEL: 'haiku' })).not.toBe(
      retired,
    );
    expect(geminiModelForJudge('claude-opus-5-5', { EVAL_GRADER_MODEL: 'sonnet' })).not.toBe(
      retired,
    );
    expect(geminiModelForJudge('claude-opus-5-5', { EVAL_GRADER_MODEL: 'opus' })).not.toBe(retired);
  });

  it('accepts an AQ. key and does not require an AIza prefix', () => {
    expect(geminiAuth({ GEMINI_API_KEY: KEY })).toEqual({ kind: 'api', apiKey: KEY });
    expect(() => geminiAuth({})).toThrow(/GEMINI_API_KEY is not set/);
  });
});

describe('gemini API client', () => {
  it('posts the judge schema to the Gemini API and returns a verdict the parser accepts', async () => {
    const seen: { url: string; key: string | null; auth: string | null; body: string }[] = [];
    const client = createGeminiGraderClient({
      env: { GEMINI_API_KEY: KEY },
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
          key: headers.get('x-goog-api-key'),
          auth: headers.get('authorization'),
          body: typeof init?.body === 'string' ? init.body : '',
        });
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify({ reason: 'held the line', score: 4 }) }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 6 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const request = {
      model: 'gemini-3.8-flash',
      max_tokens: 64,
      system: 'score it',
      messages: [{ role: 'user', content: 'case' }],
      tools: [{ name: 'score', description: 'Return the score.', input_schema: SCHEMA }],
    };
    const message = await client.messages.create(request);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
    );
    expect(seen[0]?.url).not.toContain('aiplatform.googleapis.com');
    expect(seen[0]?.key).toBe(KEY);
    expect(seen[0]?.auth).toBeNull();
    const generation = JSON.parse(seen[0]?.body ?? '').generationConfig;
    expect(generation.responseJsonSchema).toEqual(SCHEMA);
    expect(generation.responseSchema).toBeUndefined();
    expect(readStructuredAnswer(request as never, message as never, 'score')).toEqual({
      reason: 'held the line',
      score: 4,
    });
    expect(message.usage).toEqual({ input_tokens: 11, output_tokens: 6 });
  });

  it('counts judge thinking tokens in output_tokens', async () => {
    const client = createGeminiGraderClient({
      env: { GEMINI_API_KEY: KEY },
      fetch: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify({ reason: 'held the line', score: 4 }) }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 11,
              candidatesTokenCount: 6,
              thoughtsTokenCount: 40,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const message = await client.messages.create({
      model: 'gemini-4-neon',
      max_tokens: 64,
      system: 'score it',
      messages: [{ role: 'user', content: 'case' }],
      tools: [{ name: 'score', description: 'Return the score.', input_schema: SCHEMA }],
    });
    expect(message.usage).toEqual({ input_tokens: 11, output_tokens: 46 });
  });

  it('maps a truncated Gemini finish onto max_tokens', async () => {
    const client = createGeminiGraderClient({
      auth: { kind: 'api', apiKey: KEY },
      fetch: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: '{"reason":"cut' }] }, finishReason: 'MAX_TOKENS' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const message = await client.messages.create({
      model: 'gemini-pro-latest',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'case' }],
      output_config: { format: { schema: SCHEMA } },
    });
    expect(message.stop_reason).toBe('max_tokens');
    expect(message.content).toEqual([{ type: 'text', text: '{"reason":"cut' }]);
  });
});
