import { browserUseApiFromEnv } from './client';

/**
 * VIL-976 · tell the Browser Use session already filling a signup that the child
 * or the session changed. The same session id is kept: this queues a follow-up
 * on that session and does not open a new browser.
 *
 * The follow-up text is facts, not a parent-facing sentence. A missing API key
 * is named `not_configured`. Tests inject this port and never call Browser Use.
 */

export interface SignupSessionUpdate {
  sessionId: string;
  childFirstName: string | null;
  session: { id: string; label: string } | null;
  approvedPriceCents: number | null;
  interrupt: boolean;
}

export type SignupSessionUpdateResult = 'updated' | 'absent' | 'failed';

export interface SignupSessionUpdater {
  update(input: SignupSessionUpdate): Promise<SignupSessionUpdateResult>;
}

export function signupSessionUpdateTask(input: SignupSessionUpdate): string {
  return JSON.stringify({
    change: 'mid_signup',
    childFirstName: input.childFirstName,
    session: input.session,
    approvedPriceCents: input.approvedPriceCents,
  });
}

export function createSignupSessionUpdater(
  apiFromEnv: typeof browserUseApiFromEnv = browserUseApiFromEnv,
): SignupSessionUpdater {
  return {
    async update(input) {
      const loaded = apiFromEnv();
      if (!loaded.api) {
        console.info(
          { reason: 'session_update', absent: loaded.skipped, missing: loaded.missing },
          'signup change: browser session not updated',
        );
        return 'absent';
      }
      try {
        await loaded.api.queueSessionMessage(input.sessionId, {
          text: signupSessionUpdateTask(input),
          interrupt: input.interrupt,
        });
        return 'updated';
      } catch (err) {
        console.info(
          { reason: 'session_update_failed', detail: err instanceof Error ? err.name : 'unknown' },
          'signup change: browser session update failed',
        );
        return 'failed';
      }
    },
  };
}
