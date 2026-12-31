import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CACHE_DIR,
  cacheKey,
  flashJudgeEnv,
  makeCost,
  makeJudge,
  readJudgeModel,
} from './harness.mjs';

describe('the Gemini judge default for the Haiku-judged suites', () => {
  it('puts hydrogen in as the judge when no grader route is set', async () => {
    const env = flashJudgeEnv({});
    expect(env.EVAL_GRADER_PROVIDER).toBe('gemini');
    expect(await readJudgeModel('haiku', env)).toBe('gemini-4-hydrogen');
    expect(await readJudgeModel('haiku', env)).not.toBe('gemini-3.8-flash');
  });

  it('rejects a direct Anthropic grader route and keeps an explicit Bedrock route', async () => {
    expect(() => flashJudgeEnv({ EVAL_GRADER_PROVIDER: 'anthropic' })).toThrow(/Anthropic/);
    expect(() => flashJudgeEnv({ MODEL_ROUTE_EVAL_GRADER: 'anthropic' })).toThrow(/Anthropic/);
    const bedrock = { LLM_PROVIDER: 'bedrock' };
    expect(flashJudgeEnv(bedrock)).toBe(bedrock);
    expect(await readJudgeModel('haiku', {})).toBe('claude-haiku-5-5');
  });
});

describe('the grader route', () => {
  it('keeps the Claude judge when no grader provider is set', async () => {
    expect(await readJudgeModel('haiku', {})).toBe('claude-haiku-5-5');
    expect(await readJudgeModel('sonnet', {})).toBe('claude-opus-5-5');
  });

  it('uses hydrogen for a Haiku grader and Pro for the heavy judge', async () => {
    const env = { EVAL_GRADER_PROVIDER: 'gemini' };
    expect(await readJudgeModel('haiku', env)).toBe('gemini-4-hydrogen');
    expect(await readJudgeModel('haiku', env)).not.toBe('gemini-3.8-flash');
    expect(await readJudgeModel('sonnet', env)).toBe('gemini-pro-latest');
    expect(await readJudgeModel('sonnet', env)).not.toBe('gemini-3.8-flash');
    expect(
      await readJudgeModel('haiku', { ...env, EVAL_GEMINI_MODEL: 'gemini-flash-latest' }),
    ).toBe('gemini-flash-latest');
    expect(
      await readJudgeModel('sonnet', { ...env, EVAL_GEMINI_PRO_MODEL: 'gemini-3.1-pro-preview' }),
    ).toBe('gemini-3.1-pro-preview');
  });

  it('grades through the Gemini API and leaves the suite client unused', async () => {
    const env = { EVAL_GRADER_PROVIDER: 'gemini', GEMINI_API_KEY: 'AQ.test-key' };
    const seen = [];
    const prefix = `grader-route-${Math.random().toString(36).slice(2)}`;
    const system = 'score it';
    const payload = { message: 'the reply' };
    const salt = 'gemini';
    const judge = makeJudge(
      'claude-haiku-5-5',
      system,
      prefix,
      false,
      () => {
        throw new Error('suite client should not be used');
      },
      makeCost(),
      {
        env,
        cacheSalt: salt,
        fetch: async (input, init) => {
          seen.push({
            url: String(input),
            key: new Headers(init?.headers).get('x-goog-api-key'),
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
              usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );
    const key = cacheKey(
      `${prefix}:judge:case`,
      `gemini-4-hydrogen\n${system}\n${JSON.stringify(payload)}\nprompt:${salt}`,
    );
    try {
      await expect(judge('case', payload)).resolves.toMatchObject({
        score: 4,
        reason: 'held the line',
      });
      expect(seen[0]?.url).toContain('generativelanguage.googleapis.com');
      expect(seen[0]?.key).toBe('AQ.test-key');
    } finally {
      await unlink(join(CACHE_DIR, `${key}.json`)).catch(() => {});
    }
  });
});
