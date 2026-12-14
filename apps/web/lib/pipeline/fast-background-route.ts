/**
 * Hydrogen for a background classify/extract read that sits on a parent's reply.
 *
 * The class default is gemini-3.8-flash. Intake already moved off it: that model
 * aborts, and the router then redoes the call on Bedrock. A reply-path read
 * (the off-domain screen, an iMessage effect, an edit) was paying that redo
 * before the first bubble. This env is the client's own, so a process-wide
 * background route cannot put the read back on flash.
 */
export const FAST_BACKGROUND_PROVIDER = 'gemini';
export const FAST_BACKGROUND_MODEL = 'gemini-4-hydrogen';
export const FAST_BACKGROUND_ROUTE = `${FAST_BACKGROUND_PROVIDER}:${FAST_BACKGROUND_MODEL}`;

export function fastBackgroundRouteEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...base,
    MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: FAST_BACKGROUND_ROUTE,
  };
}
