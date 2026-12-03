import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Structural tripwire for the calendar-mirror boundary (VIL-416 follow-up).
 *
 * A row with `google_event_id` set is one parent's own Google event, copied so Hale can
 * remind THAT parent. Only Hale sees both parents' calendars, so every read of
 * family_events that can reach the household has to say `householdFamilyEvent()`.
 * A code review cannot keep that true as readers are added, so every file that reads
 * the table is named here with the reason it may or may not carry the predicate. A new
 * reader fails this test until someone decides which kind it is.
 */

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../../../..');
const SCAN_ROOTS = ['apps/web/lib', 'apps/web/app', 'apps/worker/src', 'packages'];
const READ_SITE =
  /\.from\(\s*schema\.familyEvents\s*\)|Join\(\s*schema\.familyEvents\b|query\.familyEvents\b/g;
/** A live household row, or a removed one (never a mirror either way). */
const PREDICATE = /household(?:Removed)?FamilyEvent\(\)/g;

type Door =
  /** Reaches the household (a parent, a feed, MCP, the coach): every read carries the predicate. */
  | 'household'
  /** Reads mirrors on purpose and answers only to the parent who connected the calendar. */
  | 'owner'
  /** Writes or reconciles the rows; reads only to decide its own write. */
  | 'writer'
  /** Keyed on something a mirror never carries (a source, a join, a placement id). */
  | 'scoped'
  /** Not a product surface. */
  | 'harness';

const DOORS: Record<string, Door> = {
  'apps/web/lib/loop/queries.ts': 'household',
  'apps/web/lib/loop/ics-feed.ts': 'household',
  'apps/web/lib/loop/assistant-events.ts': 'household',
  'apps/web/lib/channel/coach/tools.ts': 'household',
  'apps/web/lib/channel/nudge/saturday-plans.ts': 'household',
  'apps/web/lib/channel/coparent/duty/calendar.ts': 'household',
  'apps/web/lib/channel/coparent/duty/metrics.ts': 'household',
  'apps/web/lib/channel/linq/household-calendar.ts': 'household',
  // VIL-399: a provider time-change posted into this household's group
  'apps/web/lib/channel/linq/group-experience/mail-notice.ts': 'household',
  // VIL-457: consented aside slice for one family's own 1:1 aside + group deny list
  'apps/web/lib/channel/linq/multi-family.ts': 'household',
  'apps/web/lib/channel/proactive/snapshot.ts': 'household',
  'apps/web/lib/channel/proactive/review.ts': 'household',
  'apps/web/lib/channel/reconcile/view.ts': 'household',
  'apps/web/lib/channel/reconcile/candidate-rows.ts': 'household',
  'apps/web/lib/memory/workstream-extract.ts': 'household',
  'apps/web/lib/sentinel/candidates.ts': 'household',
  'apps/web/lib/cron/inference-tools.ts': 'household',
  'apps/worker/src/tools/registry.ts': 'household',
  'apps/web/lib/loop/reminders/run.ts': 'owner',
  // VIL-937: suppresses reminders on household events that start when a finished
  // registration opens. A parent's mirrored calendar row is not that hook.
  'apps/web/lib/registration/already-in.ts': 'household',
  // household rows plus the mirror of the one parent the activity watch is owed to;
  // the model's answer only closes that parent's watch, nothing is sent (VIL-564)
  'apps/web/lib/channel/activity/calendar-check.ts': 'owner',
  'apps/web/lib/integrations/calendar-mirror.ts': 'writer',
  // VIL-662: the match reads household events; apply and driver read the one matched event by id.
  'apps/web/lib/integrations/team-schedule/match.ts': 'household',
  'apps/web/lib/integrations/team-schedule/apply.ts': 'scoped',
  'apps/web/lib/integrations/team-schedule/driver.ts': 'scoped',
  'apps/web/lib/integrations/google-calendar-placement.ts': 'writer',
  'apps/worker/src/services/internal-writes.ts': 'writer',
  // applies a provider's own move to a Hale event; refuses mirror rows (googleEventId set)
  'apps/web/lib/loop/reminders/provider-change.ts': 'writer',
  // soft-delete the copies the parent (untrack) or the judge (backfill) said are the
  // parent's own; each reads the rows only to pick and audit the ones it removes
  'apps/web/lib/integrations/kid-relevance/untrack.ts': 'writer',
  'apps/web/lib/integrations/kid-relevance/backfill.ts': 'writer',
  // VIL-455: writes each family's copy of a group plan, keyed by group_plan_copy_key
  'apps/web/lib/channel/linq/group-plan-invites.ts': 'writer',
  // source = 'party', or joined through party_invites
  'apps/web/lib/party/reply.ts': 'scoped',
  'apps/web/lib/party/store.ts': 'scoped',
  'apps/web/lib/party/reminders.ts': 'scoped',
  // source = 'placement'
  'apps/web/lib/channel/followup/run.ts': 'scoped',
  // joined through activity_bookings.event_id, reads `source` only
  'apps/web/lib/integrations/booking.ts': 'scoped',
  // already-held check before a coach offer row: household events only
  'apps/web/lib/integrations/email-alert-offer.ts': 'household',
  'apps/web/lib/integrations/email-alert.ts': 'household',
  // VIL-762: this parent's commitments. Household rows plus that parent's own
  // mirrors (familyEventForParent), never the other parent's calendar.
  'apps/web/lib/integrations/email-alert-appointment.ts': 'owner',
  // sensitive = true; the mirror writer never sets it
  'apps/web/lib/mcp/read-tools.ts': 'scoped',
  // by id, from a placement or a placement follow-up
  'apps/web/lib/loop/ics-invite.ts': 'scoped',
  'apps/web/lib/channel/group-plan/send.ts': 'scoped',
  'apps/web/lib/reviews/capture.ts': 'scoped',
  'apps/web/lib/reviews/subject.ts': 'scoped',
  // VIL-739: joins to tell a calendar copy from a Hale event; only a count leaves, to #ops
  'apps/web/lib/monitoring/loop-liveness.ts': 'harness',
  'apps/web/lib/testing/onboarding-live-harness.ts': 'harness',
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.next') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) out.push(path);
  }
  return out;
}

function readSites(): Map<string, { reads: number; predicates: number }> {
  const sites = new Map<string, { reads: number; predicates: number }>();
  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(join(REPO_ROOT, root))) {
      const text = readFileSync(file, 'utf8');
      const reads = text.match(READ_SITE)?.length ?? 0;
      if (reads === 0) continue;
      const predicates = text.match(PREDICATE)?.length ?? 0;
      sites.set(file.slice(REPO_ROOT.length + 1), { reads, predicates });
    }
  }
  return sites;
}

describe('every family_events reader is a named door', () => {
  const sites = readSites();

  it('classifies exactly the files that read family_events', () => {
    expect([...sites.keys()].sort()).toEqual(Object.keys(DOORS).sort());
  });

  it('puts householdFamilyEvent() on every read in a household door', () => {
    const household = Object.entries(DOORS).filter(([, door]) => door === 'household');
    expect(household.length).toBeGreaterThan(0);
    for (const [file] of household) {
      const site = sites.get(file);
      expect({ file, ...site }).toEqual({ file, reads: site?.reads, predicates: site?.reads });
    }
  });
});
