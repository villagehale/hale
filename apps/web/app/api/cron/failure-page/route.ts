import { NextResponse } from 'next/server';
import {
  type DuplicatePurchaseSweep,
  sweepDuplicatePurchases,
} from '~/lib/billing/duplicate-purchase';
import { pageDroppedNotices } from '~/lib/billing/notices/owed-page';
import { FRESH_CONNECTOR_LINK_TEMPLATE_KEY } from '~/lib/channel/connect/fresh-link';
import {
  PARENT_NAME_ASK_TEMPLATE_KEY,
  PARENT_NAME_CONFIRM_TEMPLATE_KEY,
} from '~/lib/channel/identity/asked';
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
 * It also pages a Gmail kid-verdict stall: mail has arrived since the family's last
 * Gmail verdict and the oldest is more than six hours old, and, in production, when
 * EMAIL_ALERT_ENABLED is not exactly `true`. Once per stall, once on recovery.
 *
 * It also settles the parent texts whose process died mid-send and that no run retried
 * within a day (parent-send.ts), so each of them ends in a page, and pages the dropped
 * billing texts whose own page never left (notices/owed-page.ts). Last, because it waits for
 * Stripe, it settles the duplicate /pricing purchases whose cancel nobody has shown to have
 * landed (billing/duplicate-purchase.ts).
 */
export const GET = cronRoute('failure-page', async () => {
  const result = await pageFailureAlerts(db(), {
    post: (text) => postOpsSlack(text),
  });
  const strandedSends = await settleStrandedParentSends(db(), {
    now: new Date(),
    pager: failurePageOpsPager(db),
    groupTemplateKeys: [...GROUP_CONNECT_ASK_TEMPLATE_KEYS, ...GROUP_NOTICE_TEMPLATE_KEYS],
    parentTemplateKeys: [
      FRESH_CONNECTOR_LINK_TEMPLATE_KEY,
      PARENT_NAME_ASK_TEMPLATE_KEY,
      PARENT_NAME_CONFIRM_TEMPLATE_KEY,
    ],
  });
  let droppedNotices: number | 'failed';
  try {
    droppedNotices = await pageDroppedNotices(db(), {
      now: new Date(),
      pager: failurePageOpsPager(db),
    });
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'failure page: the dropped billing notices could not be read',
    );
    droppedNotices = 'failed';
  }
  let duplicatePurchases: DuplicatePurchaseSweep | 'failed';
  try {
    duplicatePurchases = await sweepDuplicatePurchases(db(), {
      now: new Date(),
      pager: failurePageOpsPager(db),
    });
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'failure page: the duplicate purchases could not be read',
    );
    duplicatePurchases = 'failed';
  }
  return NextResponse.json(
    { ok: true, ...result, strandedSends, droppedNotices, duplicatePurchases },
    { status: 200 },
  );
});
