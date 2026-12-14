import { createRoutedClient, resolveTaskFallback, resolveTaskRoute } from '@hale/agent';
import { afterEach, describe, expect, it } from 'vitest';
import { resetProviderCircuits } from '../../../../../packages/agent/dist/model-router.mjs';
import { INTAKE_TRIAGE_MODEL, intakeFriendRouteEnv, intakeTriageEnv } from './intake-triage-route';

describe('intake triage model', () => {
  it('does not call gemini-3.8-flash on Preview, and thinks at low', async () => {
    const env = intakeTriageEnv({
      VERCEL_ENV: 'preview',
      GEMINI_API_KEY: 'AQ.test',
    });
    const route = resolveTaskRoute('background_classify_extract', env, 'runtime');
    expect(route).toMatchObject({ provider: 'gemini', model: INTAKE_TRIAGE_MODEL });
    expect(route.model).not.toBe('gemini-3.8-flash');

    const urls: string[] = [];
    const bodies: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      env,
      fetch: (async (url: string, init?: RequestInit) => {
        urls.push(String(url));
        bodies.push(typeof init?.body === 'string' ? init.body : '');
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 50,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'Hi! Is this Hale?' }],
    } as never);
    expect(urls.some((url) => url.includes('gemini-3.8-flash'))).toBe(false);
    expect(urls.some((url) => url.includes('gemini-4-hydrogen'))).toBe(true);
    expect(JSON.parse(bodies[0] ?? '{}').generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'low',
    });
  });

  it('rewrites an explicit gemini-3.8-flash pin and leaves other providers alone', () => {
    const pinned = intakeTriageEnv({
      VERCEL_ENV: 'production',
      GEMINI_API_KEY: 'AQ.test',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
    });
    expect(pinned.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe('gemini:gemini-4-hydrogen');
    expect(resolveTaskRoute('background_classify_extract', pinned, 'runtime').model).toBe(
      'gemini-4-hydrogen',
    );

    const bedrock = {
      VERCEL_ENV: 'production',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
    };
    expect(intakeTriageEnv(bedrock)).toBe(bedrock);
    expect(resolveTaskRoute('background_classify_extract', bedrock, 'runtime')).toMatchObject({
      provider: 'bedrock',
      model: 'claude-haiku-4-5',
    });
    expect(intakeFriendRouteEnv(bedrock)).toBe(bedrock);
  });

  it('fails a Gemini cap error over to Bedrock Haiku 4.5 inside the same call', async () => {
    resetProviderCircuits();
    const env = intakeFriendRouteEnv({
      VERCEL_ENV: 'preview',
      GEMINI_API_KEY: 'AQ.test',
      BEDROCK_AWS_REGION: 'us-east-1',
      BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
      BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
      MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:us.anthropic.claude-opus-4-6-v1',
    });
    expect(resolveTaskFallback('background_classify_extract', env)).toMatchObject({
      provider: 'bedrock',
      model: 'claude-haiku-4-5',
    });
    const urls: string[] = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: 1000,
      maxRetries: 1,
      env,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        urls.push(href);
        if (href.includes('generativelanguage.googleapis.com')) {
          return new Response(
            JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Resource has been exhausted (e.g. check quota).',
              },
            }),
            { status: 429, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'hi' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const started = performance.now();
    const message = (await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'swim lessons' }],
    })) as { content: Array<{ text?: string }> };
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(message.content[0]?.text).toBe('hi');
    expect(urls.filter((url) => url.includes('generativelanguage.googleapis.com'))).toHaveLength(1);
    expect(urls.some((url) => url.includes('claude-haiku-4-5'))).toBe(true);
    expect(urls.some((url) => url.includes('claude-opus-4-6'))).toBe(false);
  });
});

afterEach(() => {
  resetProviderCircuits();
});
