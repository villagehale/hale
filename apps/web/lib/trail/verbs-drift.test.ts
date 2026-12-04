import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUDIT_VERBS } from './verbs';

/**
 * The drift guard between what the app WRITES and what the trail can SAY.
 *
 * `VERBS: Record<AuditVerb, Verb>` already makes a verb in the inventory with no
 * sentence a compile error. Nothing made the reverse true: a new audit write site
 * could ship without ever touching this directory, and its rows would render as the
 * NEUTRAL "recorded an update" — Hale describing its own work as an anonymous
 * update. That is how 83 verbs (every channel, intake, nudge, caregiver, intro,
 * document, party and registration write) came to be uncurated at once.
 *
 * So: scan the source for every audit write and require it to be curated.
 *
 * Every write goes through the `actionTaken` property (audit_log's verb column is
 * only ever set by name — verified: no raw `action_taken:` insert exists). A site is
 * either
 *   - DIRECT — `actionTaken: 'some_verb'` — collected and checked automatically, or
 *   - INDIRECT — a constant, ternary, or template — which cannot be read statically,
 *     so the file must be registered below WITH the concrete verbs it can write.
 *
 * An unregistered indirect site FAILS. That is the point: the only way to add an
 * audit write Hale cannot describe is to edit this file, which is where the author
 * is told to go write the sentence.
 */

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../../../..');

/** Where audit rows are written from. */
const SCAN_ROOTS = ['apps/web/lib', 'apps/web/app', 'apps/worker/src', 'packages'];

/**
 * Indirect write sites → the concrete verbs each can produce, expanded from the
 * closed enum/constant behind it. Keyed by path (not line) so ordinary edits do not
 * break the guard. Every verb listed here is checked against the inventory exactly
 * like a direct literal.
 */
const INDIRECT_WRITE_SITES: Record<string, readonly string[]> = {
  // VIL-423. One household delivery writes the verb its caller names: a ladder leg, or
  // the note about a moved opening date.
  'apps/web/lib/registration/sequence/run.ts': [
    'registration_sequence_leg_sent',
    'registration_date_moved_sent',
  ],
  // VIL-758. One helper writes every verb of a Google consent that waits for a parent's word.
  'apps/web/lib/integrations/held-connect.ts': [
    'google_connect_held',
    'google_connect_confirmed',
    'google_connect_declined',
  ],
  // VIL-559. The crisis pager writes its audit row from CRISIS_UNANSWERED_AUDIT_ACTION.
  'apps/web/lib/monitoring/failure-page.ts': ['crisis_unanswered'],
  // VIL-472. One recorder writes the tapback and the sticker moment.
  'apps/web/lib/channel/linq/moments.ts': ['linq_tapback', 'linq_sticker'],
  // The shared send receipt writes the verb its sender names, and a group notice names one
  // of two by its category.
  'apps/web/lib/channel/parent-send.ts': [
    'sms_reply_sent',
    'calendar_alert_sent',
    'parent_send_unsent',
  ],
  'apps/web/lib/channel/linq/household-calendar.ts': ['sms_reply_sent', 'calendar_alert_sent'],
  // VIL-792. The placed offer names the page it was read off, or the email. The no is a
  // literal and is listed too.
  'apps/web/lib/integrations/email-alert-offer.ts': [
    'email_alert_event_added',
    'photo_date_added',
    'photo_date_declined',
    'action.superseded_by_calendar_offer',
  ],
  // VIL-479. One helper writes Hale's edit and a parent's edit of their own bubble.
  'apps/web/lib/channel/linq/edit.ts': ['linq_message_edited', 'linq_parent_message_edited'],
  // VIL-226. One audit helper writes every verb of the hourly proactive review, and a
  // decider send names the sweep's own verb for a nudge.
  'apps/web/lib/channel/proactive/review.ts': [
    'proactive_cadence_decision',
    'proactive_cadence_held',
    'proactive_cadence_sent',
    'proactive_cadence_skipped',
    'proactive_nudge_sent',
    'evening_check_in_sent',
  ],
  // VIL-226. The send finalizer the nudge sweep and the hourly review share writes the
  // verb its caller names.
  'apps/web/lib/channel/proactive/finalize.ts': [
    'proactive_cadence_sent',
    'proactive_nudge_sent',
    'evening_check_in_sent',
  ],
  // One helper writes every passport verb. The "both kids" copy in actions.ts
  // also writes interest_stamp_confirmed as a literal.
  'apps/web/lib/passport/store.ts': [
    'interest_stamp_inferred',
    'interest_stamp_confirmed',
    'interest_stamp_edited',
    'interest_stamp_removed',
    'interest_stamp_undone',
    'interest_stamp_shared',
    'interest_stamp_progress',
    'interest_family_share_set',
  ],
  // VIL-419. Open and drop share one ternary; close and update share another.
  // Expired and refused are literals and are also listed here so the file's
  // whole set is in one place.
  'apps/web/lib/memory/workstreams.ts': [
    'workstream_opened',
    'workstream_updated',
    'workstream_closed',
    'workstream_dropped',
    'workstream_expired',
    'workstream_refused',
  ],
  // The unsent page is a constant. The sent check-back is a literal.
  'apps/web/lib/memory/workstream-followup.ts': [
    'workstream_followed_up',
    'workstream_followup_unsent',
    'workstream_followup_deferred',
    'workstream_followup_gave_up',
  ],
  // VIL-445 — one helper writes every carpool verb from a parameter.
  'apps/web/lib/channel/linq/carpool.ts': [
    'group_line_unsent',
    'linq_carpool_updated',
    'linq_carpool_cancelled',
    'linq_carpool_reminder_held',
    'linq_carpool_reminder_skipped',
    'linq_carpool_reminder_sent',
  ],
  // VIL-442 — start is a literal; recorded vs edited is a ternary on the same write.
  'apps/web/lib/channel/linq/group-plan-rsvp/store.ts': [
    'linq_group_plan_started',
    'linq_group_plan_rsvp_recorded',
    'linq_group_plan_rsvp_edited',
  ],
  'apps/web/lib/channel/linq/group-plan-rsvp/memory-store.ts': [
    'linq_group_plan_started',
    'linq_group_plan_rsvp_recorded',
    'linq_group_plan_rsvp_edited',
  ],
  // VIL-399 — one helper writes the shared-group verbs. The literals in the
  // join and leave transactions are scanned directly as well.
  'apps/web/lib/channel/linq/multi-family.ts': [
    'sms_reply_received',
    'sms_reply_sent',
    'linq_multi_family_joined',
    'linq_multi_family_left',
    'linq_multi_family_unseated',
    'linq_multi_family_refused',
    'linq_multi_family_reply_sent',
    'linq_multi_family_ask_sent',
    'linq_multi_family_ask_capped',
    'linq_multi_family_send_capped',
    'linq_multi_family_private_withheld',
    'linq_multi_family_data_refused',
  ],
  // VIL-459. A picked common time: the pick on the picker's family, and each family's
  // calendar copy changing or failing to.
  'apps/web/lib/channel/linq/common-time-plan.ts': [
    'linq_multi_family_common_time_picked',
    'linq_multi_family_common_time_placed',
    'linq_multi_family_common_time_place_failed',
  ],
  // A private calendar ask, the write after a yes, and the decline. One helper
  // writes the verb the moment names.
  'apps/web/lib/channel/linq/common-time-calendar-ok.ts': [
    'linq_multi_family_common_time_calendar_ask',
    'linq_multi_family_common_time_calendar_written',
    'linq_multi_family_common_time_calendar_declined',
  ],
  // VIL-457. One helper writes the per-family private aside verb.
  'apps/web/lib/channel/linq/group-private-aside.ts': ['linq_private_aside_sent'],
  // The loop dispatch names its send by WHO received it: a caregiver leg is a disclosure
  // to a third party, everything else is the generic channel send.
  'apps/web/lib/channel/dispatch.ts': ['caregiver_schedule_sent', 'channel_sent'],
  // `${auditAction}` / `${auditAction}.skipped_duplicate` over the five executor
  // constants (ROUTINE_PIN / DIGEST_NOTE / CALENDAR_PLACED / _MOVED / _CANCELLED).
  'apps/worker/src/services/internal-writes.ts': [
    'action.routine_pinned',
    'action.routine_pinned.skipped_duplicate',
    'action.digest_noted',
    'action.digest_noted.skipped_duplicate',
    'action.calendar_placed',
    'action.calendar_placed.skipped_duplicate',
    'action.calendar_moved',
    'action.calendar_moved.skipped_duplicate',
    'action.calendar_cancelled',
    'action.calendar_cancelled.skipped_duplicate',
  ],
  // `action.reviewer.${verdictColumn}`, the executed/failed ternary,
  // `action.gated.${ActionGateReason}`, `event.stage.${StageCheckpoint}`,
  // `event.dropped.${reason}` (written as shorthand from recordDrop).
  // The turn-on and on-its-own texts share one insert; the verb is the occasion.
  'apps/web/lib/channel/autonomy/notice.ts': [
    'autonomy_armed_notice_sent',
    'autonomy_acted_notice_sent',
  ],
  'apps/worker/src/services/memory-writer.ts': [
    'event.dropped.low_confidence',
    'event.dropped.unknown_action_type',
    'event.dropped.needs_human',
    'action.reviewer.approved',
    'action.reviewer.rejected',
    'action.reviewer.flagged',
    'action.executed',
    'action.execution_failed',
    'action.gated.observation_window',
    'action.gated.streak',
    'action.gated.cross_parent_consent',
    'action.gated.teen_redaction',
    'action.gated.autonomy_not_opted_in',
    'action.gated.parent_commitment',
    'action.gated.lane_off',
    'action.gated.autonomy_denied_kind',
    'action.gated.autonomy_notice_pending',
    'action.gated.ask_first',
    'event.stage.classified',
    'event.stage.drafted',
    'event.stage.reviewed',
    'event.stage.approved_pending_execute',
    'event.stage.actioned',
    'event.stage.failed',
  ],
  // `action.reviewed.${verdict.kind}` + `action.gated.${reason}` (one caller,
  // ingest.ts, always 'observation_window').
  'apps/web/lib/pipeline/record.ts': [
    'action.reviewed.approve',
    'action.reviewed.reject',
    'action.reviewed.flag_for_human',
    'action.gated.observation_window',
  ],
  // ORIGIN_STAMPS — which interface asked for the draft.
  'apps/web/lib/coach/inline-action.ts': [
    'ask_hale.action_drafted',
    'mcp.action_drafted',
    'registration_sweep.action_drafted',
  ],
  // `quick_log_${episodeType}` over the log-types constants. booking_requested is
  // reachable only if the dead BOOKING_EPISODE constant is ever wired up.
  'apps/web/lib/companion/log-write.ts': [
    'quick_log_feed',
    'quick_log_nap',
    'quick_log_diaper',
    'quick_log_milestone',
    'quick_log_measurement',
    'quick_log_health_done',
    'quick_log_booking_requested',
  ],
  // closeInvite takes its verb as a POSITIONAL parameter and writes it as object
  // shorthand — the terminal states of an invite, in BOTH lanes: `inviteVerb` derives the
  // prefix from the invite's own role (VIL-355), so every suffix below exists twice.
  'apps/web/lib/channel/caregiver/invites.ts': [
    'caregiver_invite_expired',
    // `recordLapsedInviteAnswered` — the late answer, on whichever lane was asked.
    'caregiver_invite_expired_answered',
    'caregiver_invite_superseded',
    'caregiver_invite_superseded_by_join',
    'caregiver_invite_superseded_by_enrollment',
    'caregiver_invite_withdrawn',
    'caregiver_invite_refused',
    'caregiver_invite_blocked_prior_refusal',
    'caregiver_invite_blocked',
    'co_parent_invite_expired',
    'co_parent_invite_expired_answered',
    'co_parent_invite_superseded',
    'co_parent_invite_superseded_by_join',
    'co_parent_invite_superseded_by_enrollment',
    'co_parent_invite_withdrawn',
    'co_parent_invite_refused',
    // `closeCoParentInviteSeatTaken` passes it positionally, like every suffix above.
    'co_parent_invite_seat_taken',
    // `recordInviteRefusal` picks one of two by the reason it was handed, on whichever
    // lane the ask was made — the caregiver twins are two entries up.
    'co_parent_invite_blocked',
    'co_parent_invite_blocked_prior_refusal',
  ],
  // MINT_VERB[purpose] — the family's ics_share_token is one column behind two very
  // different disclosures (the whole-calendar subscription, or a one-way-hashed
  // per-event link), and the first mint says which one the caller made.
  'apps/web/lib/loop/ics-feed.ts': ['ics_feed_shared', 'ics_event_link_minted'],
  // CANCEL_RETRY_ATTEMPT_ACTION — a constant because the retry sweep reads its own
  // attempts back by the same value (attempt cap and backoff, VIL-449).
  'apps/web/lib/loop/calendar-invite.ts': ['calendar_cancel.retry_attempt'],
  'apps/web/lib/channel/router/wiring.ts': ['smoke_alarm_fired'],
  // TURN_FOLDED_ACTION — the turn ledger reads the same constant back at GATE 0.
  'apps/web/lib/channel/router/burst.ts': ['sms_turn_folded'],
  // CANARY_ANSWERED_ACTION — a constant precisely because the cron's
  // verification reads the same value back (channel/canary/run.ts); a literal
  // here would let the two halves drift apart silently.
  // One pass, two decisions: a routine the child outgrew, or the losers of a
  // near-duplicate election. The verb is picked from the decision itself, so the two
  // can never be filed under each other's sentence (VIL-354).
  'apps/web/lib/memory/synthesis.ts': ['memory_fact_retired', 'memory_facts_merged'],
  'apps/web/lib/channel/canary/handler.ts': ['sms_canary_answered'],
  // CANARY_COACH_REPLY_ACTION — a constant because the next tick and the prod
  // gate read the same value back. A literal at the insert would let the two
  // halves drift apart.
  'apps/web/lib/channel/canary/coach-reply.ts': ['sms_canary_coach_reply'],
  // CLOSE_ACTION[status] — one verb per way a claimed group reminder can close, written
  // in the same transaction as the guarded update (VIL-448).
  'apps/web/lib/loop/reminders/group/store.ts': [
    'group_reminder_sent',
    'group_reminder_dropped',
    'group_reminder_failed',
  ],
  // `REPLY_SENT_ACTION[carriedBy]` — one verb per door the router can answer
  // through (whatsapp audits under the phone verb), because the trail has to be able
  // to say WHICH one an answer went out of.
  'apps/web/lib/channel/router/route.ts': ['sms_reply_sent', 'email_reply_sent'],
  'apps/web/lib/channel/coach/draft.ts': ['channel_sms.calendar_drafted'],
  // `LANE[lane].inbound|outbound` — one pair per lane, because a co-parent's own message
  // is not a disclosure to somebody outside the household (VIL-355).
  'apps/web/lib/channel/caregiver/route.ts': [
    'caregiver_sms_inbound',
    'caregiver_sms_outbound',
    'co_parent_sms_inbound',
    'co_parent_sms_outbound',
  ],
  'apps/web/lib/channel/join/route.ts': ['join_sms_inbound', 'join_sms_outbound'],
  'apps/web/lib/channel/intake/machine.ts': ['sms_intake_inbound', 'sms_intake_outbound'],
  'apps/web/lib/channel/intake/watch-consent.ts': [
    'proactive_watch_granted',
    'proactive_watch_declined',
  ],
  'apps/web/lib/integrations/store.ts': ['integration_connected'],
  // Google's answer to a disconnect's revoke: confirmed, or not (VIL-156).
  'apps/web/lib/integrations/google-disconnect.ts': [
    'integration_google_grant_revoked',
    'integration_google_grant_revoke_failed',
  ],
  // The placement and draft services forward the verb they already chose. The
  // literals above the insert are scanned directly; this line is the pass-through.
  'apps/web/lib/integrations/google-calendar-placement.ts': [
    'integration.google_calendar_written',
    'integration.google_calendar_failed',
  ],
  'apps/web/lib/integrations/gmail-draft-service.ts': [
    'integration.gmail_draft_written',
    'integration.gmail_draft_failed',
  ],
  // A revive writes calendar_mirror_added; a start-time change writes calendar_mirror_moved.
  // The insert and the soft-delete are string literals and are scanned directly.
  'apps/web/lib/integrations/calendar-mirror.ts': [
    'calendar_mirror_added',
    'calendar_mirror_moved',
    'calendar_mirror_notes_updated',
  ],
  'apps/web/lib/village/intros/consent.ts': [
    'village_intro_discoverability_granted',
    'village_intro_discoverability_revoked',
  ],
  'apps/web/lib/village/intros/reply.ts': ['village_intro_accepted', 'village_intro_declined'],
  // Pass-throughs: they forward a caller's verb, so the literal is caught at the
  // caller and this file introduces no verb of its own.
  'apps/web/lib/coach/guards.ts': [],
  // `tool:<name>` — the Ask Hale agent's internal sub-steps. NEVER parent-facing:
  // trail-query.ts excludes them from both the timeline and the export before
  // trailVerb is ever called, which the test below re-checks rather than trusts.
  'packages/agent/src/tool.ts': [],
};

interface WriteSite {
  /** Verbs written as a plain string literal, verb → where it was found. */
  literals: Map<string, string>;
  /** Repo-relative paths whose verb is a constant/ternary/template. */
  indirect: Set<string>;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.next') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) out.push(path);
  }
  return out;
}

/** Collects every `actionTaken:` write across the scanned roots. */
function scanWriteSites(): WriteSite {
  const literals = new Map<string, string>();
  const indirect = new Set<string>();

  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(join(REPO_ROOT, root))) {
      const relative = file.slice(REPO_ROOT.length + 1);
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          // Object shorthand (`actionTaken,`) — the verb arrived as a variable, most
          // often a positional helper parameter. Nothing to read statically, so the
          // file owes an enumeration exactly like any other indirect site. This form
          // hid four caregiver-invite verbs from an earlier version of this scanner.
          if (/^\s*actionTaken,\s*$/.test(line)) {
            indirect.add(relative);
            return;
          }
          const match = line.match(/actionTaken:\s*(.+?)(,|\s*\}|$)/);
          if (!match) return;
          const expression = (match[1] ?? '').trim().replace(/[,;]$/, '');
          // A type annotation, the column definition, or a READ that projects the
          // column (`actionTaken: schema.auditLog.actionTaken` in a select) — none of
          // them write a verb, and a reader registered as an indirect write site
          // would owe an enumeration of verbs it never produces.
          if (/^(string|AuditVerb|text\(|schema\.)/.test(expression)) return;
          const verb = expression.match(/^'([^']*)'$/)?.[1];
          if (verb === undefined) {
            indirect.add(relative);
          } else if (!literals.has(verb)) {
            literals.set(verb, `${relative}:${index + 1}`);
          }
        });
    }
  }
  return { literals, indirect };
}

describe('audit verb drift (rule #6 — the trail must be able to describe every write)', () => {
  const sites = scanWriteSites();
  const curated = new Set<string>(AUDIT_VERBS);

  it('finds the audit write sites at all — the scanner itself has not silently broken', () => {
    // A scanner that matches nothing would make every assertion below vacuously
    // pass. Pin it against known-present writes.
    expect(sites.literals.size).toBeGreaterThan(80);
    expect(sites.indirect.size).toBeGreaterThan(10);
    expect([...sites.literals.keys()]).toContain('family_created');
  });

  it('curates every verb written as a literal', () => {
    const missing = [...sites.literals.entries()]
      .filter(([verb]) => !curated.has(verb))
      .map(([verb, at]) => `${verb}  (written at ${at})`);

    expect(
      missing,
      `These audit verbs are written but missing from AUDIT_VERBS, so the trail renders them as "recorded an update". Add each to AUDIT_VERBS and give it an honest sentence in VERBS:\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('registers every indirect write site, and curates the verbs it can produce', () => {
    const unregistered = [...sites.indirect].filter((file) => !(file in INDIRECT_WRITE_SITES));
    expect(
      unregistered,
      `These files write an audit verb from a constant, ternary or template, which cannot be read statically. Register each in INDIRECT_WRITE_SITES with the concrete verbs it can write:\n${unregistered.join('\n')}`,
    ).toEqual([]);

    const missing = Object.entries(INDIRECT_WRITE_SITES)
      .flatMap(([file, verbs]) => verbs.map((verb) => ({ file, verb })))
      .filter(({ verb }) => !curated.has(verb))
      .map(({ file, verb }) => `${verb}  (from ${file})`);
    expect(missing, `Uncurated verbs from indirect sites:\n${missing.join('\n')}`).toEqual([]);
  });

  it('keeps the registered indirect sites real — a stale entry is removed, not left to rot', () => {
    const stale = Object.keys(INDIRECT_WRITE_SITES).filter((file) => !sites.indirect.has(file));
    expect(
      stale,
      `These files are registered as indirect audit write sites but no longer write one. Remove them from INDIRECT_WRITE_SITES:\n${stale.join('\n')}`,
    ).toEqual([]);
  });

  it('keeps agent tool sub-steps out of the trail, which is why they need no sentence', () => {
    // packages/agent/src/tool.ts is registered with NO verbs on the grounds that its
    // `tool:<name>` rows never reach trailVerb. If that exclusion is ever dropped,
    // those rows would start rendering as "recorded an update" — so the claim is
    // checked here rather than believed.
    const trailQuery = readFileSync(
      join(REPO_ROOT, 'apps/web/lib/dashboard/trail-query.ts'),
      'utf8',
    );
    expect(trailQuery).toContain('notLike(schema.auditLog.actionTaken');
    expect(trailQuery).toContain('AGENT_TOOL_ACTION_PREFIX');
  });
});
