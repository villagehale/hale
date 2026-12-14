import {
  FAST_BACKGROUND_MODEL,
  FAST_BACKGROUND_PROVIDER,
  FAST_BACKGROUND_ROUTE,
  fastBackgroundRouteEnv,
} from '~/lib/pipeline/fast-background-route';

/**
 * The off-domain screen read, and only that read.
 *
 * The lane's composers — the general answer, a medical answer, and a crisis
 * moment — stay on the client the lane already used. This env is handed to the
 * screen's own client so a process-wide background route cannot move the read
 * onto gemini-3.8-flash. Gemini 4 rejects `thinkingBudget: 0` and `MINIMAL`
 * (both 400). The fastest legal read is hydrogen at thinkingLevel low with
 * thought summaries off (gemini-provider.mjs).
 */
export const INBOUND_SCREEN_PROVIDER = FAST_BACKGROUND_PROVIDER;
export const INBOUND_SCREEN_MODEL = FAST_BACKGROUND_MODEL;
export const INBOUND_SCREEN_ROUTE = FAST_BACKGROUND_ROUTE;

export function inboundScreenRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return fastBackgroundRouteEnv(base);
}
