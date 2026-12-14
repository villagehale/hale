import { createRoutedClient, resolveTaskRoute } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import {
  FIND_CAPTURE_MODEL,
  INTAKE_TRIAGE_MODEL,
  findCaptureEnv,
  intakeTriageEnv,
} from './intake-triage-route';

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
  });

  it('pins find capture to gemini-4-hydrogen, not flash and not Claude', () => {
    const env = findCaptureEnv({
      GEMINI_API_KEY: 'AQ.test',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
    });
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe(`gemini:${FIND_CAPTURE_MODEL}`);
    expect(FIND_CAPTURE_MODEL).toBe('gemini-4-hydrogen');
    expect(resolveTaskRoute('background_classify_extract', env, 'runtime')).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    });
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).not.toMatch(/claude|gemini-3\.8-flash/);
  });
});
