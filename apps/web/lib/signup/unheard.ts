import type { Database } from '@hale/db';
import { pageOps } from '~/lib/monitoring/failure-page';

/** The one word #ops is told about a charge. An amount is `charged`; the cents stay off the page. */
export function chargedWord(
  charged: 'nothing' | 'unknown' | { cents: number } | null | undefined,
): 'nothing' | 'unknown' | 'charged' {
  if (charged === 'unknown') return 'unknown';
  if (charged === 'nothing' || charged == null) return 'nothing';
  return 'charged';
}

/** One-shot: the model wrote no reply. Nothing is sent. */
export function pageUnwrittenReply(database: Database, offerId: string) {
  return pageOps(database, {
    site: 'registration_text_unwritten',
    facts: { moment: 'reply' },
    ref: offerId,
  });
}

/** Plan: the parent was not told how the run ended. */
export function pageUnheardPlan(
  database: Database,
  offerId: string,
  charged: 'nothing' | 'unknown' | 'charged',
) {
  return pageOps(database, {
    site: 'registration_notice_failed',
    facts: { charged },
    ref: offerId,
  });
}
