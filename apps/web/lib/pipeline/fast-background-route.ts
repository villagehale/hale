/**
 * Hydrogen for a background classify/extract read that sits on a parent's reply.
 *
 * The class default is already gemini-4-hydrogen. This env is the client's own,
 * so a process-wide background route cannot move a reply-path read (the
 * off-domain screen, an iMessage effect, an edit) onto a slower model. The
 * read thinks at thinkingLevel low with summaries off.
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
