import { describe, expect, it } from 'vitest';
import { evalClaudeClient, wrapEvalAnthropic } from './harness.mjs';

/** Construction only. The wrapper is what the trace guard requires; PostHog-off it returns the client. */
function tracedClient(options) {
  return wrapEvalAnthropic(evalClaudeClient(options), {
    suite: 'eval-claude-client',
    stage: 'unattributed',
  });
}

describe('evalClaudeClient', () => {
  it('refuses a live call with no gateway base URL and no Bedrock route', () => {
    expect(() => tracedClient({ env: { EVAL_LLM_PROVIDER: 'anthropic' } })).toThrow(
      /no direct Anthropic client/,
    );
    expect(() => tracedClient({ env: {} })).toThrow(/no direct Anthropic client/);
  });

  it('builds a Bedrock client when EVAL_LLM_PROVIDER=bedrock and no base URL is set', () => {
    const client = tracedClient({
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

  it('sends a Gemini model id to Gemini', async () => {
    const urls = [];
    const fetch = async (url) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const client = tracedClient({
      env: {
        EVAL_LLM_PROVIDER: 'bedrock',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'test-access-key',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'test-secret-key',
        GEMINI_API_KEY: 'AQ.test',
      },
      fetch,
    });
    await client.messages.create({
      model: 'gemini-4-hydrogen',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('generativelanguage.googleapis.com');
    expect(urls[0]).not.toContain('bedrock');
  });
});
