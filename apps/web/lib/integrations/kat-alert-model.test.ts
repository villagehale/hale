import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOT_SMS_CLIENT_OPTIONS } from '~/lib/pipeline/client';
import {
  KAT_ALERT_GEMINI_MODEL,
  KAT_ALERT_ROUTE,
  createKatAlertClient,
  katAlertRouteEnv,
} from './kat-alert-model';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Kat alert model pin', () => {
  it('pins Gemini 4 hydrogen and drops a Claude or gateway route', () => {
    expect(KAT_ALERT_GEMINI_MODEL).toBe('gemini-4-hydrogen');
    expect(KAT_ALERT_ROUTE).toBe('gemini:gemini-4-hydrogen');
    const env = katAlertRouteEnv({
      GEMINI_API_KEY: 'present',
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
      MODEL_ROUTE_PARENT_REPLY: 'gateway:anthropic/claude-sonnet-5.5',
      MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-opus-4-6',
      MODEL_ROUTES: '{"parent_reply":"bedrock:claude-haiku-4-5"}',
      LLM_PROVIDER: 'bedrock',
    });
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe(KAT_ALERT_ROUTE);
    expect(env.MODEL_ROUTE_PARENT_REPLY).toBe(KAT_ALERT_ROUTE);
    expect(env.MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT).toBeUndefined();
    expect(env.MODEL_ROUTES).toBeUndefined();
    expect(env.LLM_PROVIDER).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBe('present');
  });

  it('serves a Claude lane id as Gemini 4 hydrogen and does not fail over', async () => {
    const urls: string[] = [];
    vi.stubEnv('GEMINI_API_KEY', 'AQ.test-no-network');
    vi.stubEnv('MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT', 'bedrock:claude-haiku-4-5');
    vi.stubEnv('MODEL_FALLBACK_BACKGROUND_CLASSIFY_EXTRACT', 'bedrock:claude-opus-4-6');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        urls.push(String(url));
        return new Response('unavailable', { status: 503 });
      }),
    );
    const client = createKatAlertClient(HOT_SMS_CLIENT_OPTIONS, {
      stage: 'classify_event',
      taskClass: 'background_classify_extract',
    });
    await expect(
      client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toThrow();
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => url.includes('generativelanguage.googleapis.com'))).toBe(true);
    expect(urls.every((url) => url.includes('gemini-4-hydrogen'))).toBe(true);
    expect(
      urls.some((url) => /claude|anthropic|amazonaws|ai-gateway|gemini-3\.8-flash/.test(url)),
    ).toBe(false);
  });
});
