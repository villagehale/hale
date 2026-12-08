import { resolveTaskFallback, resolveTaskRoute } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  FAST_REPLY_FALLBACK_MODEL,
  FAST_REPLY_MODEL,
  createFastReplyClient,
  fastReplyRouteEnv,
} from './fast-reply';

const KEYS = {
  GEMINI_API_KEY: 'AQ.test',
  AI_GATEWAY_API_KEY: 'gw-test',
};

describe('fast reply client', () => {
  it('routes the fast reply to Gemini Flash and fails over to Gateway Haiku', () => {
    const env = fastReplyRouteEnv(KEYS);
    expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
      provider: 'gemini',
      model: FAST_REPLY_MODEL,
    });
    expect(resolveTaskFallback('parent_reply', env)).toMatchObject({
      provider: 'gateway',
      model: FAST_REPLY_FALLBACK_MODEL,
    });
  });

  it('asks Gemini Flash first and Gateway Haiku when Flash returns 503', async () => {
    const hosts: string[] = [];
    const models: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: { body?: unknown }) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      hosts.push(href);
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(raw) as { model?: string };
      if (body.model) models.push(body.model);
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
    expect(hosts[0]).toContain(FAST_REPLY_MODEL);
    expect(hosts[1]).toContain('ai-gateway.vercel.sh');
    expect(models).toContain(FAST_REPLY_FALLBACK_MODEL);
    expect(hosts.some((href) => href.includes('bedrock-runtime'))).toBe(false);
  });
});
