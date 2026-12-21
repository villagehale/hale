import type Anthropic from '@anthropic-ai/sdk';
import { createRoutedClient, emailCalendarRouteEnv } from '@hale/agent';
import { type HaleStage, traceAnthropic } from '../analytics/llm-trace.js';

/**
 * Raw Anthropic SDK client.
 *
 * Replaces the former Mastra / Vercel-AI-SDK provider abstraction. We call
 * `messages.create` directly so the raw `tool_use` blocks stay visible — hard
 * rule #3 (Reviewer must COUNT the verification tools it actually invoked)
 * needs them, and Mastra's structuredOutput hid them.
 *
 * Model ids live in @hale/agent (the single source + task→model routing); we
 * re-export them here so existing worker importers keep their import path.
 */

export { HAIKU_MODEL, SONNET_MODEL, OPUS_MODEL } from '@hale/agent';

/** Under the web function wall. The SDK default is 600s plus two retries. */
export const ANTHROPIC_TIMEOUT_MS = 60_000;
export const ANTHROPIC_MAX_RETRIES = 1;

let client: Anthropic | undefined;

/**
 * The ONE worker Anthropic client, handed through `traceAnthropic`: privacy-mode
 * `$ai_generation` events once POSTHOG_PROJECT_API_KEY is set, the bare client until then.
 * `stage` labels a call site for the LLM dashboard; the raw client stays cached once.
 */
export function anthropicClient(stage?: HaleStage): Anthropic {
  client ??= createRoutedClient({
    taskClass: 'parent_reply',
    timeout: ANTHROPIC_TIMEOUT_MS,
    maxRetries: ANTHROPIC_MAX_RETRIES,
    scope: 'runtime',
  }) as Anthropic;
  return traceAnthropic(client, stage ? { stage } : {});
}

let emailCalendarClient: Anthropic | undefined;

/**
 * Gmail and calendar classification. Gemini 4 on GCP, failover off, so a miss
 * cannot continue on Bedrock. One attempt: the sweep's next pass is the retry.
 * The route env is snapshotted at first use, the same pin as the Kat alert client.
 */
export function emailCalendarClassifierClient(): Anthropic {
  emailCalendarClient ??= traceAnthropic(
    createRoutedClient({
      taskClass: 'background_classify_extract',
      timeout: ANTHROPIC_TIMEOUT_MS,
      maxRetries: 0,
      scope: 'runtime',
      env: emailCalendarRouteEnv(),
      failover: false,
    }) as Anthropic,
    { stage: 'classify_event' },
  );
  return emailCalendarClient;
}
