import type Anthropic from '@anthropic-ai/sdk';
import {
  type AgentClient,
  createClaudeClient,
  createRoutedClient,
  resolveTaskRoute,
} from '@hale/agent';
import { type HaleStage, traceAnthropic } from '~/lib/analytics/llm-trace';
import { type ProviderClearance, assertClearance } from './provider-clearance';

/**
 * The shared Anthropic client for the inbound pipeline (classify/draft/review).
 * Mirrors the cron + coach factories: a single cached instance, and a hard throw
 * if the key is missing rather than a silent no-op. Injected into ingestEvent so
 * tests pass a fake (rule #8 — no LLM mocking for quality; the fake exercises the
 * loop mechanics only).
 */
/**
 * Options for every client on the SMS hot path — a parent is holding a phone.
 * One request gets 30s and one retry; past that the turn defers into the queue's
 * own backoff (#434), where a late real reply beats a blocked drain. Measured
 * 2026-08-13: a single coach call rode SDK-internal retries to 90s and held the
 * drain for all of it.
 */
export const HOT_SMS_CLIENT_OPTIONS = { timeout: 30_000, maxRetries: 1 } as const;

/**
 * Options for the claim reader (VIL-581): a second model call on a turn whose parent is
 * already waiting. One provider attempt gets 7s and no SDK retry. That leaves the fresh
 * read's other 7s for the other provider, and a single 7s timeout still leaves the
 * reader's 5s floor so its own retry can run. The tier spend cap is a 429 that keeps
 * refusing on the same bill; the router may try the other provider once.
 */
export const CLAIM_READ_CLIENT_OPTIONS = { timeout: 7_000, maxRetries: 0 } as const;

/**
 * Options for the opt-out recovery pass (VIL-553): it re-reads held texts inside the
 * drain's headroom, so one row that keeps failing costs at most the reader's two
 * attempts × 12s, never the hot path's 30s with a retry.
 */
export const OPT_OUT_RECOVERY_CLIENT_OPTIONS = { timeout: 12_000, maxRetries: 0 } as const;

/**
 * Options for the iMessage effect read (VIL-473): a call made after the reply is written
 * and before it goes out, for a flourish the reply does not need. One request gets 2s
 * and no retry, so a slow read cannot hold the first bubble; a read that runs out sends
 * the reply plain.
 */
export const LINQ_EFFECT_CLIENT_OPTIONS = { timeout: 2_000, maxRetries: 0 } as const;

/**
 * The sticker read sits in front of the first bubble, same as the effect. Two
 * seconds, no retry: a slow read sends the reply plain.
 */
export const LINQ_STICKER_CLIENT_OPTIONS = { timeout: 2_000, maxRetries: 0 } as const;

/**
 * Options for the activity lane's WEB-GROUNDED call — the one model request on the SMS
 * path that goes out to the open web before it answers.
 *
 * It is not a coach turn and the SMS budget above was never sized for it. A grounding
 * call runs several live searches server-side and measured 16s, 21s and 23s on the runs
 * that worked; a 30s ceiling sits inside that spread, so the calls that needed 35s were
 * killed rather than slow. Then `maxRetries: 1` bought a second 30s of the same, and the
 * lane's OWN retry (activity/lane.ts) bought two more: four attempts, none of which was
 * ever given enough time, and 132s of a parent holding a phone for a reply that said the
 * search hit a snag.
 *
 * So: one attempt, long enough to actually finish. The SDK retry is REMOVED rather than
 * shortened because the lane already retries and already logs the attempt — two invisible
 * tries underneath one visible one is how the wall clock quadrupled without anyone
 * choosing it.
 */
export const ACTIVITY_CLIENT_OPTIONS = { timeout: 50_000, maxRetries: 0 } as const;

/**
 * Options for a model call inside a CRON-HOSTED SWEEP or drained batch job — the
 * weekly registration-verify, discovery, inference, week-plan, rank/curate, the
 * followup and intros composers. Nobody is holding a phone, but the hosting
 * function's wall is real: every cron route here runs at maxDuration 300 (drain
 * at 800 with its own 700s budget), while the SDK's silent defaults are 600s +
 * 2 retries — one stalled call may legally outlive the whole window (2026-09-03
 * audit P1-7: registration-verify claims its week BEFORE working, so that stall
 * burned the claim and the sweep silently skipped to next Monday). 60s bounds
 * one request; with one retry the worst case is ~2min, inside 300s with room
 * for the rest of the sweep and the finally-flush.
 */
export const CRON_SWEEP_CLIENT_OPTIONS = { timeout: 60_000, maxRetries: 1 } as const;

/** Every client budget: time-to-headers bound (ms) + SDK retry count, both
 * mandatory — the whole point is that neither can silently ride an SDK default. */
export interface AnthropicBudget {
  timeout: number;
  maxRetries: number;
  /** Tests point this at a local server. Production leaves it unset. */
  fetch?: typeof fetch;
}

/**
 * The ONE web door that builds a Claude client (audit P1-7). Construction itself
 * is createRoutedClient in @hale/agent, class parent_reply. This function forces
 * every caller to state a budget, because the SDK's silent defaults (600s, 2
 * retries) are bigger than every serverless window this app runs in. A missing
 * Gemini key throws when the client is built. Unset routing is the Gemini
 * default. A Bedrock route needs its own credentials.
 */
/**
 * Every client this factory returns is ALSO handed through `traceAnthropic`
 * (lib/analytics/llm-trace.ts): one privacy-mode `$ai_generation` per call once
 * POSTHOG_PROJECT_API_KEY is set, and only the line a failed call logs until then. `stage`
 * labels the call for the LLM dashboard; an unlabeled client reports 'unattributed'.
 */
/**
 * Which router class a traced stage runs under, so each lane has its own
 * MODEL_ROUTE_<CLASS> (VIL-952). Reads, screens, classifiers and extractors that
 * never write a parent line are background_classify_extract; everything that
 * writes or reasons toward a parent line stays parent_reply.
 */
const BACKGROUND_STAGES: ReadonlySet<HaleStage> = new Set<HaleStage>([
  'triage',
  'reply_intent',
  'memory_infer',
  'intake_extract',
  'inbound_screen',
  'classify_event',
  'kid_relevance',
  'claim_read',
  'retention',
  'discovery',
  'registration',
  'reviewer',
]);

export type ModelTaskClass =
  | 'parent_reply'
  | 'background_classify_extract'
  | 'hard_reasoning_rules'
  | 'vision_photos_flyers'
  | 'triage_relevance';

export function taskClassForStage(stage: HaleStage | undefined): ModelTaskClass {
  return stage && BACKGROUND_STAGES.has(stage) ? 'background_classify_extract' : 'parent_reply';
}

/**
 * True when the lane's route has its credential. A Gemini lane runs without an
 * Anthropic key. A missing Gemini key is still a named error at the call.
 */
export function modelConfigured(taskClass: ModelTaskClass = 'parent_reply'): boolean {
  let provider: string;
  try {
    provider = resolveTaskRoute(taskClass, process.env, 'runtime').provider;
  } catch {
    return false;
  }
  if (provider === 'gemini') return Boolean(process.env.GEMINI_API_KEY);
  if (provider === 'bedrock') {
    return Boolean(process.env.BEDROCK_AWS_ACCESS_KEY_ID ?? process.env.AWS_ACCESS_KEY_ID);
  }
  if (provider === 'gateway') return Boolean(process.env.AI_GATEWAY_API_KEY);
  return false;
}

export function budgetedAnthropic(
  budget: AnthropicBudget,
  trace: {
    stage?: HaleStage;
    taskClass?: ModelTaskClass;
    /**
     * Route env for this client. Absent reads `process.env`, as before. A caller
     * that must pin its route (the fast reply) passes its own env so a process-wide
     * `MODEL_ROUTE_*` cannot move it, and the key check reads that same env.
     */
    env?: Record<string, string | undefined>;
    /** False skips the router's peer. The caller owns the next step. */
    failover?: boolean;
    /**
     * Gemini `cachedContents` for system and tools. `cache_control` is not a
     * Gemini breakpoint. Coach sets this on its own. The email-alert, kid-judge,
     * inbound-screen, and kid-relevance escalation clients set it too.
     */
    contextCache?: boolean;
  } = {},
): Anthropic {
  const taskClass = trace.taskClass ?? taskClassForStage(trace.stage);
  return traceAnthropic(
    createRoutedClient({
      taskClass,
      timeout: budget.timeout,
      maxRetries: budget.maxRetries,
      fetch: budget.fetch,
      scope: 'runtime',
      ...(trace.env ? { env: trace.env } : {}),
      ...(trace.failover === false ? { failover: false } : {}),
      ...(trace.contextCache === true || trace.stage === 'coach' ? { contextCache: true } : {}),
    }) as Anthropic,
    { stage: trace.stage },
  );
}

/**
 * Pin for the email-alert and Kat classifier clients. A process-wide
 * background route cannot move them onto Bedrock. Bedrock Sonnet 4.6 stays
 * the parent-reply failover only.
 */
export const GEMINI_BACKGROUND_ROUTE = 'gemini:gemini-4-hydrogen';

export function geminiBackgroundEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...env,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: GEMINI_BACKGROUND_ROUTE,
  };
}

/** A gateway transport (VIL-556): built only for a clearance minted for `provider`,
 * checked before the key is read or the client exists. The provider is the model this
 * client will call. An unknown gateway model is not on the Google-content list, so a
 * clearance for it is minted only when the origin is not Google-derived. */
export function budgetedAiGateway(
  budget: AnthropicBudget,
  clearance: ProviderClearance,
  provider: string,
  trace: { stage?: HaleStage } = {},
): Anthropic {
  assertClearance(clearance, provider);
  const apiKey = process.env.AI_GATEWAY_API_KEY ?? process.env.VERCEL_KEY ?? process.env.JEV_KEY;
  if (!apiKey) throw new Error('AI_GATEWAY_API_KEY is not set');
  return traceAnthropic(
    createClaudeClient({
      apiKey,
      baseURL: 'https://ai-gateway.vercel.sh',
      timeout: budget.timeout,
      maxRetries: budget.maxRetries,
      fetch: budget.fetch,
      scope: 'runtime',
    }),
    trace,
  );
}

/** Gemini escalation for the kid-relevance first pass. One attempt, 12s, then the current judge. */
export const FIRST_PASS_HAIKU_BUDGET = { timeout: 12_000, maxRetries: 0 } as const;

const FIRST_PASS_ESCALATION_DEFAULT = 'gemini:gemini-4-hydrogen';
const FIRST_PASS_ESCALATION_MODELS = new Set(['gemini-4-hydrogen', 'gemini-4-neon']);

function nonempty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Escalation route for the kid-relevance first pass. Gemini 4 hydrogen on GCP
 * by default. `FIRST_PASS_ESCALATION_ROUTE` may name `gemini:gemini-4-hydrogen`
 * or `gemini:gemini-4-neon`. Bedrock, Gateway, and direct Anthropic are rejected.
 */
export function firstPassEscalationRoute(env: Record<string, string | undefined> = process.env): {
  provider: 'gemini';
  model: string;
  spec: string;
} {
  const spec = nonempty(env.FIRST_PASS_ESCALATION_ROUTE) ?? FIRST_PASS_ESCALATION_DEFAULT;
  const colon = spec.indexOf(':');
  const provider = (colon === -1 ? spec : spec.slice(0, colon)).trim().toLowerCase();
  const model = colon === -1 ? '' : spec.slice(colon + 1).trim();
  if (provider !== 'gemini') {
    throw new Error('FIRST_PASS_ESCALATION_ROUTE must be gemini');
  }
  if (!model) throw new Error('FIRST_PASS_ESCALATION_ROUTE is missing a model id');
  if (!FIRST_PASS_ESCALATION_MODELS.has(model)) {
    throw new Error(
      'FIRST_PASS_ESCALATION_ROUTE gemini model must be gemini-4-hydrogen or gemini-4-neon',
    );
  }
  return { provider, model, spec: `${provider}:${model}` };
}

/**
 * Gemini 4 on GCP for the first-pass escalation. A minted clearance for
 * `provider` is required (rule #1). The route is pinned on the env this client
 * reads, so another process route cannot take the call. Context cache is on.
 * A Gemini miss does not fail over to Claude.
 */
export function budgetedFirstPassEscalation(
  clearance: ProviderClearance,
  provider: string,
  trace: { stage?: HaleStage } = {},
): Anthropic {
  assertClearance(clearance, provider);
  const route = firstPassEscalationRoute();
  const env = {
    ...process.env,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: route.spec,
  };
  return traceAnthropic(
    createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: FIRST_PASS_HAIKU_BUDGET.timeout,
      maxRetries: FIRST_PASS_HAIKU_BUDGET.maxRetries,
      scope: 'runtime',
      env,
      contextCache: true,
      failover: false,
    }) as Anthropic,
    { stage: trace.stage },
  );
}

let cached: Anthropic | undefined;
let cachedActivity: Anthropic | undefined;
let cachedDiscoveryActivity: Anthropic | undefined;

export function pipelineClient(): AgentClient {
  cached ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'classify_event' });
  return cached;
}

let cachedEmailAlert: Anthropic | undefined;

/**
 * Email-alert writer, appointment judge, and the sentinel classify call.
 * Pinned to Gemini 4 hydrogen. Prompt cache is on because the stage is
 * background classify/extract.
 */
export function emailAlertClient(): AgentClient {
  cachedEmailAlert ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'classify_event',
    env: geminiBackgroundEnv(),
    contextCache: true,
    failover: false,
  });
  return cachedEmailAlert;
}

/** The client for {@link ACTIVITY_CLIENT_OPTIONS}, process-cached for the same reason
 * the others are. */
export function activityClient(): AgentClient {
  cachedActivity ??= budgetedAnthropic(ACTIVITY_CLIENT_OPTIONS, { stage: 'activity' });
  return cachedActivity;
}

/** The same activity-lane budget, labeled `discovery` for the LLM dashboard. Only
 * discoverForFamily (lib/village/discover.ts) uses it; the SMS activity lane keeps
 * {@link activityClient} and its own label. A separate cached instance because the
 * stage is fixed when the client is traced. */
export function discoveryActivityClient(): AgentClient {
  cachedDiscoveryActivity ??= budgetedAnthropic(ACTIVITY_CLIENT_OPTIONS, { stage: 'discovery' });
  return cachedDiscoveryActivity;
}
