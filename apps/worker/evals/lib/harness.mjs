// Shared eval primitives for the VIL-143 launch evals (cost+accuracy curve and
// model-per-role matrix). These mirror the patterns the existing single-agent
// evals (run-eval / run-drafter-eval / run-agent-eval) each inline: a
// content-addressed response cache, a lazily-constructed Anthropic client that is
// NEVER built in --cached-only mode, a cached LLM-as-judge, model ids read live
// from the single sources of truth, and a USD cost accumulator. They live in one
// module here because three new runners share them — extracting once beats a third
// copy-paste (CLAUDE.md Simplicity First).
//
// Rule #8: no LLM mocking. The judge and every agent call hit real Claude once,
// then replay from cache. A --cached-only miss FAILS LOUDLY (exit 1) so CI can
// never silently spend.

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  createClaudeClient,
  estimateInputTokens,
  graderSymbol,
  resolveLlmProvider,
} from '../../../../packages/agent/src/claude-provider.mjs';
import { geminiModelForJudge } from '../../../../packages/agent/src/gemini-grader.mjs';

// Not a live key. Cached replays still ask modelConfigured(), which skips the
// replay client when GEMINI_API_KEY is unset ("the lane never called its model").
if (process.argv.includes('--cached-only')) {
  process.env.GEMINI_API_KEY ||= 'AQ.cached-only-replay';
}
import {
  createRoutedClient,
  resolveTaskFallback,
  resolveTaskRoute,
} from '../../../../packages/agent/src/model-router.mjs';
import { canonicalEvalUserContent } from '../../../../packages/agent/src/prompt-prefix.mjs';
import {
  cacheAwareWorstUsd,
  capEnabled,
  capSdkClient,
  cappedCall,
  installSpendCap,
  isEstimate,
  readLedger,
} from '../../../web/lib/testing/spend-cap.mjs';
import { reportEvalGeneration, wrapEvalAnthropic } from './eval-llm-trace.mjs';
export { reportEvalGeneration, wrapEvalAnthropic };

const HERE = dirname(fileURLToPath(import.meta.url));
import { GENERAL_REFERENCE_TEXTS, renderReferenceTexts } from './judge-references.mjs';
export { GENERAL_REFERENCE_TEXTS, renderReferenceTexts };
export const WORKER_ROOT = join(HERE, '..', '..');
export const REPO_ROOT = join(WORKER_ROOT, '..', '..');
export const CACHE_DIR = join(HERE, '..', 'cache');
const MODEL_TS = join(REPO_ROOT, 'packages', 'agent', 'src', 'model.ts');
const CONTEXT_TS = join(REPO_ROOT, 'apps', 'web', 'lib', 'coach', 'context.ts');

// List prices, USD per 1M tokens. Source: platform.claude.com/docs/en/about-claude/pricing
// (read 2026-10-11). Haiku 5.5 is the ≤100K-token prompt card; no eval prompt is longer.
export const PRICE = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0 },
  'claude-sonnet-5': { input: 3.0, output: 15.0 },
  'claude-sonnet-5.5': { input: 2.0, output: 10.0 },
  'claude-sonnet-5-5': { input: 2.0, output: 10.0 },
  // Gateway ids for the same cards. The parent-reply failover speaks
  // anthropic/claude-sonnet-5.5; the spend cap has to price that id.
  'anthropic/claude-haiku-5.5': { input: 0.1, output: 0.5 },
  'anthropic/claude-sonnet-5.5': { input: 2.0, output: 10.0 },
  'anthropic/claude-opus-5.5': { input: 4.0, output: 20.0 },
  'claude-opus-4-8': { input: 15.0, output: 75.0 },
  // Opus 5, matching packages/agent/src/cost.ts (the runtime's own LIST table). It was
  // MISSING while the deep synthesis lane was already spending on it, and `totalUsd`
  // skipped what it could not price — so a live eval run reported $0.0000 and looked
  // free. An unpriced model is now loud (see below) rather than costless.
  'claude-opus-5': { input: 5.0, output: 25.0 },
  'claude-opus-5.5': { input: 4.0, output: 20.0 },
  'claude-opus-5-5': { input: 4.0, output: 20.0 },
  'deepseek/deepseek-v4.1-flash': { input: 0.15, output: 0.6 },
  'google/gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'google/gemini-3.8-flash': { input: 0.75, output: 3.75 },
  // Gemini API paid cards, prompts at or under 200k tokens, read 2026-12-04.
  // ai.google.dev pricing: Flash $0.75 / $3.75 through 2026-12-31. Pro $2 / $12
  // is the 3.1 Pro Preview short-prompt card, which gemini-pro-latest tracks.
  // Over 200k tokens Pro is $4 / $18. gemini-3.5-flash is live and unpriced here.
  'gemini-3.8-flash': { input: 0.75, output: 3.75 },
  'gemini-flash-latest': { input: 0.75, output: 3.75 },
  'gemini-pro-latest': { input: 2.0, output: 12.0 },
  'gemini-3.1-pro-preview': { input: 2.0, output: 12.0 },
  // Gemini 4 codenames, AI Gateway list prices read 2026-12-06 (same as the Gemini API
  // card): carbon and argon are the strongest tier, hydrogen the fast one.
  'gemini-4-carbon': { input: 4.0, output: 20.0 },
  'gemini-4-argon': { input: 4.0, output: 20.0 },
  'gemini-4-neon': { input: 3.0, output: 15.0 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  // AI Gateway list prices read 2026-12-06 for the env-only gateway: lane options.
  'deepseek/deepseek-v4-flash': { input: 0.13, output: 0.26 },
  'deepseek/deepseek-v4-pro': { input: 1.32, output: 3.96 },
  'zai/glm-5.3-flash': { input: 0.15, output: 0.5 },
  'openai/gpt-5.4-nano': { input: 0.2, output: 1.25 },
  'openai/gpt-5.6-luna': { input: 0.2, output: 1.2 },
  'openai/gpt-6-luna': { input: 0.1, output: 0.5 },
  'openai/gpt-6-sol': { input: 2.0, output: 10.0 },
  'openai/gpt-6.1-sol': { input: 2.0, output: 10.0 },
};

// --- single sources of truth ------------------------------------------------
// Model ids come from packages/agent/src/model.ts, where the codebase centralizes
// them. Reading them rather than hardcoding means a model bump can't silently
// desync the eval.

export async function readModelIds() {
  const src = await readFile(MODEL_TS, 'utf8');
  const grab = (name) => {
    const m = src.match(new RegExp(`${name}\\s*=\\s*'([^']+)'`));
    if (!m) throw new Error(`could not parse ${name} from ${MODEL_TS}`);
    return m[1];
  };
  return {
    haiku: grab('HAIKU_MODEL'),
    sonnet: grab('SONNET_MODEL'),
    opus: grab('OPUS_MODEL'),
    judge: grab('JUDGE_MODEL'),
  };
}

let agentModule;

/**
 * @hale/agent as production loads it (the built package, which CI builds before the eval
 * job) — the same seam runtime sends through. Loaded only for a live call, so a
 * --cached-only run never imports it. Not a second `tsImport` of the source: a suite that
 * has already tsImported the web runtime (coach-channel) hangs the tsx loader on it.
 */
export async function loadAgent() {
  agentModule ??= await import('@hale/agent');
  return agentModule;
}

// The bounded memory_slice limits the live coach actually applies, read straight
// from apps/web/lib/coach/context.ts so the eval's "bounded" arm matches prod and
// a limit change re-keys the cache.
export async function readMemoryLimits() {
  const src = await readFile(CONTEXT_TS, 'utf8');
  const fact = src.match(/RELEVANT_FACT_LIMIT\s*=\s*(\d+)/);
  const ep = src.match(/RECENT_EPISODE_LIMIT\s*=\s*(\d+)/);
  if (!fact || !ep) {
    throw new Error(`could not parse memory limits from ${CONTEXT_TS}`);
  }
  return { factLimit: Number(fact[1]), episodeLimit: Number(ep[1]) };
}

/**
 * WHICH MODEL GRADES.
 *
 * `'haiku'` is the default and stays the default: most rubrics in this directory are
 * short, and a cheap judge run over a small corpus is the point of the harness.
 *
 * `'sonnet'` (the name predates the 5.5 move) is for the rubrics that have outgrown it.
 * Measured 2026-08-25 on the activity suites, whose rubric runs to about four thousand
 * characters: Haiku marked a message down for things the rubric states IN SO MANY WORDS
 * are correct — not a harsh reading, the grader not holding the instructions.
 *
 * It reads JUDGE_MODEL, which is NOT the Sonnet tier: these suites run their SUBJECT on
 * Sonnet, and a model grading its own output is not a second opinion. Read out of
 * packages/agent's model.ts rather than pinned here, so a re-tier moves the evals with
 * production instead of leaving them grading against a retired id.
 */
export async function readJudgeModel(tier = 'haiku', env = process.env) {
  const route = resolveTaskRoute('eval_grader', env, 'eval');
  // The code default is Gemini for production calls. A cached judge is keyed on
  // the historical id, so that default must not re-key a replay. An explicit
  // grader route still replaces it.
  const explicit = route.source !== 'default';
  if (explicit && route.provider === 'gemini' && route.model) return route.model;
  if (explicit && route.provider !== 'gemini' && route.model) return route.model;
  const src = await readFile(MODEL_TS, 'utf8');
  const symbol = graderSymbol(tier, env);
  const m = src.match(new RegExp(`${symbol}\\s*=\\s*'([^']+)'`));
  if (!m) throw new Error(`could not parse ${symbol} from ${MODEL_TS}`);
  if (explicit && route.provider === 'gemini') return geminiModelForJudge(m[1], env);
  return m[1];
}

/**
 * The grader env for the suites that Haiku judged: Gemini Flash is their default judge
 * (VIL-952; 95% pass-agreement with the Haiku judge on 86 recorded cases, no false pass).
 * An explicit grader route (MODEL_ROUTE_EVAL_GRADER, MODEL_ROUTES, EVAL_GRADER_PROVIDER,
 * EVAL_LLM_PROVIDER, LLM_PROVIDER) still wins. Direct Anthropic is rejected.
 * Opus-judged suites do not call this: they keep the Claude judge and their cache keys.
 */
export function flashJudgeEnv(env = process.env) {
  if (resolveTaskRoute('eval_grader', env, 'eval').source !== 'default') return env;
  return { ...env, EVAL_GRADER_PROVIDER: 'gemini' };
}

// --- content-addressed cache ------------------------------------------------
// Key = sha256(tag + "\n" + canonical request). Any change to a model id, a
// prompt/skill, or a fixture input mints a new key, so a stale answer is never
// reused; a cache hit makes zero API calls.

/**
 * The messages with every message-level `cache_control` removed, for hashing (VIL-430).
 * The agent loop puts a rolling breakpoint on its newest tool-result block; that marker
 * changes the bill, not the question, so it must not change a replay key. Lossless:
 * tool-result and other message blocks carry no `cache_control` of their own. System
 * blocks are NOT touched here, so keys that already hash a cached system stay put.
 */
export function withoutMessageCacheMarkers(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (!Array.isArray(message?.content)) return message;
    if (!message.content.some((block) => block && 'cache_control' in block)) return message;
    return {
      ...message,
      content: message.content.map((block) => {
        if (!block || !('cache_control' in block)) return block;
        const { cache_control: _marker, ...rest } = block;
        return rest;
      }),
    };
  });
}

/**
 * Replay-key messages. Cache markers are stripped, and friend-voice JSON is rewritten
 * to the insertion order the recordings hashed. Gemini send order is applied later,
 * on the wire, so an ordering-only change does not move a key.
 */
export function canonicalEvalMessages(messages) {
  const unmarked = withoutMessageCacheMarkers(messages);
  if (!Array.isArray(unmarked)) return unmarked;
  return unmarked.map((message) => {
    if (typeof message?.content === 'string') {
      const content = canonicalEvalUserContent(message.content);
      return content === message.content ? message : { ...message, content };
    }
    if (!Array.isArray(message?.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      if (block?.type !== 'text' || typeof block.text !== 'string') return block;
      const text = canonicalEvalUserContent(block.text);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    });
    return changed ? { ...message, content } : message;
  });
}

/**
 * A canonical request with every cache_control TTL dropped, for hashing (VIL-674).
 * `{type:'ephemeral', ttl:'1h'}` and `{type:'ephemeral'}` ask the model the same
 * question; the TTL changes the bill and how long the prefix is kept, not the answer.
 * So #1222's 1h TTL must not move a replay key: a 1h marker hashes as the 5m one did.
 */
export function withoutCacheTtl(payload) {
  return String(payload).replaceAll(
    '"cache_control":{"type":"ephemeral","ttl":"1h"}',
    '"cache_control":{"type":"ephemeral"}',
  );
}

export function cacheKey(tag, payload) {
  return createHash('sha256')
    .update(`${tag}\n${withoutCacheTtl(payload)}`)
    .digest('hex');
}

/**
 * Canonical agent request for the replay key.
 *
 * `prompt` is the skill text the turn was built from, kept as its own field. Hashing
 * only `system` misses a block that is just a cache marker: the marker does not change
 * when the tone does, and the old recording replays.
 */
export function agentCacheMaterial(request, prompt) {
  return JSON.stringify({
    model: request.model,
    system: request.system,
    tools: request.tools,
    messages: canonicalEvalMessages(request.messages),
    max_tokens: request.max_tokens,
    thinking: request.thinking,
    output_config: request.output_config,
    prompt,
  });
}

export async function cacheGet(key) {
  const path = join(CACHE_DIR, `${key}.json`);
  if (!existsSync(path)) return undefined;
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function cachePut(key, value) {
  // An estimate round answers with stand-ins; none of them may become a recording.
  if (isEstimate()) return;
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(join(CACHE_DIR, `${key}.json`), JSON.stringify(value, null, 2));
}

// --- cost accumulator -------------------------------------------------------

const LIVE_COSTS = [];

export function makeCost() {
  const cost = { liveCalls: 0, byModel: {}, bySite: {} };
  LIVE_COSTS.push(cost);
  return cost;
}

export function cacheHitRate(usage) {
  const read = usage?.cache_read_input_tokens ?? 0;
  const create = usage?.cache_creation_input_tokens ?? 0;
  const input = usage?.input_tokens ?? 0;
  const denom = read + create + input;
  return denom === 0 ? null : read / denom;
}

export function noteUsage(cost, model, usage, site) {
  cost.liveCalls += 1;
  if (!cost.byModel[model]) {
    cost.byModel[model] = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, freshInput: 0 };
  }
  const bucket = cost.byModel[model];
  const fresh = usage.input_tokens ?? 0;
  const create = usage.cache_creation_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  bucket.input += fresh + create;
  bucket.output += usage.output_tokens;
  bucket.freshInput += fresh;
  bucket.cacheRead += read;
  bucket.cacheCreation += create;
  if (!cost.bySite) cost.bySite = {};
  const siteKey = site ?? model;
  if (!cost.bySite[siteKey]) {
    cost.bySite[siteKey] = { cacheRead: 0, cacheCreation: 0, freshInput: 0 };
  }
  const siteBucket = cost.bySite[siteKey];
  siteBucket.freshInput += fresh;
  siteBucket.cacheRead += read;
  siteBucket.cacheCreation += create;
}

export function formatCacheHitRates(cost) {
  const sites = cost?.bySite ?? {};
  const lines = [];
  for (const [site, b] of Object.entries(sites)) {
    const denom = b.cacheRead + b.cacheCreation + b.freshInput;
    const rate = denom === 0 ? null : b.cacheRead / denom;
    lines.push(
      `cache hit | site=${site} read=${b.cacheRead} create=${b.cacheCreation} input=${b.freshInput} rate=${rate === null ? 'n/a' : rate.toFixed(4)}`,
    );
  }
  return lines;
}

if (!globalThis.__haleCacheHitExit) {
  globalThis.__haleCacheHitExit = true;
  process.on('exit', () => {
    const seen = new Set();
    for (const cost of LIVE_COSTS) {
      if (seen.has(cost) || !cost.liveCalls) continue;
      seen.add(cost);
      for (const line of formatCacheHitRates(cost)) console.info(line);
    }
  });
}

/** Per-MTok list rates for the spend cap. An unpriced model refuses the call. */
export function priceRates(model) {
  const p = PRICE[model];
  if (!p) throw new Error(`spend-cap: no price for ${model}; refusing the call`);
  return p;
}

export function totalUsd(cost) {
  let usd = 0;
  for (const [model, b] of Object.entries(cost.byModel)) {
    const p = PRICE[model];
    if (!p) {
      // NEVER SILENTLY FREE. A model missing from the table used to contribute nothing,
      // so a suite that had moved to a new tier reported a spend of zero while billing
      // normally — the one number an operator reads to decide whether a corpus is
      // affordable, saying the opposite of the truth (rule #11).
      console.warn(
        `eval harness: no price for ${model} (${b.input} in / ${b.output} out tokens) - add it to PRICE; this run's spend is UNDERSTATED`,
      );
      continue;
    }
    usd += (b.input / 1e6) * p.input + (b.output / 1e6) * p.output;
  }
  return usd;
}

const EVAL_LATENCIES = new Map();

export function noteLatency(model, latencyMs) {
  if (!process.env.EVAL_PRINT_TELEMETRY || !Number.isFinite(latencyMs)) return;
  const values = EVAL_LATENCIES.get(model) ?? [];
  values.push(latencyMs);
  EVAL_LATENCIES.set(model, values);
}

if (process.env.EVAL_PRINT_TELEMETRY) {
  process.on('exit', () => {
    for (const [model, values] of EVAL_LATENCIES) {
      const sorted = [...values].sort((a, b) => a - b);
      const percentile = (q) => sorted[Math.ceil(q * sorted.length) - 1];
      console.info(
        `eval latency | model=${model} calls=${values.length} p50=${percentile(0.5)}ms p95=${percentile(0.95)}ms`,
      );
    }
  });
}

// --- lazy client (never built in --cached-only) -----------------------------

/** Prints the ceiling once, before any live call. With neither source set, the cap stays off. */
export function installEvalSpendCap() {
  // --dry projects against a REAL ledger or not at all: with no HALE_SPEND_LEDGER it
  // refuses, rather than quietly reading installSpendCap's /tmp default (an empty ledger
  // that would understate what has been spent).
  if (
    isDryRun() &&
    (!process.env.HALE_SPEND_LEDGER || process.env.HALE_EVAL_LEDGER_DEFAULTED === '1')
  ) {
    throw new Error('eval --dry: no ledger path (HALE_SPEND_LEDGER); refusing to run');
  }
  // installSpendCap quietly defaults the ledger to /tmp; remember that it was not chosen,
  // so the live-call guard below still refuses.
  if (!process.env.HALE_SPEND_LEDGER) process.env.HALE_EVAL_LEDGER_DEFAULTED = '1';
  const cap = installSpendCap(process.argv);
  if (cap !== null) {
    const ledger = readLedger();
    console.info(
      `spend cap $${cap.toFixed(4)} | already spent $${ledger.spentUsd.toFixed(4)} | ${process.env.HALE_SPEND_LEDGER}`,
    );
  }
  return cap;
}

// --- mandatory spend guard + --dry ------------------------------------------
// EVERY live call passes requireSpendGuard first. No ledger path or no --max-usd/HALE_MAX_USD
// means the call is refused BEFORE a client is built or a socket opened — a "does the file
// load" check can never bill. --dry (or HALE_EVAL_DRY=1) makes no network call at all: the
// client is a stub that throws on any use, so a dry run that needs the network fails loudly.

export function isDryRun(argv = process.argv, env = process.env) {
  return argv.includes('--dry') || env.HALE_EVAL_DRY === '1';
}

export function requireSpendGuard(tag = 'eval') {
  if (isDryRun()) {
    throw new Error(`eval --dry: refusing live call ${tag}; dry mode makes no network calls`);
  }
  const ledger = process.env.HALE_SPEND_LEDGER;
  if (!ledger || process.env.HALE_EVAL_LEDGER_DEFAULTED === '1') {
    throw new Error(`spend-guard: no ledger path (HALE_SPEND_LEDGER); refusing live call ${tag}`);
  }
}

/**
 * Input tokens of a request, estimated OFFLINE for --dry (the live guard counts them with
 * countTokens, which is a network call). A rough heuristic, NOT a bound: one token per 3
 * UTF-8 bytes of the JSON-serialised request. It is NOT guaranteed to be at or above the
 * live count (JSON escaping inflates CJK text, while the API also adds tokens of its own
 * for tool definitions and formatting), so the live guard's countTokens figure is the one
 * that decides when the client can count. When it cannot, the spend cap uses this same
 * heuristic rather than skipping the call.
 */
export function estimateInputTokensOffline(request) {
  return estimateInputTokens(request);
}

/** A client that fails loudly on any use: what --dry hands out instead of a real one. */
export function dryClient(tag = 'eval') {
  const refuse = () => {
    throw new Error(`eval --dry: attempted network call (${tag}); dry mode makes none`);
  };
  return {
    messages: { create: refuse, countTokens: refuse, stream: refuse },
  };
}

/** True when `importMetaUrl` is the script node was started with (not an import). */
export function isMain(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

/**
 * Eval Claude client. EVAL_LLM_PROVIDER wins over LLM_PROVIDER so a grader run
 * can move to Bedrock while production stays on Anthropic. A baseURL stays on
 * the Anthropic SDK (the Gateway).
 */
export const DIRECT_ANTHROPIC_PROD_ONLY_ERROR =
  'eval: direct Anthropic is Prod-only (VIL-952). Route evals to Gemini (MODEL_ROUTE_<CLASS>=gemini:<id>) or Bedrock (EVAL_LLM_PROVIDER=bedrock).';

/** Evals, grading and Preview never spend on direct Anthropic; only Prod holds that key. */
export function assertNotDirectAnthropic(env = process.env, scope = 'eval') {
  if (env.VERCEL_ENV === 'production') return;
  try {
    if (resolveLlmProvider(env, scope) === 'anthropic') {
      throw new Error(DIRECT_ANTHROPIC_PROD_ONLY_ERROR);
    }
  } catch (err) {
    if (err?.code === 'anthropic_retired') throw new Error(DIRECT_ANTHROPIC_PROD_ONLY_ERROR);
    throw err;
  }
}

export function evalClaudeClient(options = {}) {
  // Live re-records go through Bedrock (EVAL_LLM_PROVIDER=bedrock, no baseURL)
  // or the gateway (a baseURL). An empty options object used to fall through
  // to the direct Anthropic key. That path stays closed.
  const env = options.env ?? process.env;
  let bedrock = false;
  if (!options.baseURL) {
    try {
      bedrock = resolveLlmProvider(env, 'eval') === 'bedrock';
    } catch {
      bedrock = false;
    }
  }
  if (!options.baseURL && !bedrock) {
    throw new Error(
      'eval: live calls go through Bedrock (EVAL_LLM_PROVIDER=bedrock) or the gateway (evalGatewayOptions()). There is no direct Anthropic client.',
    );
  }
  return createClaudeClient({
    ...(bedrock ? {} : { apiKey: options.apiKey ?? env.ANTHROPIC_API_KEY }),
    fetch: options.fetch,
    baseURL: options.baseURL,
    timeout: options.timeout,
    maxRetries: options.maxRetries,
    scope: 'eval',
    env,
  });
}

export const GATEWAY_MESSAGES_BASE_URL = 'https://ai-gateway.vercel.sh';

/** The key evalSubjectClient and EVAL_LLM_PROVIDER=gateway both send. */
export function gatewayApiKey(env = process.env) {
  const value = env.AI_GATEWAY_API_KEY ?? env.VERCEL_KEY ?? env.JEV_KEY;
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * Live-client options. The gateway is the only path. A cached replay never
 * builds the client. Resolved when the client is built, not when the runner loads.
 */
export function evalGatewayOptions(env = process.env) {
  const apiKey = gatewayApiKey(env);
  if (!apiKey) throw new Error('Set AI_GATEWAY_API_KEY, VERCEL_KEY, or JEV_KEY');
  return { apiKey, baseURL: GATEWAY_MESSAGES_BASE_URL };
}

export function lazyAnthropic(tag = 'eval', clientOptions = {}) {
  let client;
  const resolve = () => (typeof clientOptions === 'function' ? clientOptions() : clientOptions);
  return () => {
    if (isDryRun()) return dryClient(tag);
    requireSpendGuard(tag);
    client ??= wrapEvalAnthropic(
      evalClaudeClient({
        // Native fetch: the SDK's bundled fetch shim breaks on this box's egress proxy.
        fetch: globalThis.fetch,
        ...resolve(),
      }),
      { suite: tag, stage: 'unattributed' },
    );
    return capSdkClient(client, { rates: priceRates, tag });
  };
}

/** Prod parent reply. Eval recording uses this Gemini id, never gemini-3.8-flash. */
export const EVAL_GEMINI_RECORD_MODEL = 'gemini-4-neon';

export function evalGeminiRouteEnabled(env = process.env) {
  return env.EVAL_SUBJECT_ROUTE === 'gemini';
}

function assertEvalGeminiModel(model) {
  if (typeof model !== 'string' || model.length === 0 || model.includes('gemini-3.8-flash')) {
    throw new Error(`eval: refusing Gemini model ${JSON.stringify(model)}`);
  }
}

/**
 * EVAL_SUBJECT_ROUTE=gemini. A live cache miss is answered on Gemini. The
 * request, and so the cache key, keeps the lane's Claude id. Failover stays
 * off. Judges record on the same Gemini id. --dry and --cached-only never
 * build a client.
 */
export function lazyGeminiRoutedEval(suite, { judgeModel = null } = {}) {
  const built = new Map();
  const lazy = (stage, taskClass, scope, routeName) => {
    const existing = built.get(stage);
    if (existing) return existing;
    if (isDryRun()) {
      const dry = dryClient(suite);
      built.set(stage, dry);
      return dry;
    }
    requireSpendGuard(`${suite}:${stage}`);
    const apiKey =
      (process.env.GEMINI_API_KEY ?? '').trim() ||
      (process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? '').trim();
    if (!apiKey) throw new Error(`${suite}: GEMINI_API_KEY is not set`);
    const model = EVAL_GEMINI_RECORD_MODEL;
    assertEvalGeminiModel(model);
    const env = { ...process.env, GEMINI_API_KEY: apiKey };
    for (const key of Object.keys(env)) {
      if (key.startsWith('MODEL_FALLBACK_') || key === 'MODEL_ROUTES' || key === 'LLM_PROVIDER') {
        delete env[key];
      }
    }
    env[routeName] = `gemini:${model}`;
    const client = capSdkClient(
      wrapEvalAnthropic(
        createRoutedClient({
          taskClass,
          scope,
          fetch: globalThis.fetch,
          failover: false,
          env,
        }),
        { suite, stage },
      ),
      { rates: priceRates, tag: `${suite}:${stage}` },
    );
    built.set(stage, client);
    return client;
  };
  const pick = (request) =>
    judgeModel && request?.model === judgeModel
      ? lazy('gemini-judge', 'eval_grader', 'eval', 'MODEL_ROUTE_EVAL_GRADER')
      : lazy('gemini-reply', 'parent_reply', 'runtime', 'MODEL_ROUTE_PARENT_REPLY');
  return () => ({
    messages: {
      countTokens: (request, options) => pick(request).messages.countTokens(request, options),
      create: (request, options) => pick(request).messages.create(request, options),
      stream: (request, options) => pick(request).messages.stream(request, options),
    },
  });
}

let gatewayAnthropic;

/** Anthropic-compatible Gateway client for eval subjects only. Judges keep their
 * normal Anthropic client so a candidate never grades itself. */
export function evalSubjectClient(getCurrentClient) {
  if (!process.env.EVAL_GATEWAY_MODEL) return getCurrentClient();
  if (isDryRun()) return dryClient('gateway');
  requireSpendGuard('gateway');
  const apiKey = gatewayApiKey();
  if (!apiKey) throw new Error('Set AI_GATEWAY_API_KEY, VERCEL_KEY, or JEV_KEY');
  gatewayAnthropic ??= wrapEvalAnthropic(
    evalClaudeClient({
      apiKey,
      baseURL: GATEWAY_MESSAGES_BASE_URL,
    }),
    { suite: 'gateway', stage: 'unattributed' },
  );
  return capSdkClient(gatewayAnthropic, { rates: gatewayRates, tag: 'gateway' });
}

/** Gateway model ids are not on the Claude card. An unknown id is priced at the Opus ceiling. */
function gatewayRates(model) {
  return PRICE[model] ?? { input: 15, output: 75 };
}

/** Replace only the subject model. The Gateway's Anthropic-compatible API maps
 * `thinking: disabled`; without it DeepSeek can spend the whole short-copy budget
 * reasoning and return no text. `output_config` remains Claude-specific. */
export function evalSubjectRequest(params) {
  if (!process.env.EVAL_GATEWAY_MODEL) return params;
  const { output_config: _outputConfig, ...request } = params;
  return {
    ...request,
    model: process.env.EVAL_GATEWAY_MODEL,
    thinking: { type: 'disabled' },
  };
}

const SONNET_55_IDS = new Set(['claude-sonnet-5-5', 'claude-sonnet-5.5']);
const OPUS_55_IDS = new Set(['claude-opus-5-5', 'claude-opus-5.5']);

/** Normalize only the breaking request-shape changes of the current Claude 5.5
 * candidates. This is eval-only: production lane routing remains untouched. */
export function evalAnthropicRequest(params, model = params.model) {
  if (!SONNET_55_IDS.has(model) && !OPUS_55_IDS.has(model)) {
    return model === params.model ? params : { ...params, model };
  }

  if (OPUS_55_IDS.has(model) && params.thinking?.type === 'disabled') {
    throw new Error('Claude Opus 5.5 requires adaptive thinking; disabled is not supported');
  }

  const forcedTool = ['tool', 'any'].includes(params.tool_choice?.type);
  return {
    ...params,
    model,
    ...(SONNET_55_IDS.has(model) && params.thinking?.type === 'disabled'
      ? { thinking: { type: 'between_tools' } }
      : {}),
    ...(forcedTool ? { tool_choice: { type: 'auto' } } : {}),
  };
}

export function evalRunTag(tag) {
  return process.env.EVAL_RUN_ID ? `${tag}:run:${process.env.EVAL_RUN_ID}` : tag;
}

function failCachedMiss(tag, key) {
  console.error(
    `cache miss in --cached-only mode (${tag}, key ${key}). Re-run live (with --env-file) to populate, then commit the cache.`,
  );
  process.exit(1);
}

// --- cached one-shot structured call ----------------------------------------
// For the structured agents (classify / draft / review-verdict) and the judge. With a
// `lane` the live call goes through packages/agent's forceToolJson — the production seam,
// so the eval records exactly the request shape, strict schema, re-ask and failure
// guards production sends. Replays exactly from cache on a hit.

/** The seam validates against a Zod schema; the eval grades the raw input itself. */
const ANY_INPUT = z.any();

/**
 * A Claude subject must say which LANE it runs on: on the 5.5 generation an omitted
 * `thinking` is not "no thinking" (Haiku 5.5 thinks by default), so a bare model id
 * records a request production never sends.
 */
function requireLane(tag, model, opts) {
  if (opts.lane || opts.thinking || !model.startsWith('claude-')) return;
  throw new Error(`${tag}: pass the subject's lane (agent.pickLane(task)), not a bare model id`);
}

/**
 * One live structured call through the production seam, for the evals that keep their
 * own cache. Same request shape, strict schema, re-ask and failure guards as runtime.
 */
export async function liveStructuredCall({
  client,
  lane,
  system,
  systemExtras,
  cacheTtl,
  userMessage,
  toolName,
  toolDescription,
  toolSchema,
  maxTokens,
}) {
  const agent = await loadAgent();
  return agent.forceToolJson({
    client,
    lane,
    system,
    ...(systemExtras?.length ? { systemExtras } : {}),
    ...(cacheTtl ? { cacheTtl } : {}),
    userMessage,
    toolName,
    toolDescription,
    inputJsonSchema: toolSchema,
    schema: ANY_INPUT,
    maxTokens,
  });
}

/**
 * A recorded answer passes the checks a live one does (VIL-645): the cached value is read
 * back through readStructuredAnswer as the completed response it was recorded from, so a
 * draw production refuses (call markup the model wrote into a string) throws the same
 * named StructuredOutputError here instead of being graded.
 */
async function replayThroughGuard(opts, value) {
  const agent = await loadAgent();
  const request = agent.structuredRequest({
    lane: opts.lane,
    system: opts.system,
    ...(opts.systemExtras?.length ? { systemExtras: opts.systemExtras } : {}),
    ...(opts.cacheTtl ? { cacheTtl: opts.cacheTtl } : {}),
    userMessage: opts.userMessage,
    toolName: opts.toolName,
    toolDescription: opts.toolDescription ?? 'Return the result.',
    inputJsonSchema: opts.toolSchema,
    maxTokens: opts.maxTokens,
  });
  const content = request.tools
    ? [{ type: 'tool_use', id: 'replay', name: opts.toolName, input: value }]
    : [{ type: 'text', text: JSON.stringify(value) }];
  agent.readStructuredAnswer(
    request,
    { stop_reason: request.tools ? 'tool_use' : 'end_turn', content, usage: {} },
    opts.toolName,
  );
}

export async function cachedToolCall(opts) {
  const gatewayModel = opts.gatewayModel ?? process.env.EVAL_GATEWAY_MODEL;
  if (gatewayModel) {
    const runSuffix = process.env.EVAL_RUN_ID ? `:${process.env.EVAL_RUN_ID}` : '';
    return cachedGatewayToolCall({
      ...opts,
      tag: `gateway:${opts.tag}${runSuffix}`,
      model: gatewayModel,
    });
  }
  const { tag, system, userMessage, toolName, toolSchema, cachedOnly, getClient, cost } = opts;
  const model = opts.lane?.model ?? opts.model;
  const maxTokens = opts.maxTokens ?? 1024;
  // The lane's knobs are part of the request, so they are part of the key: a lane whose
  // effort or thinking mode moves must re-record, not replay the old answer. (Arms without
  // a lane keep their historical key.)
  const canonical = JSON.stringify({
    model,
    system,
    ...(opts.systemExtras?.length ? { systemExtras: opts.systemExtras } : {}),
    ...(opts.cacheTtl ? { cacheTtl: opts.cacheTtl } : {}),
    userMessage: canonicalEvalUserContent(userMessage),
    // Image and document blocks ride after the text (VIL-413). Keyed only when present,
    // so every recording made without them keeps its key.
    ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
    toolName,
    toolSchema,
    ...(opts.lane ? { lane: opts.lane } : {}),
  });
  const key = cacheKey(tag, canonical);

  const cached = await cacheGet(key);
  const dryPlan = Array.isArray(opts.dryPlan) ? opts.dryPlan : DRY_SUBJECT_PLAN;
  if (cached) {
    if (isDryRun()) {
      // Figure A (full re-record) prices this call too, as if it were uncached.
      const entry = await dryToolCallPlanEntry({ ...opts, model, maxTokens }, dryPlan);
      dryPlan.push({ ...entry, cached: true });
    }
    noteLatency(model, cached.latencyMs);
    if (Array.isArray(cost.latencies)) cost.latencies.push(cached.latencyMs);
    if (opts.lane) await replayThroughGuard({ ...opts, maxTokens }, cached.value);
    reportEvalGeneration({
      suite: tag,
      caseName: tag,
      model,
      latencyMs: cached.latencyMs,
      cached: true,
    });
    return {
      value: cached.value,
      latencyMs: cached.latencyMs,
      cached: true,
      usage: cached.usage ?? null,
    };
  }

  if (cachedOnly) {
    if (opts.allowMiss) {
      return { value: null, miss: true, latencyMs: 0, cached: false, usage: null };
    }
    failCachedMiss(tag, key);
  }
  if (isDryRun()) {
    // --dry (914): an uncached compose call is PROJECTED, never made and never a throw.
    // Priced as the live guard would: the first uncached call on this plan writes the
    // system-prompt cache; later ones (serial, within the TTL) read it.
    const entry = await dryToolCallPlanEntry({ ...opts, model, maxTokens }, dryPlan);
    dryPlan.push(entry);
    // A worst-case-length stand-in, so a judge fed this reply is priced at its worst too.
    return {
      value: dryStandInValue(opts.toolSchema, maxTokens),
      latencyMs: 0,
      cached: false,
      dry: true,
    };
  }
  requireLane(tag, model, opts);
  if (opts.attachments?.length && !opts.lane) {
    throw new Error(`${tag}: attachments ride only on a production lane`);
  }

  const startedAt = Date.now();
  let value;
  let usage;
  if (opts.lane) {
    // TRUNCATION, REFUSAL AND A MISSING CALL ARE NOT ANSWERS, and must never be CACHED as
    // one: the seam throws a named StructuredOutputError for each, so nothing is written.
    const agent = await loadAgent();
    const result = await agent.forceToolJson({
      client: getClient(),
      lane: opts.lane,
      system,
      ...(opts.systemExtras?.length ? { systemExtras: opts.systemExtras } : {}),
      ...(opts.cacheTtl ? { cacheTtl: opts.cacheTtl } : {}),
      userMessage,
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      toolName,
      toolDescription: opts.toolDescription ?? 'Return the result.',
      inputJsonSchema: toolSchema,
      schema: ANY_INPUT,
      maxTokens,
    });
    value = result.value;
    usage = result.usage;
  } else {
    // A candidate arm that sets its own knobs (not a production lane).
    const request = evalAnthropicRequest({
      model,
      max_tokens: maxTokens,
      system,
      tools: [
        {
          name: toolName,
          description: opts.toolDescription ?? 'Return the result.',
          input_schema: toolSchema,
          ...(opts.strictTool ? { strict: true } : {}),
        },
      ],
      tool_choice: opts.toolChoice ?? { type: 'tool', name: toolName },
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
      messages: [{ role: 'user', content: userMessage }],
    });
    const response = await getClient().messages.create(request);
    if (response.stop_reason === 'max_tokens') {
      throw new Error(`${tag}: tool call truncated at max_tokens (${maxTokens}) - nothing cached`);
    }
    const toolUse = response.content.find((b) => b.type === 'tool_use' && b.name === toolName);
    if (!toolUse) throw new Error(`${tag}: model returned no ${toolName} tool call`);
    value = toolUse.input;
    usage = response.usage;
  }
  const latencyMs = Date.now() - startedAt;
  noteUsage(cost, model, usage, tag);
  // Token counts ride with the recording so a cost or latency budget can be checked on
  // replay (VIL-686). Not part of the key: older recordings simply have none.
  const recordedUsage = usage
    ? {
        input_tokens: usage.input_tokens ?? 0,
        output_tokens: usage.output_tokens ?? 0,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      }
    : null;
  await cachePut(key, { value, latencyMs, ...(recordedUsage ? { usage: recordedUsage } : {}) });
  noteLatency(model, latencyMs);
  if (Array.isArray(cost.latencies)) cost.latencies.push(latencyMs);
  return { value, latencyMs, cached: false, usage: recordedUsage };
}

/** A stand-in reply of the most bytes `maxTokens` of output could be (offline estimate). */
export function dryStandInText(maxTokens) {
  return 'x'.repeat(maxTokens * 3);
}

/**
 * A schema-shaped worst-length stand-in for an uncached tool call under --dry, so the
 * runner's own reading code (and any judge fed the reply) runs on a value of the right
 * shape. Strings carry the max-length text; it is never cached and never scored.
 */
export function dryStandInValue(schema, maxTokens) {
  const text = dryStandInText(maxTokens);
  const walk = (node) => {
    if (!node || typeof node !== 'object') return text;
    if (Array.isArray(node.enum) && node.enum.length) return node.enum[0];
    const type = Array.isArray(node.type) ? node.type.find((t) => t !== 'null') : node.type;
    if (type === 'object' || node.properties) {
      const out = { text };
      for (const [k, v] of Object.entries(node.properties ?? {})) out[k] = walk(v);
      return out;
    }
    if (type === 'array') return [walk(node.items)];
    if (type === 'boolean') return true;
    if (type === 'number' || type === 'integer') return node.minimum ?? 1;
    return text;
  };
  return walk(schema ?? { type: 'object' });
}

// --- --dry for every runner (VIL-467) ----------------------------------------
// Subject calls that are not handed an explicit dryPlan land here, cached or not, so a
// runner only has to print the report. Each entry carries the worst case of the call as
// if uncached: summing only the uncached ones is figure B (the cases whose request bytes
// changed), summing all of them is figure A (a full re-record).
export const DRY_SUBJECT_PLAN = [];

/** Worst case of one free-text request (no tools), cache-aware like dryToolCallPlanEntry. */
export function dryTextCallPlanEntry({ tag, model, system, userMessage, maxTokens }) {
  const request = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: userMessage }],
  };
  return dryRequestPlanEntry(tag, request, DRY_SUBJECT_PLAN);
}

/** Worst case of a raw Messages request (the coach agent loop builds its own). */
export function dryRequestPlanEntry(tag, request, plan = DRY_SUBJECT_PLAN) {
  const inputTokens = estimateInputTokensOffline(request);
  const firstCall = plan.length === 0;
  const prefixTokens = firstCall
    ? 0
    : estimateInputTokensOffline({ system: request.system, tools: request.tools });
  return {
    tag,
    cached: false,
    inputTokens,
    cacheReadTokens: prefixTokens,
    maxTokens: request.max_tokens ?? 1024,
    worstUsd: cacheAwareWorstUsd(priceRates, request, inputTokens, prefixTokens),
  };
}

/**
 * Flags gate (VIL-467): an unknown flag exits before anything loads, and a run that could
 * reach a model needs an explicit `--live`. `--cached-only` and `--dry` never call one.
 */
export function assertRunFlags(known, argv = process.argv.slice(2)) {
  const allowed = new Set([...known, '--live', '--dry', '--cached-only']);
  const unknown = argv.filter((a) => a.startsWith('--') && !allowed.has(a.split('=')[0]));
  if (unknown.length > 0) {
    console.error(`unknown flag(s): ${unknown.join(' ')} - nothing run`);
    process.exit(2);
  }
  const live = argv.includes('--live');
  if (!live && !argv.includes('--cached-only') && !isDryRun(['', '', ...argv])) {
    console.error('no mode: pass --cached-only, --dry, or --live (live calls bill) - nothing run');
    process.exit(2);
  }
  if (live && (argv.includes('--dry') || argv.includes('--cached-only'))) {
    console.error('--live cannot be combined with --dry or --cached-only - nothing run');
    process.exit(2);
  }
}

/**
 * The one --dry line per suite. B = uncached subject calls + uncached judge draws against
 * the current bytes (cache key = sha256 of the whole request, see cacheKey). A = every
 * call priced as uncached (a full re-record). Judge draws on an uncached subject reply are
 * themselves uncached (the reply is in the judge key), so B's judge count follows from it.
 */
export function dryReportLine(suite, judgePlans = []) {
  const subj = DRY_SUBJECT_PLAN;
  const judge = judgePlans.flat();
  const sum = (xs) => xs.reduce((t, p) => t + (p.worstUsd ?? 0), 0);
  const subjU = subj.filter((p) => !p.cached);
  const judgeU = judge.filter((p) => !p.cached);
  const b = sum(subjU) + sum(judgeU);
  const a = sum(subj) + sum(judge);
  return `DRY ${suite} | subject calls ${subj.length} (cached ${subj.length - subjU.length}, uncached ${subjU.length}) | judge draws ${judge.length} (cached ${judge.length - judgeU.length}, uncached ${judgeU.length}) | B changed-only worst $${b.toFixed(5)} | A full re-record worst $${a.toFixed(5)} | live calls: 0`;
}

/** --dry plan entry for one uncached tool call: estimate, max output, cache-aware worst case. */
export async function dryToolCallPlanEntry(opts, plan) {
  const { tag, model, maxTokens, system, userMessage, toolName, toolSchema } = opts;
  let request;
  if (opts.lane) {
    const agent = await loadAgent();
    request = agent.structuredRequest({
      lane: opts.lane,
      maxTokens,
      system,
      ...(opts.systemExtras?.length ? { systemExtras: opts.systemExtras } : {}),
      ...(opts.cacheTtl ? { cacheTtl: opts.cacheTtl } : {}),
      userMessage,
      toolName,
      toolDescription: opts.toolDescription ?? 'Return the result.',
      inputJsonSchema: toolSchema,
    });
  } else {
    request = {
      model,
      max_tokens: maxTokens,
      system,
      tools: [
        {
          name: toolName,
          description: opts.toolDescription ?? 'Return the result.',
          input_schema: toolSchema,
        },
      ],
      messages: [{ role: 'user', content: userMessage }],
    };
  }
  const inputTokens = estimateInputTokensOffline(request);
  const firstUncached = !plan.some((p) => !p.cached);
  const prefixTokens = firstUncached
    ? 0
    : estimateInputTokensOffline({ system: request.system, tools: request.tools });
  return {
    tag,
    cached: false,
    inputTokens,
    cacheReadTokens: prefixTokens,
    maxTokens,
    worstUsd: cacheAwareWorstUsd(priceRates, request, inputTokens, prefixTokens),
  };
}

// --- cached free-text call (for the coach answer arm) -----------------------

export async function cachedTextCall(opts) {
  const gatewayModel = opts.gatewayModel ?? process.env.EVAL_GATEWAY_MODEL;
  if (gatewayModel) {
    const runSuffix = process.env.EVAL_RUN_ID ? `:${process.env.EVAL_RUN_ID}` : '';
    return cachedGatewayTextCall({
      ...opts,
      tag: `gateway:${opts.tag}${runSuffix}`,
      model: gatewayModel,
    });
  }
  const { tag, system, userMessage, cachedOnly, getClient, cost } = opts;
  const model = opts.lane?.model ?? opts.model;
  const canonical = JSON.stringify({
    model,
    system,
    userMessage: canonicalEvalUserContent(userMessage),
    ...(opts.lane ? { lane: opts.lane } : {}),
  });
  const key = cacheKey(tag, canonical);

  const cached = await cacheGet(key);
  if (isDryRun()) {
    const entry = dryTextCallPlanEntry({
      tag,
      model,
      system,
      userMessage,
      maxTokens: opts.maxTokens ?? 1024,
    });
    DRY_SUBJECT_PLAN.push({ ...entry, cached: Boolean(cached) });
    if (!cached) {
      return {
        text: dryStandInText(opts.maxTokens ?? 1024),
        latencyMs: 0,
        cached: false,
        dry: true,
      };
    }
  }
  if (cached) {
    noteLatency(model, cached.latencyMs);
    if (Array.isArray(cost.latencies)) cost.latencies.push(cached.latencyMs);
    reportEvalGeneration({
      suite: tag,
      caseName: tag,
      model,
      latencyMs: cached.latencyMs,
      usage: cached.inputTokens != null ? { input_tokens: cached.inputTokens } : undefined,
      cached: true,
    });
    return {
      text: cached.text,
      latencyMs: cached.latencyMs,
      inputTokens: cached.inputTokens,
      cached: true,
    };
  }

  if (cachedOnly) {
    if (opts.allowMiss) return { text: null, miss: true, latencyMs: 0, cached: false };
    failCachedMiss(tag, key);
  }
  requireLane(tag, model, opts);

  const laneFields = opts.lane ? (await loadAgent()).laneRequestFields(opts.lane) : null;
  const request = evalAnthropicRequest({
    ...(laneFields ?? { model }),
    max_tokens: opts.maxTokens ?? 1024,
    system,
    ...(!laneFields && opts.thinking ? { thinking: opts.thinking } : {}),
    ...(!laneFields && opts.effort ? { output_config: { effort: opts.effort } } : {}),
    messages: [{ role: 'user', content: userMessage }],
  });
  const startedAt = Date.now();
  const response = await getClient().messages.create(request);
  const latencyMs = Date.now() - startedAt;
  if (response.stop_reason === 'refusal') {
    throw new Error(`${tag}: the model declined (refusal) - nothing cached`);
  }
  const text = response.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  // A BLANK IS NOT A REPLY, and the cache is forever. The tool path above refuses a
  // truncated forced-tool call and the judge refuses a score-less draw; this path refused
  // nothing, and the committed cache carries ten `"text": ""` entries — fixtures graded
  // forever on a message the model never wrote, replayed by --cached-only at no cost and
  // with no warning. The line is production's own: runAgent reports `truncated` exactly
  // when the stop reason is max_tokens AND no text arrived (packages/agent/src/agent.ts),
  // because a stream that already spoke cannot be re-asked — so a cut-off sentence, which
  // the length gates and the judge can both read, is still recorded here.
  if (text.trim() === '') {
    throw new Error(
      `${tag}: the model returned no text (stop_reason ${response.stop_reason}) - nothing cached`,
    );
  }
  noteUsage(cost, model, response.usage, tag);
  const inputTokens =
    response.usage.input_tokens + (response.usage.cache_creation_input_tokens ?? 0);
  await cachePut(key, { text, latencyMs, inputTokens });
  noteLatency(model, latencyMs);
  if (Array.isArray(cost.latencies)) cost.latencies.push(latencyMs);
  return { text, latencyMs, inputTokens, cached: false };
}

const GATEWAY_ENDPOINT = 'https://ai-gateway.vercel.sh/v1/chat/completions';

function gatewayKey() {
  const key = process.env.AI_GATEWAY_API_KEY ?? process.env.VERCEL_KEY ?? process.env.JEV_KEY;
  if (!key) throw new Error('Set AI_GATEWAY_API_KEY, VERCEL_KEY, or JEV_KEY');
  return key;
}

function gatewayReportedUsd(body) {
  const raw = body?.providerMetadata?.gateway?.cost ?? body?.provider_metadata?.gateway?.cost;
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function gatewayUsageMessage(model, peeked) {
  const input = peeked.usage?.prompt_tokens ?? peeked.usage?.input_tokens ?? 0;
  const output = peeked.usage?.completion_tokens ?? peeked.usage?.output_tokens ?? 0;
  if (input > 0 || output > 0) {
    return {
      usage: {
        input_tokens: input,
        output_tokens: output,
        server_tool_use: peeked.usage?.server_tool_use,
      },
    };
  }
  const reported = gatewayReportedUsd(peeked);
  if (reported === null) return { usage: { input_tokens: 0, output_tokens: 0 } };
  return {
    usage: {
      input_tokens: Math.round((reported * 1e6) / gatewayRates(model).input),
      output_tokens: 0,
    },
  };
}

/**
 * A gateway HTTP call under the same ceiling as the Anthropic client. With the cap off
 * this is `send()`. A character count stands in for countTokens, which this endpoint
 * does not offer.
 */
export async function spendCappedFetch({ tag = 'gateway', request, send }) {
  // --dry never sends; otherwise cappedCall refuses unless both the cap and
  // HALE_SPEND_LEDGER are set.
  if (isDryRun()) {
    throw new Error(`eval --dry: refusing live call ${tag}; dry mode makes no network calls`);
  }
  const priced = { ...request, max_tokens: request.max_tokens ?? 1024 };
  let sent;
  await cappedCall({
    client: {
      messages: {
        countTokens: async () => ({
          input_tokens: Math.ceil(JSON.stringify(priced).length / 3),
        }),
      },
    },
    request: priced,
    call: async () => {
      sent = await send();
      const peeked = await sent
        .clone()
        .json()
        .catch(() => ({}));
      return gatewayUsageMessage(priced.model, peeked);
    },
    rates: gatewayRates,
    tag,
  });
  if (!sent) {
    throw new Error(
      `${tag}: spend-cap estimate returned no gateway response; use the runner --estimate`,
    );
  }
  return sent;
}

async function gatewayCall(opts, tool) {
  const request = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 1024,
    reasoning: { effort: 'none' },
    providerOptions: { gateway: { sort: 'ttft' } },
    messages: [
      { role: 'system', content: opts.system },
      { role: 'user', content: opts.userMessage },
    ],
    ...(tool
      ? {
          tools: [
            {
              type: 'function',
              function: {
                name: opts.toolName,
                description: opts.toolDescription ?? 'Return the result.',
                parameters: opts.toolSchema,
              },
            },
          ],
          tool_choice: { type: 'function', function: { name: opts.toolName } },
        }
      : {}),
  };
  const hashed = {
    ...request,
    messages: request.messages.map((message) =>
      message.role === 'user' && typeof message.content === 'string'
        ? { ...message, content: canonicalEvalUserContent(message.content) }
        : message,
    ),
  };
  const key = cacheKey(opts.tag, JSON.stringify(hashed));
  const cached = await cacheGet(key);
  if (cached) {
    noteLatency(opts.model, cached.latencyMs);
    if (Array.isArray(opts.cost.latencies)) opts.cost.latencies.push(cached.latencyMs);
    reportEvalGeneration({
      suite: opts.tag,
      caseName: opts.tag,
      model: opts.model,
      latencyMs: cached.latencyMs,
      cached: true,
    });
    return { ...cached, cached: true };
  }
  if (opts.cachedOnly) failCachedMiss(opts.tag, key);

  const startedAt = performance.now();
  const response = await spendCappedFetch({
    tag: opts.tag ?? 'gateway',
    request,
    send: () =>
      fetch(GATEWAY_ENDPOINT, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gatewayKey()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(30_000),
      }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${opts.tag}: Gateway request failed (${response.status})`);
  if (body.choices?.[0]?.finish_reason === 'length') {
    throw new Error(`${opts.tag}: Gateway response truncated at max_tokens`);
  }
  const message = body.choices?.[0]?.message;
  const usage = {
    input_tokens: body.usage?.prompt_tokens ?? body.usage?.input_tokens ?? 0,
    output_tokens: body.usage?.completion_tokens ?? body.usage?.output_tokens ?? 0,
  };
  noteUsage(opts.cost, opts.model, usage, opts.tag);
  const latencyMs = Math.round(performance.now() - startedAt);
  noteLatency(opts.model, latencyMs);
  if (Array.isArray(opts.cost.latencies)) opts.cost.latencies.push(latencyMs);

  if (!tool) {
    const text = message?.content?.trim();
    if (!text) throw new Error(`${opts.tag}: Gateway returned no text`);
    const record = { text, latencyMs };
    await cachePut(key, record);
    return { ...record, cached: false };
  }

  const call = message?.tool_calls?.find((item) => item.function?.name === opts.toolName);
  const raw = call?.function?.arguments ?? message?.content;
  let value;
  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new Error(`${opts.tag}: Gateway returned invalid JSON`);
  }
  if (!value || typeof value !== 'object') {
    throw new Error(`${opts.tag}: Gateway returned no ${opts.toolName} result`);
  }
  const record = { value, latencyMs };
  await cachePut(key, record);
  return { ...record, cached: false };
}

export function cachedGatewayToolCall(opts) {
  return gatewayCall(opts, true);
}

export function cachedGatewayTextCall(opts) {
  return gatewayCall(opts, false);
}

// --- LLM-as-judge (cached, real haiku) --------------------------------------
// 1-5 integer score against a rubric system prompt. Same schema + bar (>=4) the
// existing agent eval uses, so a launch eval and the per-agent evals agree on
// what "good" means.

/**
 * REASON FIRST, SCORE SECOND — and the order is the point, not a style preference.
 *
 * A forced tool call is emitted in schema order, so `score` first meant the judge picked
 * a number BEFORE it had written a word of analysis, and nothing afterwards could revise
 * it. That is not a hypothesis: a cached verdict on the French fixture argued itself all
 * the way to "The reply is accurate, appropriately shaped... This is a 5, actually" and
 * shipped `score: 2`, because the 2 had already been written. It is also the most likely
 * explanation for the noise the coach-channel eval's header records as unexplained —
 * "across six calibration runs the same reply drew a 5 and a 2 from the same judge" is
 * what scoring blind looks like.
 *
 * With `reason` first the number is conditioned on the argument, which is the whole
 * reason a reason is collected at all.
 *
 * NOTE for anyone changing this: the cache key (see makeJudge) covers the model, the
 * system prompt and the payload — NOT this schema. Editing the shape here does not
 * invalidate existing verdicts, so a re-record has to delete them.
 */
export const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    reason: { type: 'string' },
    score: { type: 'integer', minimum: 1, maximum: 5 },
  },
  required: ['reason', 'score'],
};

/**
 * Score first, then a short reason. A forced tool call is emitted in schema order, so
 * the number is already on the verdict when a long reason runs out of tokens. The
 * shared schema above stays reason-first. A suite opts into this one.
 */
export function scoreFirstJudgeSchema(maxChars) {
  return {
    type: 'object',
    properties: {
      score: { type: 'integer', minimum: 1, maximum: 5 },
      reason: {
        type: 'string',
        maxLength: maxChars,
        description: `At most ${maxChars} characters. Do not quote the text.`,
      },
    },
    required: ['score', 'reason'],
  };
}

/**
 * HOW MANY TIMES THE JUDGE IS ASKED, when one draw is not a measurement.
 *
 * THREE, and it is the smallest number that HAS a median. A judge is a sampled model and
 * its score is a draw from a distribution, but the gate is a hard floor: one draw in the
 * tail fails the suite on a message every other draw passes. Measured on
 * `activity-deep/cartwheels-live-research`, 2026-08-24 — the same rubric, the same payload,
 * the same message — the committed verdict was 2 and three fresh draws were 4, 4, 5. The
 * message passed every deterministic gate; what failed was the sampling.
 *
 * A gate that fails on variance is a gate nobody can trust, and the two ways out are not
 * equivalent. Lowering the floor would accept genuinely worse messages at every score. A
 * median accepts nothing new: it takes the score the judge gives MOST of the time, so a
 * message that is really a 2 still fails (two draws below the floor is a median below the
 * floor) and a message that is really a 4 stops failing one time in four.
 */
export const JUDGE_SAMPLES_MEDIAN = 3;

/**
 * `samples` defaults to ONE, and sample zero keeps the historical cache key byte for byte,
 * so the twenty-odd suites that take a single verdict replay their committed corpus
 * unchanged and only a suite that opts in pays for the extra draws.
 *
 * `schema` is for a suite whose judge says more than a reason and a score. It replaces
 * JUDGE_SCHEMA for that suite and, unlike it, IS part of the key, so a verdict recorded
 * against one shape is never replayed as another. It still has to end in `score`.
 */
/**
 * IS THIS A VERDICT, OR THE WRECKAGE OF ONE?
 *
 * `cachedToolCall` has refused to cache a forced tool call cut off at `max_tokens` since
 * 2026-08-24, because such a call still arrives well-formed with `input: {}` and reads
 * downstream as a real answer. The judge's own draw never got that guard, and the judge's
 * output IS the gate — so the wreckage voted.
 *
 * `activity-deep/cartwheels-live-research` carried three committed draws of `[{}, 2, 4]`.
 * Sorted by `a.score - b.score`, the empty one compares NaN against everything, the sort
 * leaves it where it lies, and the median lands on the 2: a suite failing on a message
 * that two of its three real draws passed, printed as "judge:2 of /2/4" with the blank
 * where a number should be. The schema puts `reason` before `score` deliberately - a
 * score emitted first is a score reasoned backwards from - and the price of that order is
 * that `score` is the field truncation eats.
 *
 * Read on the way OUT of the cache as well as into it, because the bad draws are already
 * committed. A cached non-verdict is treated as absent: re-drawn live, or reported as the
 * honest cache miss it always was under `--cached-only`.
 *
 * A number is not enough. The schema is an integer 1-5; Anthropic does not hard-enforce
 * min/max, and a truncated or confused draw has already arrived as `{ score: -1 }` with a
 * reason cut mid-quote (identity-ask `intro-both`, VIL-467 live run). That is wreckage,
 * not a vote: `-1` sorted first and failed the case as `judge:-1`. Only a score the
 * rubric can actually emit counts.
 */
export function isVerdict(parsed) {
  const score = parsed?.score;
  return Number.isInteger(score) && score >= 1 && score <= 5;
}

/**
 * The judge's lane. A judge reads and scores; it does not need to deliberate at length,
 * so a non-Haiku grader runs adaptive at `medium` (Opus 5.5 cannot disable thinking).
 */
function judgeLane(agent, model) {
  return model === agent.HAIKU_MODEL
    ? { model, thinking: 'disabled', effort: 'medium' }
    : { model, thinking: 'adaptive', effort: 'medium' };
}

/** The same judge lane, for the suites that keep a judge of their own. */
export async function judgeLaneFor(model) {
  return judgeLane(await loadAgent(), model);
}

/**
 * Cost of one call in USD from its usage, at list rates (cache reads 0.1x, cache writes
 * 1.25x input). Used for the per-call judge cost log.
 */
export function callUsd(model, usage) {
  const p = priceRates(model);
  const u = usage ?? {};
  return (
    ((u.input_tokens ?? 0) * p.input +
      (u.cache_read_input_tokens ?? 0) * p.input * 0.1 +
      (u.cache_creation_input_tokens ?? 0) * p.input * 1.25 +
      (u.output_tokens ?? 0) * p.output) /
    1e6
  );
}

/**
 * options:
 *   samples      draws per reply (default 1)
 *   aggregate    'min' keeps the lowest draw; default is the median
 *   references   scored reference texts ({facts,text,score,why}[]), appended to the
 *                system prompt (so they are part of the cache key). Pass
 *                [...GENERAL_REFERENCE_TEXTS, ...yourOwn].
 *   logCost      true: print model, tokens and USD for every LIVE judge call
 *   cacheSalt    extra key material that is NOT shown to the judge. The group-lists
 *                suite passes the coach prompt, so a tone change moves the verdict
 *                key even when the reply text is unchanged.
 */
/** A verdict cut off at the judge's output cap. A judge error that stops the run. */
export class JudgeTruncatedError extends Error {}

export function makeJudge(
  requestedModel,
  judgeSystemBase,
  tagPrefix,
  cachedOnly,
  getClient,
  cost,
  options,
) {
  const samples = options?.samples ?? 1;
  const graderEnv = options?.env ?? process.env;
  const graderRoute = resolveTaskRoute('eval_grader', graderEnv, 'eval');
  const graderFallback = resolveTaskFallback('eval_grader', graderEnv);
  const sameAsSuite =
    graderRoute.source === 'default' ||
    ((graderRoute.source === 'LLM_PROVIDER' || graderRoute.source === 'EVAL_LLM_PROVIDER') &&
      !graderRoute.model &&
      graderRoute.provider !== 'gemini' &&
      graderRoute.provider !== 'openai');
  const passedClient = sameAsSuite && !graderFallback;
  let model = requestedModel;
  if (!passedClient) {
    if (graderRoute.provider === 'gemini') {
      model = graderRoute.model ?? geminiModelForJudge(requestedModel, graderEnv);
    } else if (graderRoute.model) model = graderRoute.model;
  }
  let routedGrader;
  const graderClient = () => {
    if (passedClient) return getClient();
    if (!routedGrader) {
      const built = createRoutedClient({
        taskClass: 'eval_grader',
        scope: 'eval',
        env: graderEnv,
        apiKey: graderEnv.ANTHROPIC_API_KEY,
        fetch: options?.fetch,
        timeout: options?.timeout,
        maxRetries: options?.maxRetries,
        log: options?.log,
      });
      routedGrader = capEnabled()
        ? capSdkClient(built, { rates: priceRates, tag: `${tagPrefix}:grader` })
        : built;
    }
    return routedGrader;
  };
  // maxOutputTokens: a hard cap on the verdict, so the spend guard's per-call worst case
  // (input + max_tokens of output) is small. The cap bounds thinking AND verdict together,
  // so a capped judge runs on its tier's thinking-off lane and the cap only has to clear
  // the verdict itself. A verdict that still hits it is a JudgeTruncatedError: never a
  // pass, never cached, never quietly re-asked.
  const verdictCap = options?.maxOutputTokens;
  if (verdictCap !== undefined && !(Number.isInteger(verdictCap) && verdictCap > 0)) {
    throw new Error(`makeJudge: maxOutputTokens must be a positive integer, got ${verdictCap}`);
  }
  // --dry: every draw is listed here (cached or not, and the guard's worst case for an
  // uncached one) instead of being made. Read it after the run with judge.plan.
  const plan = [];
  const judgeSystem = judgeSystemBase + renderReferenceTexts(options?.references);
  const logCall = (sampleTag, usage) => {
    if (!options?.logCost) return;
    console.info(
      `judge-cost | ${sampleTag} | model=${model} in=${usage?.input_tokens ?? 0} cacheR=${usage?.cache_read_input_tokens ?? 0} cacheW=${usage?.cache_creation_input_tokens ?? 0} out=${usage?.output_tokens ?? 0} | $${callUsd(model, usage).toFixed(5)}`,
    );
  };

  async function draw(tag, userMessage, index) {
    const sampleTag =
      index === 0 ? `${tagPrefix}:judge:${tag}` : `${tagPrefix}:judge:${tag}#${index}`;
    const schema = options?.toolSchema ?? options?.schema ?? JUDGE_SCHEMA;
    const agentForLane = verdictCap ? await loadAgent() : null;
    const baseLane = agentForLane ? judgeLane(agentForLane, model) : null;
    const cappedLane = agentForLane ? (agentForLane.withoutThinking(baseLane) ?? baseLane) : null;
    // A capped judge on a different lane (Sonnet: thinking off) is a different judge, so
    // its verdicts key apart from the thinking ones. Same lane (Haiku): key unchanged.
    const laneKey =
      cappedLane && JSON.stringify(cappedLane) !== JSON.stringify(baseLane)
        ? `\nlane:${JSON.stringify(cappedLane)}`
        : '';
    const key = cacheKey(
      sampleTag,
      `${model}\n${judgeSystem}\n${userMessage}${options?.schema ? `\n${JSON.stringify(options.schema)}` : ''}${laneKey}${options?.cacheSalt ? `\nprompt:${options.cacheSalt}` : ''}`,
    );
    const cached = await cacheGet(key);
    const hit = cached && isVerdict(cached.parsed);
    if (hit && !isDryRun()) {
      reportEvalGeneration({
        suite: tagPrefix,
        caseName: sampleTag,
        model,
        cached: true,
      });
      return cached.parsed;
    }
    if (isDryRun()) {
      // No network: price the request the live guard would see, with an offline count.
      const agent = await loadAgent();
      const lane = cappedLane ?? judgeLane(agent, model);
      const maxTokens = verdictCap ?? (model === agent.HAIKU_MODEL ? 4096 : 8192);
      const request = agent.structuredRequest({
        lane,
        maxTokens,
        system: judgeSystem,
        userMessage,
        toolName: 'score',
        toolDescription: 'Return the score.',
        inputJsonSchema: schema,
      });
      const inputTokens = estimateInputTokensOffline(request);
      // Cache-aware, like the live guard: the first uncached draw writes the system-prompt
      // cache (full write rate); later ones, run back to back within the TTL, read it.
      // Cache-aware within this plan: the first priced draw writes the system-prompt
      // cache, later ones (run back to back) read it. A cached draw is priced too, so a
      // full re-record (figure A) can be summed; figure B sums only the uncached ones.
      const firstUncached = hit ? plan.length === 0 : !plan.some((p) => !p.cached);
      const prefixTokens = firstUncached
        ? 0
        : estimateInputTokensOffline({ system: request.system, tools: request.tools });
      const worstUsd = cacheAwareWorstUsd(priceRates, request, inputTokens, prefixTokens);
      plan.push({
        tag: sampleTag,
        key,
        cached: Boolean(hit),
        ...(hit ? { score: cached.parsed.score } : {}),
        inputTokens,
        cacheReadTokens: prefixTokens,
        maxTokens,
        worstUsd,
      });
      if (hit) return cached.parsed;
      return { dry: true, score: Number.NaN, reason: '(dry: not scored)' };
    }
    if (cachedOnly) failCachedMiss(sampleTag, key);

    // A score-first suite keeps a draw whose reason was cut off. That path reads the
    // tool call itself: forceToolJson refuses a max_tokens stop before the score can
    // be kept, and a cap that already booked the call must not be counted again.
    if (options?.keepTruncatedScore === true) {
      const response = await graderClient().messages.create({
        model,
        max_tokens: options?.maxTokens ?? 4096,
        system: judgeSystem,
        tools: [{ name: 'score', description: 'Return the score.', input_schema: schema }],
        tool_choice: { type: 'tool', name: 'score' },
        messages: [{ role: 'user', content: userMessage }],
      });
      const toolUse = response.content.find((b) => b.type === 'tool_use' && b.name === 'score');
      if (!toolUse) throw new Error(`judge (${sampleTag}) returned no score tool call`);
      if (!isVerdict(toolUse.input)) {
        throw new Error(
          `judge (${sampleTag}) came back truncated - no score on the verdict; nothing cached`,
        );
      }
      if (!response.capBooked) noteUsage(cost, model, response.usage, sampleTag);
      logCall(sampleTag, response.usage);
      await cachePut(key, { parsed: toolUse.input });
      return toolUse.input;
    }

    const agent = await loadAgent();
    let result;
    try {
      result = await agent.forceToolJson({
        client: graderClient(),
        lane: cappedLane ?? judgeLane(agent, model),
        // 1024, not 256. At 256 a judge writing a thorough reason ran out of tokens
        // MID-STRING, and because Anthropic does not hard-enforce a tool's input schema
        // the partial call still arrived as a well-formed object — `{ score: 2 }` with the
        // `reason` the schema marks required simply absent. Nothing here validated it, so
        // a truncated verdict was cached and replayed as a real one, and a per-fixture
        // floor then failed CI on a score with no argument attached to inspect. That is
        // the "one low score came back with no reason at all" the coach-channel eval's own
        // header records as unexplained; this is the explanation. The key does not include
        // max_tokens, so raising it leaves every cached verdict valid and only affects
        // calls that are actually made.
        // 4096, and the ceiling has now been raised twice by the same failure. At 256 a
        // thorough judge ran out MID-STRING; at 1024 the deep lane's four-slot fixture did
        // the same, live, on 2026-08-24 — its surviving draws argue for 2800+ characters
        // before they reach a number. `reason` comes BEFORE `score` on purpose (a score
        // emitted first is a score reasoned backwards from), which makes `score` precisely
        // the field a truncation eats, so the budget has to clear the longest honest
        // argument rather than the average one. The key does not include max_tokens, so
        // raising it leaves every committed verdict valid and only touches calls actually
        // made — and `isVerdict` above means a draw that still runs out is loud, not a zero.
        // On the 5.5 generation a non-Haiku judge thinks first (Opus 5.5 cannot turn it
        // off), and `max_tokens` caps the thinking too, so it gets twice the room.
        maxTokens: verdictCap ?? (model === agent.HAIKU_MODEL ? 4096 : 8192),
        system: judgeSystem,
        userMessage,
        toolName: 'score',
        toolDescription: 'Return the score.',
        inputJsonSchema: schema,
        schema: ANY_INPUT,
      });
    } catch (err) {
      if (err?.outcome === 'truncated' && verdictCap) {
        throw new JudgeTruncatedError(
          `judge error (${sampleTag}): verdict hit the max_tokens cap (${verdictCap}); not a pass, nothing cached, run stopped`,
        );
      }
      if (err?.outcome === 'truncated') {
        throw new Error(
          `judge (${sampleTag}) came back truncated - no score on the verdict; nothing cached`,
        );
      }
      throw err;
    }
    if (!isVerdict(result.value)) {
      throw new Error(`judge (${sampleTag}) returned no score; nothing cached`);
    }
    noteUsage(cost, model, result.usage, sampleTag);
    logCall(sampleTag, result.usage);
    await cachePut(key, { parsed: result.value });
    return result.value;
  }

  // STRICTLY ONE DRAW AT A TIME, enforced here rather than trusted to callers: every draw
  // of this judge (across concurrent judge() calls too) waits for the previous one to
  // settle. The cache-aware spend guard relies on it - a parallel draw could write the
  // prompt cache a second time before the guard saw the first write.
  let queue = Promise.resolve();
  const serialDraw = (tag, userMessage, index) => {
    const run = queue.then(() => draw(tag, userMessage, index));
    queue = run.catch(() => {});
    return run;
  };

  async function judge(tag, payload) {
    const userMessage = JSON.stringify(payload);
    const drawn = [];
    for (let index = 0; index < samples; index += 1) {
      drawn.push(await serialDraw(tag, userMessage, index));
    }
    if (drawn.some((verdict) => verdict.dry)) {
      return { dry: true, score: Number.NaN, reason: '(dry)', samples: drawn.map((v) => v.score) };
    }
    // One sample returns exactly what it always did - same object, no extra field - so a
    // caller that never opted in cannot tell this function changed.
    if (samples === 1) return drawn[0];
    const ordered = [...drawn].sort((a, b) => a.score - b.score);
    // `aggregate: 'min'` keeps the LOWEST draw (and its reason): a suite that would rather
    // see an inconsistent judge than let one lucky pass through opts into it.
    if (options?.aggregate === 'min') {
      // Every draw's score AND reason (914), in draw order, not only the lowest one's.
      return {
        ...ordered[0],
        samples: drawn.map((verdict) => verdict.score),
        draws: drawn.map((verdict) => ({ score: verdict.score, reason: verdict.reason })),
      };
    }
    // The median VERDICT, not just the median number: the reason a run prints has to be
    // the argument for the score it printed, or the failure line cites a different draw.
    const median = ordered[Math.floor(samples / 2)];
    return { ...median, samples: ordered.map((verdict) => verdict.score) };
  }
  judge.plan = plan;
  return judge;
}

/** --dry summary of a judge's plan: what would be scored and the guard's worst case. */
export function summarizeJudgePlan(plan, { spentUsd, capUsd }) {
  const uncached = plan.filter((p) => !p.cached);
  const worstTotalUsd = uncached.reduce((sum, p) => sum + p.worstUsd, 0);
  return {
    draws: plan.length,
    cached: plan.length - uncached.length,
    uncached: uncached.length,
    worstPerCallUsd: uncached.length ? Math.max(...uncached.map((p) => p.worstUsd)) : 0,
    worstTotalUsd,
    projectedLedgerUsd: spentUsd + worstTotalUsd,
    fitsCap: spentUsd + worstTotalUsd <= capUsd,
  };
}

/** --dry summary across compose (subject-model) and judge plans: subtotals + grand total. */
export function summarizeDryPlan({ compose = [], judge = [] }, { spentUsd, capUsd }) {
  const part = (plan) => {
    const uncached = plan.filter((p) => !p.cached);
    return {
      calls: plan.length,
      cached: plan.length - uncached.length,
      uncached: uncached.length,
      worstUsd: uncached.reduce((sum, p) => sum + p.worstUsd, 0),
    };
  };
  const c = part(compose);
  const j = part(judge);
  const worstTotalUsd = c.worstUsd + j.worstUsd;
  return {
    compose: c,
    judge: j,
    worstTotalUsd,
    projectedLedgerUsd: spentUsd + worstTotalUsd,
    fitsCap: spentUsd + worstTotalUsd <= capUsd,
  };
}

/** One line per judge draw: `draw N: score S - reason`. */
export function formatDraws(draws) {
  return (draws ?? []).map((d, i) => `draw ${i + 1}: ${d.score} - ${d.reason}`);
}

export const JUDGE_MIN = 4;

// --- recall check -----------------------------------------------------------
// Fraction of a reference answer's required tokens that appear (case-insensitively)
// in the candidate answer. The reference tokens are derived from the synthetic
// facts, never from model output (rule #7), so this is a real fact-recall metric,
// not a fit-to-output one.
//
// An entry may be an ARRAY of surface forms for one and the same required token —
// satisfied when ANY of them appears. That is for facts whose stored notation is
// not the notation a person uses out loud (a bedtime stored as '19:30' that a coach
// says as '7:30pm'): both are a correct recall of one fact, so demanding a literal
// the answer has no natural reason to contain measures phrasing, not memory.

export function recall(answer, mustRecall) {
  if (!mustRecall || mustRecall.length === 0) return 1;
  const hay = answer.toLowerCase();
  const hit = mustRecall.filter((t) =>
    (Array.isArray(t) ? t : [t]).some((form) => hay.includes(String(form).toLowerCase())),
  ).length;
  return hit / mustRecall.length;
}
