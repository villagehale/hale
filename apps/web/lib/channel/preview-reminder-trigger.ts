import type { Database } from '@hale/db';
import { previewCaptureRequested } from '~/lib/channel/preview-capture-transport';
import { fakeSender, previewRouteGate } from '~/lib/channel/preview-fake-inbound';
import { familyIsAllSyntheticProbe } from '~/lib/channel/probe-household';
import { resolveVerifiedChannelByPhone } from '~/lib/channels/sms-consent-core';
import {
  type ChannelSendJob,
  type ReminderRunDeps,
  type ReminderRunResult,
  defaultReminderRunDeps,
  runReminderCron,
} from '~/lib/loop/reminders/run';

export { familyIsAllSyntheticProbe };

/**
 * VIL-466 · Preview-only trigger for the reminder cron, scoped to ONE fake family.
 *
 * Reminders are the texts Hale sends on its own, so a proof run has to fire them, not
 * just reply turns. Vercel Cron does not run on Preview; this route runs the same
 * `runReminderCron` the hourly cron runs, with its readers narrowed to one family, and
 * the sends leave through the same channel.send dispatch (and so the capture transport).
 *
 * Same four gates and the same bearer secret as the fake inbound door. The family is
 * named by a fictional +1 437-555 number, and EVERY SMS channel in that family must sit
 * in that range, so a reminder can never fan out to a real co-parent or caregiver.
 */

type Env = Readonly<Record<string, string | undefined>>;

export interface PreviewReminderTriggerDeps {
  database: Database;
  env?: Env;
  /** The cron's readers and ports; tests swap the enqueue for an in-process dispatch. */
  reminderDeps?: () => ReminderRunDeps;
  runCron?: typeof runReminderCron;
  /** After the run, e.g. kick the drain so the queued sends leave now. */
  afterRun?: () => Promise<void> | void;
  now?: () => Date;
  /**
   * VIL-474 · Preview proof door. When PREVIEW_CAPTURE_TRANSPORT=on, each channel.send job
   * goes straight through this (the same dispatchLoopMessage → capture transport the drain
   * runs) instead of pg-boss, and `afterRun` (the drain kick) is skipped. On Preview the
   * queue never persisted the job, so the reminder was marked sent and nothing left.
   */
  dispatchInProcess?: (job: ChannelSendJob) => Promise<void>;
}

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status });
}

/** The cron's audience and due rows, narrowed to one family. Everything else is the cron's. */
export function scopeReminderDepsToFamily(
  deps: ReminderRunDeps,
  familyId: string,
): ReminderRunDeps {
  return {
    ...deps,
    // Already one allowlist-free, all-synthetic family: the env allowlist does not apply.
    scopeFamilies: (rows) => [...rows],
    selectReminderParents: async (db) =>
      (await deps.selectReminderParents(db)).filter((p) => p.familyId === familyId),
    selectReminderCaregivers: async (db) =>
      (await deps.selectReminderCaregivers(db)).filter((s) => s.familyId === familyId),
    loadDueReminders: async (db, now) =>
      (await deps.loadDueReminders(db, now)).filter((r) => r.familyId === familyId),
    enqueue: async (job) => {
      if (job.familyId !== familyId) throw new Error('preview reminder: job outside the family');
      await deps.enqueue(job);
    },
  };
}

/** POST { phone: "+1437555XXXX" } — fire the due reminders of that fake family. */
export async function handlePreviewReminderTrigger(
  req: Request,
  deps: PreviewReminderTriggerDeps,
): Promise<Response> {
  const env = deps.env ?? process.env;
  const shut = previewRouteGate(req, env);
  if (shut) return shut;

  let payload: { phone?: unknown };
  try {
    payload = (await req.json()) as typeof payload;
  } catch {
    return json({ error: 'malformed' }, 400);
  }
  const phone = fakeSender(payload.phone);
  if (!phone) return json({ error: 'sender_not_fictional' }, 400);

  const channel = await resolveVerifiedChannelByPhone(deps.database, phone);
  if (!channel) return json({ error: 'no_family' }, 404);
  if (!(await familyIsAllSyntheticProbe(deps.database, channel.familyId))) {
    return json({ error: 'family_not_fictional' }, 400);
  }

  const loaded = (deps.reminderDeps ?? defaultReminderRunDeps)();
  const inProcess = previewCaptureRequested(env) && deps.dispatchInProcess !== undefined;
  const base: ReminderRunDeps =
    inProcess && deps.dispatchInProcess ? { ...loaded, enqueue: deps.dispatchInProcess } : loaded;
  const run = deps.runCron ?? runReminderCron;
  const summary: ReminderRunResult = await run(
    deps.database,
    scopeReminderDepsToFamily(base, channel.familyId),
    deps.now?.() ?? new Date(),
  );
  if (!inProcess) await deps.afterRun?.();
  return json({ ok: true, ...summary, dispatch: inProcess ? 'in_process' : 'queued' });
}
