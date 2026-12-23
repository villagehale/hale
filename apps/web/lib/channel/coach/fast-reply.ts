import { type AgentClient, resolveBedrockFailoverModel } from '@hale/agent';
import type { TurnOfferLedger } from '~/lib/channel/coach/tools';
import { TURN_FAST_REPLY_ATTEMPT_MS } from '~/lib/channel/config';
import { budgetedAnthropic } from '~/lib/pipeline/client';
import { linkRef } from './activity-links';

/** The parent_reply model. A flash pin is not this lane. */
export const FAST_REPLY_MODEL = 'gemini-4-hydrogen';

/** Bedrock backup. `BEDROCK_FAILOVER_MODEL` wins; otherwise the us profile of Sonnet 4.6. */
export function fastReplyFallbackModel(
  env: Record<string, string | undefined> = process.env,
): string {
  return resolveBedrockFailoverModel(env);
}

/**
 * What this turn has already found, as facts the fast reply can hand over. No sentence:
 * the reply is still the composed coach skill (rule #2). Absent when the turn has
 * found nothing, and the skill's own question is what moves it forward.
 *
 * `ref` is the page's citation, not the URL. A typed URL is stripped before send;
 * the model cites the ref and code attaches the page.
 */
export interface FoundThisTurn {
  title: string;
  venue: string | null;
  ref: string | null;
}

export function foundThisTurn(ledger: TurnOfferLedger): FoundThisTurn[] | undefined {
  const rows: FoundThisTurn[] = [
    ...ledger.finds().map((find) => ({
      title: find.title,
      venue: null as string | null,
      ref: find.url ? linkRef(find.url) : null,
    })),
    ...ledger.read().map((offer) => ({
      title: offer.title,
      venue: offer.venue,
      ref: offer.url ? linkRef(offer.url) : null,
    })),
    ...ledger.findLinks().map((link) => ({
      title: link.title,
      venue: null as string | null,
      ref: linkRef(link.url),
    })),
  ];
  const seen = new Set<string>();
  const unique = rows.filter((row) => {
    const key = `${row.title}\0${row.ref ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.length > 0 ? unique : undefined;
}

/** The parent_reply route, closed over the caller's env so a process-wide
 * pin cannot point this lane at another model. Bedrock stays the backup. */
export function fastReplyRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_PARENT_REPLY: `gemini:${FAST_REPLY_MODEL}`,
    MODEL_FALLBACK_PARENT_REPLY: `bedrock:${fastReplyFallbackModel(base)}`,
  };
}

/**
 * Gemini on the parent_reply route, failing over to {@link fastReplyFallbackModel}.
 *
 * The client is `budgetedAnthropic` (audit P1-7): the attempt timeout is a budget
 * the door requires, not an SDK default. That timeout is what makes the failover
 * happen: a turn abort is not a failover error, and the Gemini client's own default
 * would spend the rest of the 180s on the first provider. The Gemini attempt is
 * short enough to fail over inside the fast-reply budget. Bedrock then gets its
 * own window. Gemini retries transient errors when the remaining budget can
 * hold the backoff. A parent-reply timeout retries Gemini once, then Bedrock.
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
