import { productClient } from '~/lib/analytics/posthog-node';

/**
 * VIL-918 · alias the browser person onto the intake session.
 *
 * `distinctId` is the person the visit already used. `sessionId` is the id
 * `first_text_received` is captured on. The family does not exist yet; VIL-919
 * aliases onward to the family hash. A missing product key is `not_configured`
 * (rule #11). The token row is the join either way, so a failed alias does not
 * un-resolve it.
 */
export type TextStartJoinOutcome = 'sent' | 'not_configured' | 'failed';

let absenceLogged = false;

export async function aliasTextStartPerson(
  distinctId: string,
  sessionId: string,
): Promise<TextStartJoinOutcome> {
  if (!distinctId || !sessionId || distinctId === sessionId) return 'failed';
  const client = productClient();
  if (!client) {
    if (!absenceLogged) {
      absenceLogged = true;
      console.warn('text-start: PostHog alias skipped — not_configured');
    }
    return 'not_configured';
  }
  try {
    const aliasing = client as unknown as {
      alias?: (data: { distinctId: string; alias: string }) => void;
    };
    if (typeof aliasing.alias !== 'function') return 'failed';
    aliasing.alias({ distinctId, alias: sessionId });
    await client.flush();
    return 'sent';
  } catch (err) {
    console.warn('text-start: alias failed', {
      err: err instanceof Error ? err.name : 'unknown',
    });
    return 'failed';
  }
}
