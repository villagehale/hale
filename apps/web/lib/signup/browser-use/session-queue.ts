import {
  type BrowserTracker,
  type BrowserUseEngineDeps,
  DEAD_QUEUE_STATUSES,
  POLL_INTERVAL_MS,
  QUEUE_DISPATCH_DEADLINE_MS,
} from './engine';

export interface QueuedTurnTracker extends BrowserTracker {
  /**
   * VIL-825 · set just before a run's create, or a turn's POST, leaves the process: from then
   * on a run may exist, even when no id comes back.
   */
  runAttempted: boolean;
  /** Set once Browser Use took the turn: a later refusal is of a question, not of the turn. */
  turnTaken: boolean;
}

/**
 * VIL-718 · the next turn of a session whose browser is still open (POST /sessions/{id}/queue),
 * so the agent carries on in the browser the parent just used instead of starting a new one.
 * Waits for the turn to dispatch, then caps its run. `run_cancelled` when Browser Use dropped
 * the turn, `timeout` when it never dispatched. A Browser Use error throws, for the caller's
 * own `api_error`; the tracker then says how far the turn got.
 */
export async function queueSessionRun(
  deps: BrowserUseEngineDeps,
  tracker: QueuedTurnTracker,
  input: { sessionId: string; text: string; maxCostUsd: number },
): Promise<{ ok: true; runId: string } | { ok: false; detail: 'run_cancelled' | 'timeout' }> {
  tracker.runAttempted = true;
  const message = await deps.api.queueSessionMessage(input.sessionId, {
    text: input.text,
    interrupt: false,
  });
  tracker.turnTaken = true;
  // A held turn never dispatches until Hale authorizes the next charged run.
  // The parent already tapped done, which is that authorization.
  let queued = message.needsConfirmation
    ? await deps.api.confirmQueuedMessage(input.sessionId, message.id)
    : message;
  console.info(
    { status: queued.status, held: message.needsConfirmation },
    'browser use: queued the next turn',
  );
  const messageId = queued.id;
  const deadline = deps.now().getTime() + QUEUE_DISPATCH_DEADLINE_MS;
  while (!queued.runId) {
    if (DEAD_QUEUE_STATUSES.has(queued.status)) return { ok: false, detail: 'run_cancelled' };
    if (deps.now().getTime() >= deadline) return { ok: false, detail: 'timeout' };
    await deps.sleep(POLL_INTERVAL_MS);
    queued = await deps.api.getQueuedMessage(input.sessionId, messageId);
  }
  tracker.runId = queued.runId;
  await deps.api.setSessionCostCap(input.sessionId, input.maxCostUsd);
  return { ok: true, runId: queued.runId };
}
