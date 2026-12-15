import { beforeEach, describe, expect, it } from 'vitest';
import { createRoutedClient, resetProviderCircuits } from './model-router.mjs';

beforeEach(() => {
  resetProviderCircuits();
});

async function quiet<T>(run: () => Promise<T>): Promise<T> {
  const onUnhandled = () => {};
  process.on('unhandledRejection', onUnhandled);
  try {
    return await run();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

const GEMINI_OK = {
  candidates: [{ content: { parts: [{ text: 'from-gemini' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
};

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const ENV = {
  GEMINI_API_KEY: 'AQ.test',
  BEDROCK_AWS_REGION: 'us-east-1',
  BEDROCK_AWS_ACCESS_KEY_ID: 'AKIATEST',
  BEDROCK_AWS_SECRET_ACCESS_KEY: 'secret',
  MODEL_CIRCUIT_FAILURES: '10',
};

/**
 * Prod gate 23:18 HST on 67628c14: Gemini failed (timeout or 503), the Bedrock
 * fallback answered 429, and the router sent the call back to the same failing
 * Gemini, which waited out its ~8s cap again.
 */
describe('Bedrock 429 after Gemini failed', () => {
  it('does not go back to Gemini: one short Bedrock retry, then fails the call', async () => {
    const sleeps: number[] = [];
    let gemini = 0;
    let bedrock = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 5000,
      maxRetries: 0,
      random: () => 0.999,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      env: ENV,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          if (gemini === 1) return json({ error: { message: 'unavailable' } }, 503);
          return json(GEMINI_OK, 200);
        }
        bedrock += 1;
        return json(
          { type: 'error', error: { type: 'ThrottlingException', message: 'slow down' } },
          429,
        );
      }) as typeof fetch,
    });
    await expect(
      quiet(() =>
        client.messages.create({
          model: 'claude-sonnet-5-5',
          max_tokens: 8,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ),
    ).rejects.toMatchObject({ status: 429 });
    expect(gemini).toBe(1);
    // Three Bedrock attempts from the existing backoff, plus one short retry.
    expect(bedrock).toBe(4);
    const last = sleeps[sleeps.length - 1] ?? 0;
    expect(sleeps.length).toBe(3);
    expect(last).toBeGreaterThan(0);
    expect(last).toBeLessThanOrEqual(1500);
  });

  it('a later Bedrock retry that succeeds serves the Bedrock reply', async () => {
    let gemini = 0;
    let bedrock = 0;
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      timeout: 5000,
      maxRetries: 0,
      random: () => 0,
      sleep: async () => {},
      env: ENV,
      fetch: (async (url: string | URL | Request) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.includes('generativelanguage.googleapis.com')) {
          gemini += 1;
          return json({ error: { message: 'unavailable' } }, 503);
        }
        bedrock += 1;
        if (bedrock < 4) {
          return json(
            { type: 'error', error: { type: 'ThrottlingException', message: 'slow down' } },
            429,
          );
        }
        return json(
          {
            id: 'msg_b',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'from-bedrock' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
          200,
        );
      }) as typeof fetch,
    });
    const message = (await quiet(() =>
      client.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    )) as unknown as { content: Array<{ text?: string }> };
    expect(message.content[0]?.text).toBe('from-bedrock');
    expect(gemini).toBe(1);
    expect(bedrock).toBe(4);
  });
});
