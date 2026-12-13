import { pickModel } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { servedParentReplyModel } from './coach-reply-route';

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

  it('keeps an explicit parent_reply pin, and the converse lane when nothing routes Gemini', () => {
    expect(
      servedParentReplyModel({
        VERCEL_ENV: 'preview',
        GEMINI_API_KEY: 'AQ.test',
        MODEL_ROUTE_PARENT_REPLY: 'bedrock:claude-sonnet-5-5',
      }),
    ).toBe('claude-sonnet-5-5');
    expect(servedParentReplyModel({ VERCEL_ENV: 'production' })).toBe(pickModel('converse'));
  });
});
