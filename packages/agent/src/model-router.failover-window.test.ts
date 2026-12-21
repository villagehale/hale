import { beforeEach, describe, expect, it } from 'vitest';
import { createRoutedClient, resetProviderCircuits } from './model-router.mjs';

/**
 * Request mechanics only. The fake fetch never stands in for a model's judgement:
 * it times out, returns an empty spoken body, or echoes a fixed sentence so the
 * failover window can be observed.
 */

const ENV = {
  MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-4-hydrogen',
  MODEL_FALLBACK_PARENT_REPLY: 'bedrock:us.anthropic.claude-sonnet-4-6',
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
};

const BEDROCK_MESSAGE = {
  id: 'msg_bedrock',
  type: 'message',
  role: 'assistant',
  model: 'us.anthropic.claude-sonnet-4-6',
  content: [{ type: 'text', text: 'Saturday swim is at 9.' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 8 },
};

const PARAMS = {
  model: 'claude-sonnet-5-5',
  max_tokens: 32,
  messages: [{ role: 'user' as const, content: 'swim on Saturday?' }],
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

function hangUntilAbort(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    const fail = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal?.aborted) fail();
    else signal?.addEventListener('abort', fail, { once: true });
  });
}

function delayUnlessAborted(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const fail = () => {
      clearTimeout(timer);
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal?.aborted) fail();
    else signal?.addEventListener('abort', fail, { once: true });
  });
}

beforeEach(() => {
  resetProviderCircuits();
});

describe('Bedrock failover window', () => {
  it('lets Bedrock finish after Gemini times out even when the primary timeout is short', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 200,
      maxRetries: 0,
      env: ENV,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const href = hrefOf(input);
        hosts.push(href);
        if (href.includes('generativelanguage.googleapis.com')) {
          return hangUntilAbort(init?.signal);
        }
        await delayUnlessAborted(450, init?.signal);
        return json(BEDROCK_MESSAGE);
      }) as typeof fetch,
    });

    const message = (await client.messages.create(PARAMS)) as {
      content: Array<{ type?: string; text?: string }>;
    };

    expect(hosts.some((href) => href.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(hosts.some((href) => href.includes('bedrock') || href.includes('sonnet-4-6'))).toBe(
      true,
    );
    expect(message.content).toEqual([
      expect.objectContaining({ type: 'text', text: 'Saturday swim is at 9.' }),
    ]);
  }, 8_000);

  it('fails an empty Gemini spoken reply over to Bedrock', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1_000,
      maxRetries: 0,
      env: ENV,
      fetch: (async (input: string | URL | Request) => {
        const href = hrefOf(input);
        hosts.push(href);
        if (href.includes('generativelanguage.googleapis.com')) {
          return json({
            candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 0 },
          });
        }
        return json(BEDROCK_MESSAGE);
      }) as typeof fetch,
    });

    const message = (await client.messages.create(PARAMS)) as unknown as {
      content: Array<{ type?: string; text?: string }>;
      [key: symbol]: { provider?: string; model?: string };
    };

    expect(hosts[0]).toContain('generativelanguage.googleapis.com');
    expect(hosts.some((href) => href.includes('sonnet-4-6') || href.includes('bedrock'))).toBe(
      true,
    );
    expect(message.content).toEqual([
      expect.objectContaining({ type: 'text', text: 'Saturday swim is at 9.' }),
    ]);
    expect(message[Symbol.for('hale.servedRoute')]).toMatchObject({
      provider: 'bedrock',
      model: 'us.anthropic.claude-sonnet-4-6',
    });
  });

  it('does not fail a Gemini tool call over just because it has no spoken text', async () => {
    const hosts: string[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 1_000,
      maxRetries: 0,
      env: ENV,
      fetch: (async (input: string | URL | Request) => {
        const href = hrefOf(input);
        hosts.push(href);
        if (href.includes('generativelanguage.googleapis.com')) {
          return json({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: 'lookup_week', args: { day: 'saturday' } } }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 4 },
          });
        }
        return json(BEDROCK_MESSAGE);
      }) as typeof fetch,
    });

    const message = (await client.messages.create({
      ...PARAMS,
      tools: [
        {
          name: 'lookup_week',
          description: 'week',
          input_schema: { type: 'object', properties: { day: { type: 'string' } } },
        },
      ],
    })) as { content: Array<{ type?: string; name?: string }> };

    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toContain('generativelanguage.googleapis.com');
    expect(message.content.some((block) => block.type === 'tool_use')).toBe(true);
  });
});
