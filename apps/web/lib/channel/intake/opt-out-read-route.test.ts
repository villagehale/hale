import { createRoutedClient, resolveTaskRoute } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { OPT_OUT_READ_MODEL, optOutReadEnv } from './opt-out-read-route';

describe('opt-out reader model', () => {
  it('calls gemini-4-hydrogen at thinkingLevel low, not Haiku or gemini-3.8-flash', async () => {
    const env = optOutReadEnv({
      VERCEL_ENV: 'preview',
      GEMINI_API_KEY: 'AQ.test',
    });
    expect(resolveTaskRoute('background_classify_extract', env, 'runtime')).toMatchObject({
      provider: 'gemini',
      model: OPT_OUT_READ_MODEL,
    });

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
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'opt_out',
                        args: { intent: 'none', verbatim: 'No thanks', confirmation: '' },
                      },
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 50,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: 'No thanks' }],
    } as never);
    expect(urls.some((url) => url.includes('claude-haiku'))).toBe(false);
    expect(urls.some((url) => url.includes('gemini-3.8-flash'))).toBe(false);
    expect(urls.some((url) => url.includes('gemini-4-hydrogen'))).toBe(true);
    expect(JSON.parse(bodies[0] ?? '{}').generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'low',
      includeThoughts: false,
    });
  });

  it('pins hydrogen even when the process route is Bedrock Haiku', () => {
    const env = optOutReadEnv({
      VERCEL_ENV: 'production',
      GEMINI_API_KEY: 'AQ.test',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-5-5',
    });
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe('gemini:gemini-4-hydrogen');
    expect(resolveTaskRoute('background_classify_extract', env, 'runtime').model).toBe(
      'gemini-4-hydrogen',
    );
  });
});
