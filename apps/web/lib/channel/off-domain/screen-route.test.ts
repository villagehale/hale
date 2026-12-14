import { createRoutedClient } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { INBOUND_SCREEN_ROUTE, inboundScreenRouteEnv } from './screen-route';

/**
 * The screen read is pinned. A process-wide background route, including
 * gemini-3.8-flash, does not move it. The parent-reply route is left alone, so
 * a crisis moment on that route stays where it was.
 */
describe('inbound screen route', () => {
  it('pins the read to gemini-4-hydrogen and leaves the parent-reply route', () => {
    const env = inboundScreenRouteEnv({
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
      MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-4-6',
    });

    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe(INBOUND_SCREEN_ROUTE);
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe('gemini:gemini-4-hydrogen');
    expect(env.MODEL_ROUTE_PARENT_REPLY).toBe('bedrock:claude-sonnet-4-6');
  });

  it('asks Gemini at thinkingLevel low with thought summaries off', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const client = createRoutedClient({
      taskClass: 'background_classify_extract',
      env: inboundScreenRouteEnv({
        GEMINI_API_KEY: 'AQ.test-not-used-no-request-is-made',
        MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'gemini:gemini-3.8-flash',
      }),
      fetch: (async (url: string | URL, init?: RequestInit) => {
        calls.push({
          url: String(url),
          body: typeof init?.body === 'string' ? init.body : '',
        });
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{}' }] }, finishReason: 'STOP' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    await client.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 128,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: 'how is the weather' }],
    } as never);

    const call = calls[0];
    const body = JSON.parse(call?.body ?? '{}') as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string; includeThoughts?: boolean } };
    };
    expect(call?.url).toContain('/models/gemini-4-hydrogen:');
    expect(call?.url).not.toContain('gemini-3.8-flash');
    expect(body.generationConfig?.thinkingConfig).toEqual({
      thinkingLevel: 'low',
      includeThoughts: false,
    });
  });
});
