import { resolveTaskFallback, resolveTaskRoute } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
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
  it('routes the fast reply to the parent_reply model and fails over to Bedrock Opus 4.6', () => {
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

  it('asks the parent_reply model first and Bedrock Opus 4.6 when it returns 503', async () => {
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
    expect(hosts[1]).toContain('bedrock');
    expect(hosts[1]).toContain('claude-opus-4-6-v1');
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
    expect(hosts[1]).toContain(sonnet);
  });
});
