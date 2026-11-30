import { NextResponse } from 'next/server';
import { FRESH_CONNECTOR_LINK_TEMPLATE_KEY } from '~/lib/channel/connect/fresh-link';
import { GROUP_CONNECT_ASK_TEMPLATE_KEYS } from '~/lib/channel/linq/group-coparent';
import { GROUP_NOTICE_TEMPLATE_KEYS } from '~/lib/channel/linq/household-calendar';
import { settleStrandedParentSends } from '~/lib/channel/parent-send';
import { cronRoute } from '~/lib/cron/auth';
import { db } from '~/lib/db';
import { failurePageOpsPager, pageFailureAlerts } from '~/lib/monitoring/failure-page';
import { postOpsSlack } from '~/lib/monitoring/ops-slack';

// Node runtime: reads audit_log and rate_limits through the postgres driver.
export const runtime = 'nodejs';
export const maxDuration = 30;

/**
 * GET /api/cron/failure-page — Slack #ops for failed text turns, failed
 * first hellos, provider billing/auth incidents, dead-lettered inbounds, and
 * a pile of deferred turns (VIL-404). Every five minutes, which is the bound
 * on a failure the inline hook did not already post. Cron-secret gated like
 * every cron route.
 *
 * The inline hook pages in the same request that recorded the failure. This
 * sweep is the backstop: a crash between the ledger write and Slack, or a
 * webhook that refused, leaves the claim unalerted and the next tick posts it.
 * One failure posts once (failure-page.ts).
 *
 * It also settles the parent texts whose process died mid-send and that no run retried
 * within a day (parent-send.ts), so each of them ends in a page.
 */
export const GET = cronRoute('failure-page', async () => {
  const result = await pageFailureAlerts(db(), {
    post: (text) => postOpsSlack(text),
  });
  const strandedSends = await settleStrandedParentSends(db(), {
    now: new Date(),
    pager: failurePageOpsPager(db),
    groupTemplateKeys: [...GROUP_CONNECT_ASK_TEMPLATE_KEYS, ...GROUP_NOTICE_TEMPLATE_KEYS],
    parentTemplateKeys: [FRESH_CONNECTOR_LINK_TEMPLATE_KEY],
  });
  return NextResponse.json({ ok: true, ...result, strandedSends }, { status: 200 });
});
