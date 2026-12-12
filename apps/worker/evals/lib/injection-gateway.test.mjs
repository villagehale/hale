import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capSdkClient, readLedger } from '../../../web/lib/testing/spend-cap.mjs';
import {
  GATEWAY_MESSAGES_BASE_URL,
  evalClaudeClient,
  evalGatewayOptions,
  priceRates,
  wrapEvalAnthropic,
} from './harness.mjs';

const MESSAGE = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 4, output_tokens: 1 },
};

function requestUrl(input) {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

describe('evalGatewayOptions', () => {
  it('uses the gateway for every live re-record, and throws without a key', () => {
    expect(() => evalGatewayOptions({})).toThrow(/AI_GATEWAY_API_KEY/);
    expect(evalGatewayOptions({ AI_GATEWAY_API_KEY: 'gw' })).toEqual({
      apiKey: 'gw',
      baseURL: GATEWAY_MESSAGES_BASE_URL,
    });
    expect(evalGatewayOptions({ EVAL_LLM_PROVIDER: 'bedrock', AI_GATEWAY_API_KEY: 'gw' })).toEqual({
      apiKey: 'gw',
      baseURL: GATEWAY_MESSAGES_BASE_URL,
    });
    expect(evalGatewayOptions({ EVAL_LLM_PROVIDER: 'gateway', VERCEL_KEY: 'vercel' }).apiKey).toBe(
      'vercel',
    );
    expect(evalGatewayOptions({ EVAL_LLM_PROVIDER: 'gateway', JEV_KEY: 'jev' }).apiKey).toBe('jev');
    expect(
      evalGatewayOptions({
        EVAL_LLM_PROVIDER: 'gateway',
        AI_GATEWAY_API_KEY: 'gw',
        VERCEL_KEY: 'vercel',
      }).apiKey,
    ).toBe('gw');
    expect(() => evalGatewayOptions({ EVAL_LLM_PROVIDER: 'gateway' })).toThrow(
      /AI_GATEWAY_API_KEY/,
    );
  });
});

describe('injection gateway spend cap', () => {
  let dir;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('estimates a missing count_tokens route and still makes the capped call', async () => {
    dir = mkdtempSync(join(tmpdir(), 'injection-gateway-'));
    vi.stubEnv('HALE_SPEND_LEDGER', join(dir, 'ledger.json'));
    vi.stubEnv('HALE_MAX_USD', '1');
    const seen = [];
    const env = { EVAL_LLM_PROVIDER: 'gateway', AI_GATEWAY_API_KEY: 'gw' };
    const client = capSdkClient(
      wrapEvalAnthropic(
        evalClaudeClient({
          ...evalGatewayOptions(env),
          env,
          timeout: 1000,
          maxRetries: 0,
          fetch: async (input) => {
            const url = requestUrl(input);
            seen.push(url);
            if (url.includes('count_tokens')) {
              return new Response(JSON.stringify({ error: { message: 'not found' } }), {
                status: 404,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify(MESSAGE), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        }),
        { suite: 'injection', stage: 'unattributed' },
      ),
      { rates: priceRates },
    );
    const request = {
      model: 'deepseek/deepseek-v4-flash',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    };
    await expect(
      client.messages.create({ ...request, model: 'claude-haiku-5-5' }),
    ).rejects.toThrow(/AI Gateway/);
    expect(seen).toEqual([]);
    const reply = await client.messages.create(request);
    expect(reply.content).toEqual(MESSAGE.content);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain(`${GATEWAY_MESSAGES_BASE_URL}/`);
    expect(seen[0]).toContain('count_tokens');
    expect(seen[1]).toContain(`${GATEWAY_MESSAGES_BASE_URL}/`);
    expect(seen[1]).not.toContain('count_tokens');
    expect(seen.some((url) => url.includes('api.anthropic.com'))).toBe(false);
    expect(readLedger().calls).toBe(1);
    expect(readLedger().refused).toBe(1);
  });
});
