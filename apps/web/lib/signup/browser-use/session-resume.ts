import { BrowserUseApiError, type BrowserUseSecretBinding } from './client';
import {
  type BrowserTracker,
  type BrowserUseEngineDeps,
  CHECKOUT_KEEP_ALIVE_SECONDS,
  DEAD_QUEUE_STATUSES,
  POLL_INTERVAL_MS,
  QUEUE_DISPATCH_DEADLINE_MS,
  signupRunModel,
} from './engine';

export interface ResumeTurnTracker extends BrowserTracker {
  /**
   * VIL-825 · set just before a run's create leaves the process: from then on a run may
   * exist, even when no id comes back.
   */
  runAttempted: boolean;
  /** Set once Browser Use took the turn: a later refusal is of a question, not of the turn. */
  turnTaken: boolean;
}

/**
 * VIL-897 · the turn after a takeover. The run that handed the parent the link has already
 * finished, and they used the live page, so Browser Use's continuation is a new run on that
 * same session (`POST /runs` with `sessionId`). It reuses the browser that was kept alive
 * and the page they left. Omitting `browserSettings` is what keeps that browser: sending
 * them would open another one. `keepAlive` is Hale's own 15 minutes, the same window as the
 * run that handed the page over. A queued message on an idle session stays `pending` and
 * never grows a run, which is what left a code or a captcha resume pending.
 *
 * A session that is still busy answers 409. The continuation is then queued with interrupt,
 * which cancels the run still marked active, and Hale waits for that turn to dispatch.
 * `run_cancelled` when Browser Use drops it, `timeout` when it never dispatches.
 */
export async function resumeSessionRun(
  deps: BrowserUseEngineDeps,
  tracker: ResumeTurnTracker,
  input: {
    sessionId: string;
    text: string;
    maxCostUsd: number;
    outputSchema: Record<string, unknown>;
    /** Credential aliases for the same account. Omitted when the run has none. */
    secretBindings?: BrowserUseSecretBinding[];
  },
): Promise<{ ok: true; runId: string } | { ok: false; detail: 'run_cancelled' | 'timeout' }> {
  tracker.runAttempted = true;
  try {
    const run = await deps.api.createRun({
      task: input.text,
      outputSchema: input.outputSchema,
      ...signupRunModel(),
      sessionId: input.sessionId,
      keepAlive: CHECKOUT_KEEP_ALIVE_SECONDS,
      agentmail: false,
      maxCostUsd: input.maxCostUsd,
      ...(input.secretBindings ? { secretBindings: input.secretBindings } : {}),
    });
    tracker.turnTaken = true;
    tracker.runId = run.id;
    console.info({ runId: run.id }, 'browser use: takeover resume is a follow-up run');
    return { ok: true, runId: run.id };
  } catch (error) {
    if (!(error instanceof BrowserUseApiError) || error.status !== 409) throw error;
  }
  const message = await deps.api.queueSessionMessage(input.sessionId, {
    text: input.text,
    interrupt: true,
  });
  tracker.turnTaken = true;
  let queued = message.needsConfirmation
    ? await deps.api.confirmQueuedMessage(input.sessionId, message.id)
    : message;
  console.info(
    { status: queued.status, held: message.needsConfirmation },
    'browser use: session was busy, queued the takeover resume',
  );
  const deadline = deps.now().getTime() + QUEUE_DISPATCH_DEADLINE_MS;
  while (!queued.runId) {
    if (DEAD_QUEUE_STATUSES.has(queued.status)) return { ok: false, detail: 'run_cancelled' };
    if (deps.now().getTime() >= deadline) return { ok: false, detail: 'timeout' };
    await deps.sleep(POLL_INTERVAL_MS);
    queued = await deps.api.getQueuedMessage(input.sessionId, queued.id);
  }
  tracker.runId = queued.runId;
  await deps.api.setSessionCostCap(input.sessionId, input.maxCostUsd);
  return { ok: true, runId: queued.runId };
}
