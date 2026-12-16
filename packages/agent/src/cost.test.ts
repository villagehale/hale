import { describe, expect, it } from 'vitest';
import { agentRunCostUsd, estimateCostUsd, tryEstimateCostUsd } from './cost.js';
import { CRISIS_LINE_MODEL, DEEPSEEK_MODEL, HAIKU_MODEL, OPUS_MODEL, SONNET_MODEL } from './model.js';

/**
 * Expected values are derived from the published per-MTok rates
 * (platform.claude.com/docs/en/about-claude/pricing, read 2026-12-15), never copied
 * from what the code emits:
 *   Sonnet 4.6 $3 in / $15 out, cache read $0.30 (0.1x), 5m write $3.75, 1h write $6
 *   Opus 4.6 $5 / $25, cache read $0.50 (0.1x), 5m write $6.25, 1h write $10
 *   Haiku 4.5 $1 / $5, cache read $0.10 (0.1x), 5m write $1.25, 1h write $2
 *   One card each. A prompt over 100K tokens stays on that card.
 */

function tiers(over: Partial<Parameters<typeof estimateCostUsd>[1]> = {}) {
  return {
    inputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    ...over,
  };
}

describe('estimateCostUsd', () => {
  it('prices each tier at its published base rate', () => {
    // 50K in + 1M out: Sonnet 4.6 = 0.15 + 15; Opus 4.6 = 0.25 + 25; Haiku 4.5 = 0.05 + 5.
    const short = tiers({ inputTokens: 50_000, outputTokens: 1_000_000 });
    expect(estimateCostUsd(SONNET_MODEL, short)).toBeCloseTo(15.15, 6);
    expect(estimateCostUsd(OPUS_MODEL, short)).toBeCloseTo(25.25, 6);
    expect(estimateCostUsd(HAIKU_MODEL, short)).toBeCloseTo(5.05, 6);
    const million = tiers({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
    expect(estimateCostUsd(DEEPSEEK_MODEL, million)).toBeCloseTo(0.75, 6);
    // The crisis writer is the same Sonnet 4.6 id, so the same card.
    expect(estimateCostUsd(CRISIS_LINE_MODEL, short)).toBeCloseTo(15.15, 6);
  });

  it('keeps a Haiku 4.5 call on the one card above 100K prompt tokens', () => {
    expect(
      estimateCostUsd(HAIKU_MODEL, tiers({ inputTokens: 100_000, outputTokens: 1_000 })),
    ).toBeCloseTo(0.1 + 0.005, 9);
    expect(
      estimateCostUsd(
        HAIKU_MODEL,
        tiers({ inputTokens: 1, cacheReadTokens: 100_000, outputTokens: 1_000 }),
      ),
    ).toBeCloseTo(0.000001 + 0.01 + 0.005, 9);
  });

  it('bills cache writes at 1.25x the input rate', () => {
    // 1M cache-creation on Sonnet 4.6 = $3 * 1.25 = $3.75.
    expect(estimateCostUsd(SONNET_MODEL, tiers({ cacheCreationTokens: 1_000_000 }))).toBeCloseTo(
      3.75,
      6,
    );
  });

  it('bills 1h cache writes at 2x the input rate', () => {
    // 1M 1h cache-creation on Sonnet 4.6 = $3 * 2 = $6.
    expect(
      estimateCostUsd(
        SONNET_MODEL,
        tiers({ cacheCreationTokens: 1_000_000, cacheCreation1hTokens: 1_000_000 }),
      ),
    ).toBeCloseTo(6, 6);
  });

  it('bills cache reads at the published per-model rate', () => {
    // 50K cache-read: Sonnet 4.6 $0.30/M, Opus 4.6 $0.50/M, Haiku 4.5 $0.10/M.
    const reads = tiers({ cacheReadTokens: 50_000 });
    expect(estimateCostUsd(SONNET_MODEL, reads)).toBeCloseTo(0.015, 9);
    expect(estimateCostUsd(OPUS_MODEL, reads)).toBeCloseTo(0.025, 9);
    expect(estimateCostUsd(HAIKU_MODEL, reads)).toBeCloseTo(0.005, 9);
  });

  it('uses the Gateway cached-input rate for DeepSeek', () => {
    expect(estimateCostUsd(DEEPSEEK_MODEL, tiers({ cacheReadTokens: 1_000_000 }))).toBeCloseTo(
      0.003,
      6,
    );
  });

  it('sums all four tiers for a cached turn', () => {
    // Sonnet 4.6: 200*3 + 1024*3.75 + 5303*0.3 + 90*15 = 7380.9 / 1e6.
    const cost = estimateCostUsd(
      SONNET_MODEL,
      tiers({
        inputTokens: 200,
        cacheCreationTokens: 1024,
        cacheReadTokens: 5303,
        outputTokens: 90,
      }),
    );
    expect(cost).toBeCloseTo(0.0073809, 9);
  });

  it('throws on an unpriced model rather than guessing a rate', () => {
    expect(() => estimateCostUsd('claude-unknown-9', tiers({ inputTokens: 1 }))).toThrow(
      /no rate configured/,
    );
  });
});

describe('agentRunCostUsd', () => {
  it('splits promptTokens into its full-rate and cache-write slices', () => {
    // Same turn as above, in AgentUsage shape: promptTokens carries fresh input
    // (200) AND the cache write (1024), so only the 1024 gets the 1.25x premium.
    const cost = agentRunCostUsd(SONNET_MODEL, {
      promptTokens: 1224,
      cacheCreationTokens: 1024,
      cacheReadTokens: 5303,
      completionTokens: 90,
    });
    expect(cost).toBeCloseTo(0.0073809, 9);
  });

  it('prices the 1h slice of a loop at 2x', () => {
    // 1M 1h write on Sonnet 4.6 = $6.
    expect(
      agentRunCostUsd(SONNET_MODEL, {
        promptTokens: 1_000_000,
        cacheCreationTokens: 1_000_000,
        cacheCreation1hTokens: 1_000_000,
        cacheReadTokens: 0,
        completionTokens: 0,
      }),
    ).toBeCloseTo(6, 6);
  });
});

describe('tryEstimateCostUsd', () => {
  it('returns undefined for an unlisted model instead of throwing', () => {
    expect(tryEstimateCostUsd('not-a-model', tiers({ inputTokens: 1 }))).toBeUndefined();
    expect(tryEstimateCostUsd(SONNET_MODEL, tiers({ inputTokens: 1_000_000 }))).toBe(3);
  });
});
