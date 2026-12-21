import type { AgentUsage } from './agent.js';
import {
  DEEPSEEK_MODEL,
  GEMINI_HYDROGEN_MODEL,
  HAIKU_MODEL,
  type ModelId,
  OPUS_MODEL,
  SONNET_MODEL,
} from './model.js';

/**
 * The one place a token becomes a dollar. Both processes price through here —
 * the worker's `estimateCostUsd` adapter over the raw SDK usage, and the web's
 * `agentRunCostUsd` over a finished loop — because a second copy of this
 * arithmetic drifted: the web copies dropped the cache tiers entirely and booked
 * every cached step at $0 for the loop-health $/family telemetry.
 *
 * Per-model token rates, USD per million tokens.
 * Source: platform.claude.com/docs/en/about-claude/pricing, read 2026-12-15.
 * Haiku 4.5 $1 / $5, Sonnet 4.6 $3 / $15, Opus 4.6 $5 / $25. Cache reads are the
 * usual 0.1x, 5-minute writes 1.25x, 1-hour writes 2x. None of these cards has a
 * second rate above 100K prompt tokens. {@link SONNET_MODEL} and
 * {@link CRISIS_LINE_MODEL} are the same id, so one rate covers both.
 * DeepSeek V4.1 Flash is priced from its Vercel AI Gateway model page at
 * $0.15 input / $0.60 output / $0.003 cached input per MTok.
 * Gemini 4 hydrogen is $1.50 / $7.50 per MTok (gemini-provider.mjs). Cache
 * reads and writes use the same multipliers as the Claude cards.
 * Hardcoded by design — billing accuracy is a point-in-time estimate, not a
 * live lookup; rotate these constants when public pricing changes. Keyed by
 * ModelId so a new tier in model.ts cannot ship without its rate.
 */
interface ModelRate {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

const RATES: Record<ModelId, ModelRate> = {
  [SONNET_MODEL]: { inputPerMTok: 3, outputPerMTok: 15 },
  [OPUS_MODEL]: { inputPerMTok: 5, outputPerMTok: 25 },
  [HAIKU_MODEL]: { inputPerMTok: 1, outputPerMTok: 5 },
  [DEEPSEEK_MODEL]: {
    inputPerMTok: 0.15,
    outputPerMTok: 0.6,
    cacheReadPerMTok: 0.003,
    cacheWritePerMTok: 0.15,
  },
  [GEMINI_HYDROGEN_MODEL]: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
};

const PER_MTOK = 1_000_000;

/** Prompt-cache reads bill at 0.1x the base input rate (Anthropic pricing). */
const CACHE_READ_RATE_MULTIPLIER = 0.1;

/** Writing the 5-minute prompt cache bills at 1.25x the base input rate. */
const CACHE_WRITE_RATE_MULTIPLIER = 1.25;

/** Writing the 1-hour prompt cache bills at 2x the base input rate. */
const CACHE_WRITE_1H_RATE_MULTIPLIER = 2;

/**
 * One call's tokens, split the way Anthropic bills them: fresh prompt tokens at
 * the full input rate, cache writes at 1.25x (5m) or 2x (1h), cache reads at 0.1x,
 * output at the output rate. The tiers are disjoint — a token is counted in exactly one.
 */
export interface TokenUsage {
  inputTokens: number;
  cacheCreationTokens: number;
  /** Slice of `cacheCreationTokens` written at the 1h TTL (2x). Remainder is 5m (1.25x). */
  cacheCreation1hTokens?: number;
  cacheReadTokens: number;
  outputTokens: number;
}

/** USD for one call's tokens. Throws on a model with no configured rate. */
export function estimateCostUsd(model: string, usage: TokenUsage): number {
  const rate = RATES[model as ModelId];
  if (!rate) {
    throw new Error(`estimateCostUsd: no rate configured for model '${model}'`);
  }
  const cacheReadPerMTok = rate.cacheReadPerMTok ?? rate.inputPerMTok * CACHE_READ_RATE_MULTIPLIER;
  const cacheWritePerMTok =
    rate.cacheWritePerMTok ?? rate.inputPerMTok * CACHE_WRITE_RATE_MULTIPLIER;
  const oneHour = Math.min(usage.cacheCreation1hTokens ?? 0, usage.cacheCreationTokens);
  const fiveMin = usage.cacheCreationTokens - oneHour;
  return (
    (usage.inputTokens * rate.inputPerMTok) / PER_MTOK +
    (fiveMin * cacheWritePerMTok) / PER_MTOK +
    (oneHour * rate.inputPerMTok * CACHE_WRITE_1H_RATE_MULTIPLIER) / PER_MTOK +
    (usage.cacheReadTokens * cacheReadPerMTok) / PER_MTOK +
    (usage.outputTokens * rate.outputPerMTok) / PER_MTOK
  );
}

/** USD for one call, or `undefined` when the model is not in the table.
 * Tracing uses this so an unpriced id cannot throw into a parent's turn. */
export function tryEstimateCostUsd(model: string, usage: TokenUsage): number | undefined {
  try {
    return estimateCostUsd(model, usage);
  } catch {
    return undefined;
  }
}

/** USD for a finished {@link runAgent} loop, whose `promptTokens` is the merged
 * full-rate total (fresh input + cache writes) the agent_runs row records. */
export function agentRunCostUsd(model: string, usage: AgentUsage): number {
  return estimateCostUsd(model, {
    inputTokens: usage.promptTokens - usage.cacheCreationTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    cacheCreation1hTokens: usage.cacheCreation1hTokens,
    cacheReadTokens: usage.cacheReadTokens,
    outputTokens: usage.completionTokens,
  });
}
