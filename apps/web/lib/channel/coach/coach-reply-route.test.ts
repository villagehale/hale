import {
  BEDROCK_FAILOVER_MODEL,
  resolveBedrockFailoverModel,
  resolveTaskFallback,
  resolveTaskRoute,
} from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { coachReplyRouteEnv, servedParentReplyModel } from './coach-reply-route';

describe('coach parent reply route', () => {
  it('serves gemini-4-hydrogen on Preview whether or not KAT_REPLY_ENABLED is set', () => {
    const preview = { VERCEL_ENV: 'preview', GEMINI_API_KEY: 'AQ.test' };
    expect(servedParentReplyModel(preview)).toBe('gemini-4-hydrogen');
    expect(servedParentReplyModel({ ...preview, KAT_REPLY_ENABLED: 'true' })).toBe(
      'gemini-4-hydrogen',
    );
    expect(servedParentReplyModel({ ...preview, KAT_REPLY_ENABLED: 'false' })).toBe(
      'gemini-4-hydrogen',
    );
  });

  it('keeps an explicit Bedrock pin, and Gemini when no route is set', () => {
    expect(
      servedParentReplyModel({
        VERCEL_ENV: 'preview',
        GEMINI_API_KEY: 'AQ.test',
        MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-4-6',
      }),
    ).toBe('claude-sonnet-4-6');
    expect(servedParentReplyModel({ VERCEL_ENV: 'production' })).toBe('gemini-4-hydrogen');
  });

  it('fails a hydrogen miss over to Bedrock Sonnet 4.6 and leaves the route on hydrogen', () => {
    const env = coachReplyRouteEnv({ GEMINI_API_KEY: 'AQ.test' });
    expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
    });
    expect(resolveTaskFallback('parent_reply', env)).toMatchObject({
      provider: 'bedrock',
      model: BEDROCK_FAILOVER_MODEL,
    });
    expect(servedParentReplyModel(env)).toBe('gemini-4-hydrogen');
  });

  it('honors BEDROCK_FAILOVER_MODEL on the coach fallback', () => {
    const sonnet = 'us.anthropic.claude-sonnet-4-6';
    const env = coachReplyRouteEnv({
      GEMINI_API_KEY: 'AQ.test',
      BEDROCK_FAILOVER_MODEL: sonnet,
    });
    expect(resolveBedrockFailoverModel(env)).toBe(sonnet);
    expect(resolveTaskFallback('parent_reply', env)).toMatchObject({
      provider: 'bedrock',
      model: sonnet,
    });
    expect(env.MODEL_FALLBACK_PARENT_REPLY).toBe(`bedrock:${sonnet}`);
  });

  it('leaves a configured fallback alone', () => {
    const specific = {
      GEMINI_API_KEY: 'AQ.test',
      MODEL_FALLBACK_PARENT_REPLY: 'bedrock:claude-sonnet-4-6',
    };
    expect(coachReplyRouteEnv(specific)).toBe(specific);
    const fromRoutes = {
      GEMINI_API_KEY: 'AQ.test',
      MODEL_ROUTES: JSON.stringify({
        parent_reply: { fallback: 'bedrock:claude-sonnet-4-6' },
      }),
    };
    expect(coachReplyRouteEnv(fromRoutes)).toBe(fromRoutes);
    expect(resolveTaskFallback('parent_reply', fromRoutes)?.model).toBe('claude-sonnet-4-6');
  });
});
