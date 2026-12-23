import { resetProviderCircuits, resolveTaskFallback, resolveTaskRoute } from '@hale/agent';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAST_REPLY_MODEL,
  createFastReplyClient,
  fastReplyFallbackModel,
  fastReplyRouteEnv,
} from './fast-reply';

const KEYS = {
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
};

describe('fast reply client', () => {
  beforeEach(() => {
    resetProviderCircuits();
  });

  it('routes the fast reply to the parent_reply model and fails over to Bedrock Sonnet 4.6', () => {
    const env = fastReplyRouteEnv(KEYS);
    expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
      provider: 'gemini',
      model: FAST_REPLY_MODEL,
    });
    expect(resolveTaskFallback('parent_reply', env)).toMatchObject({
      provider: 'bedrock',
      model: fastReplyFallbackModel(KEYS),
    });
    expect(FAST_REPLY_MODEL).toBe('gemini-4-hydrogen');
    expect(env.MODEL_ROUTE_PARENT_REPLY).not.toContain('gemini-3.8-flash');
  });

  it('replaces a banned flash pin with the parent_reply model', () => {
    const env = fastReplyRouteEnv({
      ...KEYS,
      MODEL_ROUTE_PARENT_REPLY: 'gemini:gemini-3.8-flash',
    });
    expect(resolveTaskRoute('parent_reply', env).model).toBe('gemini-4-hydrogen');
    expect(env.MODEL_FALLBACK_PARENT_REPLY).toContain(fastReplyFallbackModel(env));
  });

  it('asks the parent_reply model first and Bedrock Sonnet 4.6 when it returns 503', async () => {
    const hosts: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      hosts.push(href);
      return new Response('unavailable', { status: 503 });
    }) as typeof fetch;
    const client = createFastReplyClient({ env: KEYS, fetch: fetchImpl, timeout: 200 });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        client.messages.create({
          model: 'claude-sonnet-5-5',
          max_tokens: 8,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow();
    } finally {
      error.mockRestore();
    }
    expect(hosts[0]).toContain('gemini-4-hydrogen');
    expect(hosts[0]).not.toContain('gemini-3.8-flash');
    expect(hosts.some((href) => href.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(
      hosts.some((href) => href.includes('bedrock') && href.includes('claude-sonnet-4-6')),
    ).toBe(true);
    expect(hosts.some((href) => href.includes('claude-opus-4-6'))).toBe(false);
    expect(hosts.some((href) => href.includes('ai-gateway.vercel.sh'))).toBe(false);
  });

  it('honors BEDROCK_FAILOVER_MODEL on the fast-reply fallback', async () => {
    const sonnet = 'us.anthropic.claude-sonnet-4-6';
    const env = fastReplyRouteEnv({ ...KEYS, BEDROCK_FAILOVER_MODEL: sonnet });
    expect(resolveTaskFallback('parent_reply', env)).toMatchObject({
      provider: 'bedrock',
      model: sonnet,
    });
    const hosts: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      hosts.push(href);
      return new Response('unavailable', { status: 503 });
    }) as typeof fetch;
    const client = createFastReplyClient({
      env: { ...KEYS, BEDROCK_FAILOVER_MODEL: sonnet },
      fetch: fetchImpl,
      timeout: 200,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        client.messages.create({
          model: 'claude-sonnet-5-5',
          max_tokens: 8,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow();
    } finally {
      error.mockRestore();
    }
    expect(hosts.some((href) => href.includes(sonnet))).toBe(true);
  });

  it('lets Bedrock Sonnet finish after the fast-reply Gemini attempt times out', async () => {
    const sonnet = 'us.anthropic.claude-sonnet-4-6';
    const hosts: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      hosts.push(href);
      if (href.includes('generativelanguage.googleapis.com')) {
        return await new Promise<Response>((_, reject) => {
          const fail = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) fail();
          else init?.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 450);
        const fail = () => {
          clearTimeout(timer);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init?.signal?.aborted) fail();
        else init?.signal?.addEventListener('abort', fail, { once: true });
      });
      return new Response(
        JSON.stringify({
          id: 'msg_bedrock',
          type: 'message',
          role: 'assistant',
          model: sonnet,
          content: [{ type: 'text', text: 'Saturday swim is at 9.' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 8 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const client = createFastReplyClient({
      env: { ...KEYS, BEDROCK_FAILOVER_MODEL: sonnet },
      fetch: fetchImpl,
      timeout: 200,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const message = (await client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'swim on Saturday?' }],
      })) as { content: Array<{ type?: string; text?: string }> };
      expect(hosts.filter((href) => href.includes('generativelanguage.googleapis.com'))).toHaveLength(
        2,
      );
      expect(hosts.some((href) => href.includes(sonnet))).toBe(true);
      expect(message.content).toEqual([
        expect.objectContaining({ type: 'text', text: 'Saturday swim is at 9.' }),
      ]);
    } finally {
      error.mockRestore();
    }
  }, 8_000);

  it('fails an empty Gemini fast reply over to Bedrock Sonnet', async () => {
    const sonnet = 'us.anthropic.claude-sonnet-4-6';
    const hosts: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      hosts.push(href);
      if (href.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'msg_bedrock',
          type: 'message',
          role: 'assistant',
          model: sonnet,
          content: [{ type: 'text', text: 'Saturday swim is at 9.' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 8 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const client = createFastReplyClient({
      env: { ...KEYS, BEDROCK_FAILOVER_MODEL: sonnet },
      fetch: fetchImpl,
      timeout: 1_000,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const message = (await client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'swim on Saturday?' }],
      })) as { content: Array<{ type?: string; text?: string }> };
      expect(hosts[0]).toContain('gemini-4-hydrogen');
      expect(hosts.some((href) => href.includes(sonnet))).toBe(true);
      expect(message.content).toEqual([
        expect.objectContaining({ type: 'text', text: 'Saturday swim is at 9.' }),
      ]);
    } finally {
      error.mockRestore();
    }
  });
});
