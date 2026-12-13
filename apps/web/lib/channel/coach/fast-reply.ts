import { type AgentClient, BEDROCK_FAILOVER_MODEL, GEMINI_FLASH_MODEL } from '@hale/agent';
import type { TurnOfferLedger } from '~/lib/channel/coach/tools';
import { TURN_FAST_REPLY_ATTEMPT_MS } from '~/lib/channel/config';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';

/** Gemini Flash. The one Flash id, shared with the other background lanes. */
export const FAST_REPLY_MODEL = GEMINI_FLASH_MODEL;

/** Bedrock failover when Flash does not answer. The us profile of Opus 4.6. */
export const FAST_REPLY_FALLBACK_MODEL = BEDROCK_FAILOVER_MODEL;

/**
 * What this turn has already found, as facts the fast reply can hand over. No sentence:
 * the reply is still the composed coach skill (rule #2). Absent when the turn has
 * found nothing, and the skill's own question is what moves it forward.
 */
export interface FoundThisTurn {
  title: string;
  venue: string | null;
  url: string | null;
}

export function foundThisTurn(ledger: TurnOfferLedger): FoundThisTurn[] | undefined {
  const offers = ledger.read().map((offer) => ({
    title: offer.title,
    venue: offer.venue,
    url: offer.url ?? null,
  }));
  const links = ledger.findLinks().map((link) => ({
    title: link.title,
    venue: null as string | null,
    url: link.url,
  }));
  const rows = [...offers, ...links];
  return rows.length > 0 ? rows : undefined;
}

/** The route this client pins, closed over the caller's env so a process-wide
 * `MODEL_ROUTE_PARENT_REPLY` cannot point the fast reply somewhere else. */
export function fastReplyRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_PARENT_REPLY: `gemini:${FAST_REPLY_MODEL}`,
    MODEL_FALLBACK_PARENT_REPLY: `bedrock:${FAST_REPLY_FALLBACK_MODEL}`,
  };
}

/**
 * Gemini Flash, failing over to Bedrock Opus 4.6 through the model router.
 *
 * The client is `budgetedAnthropic` (audit P1-7): the attempt timeout is a budget
 * the door requires, not an SDK default. That timeout is what makes the failover
 * happen: a turn abort is not a failover error, and the Gemini client's own default
 * would spend the rest of the 90s on the first provider. Each attempt is short
 * enough that both fit in the fast-reply budget. `maxRetries` 1 is the other
 * provider, not a second wait on the first (the router zeroes the primary's
 * retries when a fallback exists).
 */
export function createFastReplyClient(options?: {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeout?: number;
}): AgentClient {
  return budgetedAnthropic(
    {
      timeout: options?.timeout ?? TURN_FAST_REPLY_ATTEMPT_MS,
      maxRetries: 1,
      ...(options?.fetch ? { fetch: options.fetch } : {}),
    },
    { stage: 'coach', env: fastReplyRouteEnv(options?.env) },
  );
}

/**
 * A lit Kat 1:1 reply. Same Flash route as the fast reply, with the coach's own
 * timeout: a tool round still has to finish. Hydrogen at thinkingLevel low was
 * 15–20s on this prompt (Preview, Dec 13); the prefill of the coach skill is
 * what that model spends, and Flash is the conversational lane.
 */
export function createKatReplyClient(options?: {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeout?: number;
}): AgentClient {
  return budgetedAnthropic(
    {
      timeout: options?.timeout ?? HOT_SMS_CLIENT_OPTIONS.timeout,
      maxRetries: HOT_SMS_CLIENT_OPTIONS.maxRetries,
      ...(options?.fetch ? { fetch: options.fetch } : {}),
    },
    { stage: 'coach', env: fastReplyRouteEnv(options?.env) },
  );
}
