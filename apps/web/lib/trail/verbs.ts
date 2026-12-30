import type { EntryTone } from '../../components/hale/tone';

/**
 * The verb registry. HARD rule (mirrors the label layer): a stored audit verb —
 * memory-writer's `actionTaken` token (`action.executed`, `event.dropped.low_confidence`,
 * …) — is NEVER rendered raw on the trail. Every row runs its verb through here,
 * which returns a warm human SENTENCE and a verb FAMILY. An unknown token degrades
 * to a NEUTRAL sentence + the `neutral` family — never the de-dotted token, never a
 * mislabelled tone.
 *
 * Source of truth for the inventory: every `actionTaken` string written anywhere in
 * apps/web, apps/worker and packages. Templated tokens (`action.reviewer.${verdict}`,
 * `action.reviewed.${kind}`, `event.dropped.${reason}`, `action.gated.${reason}`,
 * `event.stage.${stage}`, `quick_log_${type}`, `document_*_${kind}`, …) are
 * enumerated to their concrete values so the map is exhaustive rather than a prefix
 * guess.
 *
 * That inventory is not maintained by hand and hope: verbs-drift.test.ts scans the
 * source for every audit write and fails when one is missing from AUDIT_VERBS. It
 * exists because 93 verbs — the entire SMS/voice/email surface, caregiver invites,
 * connected assistants, the document vault, village introductions, the registration
 * radar, and the executor's own calendar writes — were all silently falling to the
 * NEUTRAL fallback at once: a messaging-first product describing its own work to
 * parents as "recorded an update".
 */

/**
 * The verb families. The family — not the individual verb — drives the row's
 * tone, so a rejection and an execution-failure share the same visual weight
 * without enumerating every token twice.
 *   done     — a settled, successful outcome (executed, approved, recorded)
 *   awaiting — held for a parent's decision (surfaced, gated on consent/window)
 *   note     — a quiet internal checkpoint (classified, drafted, per-stage)
 *   problem  — a failure or a hard block (execution failed, rejected)
 *   neutral  — an unknown verb; the safe, non-committal fallback
 */
export type VerbFamily = 'done' | 'awaiting' | 'note' | 'problem' | 'neutral';

interface Verb {
  sentence: string;
  family: VerbFamily;
}

/**
 * The canonical inventory of every audit `action_taken` token the app writes —
 * the single source of truth the registry must cover and the trail test
 * enumerates. Derived by expanding the write sites' templated tokens to their
 * concrete values:
 *   - worker memory-writer.ts: classify/draft/review/execute/surface/gate/stage,
 *     `event.dropped.${reason}`, `action.reviewer.${column}`, `action.gated.${reason}`,
 *     `event.stage.${stage}`, village discovery/routine;
 *   - web pipeline record.ts: `event.classified`, `action.drafted`,
 *     `action.reviewed.${kind}`, `action.gated.${reason}`;
 *   - web household/onboarding/companion/rights/village/coach/plan writes
 *     (`family_created`, `tos_accepted`, `quick_log_${type}`, …).
 * `tool:<name>` sub-steps are excluded upstream (trail-query.ts) and are not
 * parent-facing, so they are intentionally NOT in this inventory. Keeping this
 * list beside the registry — with VERBS typed as Record<AuditVerb, Verb> — makes
 * a missing sentence a COMPILE error, not a runtime raw-token leak.
 */
export const AUDIT_VERBS = [
  // ── worker pipeline (memory-writer.ts) ──────────────────────────────────
  'event.classified',
  'action.drafted',
  'action.drafted_duplicate_suppressed',
  'action.reviewer.approved',
  'action.reviewer.rejected',
  'action.reviewer.flagged',
  'action.executed',
  'action.execution_failed',
  'event.dropped.low_confidence',
  'event.dropped.unknown_action_type',
  'event.dropped.needs_human',
  'action.surfaced_to_user',
  'action.gated.observation_window',
  'action.gated.streak',
  'action.gated.cross_parent_consent',
  'action.gated.teen_redaction',
  'action.send_skipped_duplicate',
  'event.stage.classified',
  'event.stage.drafted',
  'event.stage.reviewed',
  'event.stage.approved_pending_execute',
  'event.stage.actioned',
  'event.stage.failed',
  'action.approved_by_human',
  'village.discovery.recorded',
  'village.routine.recorded',
  // ── web draft pipeline (record.ts) ──────────────────────────────────────
  'action.reviewed.approve',
  'action.reviewed.reject',
  'action.reviewed.flag_for_human',
  // ── web household / onboarding ──────────────────────────────────────────
  'family_created',
  'tos_accepted',
  'child_added',
  'child_updated',
  'child_removed',
  'family_location_updated',
  'timezone_resolved',
  'family_plan_updated',
  'family_plan_change_refused',
  'family_plan_comped',
  'billing_refund_ready',
  'billing_grant_blocked',
  'pricing_checkout_bound',
  'pricing_checkout_duplicate',
  'billing_revoke_unresolved',
  'billing_plan_unsettled',
  'family_intents_updated',
  'parent_name_updated',
  'invite_created',
  'invite_accepted',
  // ── web companion quick-log ─────────────────────────────────────────────
  'quick_log_feed',
  'quick_log_nap',
  'quick_log_milestone',
  'quick_log_booking_requested',
  'quick_log_health_done',
  'quick_log_edited',
  'quick_log_deleted',
  // ── web plan ────────────────────────────────────────────────────────────
  'plan_created',
  'plan_completed',
  'plan_deleted',
  // ── web village share / endorse ─────────────────────────────────────────
  'week_plan_shared',
  'village_activity_shared',
  'village_candidate_endorsed',
  'share_link_revoked',
  // ── web rights (PIPEDA) ─────────────────────────────────────────────────
  'data_exported',
  'account_deletion_scheduled',
  // ── web coach (Ask Hale) ────────────────────────────────────────────────
  'ask_hale.action_drafted',
  // The same inline-action spine under its other two origins (inline-action.ts
  // ORIGIN_STAMPS). Both were written but uncurated, so an MCP proposal and a
  // cron-minted registration shortlist both degraded to "recorded an update".
  'mcp.action_drafted',
  'registration_sweep.action_drafted',
  'coach_turn_deleted',
  'coach_conversation_erased',
  // ── web teen access ─────────────────────────────────────────────────────
  'teen_content_access.requested',
  'teen_content_access.teen_notified',
  'teen_content_access.assented',
  'teen_content_access.safety_escalation',
  'teen_content_access.revoked',
  // ── the messaging product itself (SMS / voice / email / push) ───────────
  'channel_sms_enrolled',
  'channel_sms_revoked',
  // VIL-553. A text whose stop check failed during a model outage, read again later.
  'opt_out_hold_read',
  // VIL-707. A text whose opt-out read failed was held and not answered.
  'opt_out_unread_held',
  // VIL-553. An operator cleared a hold no read could release (a shared provider id).
  'opt_out_hold_cleared',
  // VIL-572. One parent's texting language became the one Hale writes to them in.
  'parent_language_changed',
  'sms_reply_received',
  'sms_reply_sent',
  // Only ever written for the synthetic canary household — but rule #6 admits no
  // row the trail cannot describe, and an unnamed verb renders as "recorded an
  // update" for every row that carries it.
  'sms_canary_answered',
  // The coach-path probe's composed reply. Recorded on the inbound, never sent.
  'sms_canary_coach_reply',
  'sms_intake_inbound',
  'sms_intake_outbound',
  'first_touch_location_requested',
  // Written only after a cold-start pull reply actually left: the parent asked
  // to get set up (place or ages) or asked what Hale can do. A placeholder
  // that does not send writes no row.
  'cold_start_pull',
  // A no or a later on an optional setup ask (name, kids' names, calendar, email).
  // The ladder does not ask that thing again.
  'onboarding_ask_declined',
  // An activity from the first find put on the family calendar as a reminder
  // (one-off or weekly). It is not a registration.
  'onboarding_schedule_added',
  // VIL-721. What the kids already do, told in the onboarding thread and kept as
  // family memory. `after` is counts only: no activity, no name.
  'onboarding_activities_kept',
  // VIL-721. The kids' names and ages as the model read them, kept with their provenance.
  // `after` is counts only: no name, no age.
  'onboarding_kids_kept',
  // VIL-721. A text about connecting Google did not reach this parent. `after` is the
  // surface and refused/unconfirmed only: no words, no link.
  'google_connect_text_unsent',
  // VIL-721. The onboarding model read this text as a disconnect or a new-link ask, so it
  // left the walk for the handler that acts on it. `after` is the read only: no words.
  'onboarding_walk_handed_off',
  'sms_intake_provisioned',
  'sms_intake_contact_card',
  'linq_contact_card_shared',
  'linq_tapback',
  'linq_sticker',
  'linq_message_edited',
  'linq_parent_message_edited',
  'linq_link_preview',
  'linq_group_opened',
  'linq_group_claimed',
  'linq_group_held',
  'linq_group_member_seated',
  'linq_group_member_unseated',
  'linq_group_member_presence_closed',
  'linq_group_member_refused',
  'linq_group_stranger_held',
  'linq_group_roster_fetched',
  'linq_group_roster_numbers_released',
  'linq_group_ejected',
  'linq_group_background_set',
  'linq_group_background_parent_set',
  'linq_group_left_on_ask',
  'linq_group_roster_asked',
  'linq_group_role_confirmed',
  'linq_group_role_declined',
  'linq_group_role_reasked',
  'linq_group_connect_link_sent',
  'linq_group_sends_held',
  'linq_group_stop',
  'linq_group_coach_held',
  // VIL-728. The loop guard took a group chat quiet. Internal: hidden from History.
  'linq_group_loop_guard_quiet',
  'linq_group_plan_started',
  'linq_group_plan_rsvp_recorded',
  'linq_group_plan_rsvp_edited',
  'linq_group_plan_calendar_asked',
  'linq_group_plan_calendar_declined',
  'linq_group_plan_calendar_written',
  'linq_group_plan_calendar_removed',
  'linq_group_plan_calendar_withdrawn',
  'linq_group_poll_started',
  'linq_group_poll_vote_recorded',
  'linq_group_poll_vote_removed',
  'group_line_unsent',
  'group_line_locked_fallback',
  'linq_carpool_updated',
  'linq_carpool_cancelled',
  'linq_carpool_reminder_held',
  'linq_carpool_reminder_skipped',
  'linq_carpool_reminder_sent',
  // VIL-448. A reminder anyone in the family group asked for.
  'group_reminder_set',
  'group_reminder_cancelled',
  'group_reminder_landed_after_stop',
  'group_reminder_sent',
  'group_reminder_dropped',
  'group_reminder_failed',
  'group_reminder_unwritten',
  'group_reminder_held',
  'linq_multi_family_joined',
  'linq_multi_family_left',
  'linq_multi_family_unseated',
  'linq_multi_family_member_stopped',
  'linq_multi_family_calendar_withdrawn',
  'linq_multi_family_refused',
  'linq_multi_family_reply_sent',
  'linq_multi_family_list_turn',
  'linq_secret_santa_turn',
  'linq_secret_santa_drawn',
  'linq_secret_santa_draw_sent',
  'linq_secret_santa_delivery_counted',
  'linq_secret_santa_noted',
  'linq_multi_family_common_time_proposed',
  'linq_multi_family_common_time_unsent',
  'linq_multi_family_common_time_picked',
  'linq_multi_family_common_time_placed',
  'linq_multi_family_common_time_place_failed',
  'linq_multi_family_common_time_calendar_ask',
  'linq_multi_family_common_time_calendar_written',
  'linq_multi_family_common_time_calendar_declined',
  'linq_multi_family_free_busy_shared',
  'linq_multi_family_ask_sent',
  'linq_multi_family_ask_capped',
  'linq_multi_family_send_capped',
  'linq_multi_family_private_withheld',
  'linq_multi_family_data_refused',
  'linq_private_aside_sent',
  'linq_poll_sent',
  // A live logistics fact: an open ask, a named taker, a chosen time, or
  // "none of these" ending the both-free ask. One verb, because every one of
  // those writes goes through the same audit row.
  'logistics_decision_recorded',
  // "We'll figure it out" / "On verra". The open ask is closed and no taker
  // is written. The evening handoff does not read a name from this row.
  'logistics_decision_withheld',
  'duty_calendar_projected',
  'duty_calendar_cleared',
  'duty_memory_recorded',
  'duty_memory_undone',
  'duty_send_accepted',
  'duty_send_failed',
  'duty_send_dropped',
  'reply_copy_composed',
  'reply_copy_fallback',
  'voice_call_received',
  // v0's callback text. No new row carries it — an enrolled caller now has a spoken
  // conversation instead — but months of rows in production do, and a verb the trail
  // cannot read makes them all say "recorded an update".
  'voice_callback_sent',
  // Voice v1 · the spoken conversation itself.
  'voice_turn_received',
  'voice_turn_spoken',
  'voice_call_completed',
  'voice_relay_ticket_replayed',
  'channel_sent',
  // VIL-683 · the send seam refused a garbled text, so nothing went out.
  'channel_text_garbled',
  // VIL-749 / VIL-753. The shared receipt stopped a parent text: Linq refused it,
  // or a one-shot sender will not try an unconfirmed send again.
  'parent_send_unsent',
  // The delivery-truth sweep asserting a terminal state no receipt ever confirmed.
  'delivery_status_forced',
  // The claim sweep naming an executor send claim nothing ever confirmed.
  'outbound_send_unconfirmed',
  'push_sent',
  'email_reply_received',
  'email_reply_sent',
  'email_unsubscribe_received',
  'parent_email_captured',
  'parent_name_captured',
  'google_given_name_held',
  'google_given_name_released',
  'parent_name_asked',
  // A soft mother/father guess the model offered (or the parent stated). Never
  // a fact, never a gate; the sentence does not name the role.
  'parent_role_recorded',
  'channel_sms.calendar_drafted',
  // ── proactive nudges + the watch offer ──────────────────────────────────
  'proactive_nudge_sent',
  'proactive_nudge_skipped',
  // A nudge the model could not write. Not a choice, so not the skipped row.
  'proactive_nudge_unwritten',
  // VIL-226 · the per-family proactive queue and its hourly decider.
  'proactive_nudge_queued',
  // VIL-612 · another class's sweep handed its text to the decider.
  'proactive_cadence_queued',
  'proactive_cadence_decision',
  'proactive_cadence_held',
  'proactive_cadence_sent',
  'proactive_cadence_skipped',
  'weekday_care_recorded',
  'school_break_recorded',
  'school_break_retired',
  'followup_daycare_asked',
  'email_alert_sent',
  // VIL-762 · a second email about an appointment already told. Nothing sent.
  'email_alert_same_appointment',
  // VIL-569 · a quiet-hours hold Hale still owes, and its end (sent, declined or stale).
  'email_alert_held',
  'email_alert_hold_closed',
  // VIL-619 · the one-time scrub of the email previews older alerts kept.
  'email_alert_snippets_scrubbed',
  'email_alert_event_added',
  // VIL-792 · a date read off a photo or PDF: asked, put on the week, left off it.
  'photo_date_offered',
  'photo_date_added',
  'photo_date_declined',
  'activity_booking_recorded',
  'activity_booking_cancelled',
  'calendar_alert_sent',
  // VIL-527 · a held calendar text retired with the fixed-copy path, never sent.
  'calendar_alert_debt_retired',
  'calendar_mirror_added',
  'calendar_mirror_moved',
  'calendar_mirror_notes_updated',
  'calendar_mirror_removed',
  'reminder_suppressed',
  'reminder_held_at_send',
  // VIL-730 · a reminder send that did not reach the parent, back to the run to retry.
  'reminder_send_failed',
  // VIL-734 · a driver's schedule-change text: Linq took it, it was refused and goes
  // again, or it never reached them.
  'team_schedule_driver_sent',
  'team_schedule_driver_send_failed',
  'team_schedule_driver_unsent',
  // VIL-734 · that text ended on one adult's own stop, consent, missing number or leaving.
  'team_schedule_driver_unreachable',
  // VIL-719 · a change from an email that did not run under a grant; it left the yes list.
  'team_schedule_change_not_run',
  // VIL-226 · kid relevance (integrations/kid-relevance/).
  'kid_relevance_untracked',
  'kid_relevance_event_dropped',
  'kid_relevance_reminder_cancelled',
  'kid_relevance_event_restored',
  'group_decision_sync_sent',
  // VIL-399 · queued decision lines the sweep closed without sending them.
  'group_decision_sync_closed_unsent',
  // VIL-443 (T17) · a plan the household group made, reported back to that group.
  'group_plan.drafted',
  'group_plan.calendar_reported',
  'group_plan.line_unsent',
  'group_plan.report_held',
  'group_plan.report_released',
  // VIL-559 · a crisis that got no reply, paged to #ops (monitoring/failure-page.ts).
  'crisis_unanswered',
  // ── the travel brief (v5) ───────────────────────────────────────────────
  'travel_trip_noticed',
  'travel_booking_passed_over',
  'travel_brief_sent',
  // ── the forwarding door (VIL-352) ───────────────────────────────────────
  'email_forward_address_minted',
  'email_forward_address_revoke_asked',
  'email_forward_address_revoked',
  'email_forward_received',
  'email_forward_sender_asked',
  'email_forward_sender_allowed',
  'email_forward_sender_blocked',
  'email_forward_raw_purged',
  'email_forward_refused',
  'proactive_watch_granted',
  'proactive_watch_declined',
  // ── caregiver invites ───────────────────────────────────────────────────
  'caregiver_invite_started',
  'caregiver_access_granted',
  'caregiver_invite_accepted',
  'caregiver_invite_expired',
  'caregiver_invite_expired_answered',
  'caregiver_invite_superseded',
  'caregiver_invite_superseded_by_join',
  'caregiver_invite_superseded_by_enrollment',
  'caregiver_invite_withdrawn',
  'caregiver_invite_refused',
  'caregiver_invite_blocked_prior_refusal',
  'caregiver_invite_blocked',
  'caregiver_sms_inbound',
  'caregiver_sms_outbound',
  // The scoped week / an event's logistics actually leaving for a caregiver's phone.
  'caregiver_schedule_sent',
  // ── the co-parent join link ─────────────────────────────────────────────
  'co_parent_join_link_minted',
  'co_parent_join_link_revoked',
  'co_parent_join_accepted',
  'join_sms_inbound',
  'join_sms_outbound',
  // ── the co-parent SMS invite (VIL-355) ──────────────────────────────────
  'co_parent_invite_started',
  'co_parent_identity_noted',
  'co_parent_access_granted',
  'co_parent_invite_accepted',
  'co_parent_invite_expired',
  'co_parent_invite_expired_answered',
  'co_parent_invite_superseded',
  'co_parent_invite_superseded_by_join',
  'co_parent_invite_superseded_by_enrollment',
  'co_parent_invite_withdrawn',
  'co_parent_invite_refused',
  'co_parent_invite_seat_taken',
  'co_parent_invite_blocked_prior_refusal',
  'co_parent_invite_blocked',
  'co_parent_sms_inbound',
  'co_parent_sms_outbound',
  'co_parent_access_withdrawn',
  'co_parent_departed',
  'co_parent_departure_notice_sent',
  // The three doors a departure closes on its way out. They have house verbs of their
  // own (`channel_sms_revoked`, `mcp.grant_revoked`, `integration_revoked`) whose
  // sentences are written to the person who did it — and the person who did it has no
  // seat any more, so the trail attributes them to Hale and reads them at the parent
  // who stayed. These say the same facts in the third person instead.
  'co_parent_channel_sms_revoked',
  'co_parent_mcp_grant_revoked',
  'co_parent_integration_revoked',
  // A seat that has no erasure of its own asked for one anyway.
  'erasure_refused',
  // The orphan sweep: a users row with no seat left anywhere, and its last live doors
  // closed. One row per person, in the household whose channel record they still hold.
  'orphan_user_erased',
  // ── the executor's own writes (internal-writes.ts) ──────────────────────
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
  // ── decline + undo ──────────────────────────────────────────────────────
  'action.declined_by_human',
  // VIL-513. The parent's YES placed the occasion through the calendar offer,
  // so the duplicate draft is closed and must not execute as well.
  'action.superseded_by_calendar_offer',
  'action.calendar_placement_reverted',
  'action.reverted_by_human',
  // The sixth ActionGateReason; the other five were curated, this one was not.
  'action.gated.autonomy_not_opted_in',
  'action.gated.parent_commitment',
  // The execute lane switched off. It reuses an existing sentence: no new copy.
  'action.gated.lane_off',
  // Booking, registration and paying are never autonomous. Same reused sentence.
  'action.gated.autonomy_denied_kind',
  // Held because the turn-on text has not been delivered yet.
  'action.gated.autonomy_notice_pending',
  // VIL-719. The ask policy puts this kind in ask first: it runs only on the parent's yes.
  'action.gated.ask_first',
  'autonomy_armed_notice_sent',
  'autonomy_acted_notice_sent',
  'autonomy_notice_covered',
  'autonomy_notice_cover_released',
  'autonomy_acted_notice_aged_out',
  // A parent turned Hale's autonomy off for one kind of action.
  'autonomous_action_class.revoked',
  // A parent's own approval that completed their streak turned it on for them.
  'autonomous_action_class.granted',
  // ── the weekly loop + calendar subscription ─────────────────────────────
  'compose_week_plan',
  'week_plan.calendar_drafted',
  'ics_feed_shared',
  'ics_feed_revoked',
  'ics_event_link_minted',
  'calendar_cancel.retry_attempt',
  'notification_pref_updated',
  // ── connected assistants (MCP) ──────────────────────────────────────────
  'mcp.authorization_approved',
  'mcp.grant_issued',
  'mcp.grant_revoked',
  'mcp.tool_called',
  // ── files: chat attachments + the document vault ────────────────────────
  'chat_attachment_uploaded',
  'chat_attachment_swept',
  'chat_attachment_view_url',
  'document_uploaded_health',
  'document_uploaded_insurance',
  'document_uploaded_other',
  'document_view_url_health',
  'document_view_url_insurance',
  'document_view_url_other',
  'document_deleted_health',
  'document_deleted_insurance',
  'document_deleted_other',
  // ── children + companion ────────────────────────────────────────────────
  'child_avatar_set',
  'child_avatar_removed',
  'quick_log_diaper',
  'quick_log_measurement',
  'health_checkpoint_marked_done',
  // ── connectors, settings, billing ───────────────────────────────────────
  'connector_link_minted',
  'connector_link_signed_in',
  'connector_link_code_sent',
  'google_connect_held',
  'google_connect_confirmed',
  'google_connect_declined',
  'google_connect_unavailable',
  'integration_connected',
  'integration_revoked',
  'integration_ended_for_erasure',
  'integration_google_grant_revoked',
  'integration_google_grant_revoke_failed',
  'integration_google_revoke_cancelled',
  'integration.google_calendar_written',
  'integration.google_calendar_failed',
  'integration.gmail_draft_written',
  'integration.gmail_draft_failed',
  'user_preferences_updated',
  'billing_checkout_started',
  'billing_checkout_expire_started',
  'billing_checkout_expired',
  'promo_join_family_created',
  'promo_join_verified',
  'billing_refund_started',
  'billing_refunded',
  'billing_subscription_ended',
  'billing_notice_sent',
  'billing_notice_send_failed',
  'billing_notice_dropped',
  'upgrade_ask_sent',
  'upgrade_link_sent',
  'upgrade_declined',
  'upgrade_already_paid',
  'upgrade_decision_synced',
  // ── parties ─────────────────────────────────────────────────────────────
  'party_invite_created',
  'party_invite_cancelled',
  'party_rsvp_submitted',
  'party_guest_message_sent',
  // ── the registration radar ──────────────────────────────────────────────
  'activity.offered',
  'registration_shortlist_drafted',
  'registration_sequence_leg_sent',
  'registration_evening_unwritten',
  'registration_morning_unwritten',
  'registration_heads_up_unwritten',
  'registration_leg_unwritten',
  'registration_date_moved',
  'registration_date_moved_sent',
  'registration_date_moved_unwritten',
  'registration_date_moved_dropped',
  'registration_outcome_recorded',
  'registration_course_bound',
  'registration_readiness_stated',
  'registration_bind_read_throttled',
  'registration_window_remembered',
  'registration_reminder_armed',
  'authorized_signup_step',
  'payment_handoff',
  // ── watched spots (VIL-337) ─────────────────────────────────────────────
  'watched_spot_armed',
  'watched_spot_arm_failed',
  'watched_spot_opened_sent',
  'watched_spot_released',
  // ── village areas, saves, civic sweep ───────────────────────────────────
  'village_area_added',
  'village_area_activated',
  'village_area_removed',
  'village_candidate_saved',
  'village_candidate_unsaved',
  'civic.candidates.projected',
  // ── village introductions (cross-household — rule #1) ───────────────────
  'village_intro_discoverability_granted',
  'village_intro_discoverability_revoked',
  'village_intro_ask_sent',
  'village_intro_proposed',
  'coach_plan_message_sent',
  'coach_plan_check_in_sent',
  // ── the evening check-in (VIL-353) ──────────────────────────────────────
  'evening_check_in_sent',
  'evening_check_in_queued',
  'evening_check_in_stepped_down',
  'evening_check_in_stopped',
  'evening_check_in_answered',
  'evening_check_in_cadence_changed',
  // ── the review pool: the ONE verb the capture pass writes, on every model read ──
  'activity_verdict_read',
  'activity_followup_sent',
  // VIL-682 · whether a promise went on the deep queue at question time.
  'activity_deep_dispatched',
  // Historical. Hale no longer writes these. The verbs stay so old audit rows still read.
  'ack_eta_promised',
  'ack_eta_deadline',
  'ack_eta_late_note_sent',
  'activity_followup_shared',
  'village_intro_card_sent',
  'village_intro_accepted',
  'village_intro_declined',
  'village_intro_identity_asked',
  'village_intro_disclosed',
  'village_intro_closed',
  // ── claiming the receipts room, and Hale asking how it went ─────────────
  'account_claimed_by_phone',
  'followup_intro_asked',
  'followup_activity_asked',
  'smoke_alarm_fired',
  'sms_reader_timeout',
  'sms_turn_unanswered',
  'sms_turn_folded',
  // ── the founder's welcome note ──────────────────────────────────────────
  'founder_welcome_offered',
  'founder_welcome_sent',
  // ── nightly memory synthesis (VIL-354) ──────────────────────────────────
  'memory_fact_retired',
  'memory_facts_merged',
  'memory_fact_forgotten',
  'memory_digest_planned',
  'memory_ephemeral_retired',
  'memory_aliases_indexed',
  // VIL-977. Which family_memory_facts rows the coach brief rendered this turn.
  // Ids and a count only. Hidden from History.
  'coach_memory_brief_loaded',
  // ── same-activity meet / join-group (VIL-394) ───────────────────────────
  // This household's own yes. The trail sentence names no other household.
  'same_activity_opt_in_recorded',
  'same_activity_opt_in_revoked',
  // ── going-count share (VIL-399) ─────────────────────────────────────────
  // This household's own yes. The trail sentence names no other household.
  'going_count_opt_in_recorded',
  'going_count_opt_in_revoked',
  // ── active workstreams (VIL-419) ────────────────────────────────────────
  'workstream_opened',
  'workstream_updated',
  'workstream_closed',
  'workstream_dropped',
  'workstream_expired',
  'workstream_refused',
  'workstream_followed_up',
  'workstream_followup_unsent',
  'workstream_followup_deferred',
  'workstream_followup_gave_up',
  // ── open-loops ledger (VIL-297) ─────────────────────────────────────────
  'commitment_recorded',
  'commitment_fulfilled',
  'commitment_cancelled',
  'commitment_deferred',
  // ── stale denials (VIL-303) ─────────────────────────────────────────────
  'capability_denial_recorded',
  'capability_denial_corrected',
  // ── rail refusal (VIL-635) ──────────────────────────────────────────────
  'tool_refused',
  // ── interest passport (VIL-106) ─────────────────────────────────────────
  'interest_stamp_inferred',
  'interest_stamp_confirmed',
  'interest_stamp_edited',
  'interest_stamp_removed',
  'interest_stamp_undone',
  'interest_stamp_shared',
  'interest_stamp_progress',
  'interest_family_share_set',
] as const;

export type AuditVerb = (typeof AUDIT_VERBS)[number];

/**
 * The curated verb → (sentence, family) map. Sentences are Hale's own warm
 * phrasing; none contain the raw token's dots or underscores. Typed
 * `Record<AuditVerb, Verb>` so a verb in the inventory with no sentence is a
 * COMPILE error — the registry can never fall behind the tokens the app writes.
 */
const VERBS: Record<AuditVerb, Verb> = {
  'event.classified': { sentence: 'understood a new signal', family: 'note' },
  'action.drafted': { sentence: 'drafted an action for you', family: 'note' },
  'action.drafted_duplicate_suppressed': {
    sentence: 'skipped a duplicate draft',
    family: 'note',
  },
  'action.reviewer.approved': { sentence: 'the reviewer verified it', family: 'done' },
  'action.reviewer.rejected': {
    sentence: 'the reviewer raised a concern and held it',
    family: 'problem',
  },
  'action.reviewer.flagged': { sentence: 'the reviewer flagged it for you', family: 'awaiting' },
  'action.reviewed.approve': { sentence: 'the reviewer verified it', family: 'done' },
  'action.reviewed.reject': {
    sentence: 'the reviewer raised a concern and held it',
    family: 'problem',
  },
  'action.reviewed.flag_for_human': {
    sentence: 'the reviewer flagged it for you',
    family: 'awaiting',
  },
  'action.executed': { sentence: 'carried out the action', family: 'done' },
  'action.execution_failed': { sentence: 'an action could not be completed', family: 'problem' },
  'event.dropped.low_confidence': {
    sentence: 'set a low-confidence signal aside',
    family: 'note',
  },
  'event.dropped.unknown_action_type': {
    sentence: 'set aside a signal it could not act on',
    family: 'note',
  },
  'event.dropped.needs_human': { sentence: 'routed a signal to you', family: 'awaiting' },
  'action.surfaced_to_user': { sentence: 'brought a draft to you', family: 'awaiting' },
  'action.gated.observation_window': {
    sentence: 'held back during your first-week observation window',
    family: 'awaiting',
  },
  'action.gated.streak': {
    sentence: 'held for your approval — still earning your trust',
    family: 'awaiting',
  },
  'action.gated.cross_parent_consent': {
    sentence: 'held for your co-parent to sign on',
    family: 'awaiting',
  },
  'action.gated.teen_redaction': {
    sentence: 'held to protect your teenager’s privacy',
    family: 'awaiting',
  },
  'action.send_skipped_duplicate': { sentence: 'skipped a duplicate send', family: 'note' },
  'event.stage.classified': { sentence: 'moved a signal to classified', family: 'note' },
  'event.stage.drafted': { sentence: 'moved a signal to drafted', family: 'note' },
  'event.stage.reviewed': { sentence: 'moved a signal to reviewed', family: 'note' },
  'event.stage.approved_pending_execute': {
    sentence: 'approved and queued a signal to act on',
    family: 'note',
  },
  'event.stage.actioned': { sentence: 'finished acting on a signal', family: 'done' },
  'event.stage.failed': { sentence: 'a signal could not be finished', family: 'problem' },
  'action.approved_by_human': { sentence: 'you approved the action', family: 'done' },
  'village.discovery.recorded': { sentence: 'found a village activity', family: 'done' },
  'village.routine.recorded': { sentence: 'pinned an activity to your routine', family: 'done' },
  plan_created: { sentence: 'you added a plan', family: 'done' },
  plan_completed: { sentence: 'you finished a plan', family: 'done' },
  plan_deleted: { sentence: 'you removed a plan', family: 'done' },
  data_exported: { sentence: 'you exported a copy of your data', family: 'done' },
  account_deletion_scheduled: {
    sentence: 'you scheduled your account for deletion',
    family: 'awaiting',
  },
  share_link_revoked: { sentence: 'you turned off a shared link', family: 'done' },
  coach_turn_deleted: { sentence: 'you removed a message from Hale', family: 'done' },
  coach_conversation_erased: { sentence: 'you erased your Hale conversation', family: 'done' },
  'ask_hale.action_drafted': { sentence: 'Hale drafted an action for you', family: 'note' },
  'mcp.action_drafted': {
    sentence: 'your assistant proposed an action and Hale held it for you',
    family: 'awaiting',
  },
  'registration_sweep.action_drafted': {
    sentence: 'Hale found a registration window and drafted a shortlist for you',
    family: 'note',
  },
  // ── household / onboarding ──────────────────────────────────────────────
  family_created: { sentence: 'you set up your family', family: 'done' },
  tos_accepted: { sentence: 'you accepted the terms', family: 'done' },
  child_added: { sentence: 'you added a child', family: 'done' },
  child_updated: { sentence: 'you updated a child’s details', family: 'done' },
  child_removed: { sentence: 'you removed a child', family: 'done' },
  family_location_updated: { sentence: 'you updated your family’s location', family: 'done' },
  timezone_resolved: { sentence: 'learned the clock from where you are', family: 'note' },
  family_plan_updated: { sentence: 'you changed your plan', family: 'done' },
  family_plan_change_refused: {
    sentence: 'a paid plan starts at checkout, so your plan did not change',
    family: 'problem',
  },
  family_plan_comped: {
    sentence: 'your family joined Max',
    family: 'done',
  },
  billing_refund_ready: {
    sentence: 'a payment came in at the wrong price and was not added to your plan',
    family: 'problem',
  },
  pricing_checkout_bound: {
    sentence: 'a paid checkout was tied to your verified number',
    family: 'done',
  },
  pricing_checkout_duplicate: {
    sentence: 'this number already had a plan, so the extra checkout was not added',
    family: 'problem',
  },
  billing_grant_blocked: {
    sentence: 'a later charge for that same payment was not added to your plan',
    family: 'problem',
  },
  family_intents_updated: { sentence: 'you updated what you’d like help with', family: 'done' },
  parent_name_updated: { sentence: 'you updated your name', family: 'done' },
  invite_created: { sentence: 'you invited your co-parent', family: 'done' },
  invite_accepted: { sentence: 'a co-parent joined your family', family: 'done' },
  // ── companion quick-log ─────────────────────────────────────────────────
  quick_log_feed: { sentence: 'you logged a feed', family: 'done' },
  quick_log_nap: { sentence: 'you logged a nap', family: 'done' },
  quick_log_milestone: { sentence: 'you logged a milestone', family: 'done' },
  quick_log_booking_requested: { sentence: 'you noted a booking to make', family: 'done' },
  quick_log_health_done: { sentence: 'you marked a health item done', family: 'done' },
  quick_log_edited: { sentence: 'you edited a logged moment', family: 'done' },
  quick_log_deleted: { sentence: 'you removed a logged moment', family: 'done' },
  // ── village share / endorse ─────────────────────────────────────────────
  week_plan_shared: { sentence: 'you shared your week plan', family: 'done' },
  village_activity_shared: { sentence: 'you shared a village activity', family: 'done' },
  village_candidate_endorsed: { sentence: 'you endorsed a village suggestion', family: 'done' },
  // ── teen access (rule #1) ───────────────────────────────────────────────
  'teen_content_access.requested': {
    sentence: 'you asked to see your teenager’s content',
    family: 'awaiting',
  },
  'teen_content_access.teen_notified': {
    sentence: 'Hale went to tell your teenager about that request',
    family: 'awaiting',
  },
  'teen_content_access.assented': {
    sentence: 'your teenager agreed to share that content with you',
    family: 'done',
  },
  // Deliberately the plainest, least euphemistic sentence in this file: this is the
  // one row that means a teen's content was opened WITHOUT their agreement.
  'teen_content_access.safety_escalation': {
    sentence: 'you opened your teenager’s content for safety, without their agreement',
    // 'problem' rather than 'done': this row is not an accomplishment, and the trail
    // should not colour it like one. It is the most consequential line Hale can write
    // about a family, and it should read that way at a glance.
    family: 'problem',
  },
  'teen_content_access.revoked': {
    sentence: 'access to your teenager’s content was closed',
    family: 'done',
  },
  // ── the messaging product itself ────────────────────────────────────────
  // Hale lives in SMS; these are the most common rows a real family will have.
  // They were the whole reason the trail read as "Hale recorded an update".
  channel_sms_enrolled: { sentence: 'your phone was set up to text with Hale', family: 'done' },
  channel_sms_revoked: { sentence: 'you turned off texting with Hale', family: 'done' },
  opt_out_hold_read: {
    sentence: 'Hale read a text it had held to check whether you asked it to stop',
    family: 'note',
  },
  opt_out_unread_held: {
    sentence: 'Hale held a text it could not read, and sent nothing',
    family: 'note',
  },
  opt_out_hold_cleared: {
    sentence: 'Hale stopped holding back its messages to your phone after a check',
    family: 'note',
  },
  parent_language_changed: {
    sentence: 'Hale started writing to you in the language you text it in',
    family: 'note',
  },
  sms_reply_received: { sentence: 'you texted Hale', family: 'note' },
  sms_reply_sent: { sentence: 'Hale texted you back', family: 'note' },
  sms_canary_answered: { sentence: 'Hale answered its own service check', family: 'note' },
  sms_canary_coach_reply: {
    sentence: 'Hale kept the reply it composed for its own service check',
    family: 'note',
  },
  sms_intake_inbound: { sentence: 'you texted Hale while getting set up', family: 'note' },
  sms_intake_outbound: { sentence: 'Hale texted you while getting set up', family: 'note' },
  first_touch_location_requested: {
    sentence: 'Hale recorded the place ask from your first text',
    family: 'note',
  },
  cold_start_pull: {
    sentence: 'Hale answered when you asked it to get set up or show what it can do',
    family: 'note',
  },
  onboarding_ask_declined: {
    sentence: 'you skipped a setup question',
    family: 'note',
  },
  onboarding_schedule_added: {
    sentence: 'you put an activity from the find on your calendar as a reminder',
    family: 'done',
  },
  onboarding_activities_kept: {
    sentence: 'you told Hale what the kids already do, and it kept that',
    family: 'done',
  },
  onboarding_kids_kept: {
    sentence: "you told Hale your kids' names and ages, and it kept that",
    family: 'done',
  },
  google_connect_text_unsent: {
    sentence: 'Hale could not text you about connecting Google',
    family: 'problem',
  },
  onboarding_walk_handed_off: {
    sentence: 'you asked Hale about your Google connection during setup',
    family: 'note',
  },
  sms_intake_provisioned: { sentence: 'your family was set up from your texts', family: 'done' },
  sms_intake_contact_card: { sentence: 'Hale texted you its contact card', family: 'note' },
  linq_contact_card_shared: {
    sentence: 'Hale shared its contact card in Messages',
    family: 'note',
  },
  linq_tapback: { sentence: 'Hale reacted to your message', family: 'note' },
  linq_sticker: { sentence: 'Hale put a sticker on your message', family: 'note' },
  linq_message_edited: { sentence: 'Hale corrected a message it had just sent', family: 'note' },
  linq_parent_message_edited: { sentence: 'you edited a message you sent', family: 'note' },
  linq_link_preview: { sentence: 'Hale sent a link preview', family: 'note' },
  linq_group_opened: {
    sentence: 'Hale opened a household thread in Messages',
    family: 'done',
  },
  linq_group_claimed: {
    sentence: 'Hale joined the household thread you started',
    family: 'done',
  },
  linq_group_held: {
    sentence: 'Hale could not open the household thread yet',
    family: 'problem',
  },
  linq_group_member_seated: {
    sentence: 'Hale seated someone in the household thread',
    family: 'done',
  },
  linq_group_member_unseated: {
    sentence: 'Hale unseated someone from the household thread',
    family: 'note',
  },
  linq_group_member_presence_closed: {
    sentence:
      'Someone was taken out of the household thread; their place in the family is unchanged',
    family: 'note',
  },
  linq_group_member_refused: {
    sentence: 'Hale did not seat that number in this household',
    family: 'problem',
  },
  linq_group_stranger_held: {
    sentence: 'Hale answered a number that is not in this household',
    family: 'note',
  },
  linq_group_roster_fetched: {
    sentence: 'Hale read who is in your family group',
    family: 'note',
  },
  linq_group_roster_numbers_released: {
    sentence: 'Hale deleted numbers from your family group it no longer needed',
    family: 'note',
  },
  linq_group_ejected: {
    sentence: 'Hale left your family group and went back to texting you directly',
    family: 'note',
  },
  // VIL-478 · internal-only (Sloane Design lock): no parent-facing copy. Hidden from
  // the trail via INTERNAL_TRAIL_VERBS; the neutral token below is never rendered.
  linq_group_background_set: { sentence: 'recorded an update', family: 'neutral' },
  linq_group_background_parent_set: { sentence: 'recorded an update', family: 'neutral' },
  linq_group_left_on_ask: {
    sentence:
      'Someone in your family group asked Hale to leave, so Hale left and went back to texting you directly',
    family: 'note',
  },
  linq_group_roster_asked: {
    sentence: 'Hale asked the people in your family group who they are',
    family: 'awaiting',
  },
  linq_group_role_confirmed: {
    sentence: 'Someone in your family group said who they are, and Hale added them',
    family: 'done',
  },
  linq_group_role_declined: {
    sentence: 'Someone in your family group asked not to be included',
    family: 'note',
  },
  linq_group_role_reasked: {
    sentence: 'Hale asked someone in your family group again who they are',
    family: 'note',
  },
  linq_group_connect_link_sent: {
    sentence: 'Hale sent a parent in your family group their calendar and email links, one to one',
    family: 'done',
  },
  linq_group_sends_held: {
    sentence: 'Hale is keeping news out of your family group until everyone has said who they are',
    family: 'awaiting',
  },
  linq_group_stop: {
    sentence: 'Someone in your family group asked Hale to stop writing to them there',
    family: 'note',
  },
  linq_group_coach_held: {
    sentence: 'Hale kept an answer out of your family group until everyone there may hear it',
    family: 'awaiting',
  },
  // VIL-728 · internal-only: no parent-facing copy. Hidden from the trail via
  // INTERNAL_TRAIL_VERBS; the neutral token below is never rendered.
  linq_group_loop_guard_quiet: { sentence: 'recorded an update', family: 'neutral' },
  linq_group_plan_started: {
    sentence: 'Hale started counting who is coming to a plan in your family group',
    family: 'done',
  },
  linq_group_plan_rsvp_recorded: {
    sentence: 'Hale recorded who is coming to a plan in your family group',
    family: 'done',
  },
  linq_group_plan_rsvp_edited: {
    sentence: 'Hale updated who is coming to a plan in your family group',
    family: 'done',
  },
  linq_group_plan_calendar_asked: {
    sentence: 'Hale asked your household before putting a group plan on your calendar',
    family: 'awaiting',
  },
  linq_group_plan_calendar_declined: {
    sentence: 'Your household said not to put a group plan on your calendar',
    family: 'note',
  },
  linq_group_plan_calendar_written: {
    sentence: 'Hale put a group plan on your household calendar after your household agreed',
    family: 'done',
  },
  linq_group_plan_calendar_removed: {
    sentence: 'Hale took a group plan off your household calendar',
    family: 'done',
  },
  linq_group_plan_calendar_withdrawn: {
    sentence: 'Hale set aside the calendar question',
    family: 'note',
  },
  linq_group_poll_started: {
    sentence: 'Hale started a poll in your family group',
    family: 'done',
  },
  linq_group_poll_vote_recorded: {
    sentence: 'Hale counted a vote on a poll in your family group',
    family: 'done',
  },
  linq_group_poll_vote_removed: {
    sentence: 'Hale took back a vote someone removed from a poll in your family group',
    family: 'done',
  },
  group_line_unsent: {
    sentence: 'Hale held a message for your family group because it could not write it well',
    family: 'problem',
  },
  group_line_locked_fallback: {
    sentence: 'Hale used its standard wording to ask who is who in your family group',
    family: 'note',
  },
  linq_carpool_updated: {
    sentence: 'Hale noted who is driving from the group chat',
    family: 'done',
  },
  linq_carpool_cancelled: {
    sentence: 'Hale dropped the drive after the group cancelled it',
    family: 'note',
  },
  linq_carpool_reminder_held: {
    sentence: 'Hale held the night-before drive reminder for quiet hours',
    family: 'awaiting',
  },
  linq_carpool_reminder_skipped: {
    sentence: 'Hale did not send a night-before drive reminder',
    family: 'note',
  },
  linq_carpool_reminder_sent: {
    sentence: 'Hale reminded the group who is driving tomorrow',
    family: 'done',
  },
  group_reminder_set: {
    sentence: 'Someone in your family group asked Hale for a reminder',
    family: 'done',
  },
  group_reminder_cancelled: {
    sentence: 'A reminder asked for in your family group was cancelled',
    family: 'note',
  },
  group_reminder_landed_after_stop: {
    sentence: 'A reminder reached the chat after this person had asked not to be texted',
    family: 'note',
  },
  group_reminder_sent: {
    sentence: 'Hale sent a reminder someone in your family group asked for',
    family: 'done',
  },
  group_reminder_dropped: {
    sentence:
      'Hale did not send a reminder from your family group because it could no longer go out as asked',
    family: 'note',
  },
  group_reminder_failed: {
    sentence: 'A reminder asked for in your family group could not be sent',
    family: 'problem',
  },
  group_reminder_unwritten: {
    sentence:
      'Hale did not answer a reminder request in your family group because it could not write the reply well',
    family: 'problem',
  },
  group_reminder_held: {
    sentence:
      'Hale did not answer a reminder request in your family group because not everyone there may hear it',
    family: 'note',
  },
  linq_multi_family_joined: {
    sentence: 'A family joined a shared thread',
    family: 'done',
  },
  linq_multi_family_left: {
    sentence: 'A family left a shared thread',
    family: 'note',
  },
  linq_multi_family_unseated: {
    sentence: 'Hale unseated someone from a shared thread',
    family: 'note',
  },
  linq_multi_family_member_stopped: {
    sentence: 'Someone asked Hale to leave them out of the shared thread',
    family: 'note',
  },
  linq_multi_family_calendar_withdrawn: {
    sentence:
      'A parent asked Hale to stop using their calendar busy times in a shared thread, and to keep writing there',
    family: 'note',
  },
  linq_multi_family_refused: {
    sentence: 'Hale did not add that family to the shared thread',
    family: 'problem',
  },
  linq_multi_family_reply_sent: {
    sentence: 'Hale replied in a shared thread from what was already said',
    family: 'done',
  },
  linq_multi_family_list_turn: {
    sentence: 'Hale kept track of who is bringing or giving what in a shared thread',
    family: 'note',
  },
  linq_secret_santa_turn: {
    sentence: 'Hale kept track of who is in a Secret Santa in a shared thread',
    family: 'note',
  },
  linq_secret_santa_drawn: {
    sentence: 'Hale drew the names for a Secret Santa in a shared thread',
    family: 'done',
  },
  linq_secret_santa_draw_sent: {
    sentence: 'Hale texted you your Secret Santa draw privately',
    family: 'done',
  },
  linq_secret_santa_delivery_counted: {
    sentence: 'Hale sent a Secret Santa draw privately to someone in a shared thread',
    family: 'done',
  },
  linq_secret_santa_noted: {
    sentence: 'Hale told you whose Secret Santa draw could not reach them yet',
    family: 'note',
  },
  linq_multi_family_common_time_proposed: {
    sentence: 'Hale suggested times that work for the families in a shared thread',
    family: 'done',
  },
  linq_multi_family_common_time_unsent: {
    sentence:
      'Hale held its suggested times for a shared thread because it could not write them well',
    family: 'problem',
  },
  linq_multi_family_common_time_picked: {
    sentence: 'Someone in a shared thread picked one of the times Hale suggested',
    family: 'note',
  },
  linq_multi_family_common_time_placed: {
    sentence: 'Hale updated a plan from a shared thread on your calendar',
    family: 'done',
  },
  linq_multi_family_common_time_place_failed: {
    sentence: 'Hale could not update a plan from a shared thread on your calendar',
    family: 'problem',
  },
  linq_multi_family_common_time_calendar_ask: {
    sentence: 'Hale asked you privately whether a plan from a shared thread goes on your calendar',
    family: 'note',
  },
  linq_multi_family_common_time_calendar_written: {
    sentence: 'Hale added a plan from a shared thread to your calendar after you said yes',
    family: 'done',
  },
  linq_multi_family_common_time_calendar_declined: {
    sentence: 'You told Hale not to put a plan from a shared thread on your calendar',
    family: 'note',
  },
  linq_multi_family_free_busy_shared: {
    sentence:
      'A parent let Hale use the busy times on their own calendar to find a time in a shared thread',
    family: 'note',
  },
  linq_multi_family_ask_sent: {
    sentence: 'Hale asked one family in a shared thread',
    family: 'note',
  },
  linq_multi_family_ask_capped: {
    sentence: 'Hale did not ask, because that family is at its ask budget',
    family: 'note',
  },
  linq_multi_family_send_capped: {
    sentence: 'Hale did not text, because that family is at its send cap',
    family: 'note',
  },
  linq_multi_family_private_withheld: {
    sentence: "Hale kept each family's private details out of the shared thread",
    family: 'note',
  },
  linq_multi_family_data_refused: {
    sentence: "Hale did not use a family's details without that family's consent",
    family: 'problem',
  },
  linq_private_aside_sent: {
    sentence: 'Hale sent one family a private note from a shared thread',
    family: 'done',
  },
  linq_poll_sent: { sentence: 'Hale sent you a short choice', family: 'note' },
  // True for an open ask, a named taker, a chosen time, and a both-free
  // "none of these". It does not say who, or that a taker was named, because
  // this same verb is also the open ask and the ended ask.
  logistics_decision_recorded: {
    sentence: 'Hale wrote down a household logistics note',
    family: 'note',
  },
  // No taker. The live ask is closed and nothing is stored in its place.
  logistics_decision_withheld: {
    sentence: 'Hale did not store who is taking it',
    family: 'note',
  },
  duty_calendar_projected: {
    sentence: 'Hale noted who has a kid event on the family calendar',
    family: 'note',
  },
  duty_calendar_cleared: {
    sentence: 'Hale cleared who has a kid event on the family calendar',
    family: 'note',
  },
  duty_memory_recorded: { sentence: 'Hale noted a duty answer', family: 'note' },
  duty_memory_undone: { sentence: 'Hale updated a duty note', family: 'note' },
  // These three rows' `after` is the surface, failure code and try count only: no names, no text.
  duty_send_accepted: { sentence: 'Hale sent a duty message', family: 'done' },
  duty_send_failed: {
    sentence: 'Hale held a duty message back to try sending it again',
    family: 'note',
  },
  duty_send_dropped: { sentence: 'Hale could not send a duty message', family: 'note' },
  reply_copy_composed: {
    sentence: 'Hale wrote a reply from the facts it already had',
    family: 'note',
  },
  reply_copy_fallback: { sentence: 'Hale held a reply the model did not write', family: 'note' },
  voice_call_received: {
    // Hale keeps no audio and no transcript — only that a call arrived.
    sentence: 'a call came in to Hale’s number',
    family: 'note',
  },
  voice_callback_sent: { sentence: 'Hale texted you back after your call', family: 'note' },
  voice_turn_received: { sentence: 'you asked Hale something on the phone', family: 'note' },
  voice_turn_spoken: { sentence: 'Hale answered you on the phone', family: 'note' },
  voice_call_completed: { sentence: 'you and Hale finished a call', family: 'done' },
  // A second connection tried to join one of your calls with a link that had already
  // been used, and Hale hung up on it before it could read anything of yours.
  voice_relay_ticket_replayed: {
    sentence: 'Hale refused a second connection to one of your calls',
    family: 'problem',
  },
  channel_sent: { sentence: 'Hale sent you a message', family: 'done' },
  parent_send_unsent: {
    sentence: 'Hale could not send a text',
    family: 'problem',
  },
  channel_text_garbled: {
    sentence: 'Hale held back a message that came out garbled',
    family: 'problem',
  },
  // The sweep gave up waiting for a delivery receipt: the message may never have
  // reached the phone, and the trail must say so rather than imply it arrived.
  delivery_status_forced: {
    sentence: 'a message Hale sent could not be confirmed as delivered',
    family: 'problem',
  },
  // The claim exists but no provider confirmation ever arrived: the email may never
  // have been sent, and the trail must say so rather than imply it went out.
  outbound_send_unconfirmed: {
    sentence: 'an email Hale set out to send could not be confirmed as sent',
    family: 'problem',
  },
  push_sent: { sentence: 'Hale sent you a notification', family: 'done' },
  email_reply_received: { sentence: 'you replied to one of Hale’s emails', family: 'note' },
  email_reply_sent: { sentence: 'Hale emailed you back', family: 'note' },
  // VIL-249: the parent texted an address back, and Hale saved it as the one it
  // emails calendar invites to. 'done' because it is a write to their account, not
  // a message — the trail should show it beside the other things that changed.
  parent_email_captured: {
    sentence: 'you gave Hale an email address for calendar invites',
    family: 'done',
  },
  // The parent texted back what to call them. 'done' for the same reason the address
  // is: it is a write to their account rather than a message, so the trail should show
  // it beside the other things that changed.
  parent_name_captured: { sentence: 'you told Hale what to call you', family: 'done' },
  // The Google given name is NOT in the sentence. The trail must not speak a name
  // the parent has not confirmed.
  google_given_name_held: {
    sentence: 'Hale noted a name from Google, still waiting on your yes',
    family: 'note',
  },
  google_given_name_released: {
    sentence: 'you set aside the name from Google',
    family: 'done',
  },
  parent_name_asked: { sentence: 'Hale asked what to call you', family: 'note' },
  // True whether the parent said so or Hale read it off a name: a soft read, never a fact.
  parent_role_recorded: {
    sentence: 'Hale kept a soft read of which parent you are, never stated as fact',
    family: 'note',
  },
  email_unsubscribe_received: { sentence: 'you unsubscribed from an email', family: 'done' },
  'channel_sms.calendar_drafted': {
    sentence: 'your text became a calendar change, waiting on your yes',
    family: 'awaiting',
  },
  // ── proactive nudges + the watch offer ──────────────────────────────────
  proactive_nudge_sent: { sentence: 'Hale texted you something worth knowing', family: 'done' },
  proactive_nudge_queued: {
    sentence: 'Hale set something aside to decide when to text you',
    family: 'note',
  },
  proactive_cadence_queued: {
    sentence: 'Hale set something aside to decide when to text you',
    family: 'note',
  },
  proactive_cadence_decision: {
    sentence: 'Hale decided whether now was a good time to text you',
    family: 'note',
  },
  proactive_cadence_held: {
    sentence: 'Hale held a text for a better moment',
    family: 'note',
  },
  proactive_cadence_sent: { sentence: 'Hale texted you what it had set aside', family: 'done' },
  proactive_cadence_skipped: {
    sentence: 'Hale looked at what it had set aside and did not text you',
    family: 'note',
  },
  weekday_care_recorded: {
    sentence: 'you told Hale how your weeks are covered',
    family: 'done',
  },
  // VIL-685 · from the board's own calendar page, or from the parent's answer.
  school_break_recorded: {
    sentence: "Hale noted when your kids' winter break is",
    family: 'done',
  },
  // VIL-685 · the school's break stopped applying: the mail that named the school was
  // withdrawn, no child is at that school's age, or two schools gave other days.
  school_break_retired: {
    sentence: "Hale stopped using the school's winter break it had noted",
    family: 'note',
  },
  followup_daycare_asked: { sentence: 'Hale asked how daycare is going', family: 'note' },
  // Read in a connected mailbox, not guessed. The sentence says WHERE it came from,
  // because that is the part a parent has to be able to check: the row is the receipt for
  // Hale having looked at their email at all.
  email_alert_sent: {
    sentence: 'Hale texted you about something in your email',
    family: 'done',
  },
  email_alert_same_appointment: {
    sentence: 'Hale kept a second email about an appointment it had already texted you about',
    family: 'note',
  },
  email_alert_held: {
    sentence: 'Hale held an email alert for quiet hours',
    family: 'note',
  },
  email_alert_hold_closed: {
    sentence: 'Hale settled an email alert it had held for quiet hours',
    family: 'note',
  },
  // A count only, across the family's threads: no row says which adult had alerts.
  email_alert_snippets_scrubbed: {
    sentence: 'Hale deleted the email previews it had kept from earlier alerts',
    family: 'done',
  },
  // The parent's YES to the sentence at the end of that text. YOU, not Hale: this is the
  // one calendar entry in the product that no reviewer passed, precisely because the
  // parent asked for it in so many words, and the trail has to say whose decision it was.
  email_alert_event_added: {
    sentence: 'you put something from your email on your week',
    family: 'done',
  },
  // VIL-792. The ask and the no are about one adult's own text: their audience, off History
  // and the family export. The yes is the parent's decision, like the row above.
  photo_date_offered: {
    sentence: 'Hale asked you about putting a date from a photo on your week',
    family: 'note',
  },
  photo_date_added: {
    sentence: 'you put a date from a photo on your week',
    family: 'done',
  },
  photo_date_declined: {
    sentence: 'you left a date from a photo off your week',
    family: 'note',
  },
  // A provider's receipt, written down so Hale can check back on it. 'note', not 'done':
  // Hale did not put the family in the class and must not read as though it had - it
  // noticed, and the noticing is what the trail records.
  activity_booking_recorded: {
    sentence: 'Hale noted a class you signed up for',
    family: 'note',
  },
  // The provider called it off, so Hale stopped holding it - and stopped planning to ask
  // how it went. 'note' for the same reason as the row above: Hale did not cancel
  // anything, it read an email that said the class was cancelled.
  activity_booking_cancelled: {
    sentence: 'Hale closed a class the provider cancelled',
    family: 'note',
  },
  // Same shape, different connector. The sentence names the calendar for the same reason
  // the one above names the inbox: the row is the receipt for Hale having read it.
  calendar_alert_sent: {
    sentence: 'Hale texted you about a change on your calendar',
    family: 'done',
  },
  // VIL-527 · internal-only (Design lock, same as VIL-478): no parent-facing copy.
  // Hidden from the trail via INTERNAL_TRAIL_VERBS; the neutral token below is never rendered.
  calendar_alert_debt_retired: { sentence: 'recorded an update', family: 'neutral' },
  // Copied from a calendar the parent connected, so reminders can fire without a
  // separate YES. 'note': Hale did not create the occasion, it wrote down one that
  // was already on the calendar. The row's `after` is `{ source: 'parent' }` only —
  // no title, no time, no location.
  calendar_mirror_added: {
    sentence: 'Hale noted something already on your calendar',
    family: 'note',
  },
  calendar_mirror_moved: {
    sentence: 'Hale followed a time that moved on your calendar',
    family: 'note',
  },
  // VIL-468. Parking / what-to-bring facts read from the event changed. `after` is
  // `{ source: 'parent' }` only — never the facts.
  calendar_mirror_notes_updated: {
    sentence: 'Hale updated the parking or what-to-bring for something on your calendar',
    family: 'note',
  },
  calendar_mirror_removed: {
    sentence: 'Hale dropped something that left your calendar',
    family: 'note',
  },
  // A due reminder the fire path did not send because its event had already
  // started. The row's `after` is the reason and the offset only — no title, no time.
  reminder_suppressed: {
    sentence: 'Hale skipped a reminder that no longer applied',
    family: 'note',
  },
  // VIL-562. The row's `after` is the offset and the hold reason only — no title, no time.
  reminder_held_at_send: {
    sentence: 'Hale held a reminder back for quiet hours',
    family: 'note',
  },
  // VIL-730. The send did not reach the parent; Hale tries again. The row's `after` is the
  // failure code, the offset and the try count only — no title, no time, no text.
  reminder_send_failed: {
    sentence: 'Hale held a reminder back to try sending it again',
    family: 'note',
  },
  // VIL-734. They name no adult. The row's `after` is the try, the channel or the failure
  // code only: no text, no time, no place.
  team_schedule_driver_sent: {
    sentence: 'Hale told the driver about a schedule change',
    family: 'done',
  },
  team_schedule_driver_send_failed: {
    sentence: 'Hale could not reach the driver about a schedule change and will try again',
    family: 'note',
  },
  team_schedule_driver_unsent: {
    sentence: 'Hale could not reach the driver about a schedule change',
    family: 'problem',
  },
  // About the one adult who stopped Hale, left no number, left the household, or has a text
  // Hale could not read: their audience, off History and the family export (rights/export.ts),
  // in their own copy.
  team_schedule_driver_unreachable: {
    sentence: 'Hale did not text you about a schedule change',
    family: 'note',
  },
  // VIL-719. About one parent's email: their audience, off History and the family export
  // (rights/export.ts), in their own copy. `after` is the action id and the kind of change.
  team_schedule_change_not_run: {
    sentence: 'Hale did not make a schedule change from an email',
    family: 'note',
  },
  // VIL-226. Each row carries a verdict, a source and counts; never a title. The parent
  // said a connector item is theirs, so Hale stopped tracking it.
  kid_relevance_untracked: {
    sentence: 'Hale stopped tracking something you said is yours',
    family: 'done',
  },
  // The judge read a connector copy as the parent's own, so it left the family calendar.
  kid_relevance_event_dropped: {
    sentence: 'Hale took one of your own events off the family calendar',
    family: 'note',
  },
  kid_relevance_reminder_cancelled: {
    sentence: 'Hale cancelled a reminder for one of your own events',
    family: 'note',
  },
  // An operator undid a backfill run, so a dropped copy is back on the family calendar.
  kid_relevance_event_restored: {
    sentence: 'Hale put one of your events back on the family calendar',
    family: 'note',
  },
  // A decision the parent made in a 1:1 thread, repeated once in the household
  // group. The noun is a kid-logistics category. The mailbox stays out.
  group_decision_sync_sent: {
    sentence: 'Hale told the household group about a decision you made',
    family: 'done',
  },
  // VIL-399. The group could not hear the queued decisions, so they were closed unsaid.
  // `after` is the hold reason and a count only. History hides the row.
  group_decision_sync_closed_unsent: {
    sentence: 'Hale did not pass a decision on to the household group',
    family: 'note',
  },
  // VIL-443 (T17). Which drafts came from the household group, so the placement is
  // reported there. The draft itself has its own row; history hides this one.
  'group_plan.drafted': {
    sentence: 'Hale noted the plan came from the household group',
    family: 'note',
  },
  // The row's `after` is the event id and the change only: no title, no time, no names.
  'group_plan.calendar_reported': {
    sentence: 'Hale told the household group where its plan landed',
    family: 'done',
  },
  // The model could not write the group's text, so nothing went out and ops was paged.
  'group_plan.line_unsent': {
    sentence: "Hale held back a group calendar text it couldn't write well",
    family: 'problem',
  },
  // Quiet hours held the group's text; the 08:00 re-drive sends it to the group.
  'group_plan.report_held': {
    sentence: 'Hale waited until morning to text the household group about its plan',
    family: 'note',
  },
  // The hold is closed: sent, or no longer the group's to hear. History hides this one.
  'group_plan.report_released': {
    sentence: 'Hale finished waiting to text the household group about its plan',
    family: 'note',
  },
  // VIL-559. The row's `after` is kind, where, reason and writes only. History hides it:
  // the household's shared receipts must not show one parent's crisis to the other.
  crisis_unanswered: {
    sentence: 'Hale could not write a reply to a crisis, so it told its team at once',
    family: 'problem',
  },
  // A booking email said the family is going somewhere with the children. 'note', not
  // 'done': nothing was sent yet and nothing was decided - Hale read a confirmation and
  // wrote down that a trip is coming. The row's `after` carries an evidence enum and a
  // night count and nothing else; the destination and the dates live on the trip row,
  // which the rights export serves to the parent whose mailbox it came from.
  travel_trip_noticed: {
    sentence: 'Hale noticed a trip coming up',
    family: 'note',
  },
  // THE DELIBERATE SILENCE, made visible - the `proactive_nudge_skipped` doctrine applied
  // to a booking. A confirmation that gave no sign the children were on it writes NO trip
  // row at all, so without this line the fact that Hale read a booking email and chose to
  // say nothing would exist only as a counter in a cron response that nobody keeps. It
  // carries the word 'none' and nothing else: no city, no dates, no subject.
  travel_booking_passed_over: {
    sentence: 'Hale saw a booking and left it alone',
    family: 'note',
  },
  // The text itself. 'done' rather than 'note': this row IS the interruption, and a parent
  // reading the trail should see the thing that arrived on their phone and not a
  // observation about it. The `after` payload carries two counts and nothing else - never
  // the city, never the venues, never the dates.
  travel_brief_sent: {
    sentence: 'Hale texted you what is on where you are going',
    family: 'done',
  },
  // The forwarding door. Every sentence says WHOSE decision it was, because the whole
  // rung is about a family deciding what Hale may read: only the arrival and the address
  // are Hale's, and the three allowlist rows are the parent's own word.
  email_forward_address_minted: {
    sentence: 'your forwarding address was set up',
    family: 'done',
  },
  // THE ASK IS ITS OWN ROW because it is its own decision (round 6, D17). Hale proposing
  // to destroy a credential is a thing that happened whether or not the parent said yes,
  // and a trail that showed only the revokes could not answer "why did Hale think I
  // wanted that" for the asks nobody answered.
  email_forward_address_revoke_asked: {
    sentence: 'Hale asked whether to turn off your forwarding address',
    family: 'awaiting',
  },
  email_forward_address_revoked: {
    sentence: 'you turned off your forwarding address',
    family: 'done',
  },
  email_forward_received: {
    sentence: 'you forwarded something to Hale',
    family: 'note',
  },
  email_forward_sender_asked: {
    sentence: 'Hale asked whether it may read mail from that sender',
    family: 'awaiting',
  },
  email_forward_sender_allowed: {
    sentence: 'you let Hale read mail from that sender',
    family: 'done',
  },
  email_forward_sender_blocked: {
    sentence: 'you told Hale not to read mail from that sender',
    family: 'done',
  },
  email_forward_raw_purged: {
    sentence: 'the forwarded message was deleted',
    family: 'done',
  },
  // Every way the door says no, under one sentence: the reason lives in `after` as the
  // outcome token, which is an operator's word rather than a parent's. What a parent
  // needs to see is that something reached Hale and Hale did not act on it.
  email_forward_refused: {
    sentence: 'Hale did not act on something forwarded to it',
    family: 'problem',
  },
  proactive_nudge_skipped: {
    // The quiet-operator promise, made visible: a deliberate silence is a real
    // outcome, and a parent should be able to see Hale choosing not to interrupt.
    sentence: 'Hale had nothing worth interrupting you for',
    family: 'note',
  },
  proactive_nudge_unwritten: {
    // Hale had something to say and could not write it, so the line above would be false.
    // History hides the row (INTERNAL_TRAIL_VERBS); the rights export keeps it.
    sentence: 'Hale could not write a heads-up, so it sent nothing',
    family: 'note',
  },
  proactive_watch_granted: { sentence: 'you let Hale watch for things to flag', family: 'done' },
  proactive_watch_declined: {
    sentence: 'you asked Hale not to watch for things to flag',
    family: 'done',
  },
  // ── caregiver invites ───────────────────────────────────────────────────
  caregiver_invite_started: { sentence: 'you asked Hale to invite a caregiver', family: 'note' },
  caregiver_access_granted: {
    sentence: 'you confirmed what a caregiver may see',
    family: 'done',
  },
  caregiver_invite_accepted: {
    sentence: 'a caregiver accepted and joined your family',
    family: 'done',
  },
  caregiver_invite_expired: {
    sentence: 'a caregiver invite expired unanswered',
    family: 'note',
  },
  caregiver_invite_expired_answered: {
    sentence: 'somebody answered a caregiver invite after it had expired, and Hale told them',
    family: 'note',
  },
  caregiver_invite_superseded: {
    sentence: 'you replaced an earlier caregiver invite',
    family: 'note',
  },
  caregiver_invite_superseded_by_join: {
    // Says only what the parent's own number-in-use refusal already says to them —
    // never which household the number joined, which may not be theirs (rule #1).
    sentence: 'a caregiver invite closed because that number is already set up with Hale',
    family: 'note',
  },
  caregiver_invite_superseded_by_enrollment: {
    // Same disclosure bound as the join twin above: the number set itself up with
    // Hale as a parent, and WHOSE household that is may not be this parent's to know.
    sentence: 'a caregiver invite closed because that number is already set up with Hale',
    family: 'note',
  },
  caregiver_invite_withdrawn: { sentence: 'you withdrew a caregiver invite', family: 'done' },
  caregiver_invite_refused: { sentence: 'a caregiver declined your invite', family: 'note' },
  // The same two verbs the co-parent lane writes, on the lane that actually refused.
  // Derived from the invite's role rather than named by the caller, because the reverse
  // of this bug — a co-parent closure rendering as "a caregiver invite" — is the landmine
  // {@link inviteVerb} exists for, and it is the same mistake facing the other way.
  caregiver_invite_blocked: {
    sentence: 'Hale did not text the number you gave me',
    family: 'note',
  },
  caregiver_invite_blocked_prior_refusal: {
    sentence: 'Hale did not text a number that had already said no',
    family: 'note',
  },
  caregiver_sms_inbound: { sentence: 'a caregiver texted Hale', family: 'note' },
  caregiver_sms_outbound: { sentence: 'Hale texted a caregiver', family: 'note' },
  // Its own verb rather than the generic `channel_sent`, because on this row WHO
  // received it is the whole content: it is a disclosure of the household's week to a
  // third party, and "Hale sent you a message" would be the one sentence that is false.
  caregiver_schedule_sent: {
    sentence: 'Hale sent a caregiver the part of your schedule they help with',
    family: 'done',
  },
  // ── the co-parent join link ─────────────────────────────────────────────
  co_parent_join_link_minted: {
    sentence: 'you asked for a link to add your co-parent',
    family: 'done',
  },
  co_parent_join_link_revoked: {
    sentence: 'you revoked a co-parent link before it was used',
    family: 'done',
  },
  co_parent_join_accepted: {
    sentence: 'your co-parent used your link and joined your family',
    family: 'done',
  },
  join_sms_inbound: { sentence: 'a co-parent texted Hale', family: 'note' },
  join_sms_outbound: { sentence: 'Hale texted about your co-parent', family: 'note' },
  // ── the co-parent SMS invite (VIL-355) ──────────────────────────────────
  // A full set of its own rather than a role field on the caregiver verbs: the trail is
  // read as sentences, and "a caregiver invite closed…" about the other parent of these
  // children is the one reading this feature must never produce.
  co_parent_invite_started: {
    sentence: 'you asked Hale to text your co-parent',
    family: 'note',
  },
  co_parent_identity_noted: {
    sentence: 'you told Hale your co-parent’s number',
    family: 'note',
  },
  co_parent_access_granted: {
    sentence: 'you confirmed your co-parent may see everything you see',
    family: 'done',
  },
  co_parent_invite_accepted: {
    sentence: 'your co-parent accepted and joined your family',
    family: 'done',
  },
  co_parent_invite_expired: {
    sentence: 'a co-parent invite expired unanswered',
    family: 'note',
  },
  // Says that the person came back, never what they said: they answered a question Hale
  // asked and have consented to nothing, so their words are not this household's.
  co_parent_invite_expired_answered: {
    sentence: 'somebody answered a co-parent invite after it had expired, and Hale told them',
    family: 'note',
  },
  co_parent_invite_superseded: {
    sentence: 'you replaced an earlier co-parent invite',
    family: 'note',
  },
  co_parent_invite_superseded_by_join: {
    // The same disclosure bound the caregiver twin keeps: never which household the
    // number joined, which may not be this parent's to know (rule #1).
    sentence: 'a co-parent invite closed because that number is already set up with Hale',
    family: 'note',
  },
  co_parent_invite_superseded_by_enrollment: {
    sentence: 'a co-parent invite closed because that number is already set up with Hale',
    family: 'note',
  },
  co_parent_invite_withdrawn: { sentence: 'you withdrew a co-parent invite', family: 'done' },
  // Says what happened to the NUMBER, never what the person is to this family: they
  // refused, so they are not anybody's co-parent, and a STOP lands on this verb too.
  co_parent_invite_refused: {
    sentence: 'the number you gave me did not join',
    family: 'note',
  },
  co_parent_invite_seat_taken: {
    sentence: 'a co-parent invite closed because the seat was already taken',
    family: 'note',
  },
  // Every OTHER way an ask went nowhere, with the reason in `after` rather than in six
  // verbs that would all read "Hale did not text them". Written at both moments it can
  // happen: when the ask is refused, and when the parent's yes is refused after the fact.
  co_parent_invite_blocked: {
    sentence: 'Hale did not text the number you gave me',
    family: 'note',
  },
  co_parent_invite_blocked_prior_refusal: {
    // Says the refusal happened, never when or by whom — the same bound the parent's own
    // reply carries. The row exists so an operator can answer "why was nobody texted".
    sentence: 'Hale did not text a number that had already said no',
    family: 'note',
  },
  // ABOUT THE INVITE, not about a person. Both halves of this lane land on these two
  // verbs — the parent's own "add Sam … as my partner" and the invitee's reply — and
  // "your co-parent texted Hale" was wrong for the first (it was the parent) and
  // presumptuous for the second (they have not consented to anything yet, and may say
  // no). The row says which conversation it belongs to; channel_messages says who.
  co_parent_sms_inbound: {
    sentence: 'a message came in about your co-parent invite',
    family: 'note',
  },
  co_parent_sms_outbound: { sentence: 'Hale replied about your co-parent invite', family: 'note' },
  // Departure, read by BOTH parents from the one trail, so neither sentence may take a
  // side or name the person who left: the co-parent sees their own leaving, the parent
  // who stays sees that the seat is empty. 'done' rather than 'problem' — a parent
  // leaving is a decision Hale carried out, not a failure it should colour as one.
  co_parent_access_withdrawn: {
    sentence: 'a co-parent’s permission to be texted by Hale ended',
    family: 'done',
  },
  co_parent_departed: {
    sentence: 'a co-parent left your family — your family’s record was kept',
    family: 'done',
  },
  // The one text the parent who STAYS gets. Third person like every sentence in this
  // block, and it names nobody — not the person who left, and no child.
  co_parent_departure_notice_sent: {
    sentence: 'Hale let you know your co-parent had left',
    family: 'done',
  },
  // Third person, and each names LEAVING as the reason. The house verbs for these three
  // doors say 'you turned off texting with Hale' and 'you disconnected an outside
  // assistant' — true of a parent closing their own door, and a false claim about the
  // reader once the trail is showing them a departed co-parent's, under Hale's byline
  // (buildActorResolver resolves a seatless actor to Hale).
  co_parent_channel_sms_revoked: {
    sentence: 'a co-parent’s texting with Hale ended when they left this family',
    family: 'done',
  },
  co_parent_mcp_grant_revoked: {
    sentence: 'a co-parent’s outside assistant was disconnected when they left this family',
    family: 'done',
  },
  co_parent_integration_revoked: {
    sentence: 'a co-parent’s connected account was disconnected when they left this family',
    family: 'done',
  },
  // Third person for the same reason as the three above: a scoped caregiver reads as
  // 'co-parent' on this surface, so a first-person sentence would tell the parent that
  // THEY asked. 'note' — nothing was done, which is the point of the row.
  // The orphan sweep's row. Third person and role-free: by the time it is written the
  // person holds no seat here, so it is read by whoever is left.
  orphan_user_erased: {
    sentence: 'Hale closed the last of an account that no longer belongs to any family',
    family: 'done',
  },
  erasure_refused: {
    sentence: 'someone asked Hale to delete this family and was told no',
    family: 'note',
  },
  // ── what the executor actually did ──────────────────────────────────────
  'action.routine_pinned': { sentence: 'pinned an activity to your week', family: 'done' },
  'action.routine_pinned.skipped_duplicate': {
    sentence: 'skipped pinning something already on your week',
    family: 'note',
  },
  // Deliberately not "added to your digest": that daily digest no longer exists.
  // What the write really does is keep an undated note.
  'action.digest_noted': { sentence: 'kept a note about something, undated', family: 'note' },
  'action.digest_noted.skipped_duplicate': {
    sentence: 'skipped a note it had already made',
    family: 'note',
  },
  'action.calendar_placed': { sentence: 'put something on your calendar', family: 'done' },
  'action.calendar_placed.skipped_duplicate': {
    sentence: 'skipped a calendar entry it had already made',
    family: 'note',
  },
  'action.calendar_moved': { sentence: 'moved something on your calendar', family: 'done' },
  'action.calendar_moved.skipped_duplicate': {
    sentence: 'skipped a calendar change it had already made',
    family: 'note',
  },
  'action.calendar_cancelled': { sentence: 'took something off your calendar', family: 'done' },
  'action.calendar_cancelled.skipped_duplicate': {
    sentence: 'skipped a cancellation it had already made',
    family: 'note',
  },
  // ── decline + undo ──────────────────────────────────────────────────────
  'action.declined_by_human': { sentence: 'you dismissed a draft', family: 'done' },
  'action.superseded_by_calendar_offer': {
    sentence: 'set aside a calendar draft you had already answered',
    family: 'note',
  },
  'action.calendar_placement_reverted': {
    sentence: 'you undid a calendar entry Hale had made',
    family: 'done',
  },
  'action.reverted_by_human': { sentence: 'you reversed a completed action', family: 'done' },
  'action.gated.autonomy_not_opted_in': {
    sentence: 'held for your approval — you haven’t let Hale do this on its own',
    family: 'awaiting',
  },
  // The same line as action.surfaced_to_user. A held commitment is a draft
  // brought to the parent, and the flag stays off the trail.
  'action.gated.parent_commitment': {
    sentence: 'brought a draft to you',
    family: 'awaiting',
  },
  'action.gated.lane_off': { sentence: 'brought a draft to you', family: 'awaiting' },
  'action.gated.autonomy_denied_kind': { sentence: 'brought a draft to you', family: 'awaiting' },
  // VIL-719. Same reused sentence: an ask-first action is a draft brought to the parent.
  'action.gated.ask_first': { sentence: 'brought a draft to you', family: 'awaiting' },
  'action.gated.autonomy_notice_pending': {
    sentence: 'held until Hale had told you it would handle this on its own',
    family: 'awaiting',
  },
  autonomy_armed_notice_sent: {
    sentence: 'texted you that Hale will handle this on its own',
    family: 'done',
  },
  autonomy_acted_notice_sent: {
    sentence: 'texted you about something Hale did on its own',
    family: 'done',
  },
  autonomy_notice_covered: {
    sentence: 'noted a notice already covered by the text that went out',
    family: 'note',
  },
  autonomy_notice_cover_released: {
    sentence: 'cleared a covered notice so it can be tried again',
    family: 'note',
  },
  autonomy_acted_notice_aged_out: {
    sentence: 'left an on-its-own text unsent after 7 days',
    family: 'note',
  },
  'autonomous_action_class.revoked': {
    sentence: 'you stopped Hale doing this on its own',
    family: 'done',
  },
  'autonomous_action_class.granted': {
    sentence: "You've approved this 5 times, so Hale will handle it on its own from now on",
    family: 'done',
  },
  // ── the weekly loop + calendar subscription ─────────────────────────────
  compose_week_plan: { sentence: 'put together your week', family: 'done' },
  'week_plan.calendar_drafted': {
    sentence: 'drafted a calendar entry from your week, waiting on your yes',
    family: 'awaiting',
  },
  ics_feed_shared: { sentence: 'you turned on your calendar subscription', family: 'done' },
  ics_feed_revoked: { sentence: 'you turned off your calendar subscription', family: 'done' },
  // VIL-449 · one re-drive of a cancellation text that had not landed yet.
  'calendar_cancel.retry_attempt': {
    sentence: 'tried again to text you that an event was cancelled',
    family: 'note',
  },
  // NOT the subscription: a per-event link is a one-way HMAC over the same secret and
  // discloses one entry, so the sentence says the entry and never the feed (rule #1).
  ics_event_link_minted: {
    sentence: 'made you a tap-to-add link for a calendar entry',
    family: 'done',
  },
  notification_pref_updated: { sentence: 'you changed how Hale reaches you', family: 'done' },
  // ── connected assistants (MCP) ──────────────────────────────────────────
  // An MCP client is a THIRD PARTY reading family data. These sentences name that
  // plainly rather than calling it an integration (rule #1).
  'mcp.authorization_approved': {
    sentence: 'you approved an outside assistant’s request to connect',
    family: 'done',
  },
  'mcp.grant_issued': {
    sentence: 'an outside assistant was connected to your family’s data',
    family: 'done',
  },
  'mcp.grant_revoked': { sentence: 'you disconnected an outside assistant', family: 'done' },
  'mcp.tool_called': {
    // The outcome (allowed / denied / rate-limited) lives in the row's detail, so the
    // sentence says a request was MADE rather than claiming data was handed over.
    sentence: 'a connected assistant made a request for your family’s data',
    family: 'note',
  },
  // ── files: chat attachments + the document vault ────────────────────────
  chat_attachment_uploaded: {
    sentence: 'you added a file to a conversation with Hale',
    family: 'done',
  },
  chat_attachment_swept: { sentence: 'cleared away a file that was never sent', family: 'note' },
  chat_attachment_view_url: { sentence: 'a file you uploaded was opened', family: 'note' },
  document_uploaded_health: { sentence: 'you added a health document', family: 'done' },
  document_uploaded_insurance: { sentence: 'you added an insurance document', family: 'done' },
  document_uploaded_other: { sentence: 'you added a document', family: 'done' },
  document_view_url_health: { sentence: 'a health document was opened', family: 'note' },
  document_view_url_insurance: { sentence: 'an insurance document was opened', family: 'note' },
  document_view_url_other: { sentence: 'a document was opened', family: 'note' },
  document_deleted_health: { sentence: 'you removed a health document', family: 'done' },
  document_deleted_insurance: { sentence: 'you removed an insurance document', family: 'done' },
  document_deleted_other: { sentence: 'you removed a document', family: 'done' },
  // ── children + companion ────────────────────────────────────────────────
  child_avatar_set: { sentence: 'you set a photo for a child', family: 'done' },
  child_avatar_removed: { sentence: 'you removed a child’s photo', family: 'done' },
  quick_log_diaper: { sentence: 'you logged a diaper change', family: 'done' },
  quick_log_measurement: { sentence: 'you logged a measurement', family: 'done' },
  memory_fact_retired: {
    sentence: 'let go of something it had outgrown',
    family: 'note',
  },
  memory_facts_merged: { sentence: 'tidied up something it knew twice', family: 'note' },
  memory_fact_forgotten: { sentence: 'forgot something you asked it to', family: 'done' },
  memory_digest_planned: { sentence: 'prepared a memory summary', family: 'note' },
  memory_ephemeral_retired: { sentence: 'let go of a temporary detail', family: 'note' },
  memory_aliases_indexed: { sentence: 'indexed how it looks memories up', family: 'note' },
  // Hidden from the trail via INTERNAL_TRAIL_VERBS; the neutral token below is never rendered.
  coach_memory_brief_loaded: {
    sentence: 'noted which memories this turn loaded',
    family: 'note',
  },
  health_checkpoint_marked_done: {
    sentence: 'you confirmed a health checkpoint is done',
    family: 'done',
  },
  // ── connectors, settings, billing ───────────────────────────────────────
  connector_link_minted: {
    sentence: 'you asked to connect an account, so Hale texted you a sign-in link',
    family: 'done',
  },
  connector_link_signed_in: {
    sentence: 'you signed in with a link texted to your phone',
    family: 'done',
  },
  connector_link_code_sent: {
    sentence: 'Hale texted a sign-in code to your phone for a link you were sent',
    family: 'note',
  },
  google_connect_held: {
    sentence: 'a Google connection waited for your own yes, with nothing connected',
    family: 'note',
  },
  google_connect_confirmed: {
    sentence: 'you told Hale to go ahead with a Google connection',
    family: 'done',
  },
  google_connect_declined: {
    sentence: 'you told Hale to leave a Google connection alone, and nothing was connected',
    family: 'note',
  },
  google_connect_unavailable: {
    sentence: 'Google could not connect just then, and Hale kept going without it',
    family: 'note',
  },
  // Custody, in the sentence a parent reads on their own trail. "Never hands them to
  // another service" is exactly true and no more: the token goes to the provider that
  // issued it and to nobody else - no broker holds it (the connector audit row carries
  // the same fact as data, integrations/token-vault.ts tokenCustody).
  integration_connected: {
    sentence:
      'you connected an account - Hale keeps its keys encrypted and never hands them to another service',
    family: 'done',
  },
  // Claims only the disconnect: one token may still wait for Google's answer (VIL-156),
  // and the two rows below say when it is gone.
  integration_revoked: {
    sentence: 'you disconnected an account and Hale stopped using its keys',
    family: 'done',
  },
  // Hale's own act, so third person: erasing the family ends its connected accounts at
  // Google first (VIL-156), and the row stands while the erasure waits on Google.
  integration_ended_for_erasure: {
    sentence:
      'a connected account was disconnected because this family asked Hale to delete its data, and Hale stopped using its keys',
    family: 'done',
  },
  // Third person and role-neutral: Google's answer is Hale's own record, and it also
  // lands on the trail of a parent whose co-parent's account it was.
  integration_google_grant_revoked: {
    sentence:
      'Google confirmed it removed Hale’s access to a disconnected account, and Hale deleted its last copy of the key',
    family: 'done',
  },
  integration_google_grant_revoke_failed: {
    sentence:
      'Google did not confirm it removed Hale’s access to a disconnected account; Hale deleted its last copy of the key',
    family: 'problem',
  },
  // About one adult's Google account, so History and the family copy leave it out, and
  // it names no other household where that account was connected.
  integration_google_revoke_cancelled: {
    sentence:
      'Hale stopped asking Google to remove its access to a disconnected account, because the same account was connected again',
    family: 'note',
  },
  'integration.google_calendar_written': {
    sentence: 'added it to your Google Calendar',
    family: 'done',
  },
  'integration.google_calendar_failed': {
    sentence: 'could not update your Google Calendar',
    family: 'problem',
  },
  'integration.gmail_draft_written': {
    sentence: 'prepared a draft in your Gmail for you to send',
    family: 'done',
  },
  'integration.gmail_draft_failed': {
    sentence: 'could not prepare a Gmail draft',
    family: 'problem',
  },
  user_preferences_updated: { sentence: 'you updated your preferences', family: 'done' },
  // Started, not finished: the row is written before checkout completes.
  billing_checkout_started: { sentence: 'you started an upgrade', family: 'note' },
  // VIL-729. Hale is about to ask Stripe to close a checkout. Internal, like its other half.
  billing_checkout_expire_started: { sentence: 'recorded an update', family: 'neutral' },
  // VIL-729. A newer checkout replaced one nobody had paid, so only one can be paid. Hidden
  // from the trail via INTERNAL_TRAIL_VERBS. The family's export still carries it.
  billing_checkout_expired: { sentence: 'Hale closed an unfinished upgrade', family: 'note' },
  promo_join_family_created: {
    sentence: 'you joined Hale with a text code',
    family: 'note',
  },
  promo_join_verified: {
    sentence: 'you confirmed your text code',
    family: 'note',
  },
  billing_refunded: { sentence: 'Hale refunded a payment', family: 'done' },
  // VIL-772. The ops refund script is about to refund a charge. Internal, like its other half.
  billing_refund_started: { sentence: 'recorded an update', family: 'neutral' },
  // VIL-772. The ops refund script ended the subscription it refunded, or an erasure ended
  // the family's, or a duplicate purchase's ended. Internal: the refund, the scheduled
  // deletion, or the duplicate is the visible row, so no parent-facing copy (hidden via
  // INTERNAL_TRAIL_VERBS).
  billing_subscription_ended: { sentence: 'recorded an update', family: 'neutral' },
  // VIL-735. Hidden from History; each adult's own copy carries their notices.
  billing_notice_sent: { sentence: 'Hale texted you about your plan', family: 'done' },
  billing_notice_send_failed: {
    sentence: 'a text about your plan did not go through',
    family: 'problem',
  },
  billing_notice_dropped: { sentence: 'Hale did not send a text about your plan', family: 'note' },
  billing_revoke_unresolved: {
    sentence: 'a refund could not be matched to this plan, so the plan was left as it is',
    family: 'problem',
  },
  // Hidden from the trail via INTERNAL_TRAIL_VERBS. The family's export still carries it.
  // Does not say the plan stayed: a held cancel can move the tier in the same step.
  billing_plan_unsettled: {
    sentence: 'Hale could not tell which plan your payments cover',
    family: 'note',
  },
  upgrade_ask_sent: { sentence: 'Hale asked about keeping it for the year', family: 'awaiting' },
  upgrade_link_sent: { sentence: 'Hale sent the link to keep it for the year', family: 'done' },
  upgrade_declined: { sentence: 'you stayed on the free side', family: 'done' },
  upgrade_already_paid: { sentence: "you're already set for the year", family: 'done' },
  upgrade_decision_synced: {
    sentence: 'Hale told the group chat about that decision',
    family: 'note',
  },
  // ── parties ─────────────────────────────────────────────────────────────
  party_invite_created: { sentence: 'you made a party invite link', family: 'done' },
  party_invite_cancelled: { sentence: 'you cancelled a party invite', family: 'done' },
  party_rsvp_submitted: { sentence: 'a guest replied to your party invite', family: 'done' },
  party_guest_message_sent: { sentence: 'Hale texted a party guest', family: 'note' },
  // ── the registration radar ──────────────────────────────────────────────
  'activity.offered': { sentence: 'Hale showed you current activity findings', family: 'note' },
  registration_shortlist_drafted: {
    sentence: 'Hale put together a registration shortlist',
    family: 'note',
  },
  registration_sequence_leg_sent: {
    sentence: 'Hale nudged you about a registration window',
    family: 'done',
  },
  registration_evening_unwritten: {
    sentence: 'Hale did not send the evening-before registration text',
    family: 'note',
  },
  registration_morning_unwritten: {
    sentence: 'Hale did not send the morning-of registration text',
    family: 'note',
  },
  registration_heads_up_unwritten: {
    sentence: 'Hale did not send the registration heads-up text',
    family: 'note',
  },
  registration_leg_unwritten: {
    sentence: 'Hale did not send a registration reminder text',
    family: 'note',
  },
  registration_date_moved: {
    sentence: 'Hale saw the registration page move an opening date and moved its reminders',
    family: 'note',
  },
  registration_date_moved_sent: {
    sentence: 'Hale texted you that a registration opening date moved',
    family: 'done',
  },
  registration_date_moved_unwritten: {
    sentence: 'Hale did not send the text about a moved registration date',
    family: 'note',
  },
  registration_date_moved_dropped: {
    sentence:
      'Hale did not text you about a moved registration date, because the reminders had stopped',
    family: 'note',
  },
  registration_outcome_recorded: {
    sentence: 'you told Hale how a registration went',
    family: 'done',
  },
  // Both of these are FACTS THE PARENT STATED, and both sentences say so. Hale never
  // opened the portal, never checked the account and never registered — a trail line
  // reading "Hale set up your account" would be the one lie this feature could tell.
  registration_course_bound: {
    sentence: 'you sent Hale the course page for a registration morning',
    family: 'done',
  },
  registration_readiness_stated: {
    sentence: 'you told Hale whether your portal setup was done',
    family: 'done',
  },
  // VIL-684. A date a city's page stated, stored as last-known state for change detection.
  // Hidden from the trail via INTERNAL_TRAIL_VERBS; the neutral token below is never rendered.
  registration_window_remembered: { sentence: 'recorded an update', family: 'neutral' },
  // VIL-917. The parent asked to be texted when registration opens and a watch was armed.
  // Hidden from the trail via INTERNAL_TRAIL_VERBS; the neutral token below is never rendered.
  registration_reminder_armed: { sentence: 'recorded an update', family: 'neutral' },
  // A 'note' and not a 'problem': nothing broke, and the next step is already in the
  // sentence the parent was texted back.
  registration_bind_read_throttled: {
    sentence: 'Hale held off on reading a course page you sent',
    family: 'note',
  },
  // One verb for every step of an authorized signup, including a handback, so
  // the sentence does not claim the signup finished. Sloane locks the wording
  // before the flag is lit.
  authorized_signup_step: {
    sentence: 'Hale recorded a step of a signup you authorized',
    family: 'note',
  },
  // The parent pays on the provider's page. The sentence does not say Hale paid.
  payment_handoff: {
    sentence: 'Hale held a signup at the provider payment page for you to pay',
    family: 'note',
  },
  // ── watched spots (VIL-337) ─────────────────────────────────────────────
  watched_spot_armed: {
    sentence: 'Hale started watching a full class for you',
    family: 'done',
  },
  watched_spot_arm_failed: {
    sentence: 'Hale could not start watching a class it said it would',
    family: 'problem',
  },
  watched_spot_opened_sent: {
    sentence: 'Hale texted you that a spot opened in a class you were watching',
    family: 'done',
  },
  // ONE verb for eight endings, with the reason on the row: the trail sentence a parent
  // reads is the same either way ("Hale stopped watching"), and eight near-identical
  // sentences would be eight places for one wording change to go half-done.
  watched_spot_released: {
    sentence: 'Hale stopped watching a class for you',
    family: 'note',
  },
  // ── village areas, saves, civic sweep ───────────────────────────────────
  village_area_added: { sentence: 'you added a place for Hale to look in', family: 'done' },
  village_area_activated: { sentence: 'you changed where Hale looks', family: 'done' },
  village_area_removed: { sentence: 'you removed a place Hale was looking in', family: 'done' },
  village_candidate_saved: { sentence: 'you saved a village suggestion', family: 'done' },
  village_candidate_unsaved: { sentence: 'you removed a saved suggestion', family: 'done' },
  'civic.candidates.projected': {
    sentence: 'found activities in your city’s listings',
    family: 'note',
  },
  // ── village introductions (cross-household — rule #1) ───────────────────
  village_intro_discoverability_granted: {
    sentence: 'you let Hale introduce your family to others',
    family: 'done',
  },
  village_intro_discoverability_revoked: {
    sentence: 'you turned off introductions to other families',
    family: 'done',
  },
  village_intro_ask_sent: {
    sentence: 'Hale asked whether you’d like introductions',
    family: 'note',
  },
  village_intro_proposed: {
    sentence: 'Hale found another family to introduce you to',
    family: 'note',
  },
  // One row per message of a plan, so the trail shows what actually reached the phone
  // rather than "a plan was sent" over three texts that may not all have landed. The
  // sentence has to say MESSAGE for the same reason: a plan is 2-3 texts (compose.ts),
  // and "Hale sent you a coaching plan" three times over reads as three plans.
  // Written whenever the parent's reply reached a model, INCLUDING the reads that
  // stored nothing — a read is processing whether or not it produced a row (rule #6).
  // No `TARGET_NOUNS` entry: `channel_messages` is not in that table and the check-in
  // verb already degrades to 'record', so adding one would change how every existing
  // check-in row renders, which is not this feature's business.
  activity_verdict_read: { sentence: 'read what you said about how it went', family: 'note' },
  coach_plan_message_sent: { sentence: 'Hale texted you part of a coaching plan', family: 'note' },
  coach_plan_check_in_sent: {
    sentence: 'Hale checked in on your plan',
    family: 'note',
  },
  // 'awaiting' because the question is genuinely outstanding until the morning: the
  // trail should show an evening Hale asked about and nobody answered as exactly that.
  evening_check_in_sent: { sentence: 'Hale asked how your day went', family: 'awaiting' },
  // The sweep handed an evening to the decider. Nothing has reached the phone yet.
  evening_check_in_queued: {
    sentence: 'Hale set an evening check-in aside for a decision',
    family: 'note',
  },
  // The old silence ladder. Nothing writes this anymore. The sentence stays so a row
  // from before the ladder was removed still renders.
  evening_check_in_stepped_down: {
    sentence: 'Hale moved to a weekly check-in',
    family: 'note',
  },
  // The end of the ladder. No message goes with it, which is exactly why the row has to:
  // going quiet without a receipt is indistinguishable from the feature breaking.
  evening_check_in_stopped: { sentence: 'Hale stopped the evening check-ins', family: 'note' },
  // The parent answered. Whether anything was KEPT is in the row's payload, never here —
  // a sentence that claimed a note was filed would be wrong every time the screen
  // refused one (channel/checkin/notes.ts).
  evening_check_in_answered: { sentence: 'you told Hale how your day went', family: 'done' },
  evening_check_in_cadence_changed: {
    sentence: 'you changed how often Hale checks in',
    family: 'done',
  },
  // Hale coming back on an activity search it promised to finish. 'done' rather than
  // 'note' because the row IS the promise being discharged, and it is written whether the
  // second look found something or nothing — coming back empty-handed and saying so is
  // keeping the promise (channel/activity/sweep.ts), so a sentence that claimed a find
  // would be wrong half the time.
  activity_followup_sent: {
    sentence: 'Hale came back to you about an activity search',
    family: 'done',
  },
  // Hidden from the trail via INTERNAL_TRAIL_VERBS and kept out of the family-wide export:
  // it is about one adult's own question, so the row carries that adult as its audience
  // (VIL-635). The answer it brings is the row History shows (activity_followup_sent).
  activity_deep_dispatched: {
    sentence: 'Hale started a closer look at an activity question',
    family: 'note',
  },
  // Historical. Hale no longer writes these. Hidden from the trail via INTERNAL_TRAIL_VERBS
  // and kept out of the family-wide export: all three are about one adult's own ask, and
  // carry that adult as their audience. Old rows still read.
  ack_eta_promised: {
    sentence: 'Hale told you when to expect an answer',
    family: 'note',
  },
  ack_eta_deadline: {
    sentence: 'Hale checked whether an answer it promised went out in time',
    family: 'note',
  },
  // The note itself: Hale said it was later than it had told you. 'done' because the row is
  // the message going out, whatever it said about the wait.
  ack_eta_late_note_sent: {
    sentence: 'Hale told you an answer was taking longer than it said',
    family: 'done',
  },
  // Historical. Follow-ups used to put the rest of a schedule on a public page. The
  // verb stays so those audit rows still read. 'done' because the row records something
  // Hale finished, not something it is waiting on.
  activity_followup_shared: {
    sentence: 'Hale put the rest of a schedule on a page for you',
    family: 'done',
  },
  village_intro_card_sent: { sentence: 'Hale asked you about an introduction', family: 'awaiting' },
  village_intro_accepted: { sentence: 'you said yes to an introduction', family: 'done' },
  village_intro_declined: { sentence: 'you said no to an introduction', family: 'done' },
  // Both sides said yes and Hale was short a detail about YOU — nothing about the other
  // family, and nothing shared. 'awaiting' because the introduction is still owed.
  village_intro_identity_asked: {
    sentence: 'Hale asked you for a detail it needed to make an introduction',
    family: 'awaiting',
  },
  village_intro_disclosed: {
    // The one row here that means information actually crossed households. Like the
    // teen safety line above, it says so outright rather than "completed an intro".
    sentence: 'both families said yes, so your contact details were shared',
    family: 'done',
  },
  village_intro_closed: { sentence: 'an introduction was closed', family: 'note' },
  // ── claiming the receipts room, and Hale asking how it went ─────────────
  account_claimed_by_phone: {
    sentence: 'you signed in with a code texted to your phone',
    family: 'done',
  },
  followup_intro_asked: { sentence: 'Hale asked how your introduction went', family: 'note' },
  followup_activity_asked: {
    sentence: 'Hale asked how something on your calendar went',
    family: 'note',
  },
  smoke_alarm_fired: {
    // Something urgent arrived while Hale could not reach its model, so a fixed
    // safety line went out instead of an answer. 'problem', not 'done': the parent
    // was texted, but they were not actually helped, and the trail should say so.
    sentence: 'Hale could not reach its model, so it sent you a fixed safety message',
    family: 'problem',
  },
  sms_reader_timeout: {
    sentence: 'Hale could not check one open question in time',
    family: 'problem',
  },
  sms_turn_unanswered: {
    sentence: 'Hale had no reply to send',
    family: 'problem',
  },
  // A text read into the turn of the text just before it (router/burst.ts). Internal:
  // the answer to the earlier text is the row that matters.
  sms_turn_folded: {
    sentence: 'Hale read two texts in a row as one message',
    family: 'note',
  },
  // Written on the FOUNDER's own trail when a family arrives from one of his posters.
  // 'awaiting' because the note has not been sent — a word from him is what sends it.
  founder_welcome_offered: {
    sentence: 'Hale offered to send a new family your welcome note',
    family: 'awaiting',
  },
  // And on the ARRIVING family's trail when the note lands. The sentence says a person
  // wrote it, because that is the only thing about this message that matters.
  founder_welcome_sent: {
    sentence: 'the person who built Hale sent you a note',
    family: 'done',
  },
  // One verb covers both kinds (meet and join-group), so the sentence names
  // neither a particular activity nor anyone outside this household.
  same_activity_opt_in_recorded: {
    sentence: 'you said yes to a meet or a group for an activity',
    family: 'done',
  },
  same_activity_opt_in_revoked: {
    sentence: 'you took back a yes to a meet or a group',
    family: 'done',
  },
  going_count_opt_in_recorded: {
    sentence: 'you said Hale may count your household among other Hale families',
    family: 'done',
  },
  going_count_opt_in_revoked: {
    sentence: 'you took back a yes to being counted among other Hale families',
    family: 'done',
  },
  workstream_opened: {
    sentence: 'started keeping track of something for you',
    family: 'note',
  },
  workstream_updated: {
    sentence: 'updated something it is in the middle of',
    family: 'note',
  },
  workstream_closed: {
    sentence: 'finished something it was in the middle of',
    family: 'done',
  },
  workstream_dropped: {
    sentence: 'set aside something it was in the middle of',
    family: 'done',
  },
  workstream_expired: {
    sentence: 'let an old thread close itself',
    family: 'done',
  },
  workstream_refused: {
    sentence: 'did not open another thread because the list was full',
    family: 'problem',
  },
  workstream_followed_up: {
    sentence: 'checked back on something it is in the middle of',
    family: 'done',
  },
  workstream_followup_unsent: {
    sentence: 'could not write a check-back, so nothing was sent',
    family: 'problem',
  },
  workstream_followup_deferred: {
    sentence: 'left a check-back until it could send',
    family: 'note',
  },
  workstream_followup_gave_up: {
    sentence: 'stopped a check-back after it could not be sent',
    family: 'problem',
  },
  commitment_recorded: { sentence: 'noted something it said it would do', family: 'note' },
  commitment_fulfilled: { sentence: 'did something it said it would do', family: 'note' },
  commitment_cancelled: {
    sentence: 'stopped owing something it said it would do',
    family: 'note',
  },
  // An activity watch that looked again and found nothing the parent has not already been
  // told: nothing was sent, and the promise stays owed (commitments/ledger.ts).
  commitment_deferred: {
    sentence: 'looked again and had nothing new to tell you yet',
    family: 'note',
  },
  // ── stale denials (VIL-303) ─────────────────────────────────────────────
  // The no was said to one parent, so History hides both (INTERNAL_TRAIL_VERBS). The
  // sentences stay for the access export, which still lists every family audit row.
  capability_denial_recorded: {
    sentence: 'told a parent it could not do something yet, and noted it to follow up',
    family: 'note',
  },
  capability_denial_corrected: {
    sentence: 'let a parent know it can now do something it had said it could not',
    family: 'done',
  },
  // VIL-635. Content-free: the tool name and the rail, never the refused input.
  tool_refused: {
    sentence: 'Hale did not run a tool that would have broken a safety rule',
    family: 'note',
  },
  // ── interest passport (VIL-106) ─────────────────────────────────────────
  interest_stamp_inferred: {
    sentence: 'noticed a possible stamp from something it saw',
    family: 'note',
  },
  interest_stamp_confirmed: {
    sentence: 'confirmed a stamp on a passport',
    family: 'done',
  },
  interest_stamp_edited: {
    sentence: 'updated a stamp on a passport',
    family: 'done',
  },
  interest_stamp_removed: {
    sentence: 'removed a stamp from a passport',
    family: 'done',
  },
  interest_stamp_undone: {
    sentence: 'put a stamp back on a passport',
    family: 'done',
  },
  interest_stamp_shared: {
    sentence: 'changed who can see a stamp',
    family: 'done',
  },
  interest_stamp_progress: {
    sentence: 'updated how far along a session is',
    family: 'note',
  },
  interest_family_share_set: {
    sentence: 'changed whether the group can see stamps',
    family: 'done',
  },
};

const NEUTRAL: Verb = { sentence: 'recorded an update', family: 'neutral' };

/**
 * The stored verb → its warm sentence + family. A token in the inventory hits the
 * registry; anything else (a future write site not yet curated) degrades to the
 * NEUTRAL sentence — a fixed human phrase that never echoes the raw token, so the
 * trail can never render a snake_case/dotted internal string.
 */
export function trailVerb(actionTaken: string): Verb {
  return VERBS[actionTaken as AuditVerb] ?? NEUTRAL;
}

/**
 * The withdrawn-ask row's sentence, from the reason stored on the audit row.
 * A missing reason keeps the registry sentence, which does not name a cause.
 */
const CALENDAR_WITHDRAW_LINE = {
  send_failed: 'Hale set aside the calendar question because the message did not send',
  household_said_no: 'Hale set aside the calendar question after your household said no',
  household_said_maybe: 'Hale set aside the calendar question after your household said maybe',
  plan_changed: 'Hale set aside the calendar question after the plan changed',
} as const;

export function calendarWithdrawnSentence(after: unknown): string | null {
  if (typeof after !== 'object' || after === null || !('reason' in after)) return null;
  const reason = (after as { reason?: unknown }).reason;
  if (typeof reason !== 'string') return null;
  return CALENDAR_WITHDRAW_LINE[reason as keyof typeof CALENDAR_WITHDRAW_LINE] ?? null;
}

export function calendarWithdrawnSentences(): readonly string[] {
  return Object.values(CALENDAR_WITHDRAW_LINE);
}

/**
 * The registry sentence says a refund could not be matched, and neither a dispute nor a
 * refund that failed is that. It names neither: one adult paid, and every parent seat
 * reads the family export.
 */
export const DISPUTE_NEEDS_REVIEW_SENTENCE =
  'a payment needs a second look, so the plan was left as it is';

/** Says nothing about the plan: the refund may have moved it before it failed. */
export const REFUND_FAILED_SENTENCE = 'a payment needs a second look';

/** The registry sentence does not say the plan moved. This row did. */
export const PLAN_CHANGED_UNSETTLED_SENTENCE =
  'Hale changed your plan after a refund and could not end the subscription';

export function billingRevokeUnresolvedSentence(after: unknown): string | null {
  if (typeof after !== 'object' || after === null) return null;
  const reason = (after as { reason?: unknown }).reason;
  if (reason === 'refund_failed') return REFUND_FAILED_SENTENCE;
  return reason === 'dispute_needs_review' ? DISPUTE_NEEDS_REVIEW_SENTENCE : null;
}

export function billingPlanUnsettledSentence(after: unknown): string | null {
  if (typeof after !== 'object' || after === null) return null;
  const planTier = (after as { planTier?: unknown }).planTier;
  return typeof planTier === 'string' && planTier.length > 0
    ? PLAN_CHANGED_UNSETTLED_SENTENCE
    : null;
}

/**
 * VIL-226 · while PROACTIVE_CADENCE is `shadow` the decider governs nothing that reaches
 * the phone (the old path still texts), so the rows it writes there are not on the
 * receipts at all: the trail query drops them, and the audit rows themselves stay. The
 * row's `after.mode` says which mode wrote it.
 */
export const SHADOW_ONLY_VERBS = [
  'proactive_cadence_decision',
  'proactive_cadence_held',
  'proactive_cadence_skipped',
] as const satisfies readonly AuditVerb[];

/**
 * Written so the next pass does not recount a notice, so a failed send can
 * be tried again, or so a later step knows where a draft came from. The
 * sentence stays in the registry so a drift check still
 * knows the verb. History hides the row. The right-to-access export keeps it:
 * the audit row is something the parent is owed a copy of.
 */
export const INTERNAL_TRAIL_VERBS = [
  'autonomy_acted_notice_aged_out',
  'autonomy_notice_covered',
  'autonomy_notice_cover_released',
  'group_plan.drafted',
  'group_plan.report_released',
  'calendar_alert_debt_retired',
  'registration_window_remembered',
  'registration_reminder_armed',
  'crisis_unanswered',
  // VIL-553. About the one parent who texted: another adult in the home never sees it.
  'opt_out_hold_read',
  // VIL-707. The held text is that parent's. Another adult does not see it.
  'opt_out_unread_held',
  // VIL-553. About the one adult who holds the number.
  'opt_out_hold_cleared',
  // VIL-572. About the one parent whose language changed.
  'parent_language_changed',
  'group_decision_sync_closed_unsent',
  // VIL-156. About one adult's Google account, which another household may share.
  'integration_google_revoke_cancelled',
  'linq_group_background_set',
  'linq_group_background_parent_set',
  // VIL-728. Loop-guard bookkeeping for ops: counts only, no words and no handle.
  'linq_group_loop_guard_quiet',
  // VIL-303. A no Hale said to one parent, and its correction to that same parent.
  'capability_denial_recorded',
  'capability_denial_corrected',
  // VIL-635. A rail refusal is one adult's, and names no input.
  'tool_refused',
  // About one parent's own texts.
  'sms_turn_folded',
  // VIL-682. Queue bookkeeping for one adult's question; the answer is the visible row.
  'activity_deep_dispatched',
  // VIL-717. The promised time, its settling and the late note, for one adult's own ask; the
  // ack is the visible row.
  'ack_eta_promised',
  'ack_eta_deadline',
  'ack_eta_late_note_sent',
  // VIL-792. One parent was asked about a date on a page they sent, or said no to it.
  'photo_date_offered',
  'photo_date_declined',
  // VIL-686. One giver's own draw text: about that adult alone.
  'linq_secret_santa_draw_sent',
  // A failed write. The parent's History would otherwise read it as Hale choosing quiet.
  'proactive_nudge_unwritten',
  // VIL-734. One driver's own stop, consent, missing number or leaving the household.
  'team_schedule_driver_unreachable',
  // VIL-719. A change from one parent's email that Hale did not make.
  'team_schedule_change_not_run',
  // VIL-735. About one adult's payment: the other parent never sees it.
  'billing_notice_sent',
  'billing_notice_send_failed',
  'billing_notice_dropped',
  // VIL-736. Billing bookkeeping for ops; a person resolves it in Stripe.
  'billing_plan_unsettled',
  // VIL-772. The first and last steps of a refund History already shows. The second also
  // records a subscription an erasure ended, and a duplicate purchase's.
  'billing_refund_started',
  'billing_subscription_ended',
  // VIL-729. Checkout bookkeeping: the checkout that replaced it is the visible row.
  'billing_checkout_expire_started',
  'billing_checkout_expired',
  // VIL-758. That a sign-in code went to one adult's number.
  'connector_link_code_sent',
  'google_connect_held',
  'google_connect_confirmed',
  'google_connect_declined',
  'google_connect_unavailable',
  // VIL-977. Ops proof of which memory rows a coach turn loaded. Ids only.
  'coach_memory_brief_loaded',
] as const satisfies readonly AuditVerb[];

export function isInternalTrailVerb(actionTaken: string): boolean {
  return (INTERNAL_TRAIL_VERBS as readonly string[]).includes(actionTaken);
}

export function isShadowOnlyRow(actionTaken: string, after: unknown): boolean {
  return (
    (SHADOW_ONLY_VERBS as readonly string[]).includes(actionTaken) &&
    typeof after === 'object' &&
    after !== null &&
    (after as { mode?: unknown }).mode === 'shadow'
  );
}

/**
 * An `action.executed` row for something Hale did on its own. The stored verb is the
 * same as for an action a parent approved; only the row's recorded decision tells them
 * apart, and History is the one place a parent sees the difference.
 */
export const EXECUTED_ON_ITS_OWN: Verb = {
  sentence: 'Hale did this for you on its own',
  family: 'done',
};

/**
 * The verb family → row tone. Failures/blocks read `needs-you` (never `done`);
 * held-for-you reads `awaiting`; quiet checkpoints and the neutral fallback read
 * `coach` (a quiet note). Only genuinely settled outcomes read `done`.
 */
const FAMILY_TONE: Record<VerbFamily, EntryTone> = {
  done: 'done',
  awaiting: 'awaiting',
  note: 'coach',
  problem: 'needs-you',
  neutral: 'coach',
};

export function verbTone(family: VerbFamily): EntryTone {
  return FAMILY_TONE[family];
}

/**
 * A stored `target_table` → the domain noun a parent understands. Never the raw
 * table name; an unknown/absent table degrades to `record`.
 */
const TARGET_NOUNS: Record<string, string> = {
  actions: 'draft',
  events: 'signal',
  family_plans: 'plan',
  families: 'family settings',
  children: 'child',
  family_members: 'household',
  family_invites: 'invite',
  family_memory_episodes: 'logged moment',
  family_memory_facts: 'something I remembered',
  family_activity_history: 'village suggestion',
  village_candidates: 'village suggestion', // Historical audit rows retain this key.
  consent_records: 'consent',
  activity_bookings: 'a class you signed up for',
  going_count_opt_ins: 'going-count share',
  // A BARE noun, like every value here ('draft', 'plan', 'child'): an article baked into
  // the value is an article the renderer may double. Deliberately absent from
  // TARGET_ROUTES - there is no receipts page for a trip, so targetLink correctly
  // returns null rather than a dead link.
  family_trips: 'trip',
  teen_access_grants: 'teen privacy request',
  conversations: 'Hale',
  messages: 'Hale',
  users: 'your profile',
};

export function targetNoun(targetTable: string | null): string {
  if (targetTable === null) return 'record';
  return TARGET_NOUNS[targetTable] ?? 'record';
}

/**
 * A stored (`target_table`, `target_id`) → a deep link to the surface where the
 * parent can actually SEE that record — never a bare UUID. Only a table with a
 * real viewable surface links, and while the portal is cut down (VIL-432) no
 * table has one: the Approvals page is gone and the plan page is retired. So
 * every row returns null and shows its noun without a dead link.
 */
const TARGET_ROUTES: Record<string, string> = {};

export function targetLink(targetTable: string | null, targetId: string | null): string | null {
  if (targetTable === null || targetId === null) return null;
  return TARGET_ROUTES[targetTable] ?? null;
}
