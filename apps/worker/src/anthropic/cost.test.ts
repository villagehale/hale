import { describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { estimateCostUsd } from './cost.js';
import { HAIKU_MODEL, SONNET_MODEL } from './client.js';

function usage(input: number, output: number): Anthropic.Usage {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
    server_tool_use: null,
  };
}

describe('estimateCostUsd', () => {
  // Expected values derived from the published rates (pricing page, 2026-12-15), NOT
  // from code output.
  // Sonnet 4.6 = $3/MTok in, $15/MTok out. 1M in + 1M out = $3 + $15 = $18.
  it('prices Sonnet 4.6 at $3 in / $15 out per MTok', () => {
    expect(estimateCostUsd(SONNET_MODEL, usage(1_000_000, 1_000_000))).toBeCloseTo(18, 6);
  });

  // Haiku 4.5 = $1/MTok in, $5/MTok out. 50k in + 200k out = $0.05 + $1 = $1.05.
  it('prices Haiku 4.5 at $1 in / $5 out per MTok', () => {
    expect(estimateCostUsd(HAIKU_MODEL, usage(50_000, 200_000))).toBeCloseTo(1.05, 6);
  });

  it('prices cache-creation tokens at 1.25x the input rate', () => {
    const u = usage(1_000_000, 0);
    u.cache_creation_input_tokens = 1_000_000;
    // 1M fresh @ $3/MTok + 1M cache-write @ $3 * 1.25 = $3 + $3.75 = $6.75.
    expect(estimateCostUsd(SONNET_MODEL, u)).toBeCloseTo(6.75, 6);
  });

  it('prices Sonnet 4.6 cache reads at the published $0.30/MTok', () => {
    const u = usage(0, 0);
    u.cache_read_input_tokens = 1_000_000;
    expect(estimateCostUsd(SONNET_MODEL, u)).toBeCloseTo(0.3, 6);
  });

  it('throws on an unpriced model rather than guessing a rate', () => {
    expect(() => estimateCostUsd('claude-unknown-9', usage(1, 1))).toThrow(/no rate configured/);
  });
});
