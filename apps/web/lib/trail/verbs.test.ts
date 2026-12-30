import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AUTONOMY_STREAK_REQUIRED } from '@hale/worker/autonomy-gate';
import { describe, expect, it } from 'vitest';
import type { ActorResolver, AuditLogEntry } from '~/lib/dashboard/mappers';
import { toTrailView } from '~/lib/dashboard/mappers';
import {
  AUDIT_VERBS,
  DISPUTE_NEEDS_REVIEW_SENTENCE,
  PLAN_CHANGED_UNSETTLED_SENTENCE,
  billingPlanUnsettledSentence,
  billingRevokeUnresolvedSentence,
  calendarWithdrawnSentences,
  isInternalTrailVerb,
  targetLink,
  targetNoun,
  trailVerb,
  verbTone,
} from './verbs.js';

/** No trail row may ever render a raw table name, a raw snake_case/dotted action
 * token, or a bare UUID (defect: /trail leaked `families · family_created · <uuid>`).
 * A verb sentence is clean iff it contains no `.`/`_` (the token separators) and is
 * not the token itself. */
const UUID = 'a1b2c3d4-e5f6-4789-abcd-0123456789ab';
function assertCleanHuman(sentence: string, token: string): void {
  expect(sentence).not.toBe(token);
  expect(sentence).not.toContain('.');
  expect(sentence).not.toContain('_');
  expect(sentence).not.toContain(UUID);
}

/**
 * The verb registry's contract: a stored audit verb (memory-writer's
 * `actionTaken` token) is turned into a warm human SENTENCE and a verb FAMILY
 * that drives the row's tone. An unknown verb degrades to a NEUTRAL sentence and
 * the neutral family — never the raw token, never a mislabelled tone. The
 * inventory is memory-writer.ts's full set + the web draft pipeline's
 * record.ts tokens (+ plan-core's `plan_created`).
 */

describe('trailVerb — every verb the app writes maps to a human sentence', () => {
  // The inventory is DERIVED from AUDIT_VERBS (the source of truth beside the
  // registry), not hand-copied — so it cannot drift from what VERBS covers. This
  // is the test that would have caught the leak: family_created / tos_accepted /
  // quick_log_* / village.* were written but absent from the registry.
  it.each(AUDIT_VERBS)('maps %s to a curated sentence, never the raw token', (verb) => {
    const { sentence, family } = trailVerb(verb);
    assertCleanHuman(sentence, verb);
    // VIL-527 · eng-only audit is internal with no parent copy (Design lock).
    if (verb === 'calendar_alert_debt_retired') {
      expect(isInternalTrailVerb(verb)).toBe(true);
      return;
    }
    // VIL-478 · background audits are internal-only with no parent copy (Design lock).
    if (verb === 'linq_group_background_set' || verb === 'linq_group_background_parent_set') {
      expect(isInternalTrailVerb(verb)).toBe(true);
      return;
    }
    // VIL-728, VIL-729 and VIL-772 · the loop guard's, the checkout's and the refund script's
    // ops rows are internal, never a parent sentence.
    if (
      verb === 'linq_group_loop_guard_quiet' ||
      verb === 'billing_checkout_expire_started' ||
      verb === 'billing_refund_started' ||
      verb === 'billing_subscription_ended' ||
      // VIL-684 · a stored last-known opening date is internal state, never a parent sentence.
      verb === 'registration_window_remembered' ||
      verb === 'registration_reminder_armed' ||
      // VIL-977. Which memory rows a coach turn loaded is ops proof, never a parent sentence.
      verb === 'coach_memory_brief_loaded'
    ) {
      expect(isInternalTrailVerb(verb)).toBe(true);
      return;
    }
    expect(family).not.toBe('neutral');
  });

  it("keeps the deep pass's dispatch out of the history, while the answer it brings shows", () => {
    expect(isInternalTrailVerb('activity_deep_dispatched')).toBe(true);
    expect(isInternalTrailVerb('activity_followup_sent')).toBe(false);
  });

  it('keeps a decision sync closed unsent out of the parent history, while a sent one shows', () => {
    expect(isInternalTrailVerb('group_decision_sync_closed_unsent')).toBe(true);
    expect(isInternalTrailVerb('group_decision_sync_sent')).toBe(false);
  });

  it('says one text of a plan, because that is what one row is', () => {
    // sendInOrder writes one row per MESSAGE of a plan (compose enforces 2-3 per plan),
    // so "Hale sent you a coaching plan" three times reads as three plans.
    expect(trailVerb('coach_plan_message_sent').sentence).not.toContain('sent you a coaching plan');
    expect(trailVerb('coach_plan_message_sent').sentence).toContain('coaching plan');
  });

  it('reads as a warm human sentence for a representative verb', () => {
    expect(trailVerb('action.executed').sentence).toBe('carried out the action');
    expect(trailVerb('action.reviewer.rejected').sentence).toBe(
      'the reviewer raised a concern and held it',
    );
    expect(trailVerb('plan_created').sentence).toBe('you added a plan');
  });
});

/**
 * VIL-355 · WHO the trail's sentence is addressed to, when the person it is about has
 * already left.
 *
 * A departure closes three doors that each have a verb of their own — the SMS channel,
 * a connected assistant, a connector — and reusing those verbs looked like the right
 * kind of thrift. It is not, because of who reads the row afterwards. The trail is one
 * family's, the departed co-parent has no seat, and `buildActorResolver` resolves an
 * actor with no seat to HALE. So the parent who stayed opens their receipts and finds
 * Hale telling them "you turned off texting with Hale" and "you disconnected an outside
 * assistant" about somebody else's doors — two claims about the reader that are false,
 * on the surface whose whole job is to be true.
 *
 * `after.reason` carries 'co_parent_departed', but nothing renders `after`, so the fix
 * is a verb of its own per effect: third-person, and it says leaving is why.
 */
describe('a departure’s rows never tell the parent who stayed that they did it', () => {
  const DEPARTURE_VERBS = [
    'co_parent_channel_sms_revoked',
    'co_parent_mcp_grant_revoked',
    'co_parent_integration_revoked',
  ] as const;

  it.each(DEPARTURE_VERBS)('%s reads in the third person and names the departure', (verb) => {
    const { sentence, family } = trailVerb(verb);
    expect(family).not.toBe('neutral');
    expect(sentence).toContain('co-parent');
    expect(sentence).toContain('left');
    // 'you' as a word, not as the letters inside 'your' — the row is about someone else.
    expect(sentence).not.toMatch(/\byou\b/);
  });

  /**
   * Rendered through the mapper the receipts page actually uses, with the resolver's
   * real answer for a seatless actor ('hale'), because the sentence and the attribution
   * are only wrong TOGETHER: Hale's byline over a first-person claim.
   */
  it('renders the staying parent a third-person row, attributed to Hale', () => {
    const departed = 'user-who-left-uuid';
    const entry = {
      id: 'log-depart-1',
      familyId: 'f1',
      actor: departed,
      actionTaken: 'co_parent_channel_sms_revoked',
      targetTable: 'parent_channels',
      targetId: 'chan-1',
      before: null,
      after: { revoked: true, reason: 'co_parent_departed' },
      occurredAt: new Date('2026-10-01T08:30:00Z'),
      ip: null,
      userAgent: null,
      agentRunId: null,
    } as AuditLogEntry;
    // buildActorResolver's answer for an actor with no family_members row.
    const resolveSeatless: ActorResolver = () => 'hale';

    const view = toTrailView(entry, false, 'America/Toronto', resolveSeatless);

    expect(view.actor).toBe('hale');
    expect(view.summary).toBe('a co-parent’s texting with Hale ended when they left this family');
  });
});

describe('the streak sentence names the number the worker enforces', () => {
  it("says the worker's own number, in the words Barton approved", () => {
    expect(trailVerb('autonomous_action_class.granted').sentence).toBe(
      `You've approved this ${AUTONOMY_STREAK_REQUIRED} times, so Hale will handle it on its own from now on`,
    );
    expect(AUTONOMY_STREAK_REQUIRED).toBe(5);
  });
});

describe('trailVerb — neutral fallback for an unknown verb still renders clean', () => {
  it('degrades an unknown verb to a neutral human sentence, never the raw token', () => {
    const unknown = 'families.some_brand_new.token';
    const { sentence, family } = trailVerb(unknown);
    assertCleanHuman(sentence, unknown);
    expect(family).toBe('neutral');
  });
});

/**
 * The spend ceiling, the plan allowance and the plan gate are gone (VIL-131), and their
 * sentences with them. A family's old rows are still in audit_log, so they read as the
 * neutral sentence rather than telling a parent about a cap or a plan hold that no
 * longer exists.
 */
describe('retired spend-ceiling, plan-allowance and plan-gate verbs', () => {
  const RETIRED = [
    'event.dropped.spend_ceiling',
    'spend_ceiling_exceeded_warn',
    'action.gated.over_allowance',
    'action.entitlement_gated',
  ];

  it.each(RETIRED)('%s is out of the inventory and reads as the neutral sentence', (verb) => {
    expect(AUDIT_VERBS as readonly string[]).not.toContain(verb);
    expect(trailVerb(verb)).toEqual({ sentence: 'recorded an update', family: 'neutral' });
  });

  it('no sentence in the registry mentions a spending cap, a cost ceiling, a plan allowance or a plan hold', () => {
    const sentences = AUDIT_VERBS.map((verb) => trailVerb(verb).sentence);
    expect(sentences).toContain('carried out the action');
    for (const sentence of sentences) {
      expect(sentence).not.toMatch(/spending cap|cost ceiling|allowance|for your plan/);
    }
  });
});

describe('verbTone — the row tone follows the verb family (failures never read done)', () => {
  it('a completed action reads done', () => {
    expect(verbTone(trailVerb('action.executed').family)).toBe('done');
    expect(verbTone(trailVerb('action.reviewer.approved').family)).toBe('done');
  });

  it('a failure/rejection does NOT read done', () => {
    expect(verbTone(trailVerb('action.execution_failed').family)).not.toBe('done');
    expect(verbTone(trailVerb('action.reviewer.rejected').family)).not.toBe('done');
    expect(verbTone(trailVerb('action.reviewed.reject').family)).not.toBe('done');
  });

  it('a held/awaiting-you gate reads as awaiting or needs-you, not done', () => {
    expect(verbTone(trailVerb('action.surfaced_to_user').family)).not.toBe('done');
    expect(verbTone(trailVerb('action.gated.cross_parent_consent').family)).not.toBe('done');
  });

  it('the neutral family reads as a quiet note, not a false done', () => {
    expect(verbTone('neutral')).not.toBe('done');
  });
});

describe('targetNoun — a stored table name becomes a domain noun, never the raw table', () => {
  it('maps known target tables to domain nouns', () => {
    expect(targetNoun('actions')).toBe('draft');
    expect(targetNoun('events')).toBe('signal');
    expect(targetNoun('family_plans')).toBe('plan');
  });

  it('degrades an unknown/absent table to a neutral noun, never the raw token', () => {
    expect(targetNoun('some_internal_table')).toBe('record');
    expect(targetNoun(null)).toBe('record');
  });
});

describe('targetLink — a UUID becomes a deep link, never a bare id', () => {
  it('does not link an action at the deleted Approvals page', () => {
    expect(targetLink('actions', 'act-9')).toBeNull();
  });

  it('does not link a plan at the retired plan page', () => {
    expect(targetLink('family_plans', 'plan-3')).toBeNull();
  });

  it('returns null (no fake link) for a target with no viewable surface', () => {
    expect(targetLink('events', 'evt-1')).toBeNull();
    expect(targetLink('families', 'fam-1')).toBeNull();
    expect(targetLink(null, null)).toBeNull();
  });
});

describe('trail sentences stay on the receipts trail', () => {
  const ROOT = join(import.meta.dirname, '../..');
  const CALENDAR_VERBS = [
    'linq_group_plan_calendar_asked',
    'linq_group_plan_calendar_declined',
    'linq_group_plan_calendar_written',
    'linq_group_plan_calendar_removed',
    'linq_group_plan_calendar_withdrawn',
  ] as const;

  function filesUnder(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) filesUnder(path, out);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(path);
    }
    return out;
  }

  it('is rendered by the dashboard, not by a channel or calendar send', () => {
    const importers = filesUnder(join(ROOT, 'lib'))
      // A type-only import (the AuditVerb union) renders no sentence.
      .filter((path) =>
        /import\s+(?!type\b)[^;]*from ['"][^'"]*trail\/verbs['"]/.test(readFileSync(path, 'utf8')),
      )
      .map((path) => path.slice(ROOT.length + 1));
    expect(importers.sort()).toEqual(['lib/dashboard/mappers.ts', 'lib/dashboard/trail-query.ts']);
  });

  it('names a withdrawn calendar ask from the reason that was recorded', () => {
    const reasons = {
      send_failed: 'Hale set aside the calendar question because the message did not send',
      household_said_no: 'Hale set aside the calendar question after your household said no',
      household_said_maybe: 'Hale set aside the calendar question after your household said maybe',
      plan_changed: 'Hale set aside the calendar question after the plan changed',
    } as const;
    for (const [reason, summary] of Object.entries(reasons)) {
      const view = toTrailView(
        {
          id: 'log-withdraw',
          familyId: 'f1',
          actor: 'system',
          actionTaken: 'linq_group_plan_calendar_withdrawn',
          targetTable: 'linq_group_plan_calendar_consents',
          targetId: 'plan-1',
          before: null,
          after: { familyId: 'f1', reason },
          occurredAt: new Date('2026-10-28T16:00:00Z'),
          ip: null,
          userAgent: null,
          agentRunId: null,
        } as AuditLogEntry,
        false,
        'America/Toronto',
        () => 'hale',
      );
      expect(view.summary).toBe(summary);
    }
    expect(reasons.send_failed).not.toContain('plan changed');
    expect(reasons.household_said_no).not.toContain('plan changed');
  });

  it('does not copy a calendar trail sentence into a parent message', () => {
    const sentences = [
      ...CALENDAR_VERBS.map((verb) => trailVerb(verb).sentence),
      ...calendarWithdrawnSentences(),
    ];
    const hits: string[] = [];
    for (const path of [
      ...filesUnder(join(ROOT, 'lib/channel')),
      ...filesUnder(join(ROOT, 'lib/loop')),
    ]) {
      const text = readFileSync(path, 'utf8');
      for (const sentence of sentences) {
        if (text.includes(sentence)) hits.push(`${path.slice(ROOT.length + 1)}: ${sentence}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

describe('billing trail rows a parent can read', () => {
  const entry = {
    id: 'log-billing',
    familyId: 'f1',
    actor: 'system',
    actionTaken: 'billing_plan_unsettled',
    targetTable: 'families',
    targetId: 'f1',
    before: null,
    after: { state: 'held' },
    occurredAt: new Date('2026-11-20T16:00:00Z'),
    ip: null,
    userAgent: null,
    agentRunId: null,
  } as AuditLogEntry;

  it('does not say the plan stayed, and names a moved plan from the row', () => {
    expect(trailVerb('billing_plan_unsettled').sentence).toBe(
      'Hale could not tell which plan your payments cover',
    );
    expect(trailVerb('billing_plan_unsettled').sentence).not.toContain('stayed');
    expect(billingPlanUnsettledSentence({ state: 'held' })).toBeNull();
    expect(billingPlanUnsettledSentence({ planTier: 'free' })).toBe(
      PLAN_CHANGED_UNSETTLED_SENTENCE,
    );
    const stayed = toTrailView(entry, false, 'America/Toronto', () => 'hale');
    const moved = toTrailView(
      {
        ...entry,
        after: { state: 'held', planTier: 'free', reason: 'cancel_would_stop_collection' },
      },
      false,
      'America/Toronto',
      () => 'hale',
    );
    expect(stayed.summary).toBe('Hale could not tell which plan your payments cover');
    expect(moved.summary).toBe(PLAN_CHANGED_UNSETTLED_SENTENCE);
    expect(moved.summary).not.toContain('stayed');
    assertCleanHuman(PLAN_CHANGED_UNSETTLED_SENTENCE, 'billing_plan_unsettled');
  });

  it('never names a dispute, which every parent seat reads in the family export, and leaves an unmatched refund on the registry sentence', () => {
    expect(billingRevokeUnresolvedSentence({ reason: 'subscription_unresolved' })).toBeNull();
    expect(billingRevokeUnresolvedSentence({ reason: 'dispute_needs_review' })).toBe(
      DISPUTE_NEEDS_REVIEW_SENTENCE,
    );
    const view = toTrailView(
      {
        ...entry,
        actionTaken: 'billing_revoke_unresolved',
        after: { reason: 'dispute_needs_review', tierChanged: false },
      },
      false,
      'America/Toronto',
      () => 'hale',
    );
    expect(view.summary).toBe(DISPUTE_NEEDS_REVIEW_SENTENCE);
    expect(view.summary).not.toMatch(/dispute|chargeback/i);
    expect(view.summary).not.toContain('refund');
    assertCleanHuman(DISPUTE_NEEDS_REVIEW_SENTENCE, 'billing_revoke_unresolved');
  });
});

describe('promo join trail rows', () => {
  it('read as joining Hale, with no founding wording', () => {
    expect(trailVerb('promo_join_family_created').sentence).toBe(
      'you joined Hale with a text code',
    );
    expect(trailVerb('promo_join_verified').sentence).toBe('you confirmed your text code');
  });
});
