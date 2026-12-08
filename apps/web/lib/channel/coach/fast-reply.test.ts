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
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
};

describe('fast reply client', () => {
  it('routes the fast reply to Gemini Flash and fails over to Bedrock Haiku', () => {
    const env = fastReplyRouteEnv(KEYS);
    expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
      provider: 'gemini',
      model: FAST_REPLY_MODEL,
    });
    expect(resolveTaskFallback('parent_reply', env)).toMatchObject({
      provider: 'bedrock',
      model: FAST_REPLY_FALLBACK_MODEL,
    });
  });

  it('asks Gemini Flash first and Bedrock Haiku when Flash returns 503', async () => {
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
    expect(hosts[0]).toContain(FAST_REPLY_MODEL);
    // Runtime Bedrock still serves the Haiku generation this account can call.
    // The lane id is claude-haiku-5-5; the invoke URL is that lane's profile.
    expect(hosts[1]).toContain('bedrock-runtime');
    expect(hosts[1]).toContain('claude-haiku');
    expect(hosts.some((href) => href.includes('claude-sonnet'))).toBe(false);
  });
});
