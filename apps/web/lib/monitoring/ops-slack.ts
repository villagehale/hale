/**
 * Ops pages for service alerts — inbound webhook crashes, delivery
 * health, and the off-Vercel cron dead-man — go to Slack #ops.
 *
 * This is not parent messaging. Linq sends to families do not call here,
 * and this module does not text anyone. The incoming-webhook URL is the whole
 * configuration: no founder phone, no messaging credentials. An absent or non-https URL
 * is a named skip, logged, never a silent success and never an SMS fallback (rule #11).
 *
 * Preview and Development share Production's `OPS_SLACK_WEBHOOK_URL`. Every #ops post
 * in this app goes through `postOpsSlack`, so a non-production deploy is withheld here
 * and nowhere else: Preview via `isPreviewDeploy` (`VERCEL_ENV` exactly `preview`),
 * and any other value that is not exactly `production` (Development, unset, local).
 * The withhold log names the deploy and the channel. It does not include the alert
 * text. Production posts as before.
 *
 * Database-independent on purpose. The page has to leave the instance when the
 * database is what just failed, so this file imports neither Drizzle nor `~/lib/db`.
 */

import { isPreviewDeploy } from '~/lib/preview/family-scope';

/** #ops in the hale-p8d7001 workspace. The incoming webhook should be bound to this
 * channel; the payload repeats the id so a webhook that honors `channel` still lands
 * there when `SLACK_OPS_CHANNEL` is unset. */
export const OPS_SLACK_CHANNEL_DEFAULT = 'C0C5XMCAQ56';

const SLACK_TIMEOUT_MS = 4_000;

export type OpsPageOutcome =
  | 'sent'
  | 'failed'
  | 'skipped_not_configured'
  | 'skipped_not_production';

/** Production is the only deploy that may post. Preview uses {@link isPreviewDeploy};
 * Development and every other non-production `VERCEL_ENV` withhold the same way. */
function opsPostWithheld(): boolean {
  if (isPreviewDeploy()) return true;
  return process.env.VERCEL_ENV !== 'production';
}

export function opsSlackChannel(): string {
  return process.env.SLACK_OPS_CHANNEL?.trim() || OPS_SLACK_CHANNEL_DEFAULT;
}

/** Names still missing before a page can leave. An unset or non-https URL is the
 * same gap: nobody is watching, and it must be said. */
export function opsSlackMissing(): string[] {
  const webhookUrl = process.env.OPS_SLACK_WEBHOOK_URL?.trim();
  if (!webhookUrl || !webhookUrl.startsWith('https://')) {
    return ['OPS_SLACK_WEBHOOK_URL'];
  }
  return [];
}

/**
 * Post one ops alert to Slack #ops. Never throws. Does not log the webhook URL
 * (it is a secret) or the body (callers already scrubbed it; a later caller must
 * not grow a leak by this function echoing them).
 */
export async function postOpsSlack(
  text: string,
  fetchImpl: typeof fetch = fetch,
  options?: { outsideProduction?: boolean; channel?: string },
): Promise<OpsPageOutcome> {
  // An unsent parent turn pages even from Preview. Every other alert stays withheld.
  if (opsPostWithheld() && options?.outsideProduction !== true) {
    // Ids only. `text` can carry a sentence; it stays out of the log (rule #1).
    console.info(
      {
        env: process.env.VERCEL_ENV?.trim() || 'unset',
        deploymentId: process.env.VERCEL_DEPLOYMENT_ID ?? null,
        channel: opsSlackChannel(),
      },
      'ops slack: withheld outside production',
    );
    return 'skipped_not_production';
  }
  const missing = opsSlackMissing();
  if (missing.length > 0) {
    console.error('ops slack: not configured — nobody was paged', { missing });
    return 'skipped_not_configured';
  }
  const webhookUrl = process.env.OPS_SLACK_WEBHOOK_URL?.trim() ?? '';
  try {
    const response = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, channel: options?.channel || opsSlackChannel() }),
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error('ops slack: webhook refused', { status: response.status });
      return 'failed';
    }
    return 'sent';
  } catch (err) {
    console.error('ops slack: webhook threw', {
      err: err instanceof Error ? err.name : 'unknown',
    });
    return 'failed';
  }
}
