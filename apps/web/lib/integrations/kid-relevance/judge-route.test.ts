import { describe, expect, it } from 'vitest';
import { KID_RELEVANCE_MODEL, KID_RELEVANCE_ROUTE, kidRelevanceJudgeEnv } from './judge-route';

describe('kid relevance judge route', () => {
  it('pins this client to Gemini 4 Carbon on GCP', () => {
    const env = kidRelevanceJudgeEnv({
      MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'bedrock:claude-haiku-4-5',
      GEMINI_API_KEY: 'present',
    });
    expect(KID_RELEVANCE_MODEL).toBe('gemini-4-carbon');
    expect(KID_RELEVANCE_ROUTE).toBe('gemini:gemini-4-carbon');
    expect(env.MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT).toBe('gemini:gemini-4-carbon');
    expect(env.GEMINI_API_KEY).toBe('present');
  });
});
