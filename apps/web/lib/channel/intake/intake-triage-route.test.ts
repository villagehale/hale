import { createRoutedClient, resolveTaskRoute } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { INTAKE_TRIAGE_MODEL } from './intake-triage-route';

describe('intake triage model', () => {
  it('uses the hydrogen class default and thinks at low', async () => {
    const env = {
      VERCEL_ENV: 'preview',
      GEMINI_API_KEY: 'AQ.test',
    };
    const route = resolveTaskRoute('background_classify_extract', env, 'runtime');
    expect(route).toMatchObject({ provider: 'gemini', model: INTAKE_TRIAGE_MODEL });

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
    expect(urls.some((url) => url.includes('gemini-4-hydrogen'))).toBe(true);
    expect(JSON.parse(bodies[0] ?? '{}').generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'low',
      includeThoughts: false,
    });
  });

  it('leaves a Bedrock background route on Bedrock', () => {
    const bedrock = {
      VERCEL_ENV: 'production',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
    };
    expect(resolveTaskRoute('background_classify_extract', bedrock, 'runtime')).toMatchObject({
      provider: 'bedrock',
      model: 'claude-haiku-4-5',
    });
  });
});
