import { describe, expect, it } from 'vitest';
import { usageUsd } from '../../../web/lib/testing/spend-cap.mjs';
import { PRICE } from './harness.mjs';
import { billedNeonClient, billedNeonMessage } from './harness.mjs';
import { PARENT_REPLY_MODEL, neonSpendRates } from './parent-reply-gemini.mjs';

describe('gemini-4-neon spend rates', () => {
  it('prices the speak lane id as gemini-4-neon, including thinking in output', () => {
    expect(PARENT_REPLY_MODEL).toBe('gemini-4-neon');
    expect(PRICE['gemini-4-neon']).toEqual({ input: 3, output: 15 });
    expect(neonSpendRates('claude-haiku-5-5')).toEqual({ input: 3, output: 15 });
    expect(neonSpendRates('gemini-4-neon')).toEqual({ input: 3, output: 15 });
    // 1M input + 1M output, thinking already inside output_tokens.
    expect(
      usageUsd(neonSpendRates, 'claude-haiku-5-5', {
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
      }),
    ).toBe(18);
    expect(
      usageUsd(
        neonSpendRates,
        'claude-haiku-5-5',
        billedNeonMessage({
          usage: {
            input_tokens: 800_000,
            cache_read_input_tokens: 200_000,
            output_tokens: 1_000_000,
          },
        }).usage,
      ),
    ).toBe(18);
  });

  it('folds a neon cache read into input tokens before the ledger books it', async () => {
    const client = billedNeonClient({
      messages: {
        countTokens: async () => ({ input_tokens: 1 }),
        create: async () => ({
          usage: {
            input_tokens: 800_000,
            cache_read_input_tokens: 200_000,
            output_tokens: 1_000_000,
          },
        }),
        stream: () => ({
          finalMessage: async () => ({ usage: { input_tokens: 1, output_tokens: 1 } }),
        }),
      },
    });
    const message = await client.messages.create({ model: 'claude-haiku-5-5' });
    expect(message.usage.input_tokens).toBe(1_000_000);
    expect(message.usage.cache_read_input_tokens).toBe(0);
  });
});
