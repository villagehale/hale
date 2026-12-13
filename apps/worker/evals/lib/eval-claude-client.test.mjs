import { describe, expect, it } from 'vitest';
import { evalClaudeClient } from './harness.mjs';

describe('evalClaudeClient', () => {
  it('refuses a live call with no gateway base URL and no Bedrock route', () => {
    expect(() => evalClaudeClient({ env: { EVAL_LLM_PROVIDER: 'anthropic' } })).toThrow(
      /no direct Anthropic client/,
    );
    expect(() => evalClaudeClient({ env: {} })).toThrow(/no direct Anthropic client/);
  });

  it('builds a Bedrock client when EVAL_LLM_PROVIDER=bedrock and no base URL is set', () => {
    const client = evalClaudeClient({
      env: {
        EVAL_LLM_PROVIDER: 'bedrock',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'test-access-key',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'test-secret-key',
      },
    });
    expect(client).toBeTruthy();
    expect(String(client.baseURL)).toContain('bedrock-runtime.us-east-1.amazonaws.com');
    expect(String(client.baseURL)).not.toContain('ai-gateway.vercel.sh');
  });
});
