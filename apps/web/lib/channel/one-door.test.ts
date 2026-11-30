import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * ONE DOOR TO THE PROVIDER — the structural half of the 2026-09-03 SMS reliability
 * audit's P0-2 (rule #6 exposure: prod showed ~85% of real outbound SMS bypassing the
 * channel_messages ledger — 30d: 177 Twilio outbound vs 25 ledger rows).
 *
 * The invariant: every module that can put bytes on a parent's phone either writes a
 * channel_messages row for each send, or is a NAMED residue with a structural reason
 * (pre-family sends have no NOT NULL family_id to satisfy). Ops pages go to Slack
 * #ops and are not a phone door. A code review
 * cannot keep that true as the codebase grows, so it is a test: constructing a Twilio
 * transport — or reaching Twilio REST directly — in any file not on this list fails
 * here, loudly, with the question the new file must answer ("where is your ledger
 * row?"). Same shape as teen-access-outbound.test.ts, for the same reason.
 *
 * Adding a file to the allowlist is a deliberate act: the justification string is the
 * reviewer's contract that the new sender ledgers every send (or is a new structural
 * residue, which wants pushback first).
 */

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');

/** How a file can reach the provider: constructing a transport, or raw REST. The
 * construction tokens carry the open paren so prose mentions in comments (keywords.ts,
 * alert.ts) don't count as reaching anything. */
const PROVIDER_TOKENS = [
  'createTwilioTransport(',
  'api.twilio.com',
  // Linq is the same kind of door: a call here puts bytes on a parent's phone.
  'sendLinqChatMessage(',
  'sendFlooredChatMessage(',
  'sendFlooredPoll(',
  'createLinqChat(',
  'createLinqPhoneTransport(',
  'sendLinqParts(',
  'sendLinqEffect(',
  'reactToLinqMessage(',
  'editLinqMessage(',
  'shareLinqContactCard(',
  'requestLinqLocation(',
  'retrieveLinqLocation(',
  'api.linqapp.com',
] as const;

/** Every file allowed to reach Linq, each with the reason its sends are on the
 * record. "records its own rows" means a channel_messages insert sits beside the
 * transport.send in the same flow; "session transcript" is the intake convention —
 * pre-family sends live on the encrypted intake session and are replayed into
 * channel_messages at provisioning (channel_messages.family_id is NOT NULL, so a
 * pre-family row cannot legally exist earlier). RESIDUE entries are sends with no
 * ledger row today, kept deliberately visible here rather than scattered. */
const ONE_DOOR_ALLOWLIST: Record<string, string> = {
  'apps/web/lib/channel/outbound-transport.ts':
    'the only production caller of createLinqPhoneTransport. Callers ledger beside the send. Exception: claim-code-sender is the pre-existing unledgered sign-in-code residue — the OTP seam returns no provider id and channel_message_category has no honest value for an auth code',
  'apps/web/lib/channel/linq/transport.ts':
    'the iMessage door — the one module that speaks the Linq partner API',
  'apps/web/lib/channel/linq/group-audience.ts':
    'the floored sends: sendFlooredChatMessage and sendFlooredPoll check the FloorPass and call outbound-transport; each caller (poll.ts, coparent/duty/ack.ts) writes its own channel_messages row',
  'apps/web/lib/channel/linq/location-share.ts':
    'reads a shared locality after the parent accepts the location card; retrieveLinqLocation drops the street before return, and the next bubble is the intake transport, not a send from this file',
  'apps/web/lib/channel/linq/contact-card.ts':
    'Hale Name and Photo share at most once per Toronto day per chat after the first outbound; the claim and the linq_contact_card_shared audit sit beside the share',
  'apps/web/lib/channel/linq/edit.ts':
    'VIL-479 edits one text part of a bubble Hale already sent; editLinqMessage runs only after the model writes the replacement, the original channel_messages row is the audit target (linq_message_edited), a linq:edit receipt is inserted after Linq accepts, and a refusal sends the follow-up instead',
  'apps/web/lib/channel/linq/tapback.ts':
    "a tapback that replaces a throwaway ack, or (VIL-680, LINQ_REACTIONS_ENABLED) the tapback the coach chose; reactToParentMessage reacts only on the parent's inbound message id, and moments.ts writes the linq:tapback row and linq_tapback audit when the reaction is accepted",
  'apps/web/lib/channel/linq/effect.ts':
    "Hale's reply sent with an iMessage effect when the model chooses one; the router's sendReply writes its channel_messages row and sms_reply_sent audit as for any reply",
  'apps/web/lib/channel/linq/link-preview.ts':
    'a link part after a text that does not carry the URL; writes its own channel_messages row and linq_link_preview audit when a family id is passed, and sendLinkOnce ledgers its URL-as-text fallback (linq:link_text, sms_reply_sent)',
  'apps/web/lib/channel/linq/group.ts':
    'opens or extends the household group and writes linq:group_open / linq:group_unreachable plus linq_group_opened or linq_group_held; the unknown-sender hold is the one unledgered text because that sender has no family row to attach it to',
  'apps/web/lib/village/intros/group.ts':
    'opens the three-way intro group (createLinqChat); runVillageIntroSweep writes a village_intro channel_messages row per family and the village_intro_disclosed audit beside the open (introduceInGroup in run.ts)',
  'apps/web/lib/channel/linq/group-coparent.ts':
    'the seated co-parent ladder and the noted-number instruction in a claimed group; sendLine inserts the channel_messages row (reply, dedupe key) before the Linq send and audits sms_reply_sent',
  'apps/web/lib/channel/linq/group-members.ts':
    'seats and unseats household group members; the welcome goes through sendGroupOnboardingLine (template linq:group_member_welcome) and sendOnce inserts the unknown-sender hold row (reply, template linq:group_unknown_hold, dedupe key) on the primary parent before sendLinqChatMessage, audits sms_reply_sent only after the send lands, and a refusal releases the key',
  'apps/web/lib/channel/linq/group-onboarding-voice.ts':
    "group onboarding v2 who's-who lines; sendGroupOnboardingLine inserts the channel_messages row (reply, template linq:roster_ask, linq:member_ask, linq:role_reask, linq:role_confirmed, linq:text_me_directly or linq:group_stop_ack, dedupe key) on the primary parent before sendLinqChatMessage and audits sms_reply_sent after it lands. RESIDUE: sendUnledgeredGroupLine (linq:no_family_yet) speaks into a chat that belongs to no family, so no family_id exists for a ledger row; it is claimed once on linq_group_rosters.asked_at and every outcome is logged by name",
  'apps/web/lib/channel/linq/connect-link-1to1.ts':
    "group onboarding v2's 1:1 lines (the connect-link identification line, each link part, the group_quiet_notice to the primary parent); sendOneToOne and sendLinkPart insert the channel_messages row (reply, template linq:connect_link_1to1 or linq:group_quiet_notice, dedupe key) before createLinqPhoneTransport / sendLinqParts, stamp the provider id and audit sms_reply_sent after it lands, and a refusal marks the row failed and releases the key",
  'apps/web/lib/channel/linq/multi-family.ts':
    'shared-group notices and thread-only replies; sendOnce inserts the channel_messages row (reply, template linq:multi_family_joined, linq:multi_family_left, linq:multi_family_join_needed, linq:multi_family_reply, or linq:multi_family_ask, dedupe key) on the speaking family before sendLinqChatMessage, and audits sms_reply_sent only after the send lands',
  'apps/web/lib/channel/linq/household-calendar.ts':
    'group notices for kid events, conflicts, handoffs, and how-it-went; sendGroupNotice inserts the channel_messages row before the Linq send. VIL-609 cross-parent clash 1:1: sendCrossParentOneToOne inserts the channel_messages row (template linq:cross_parent_clash, per-parent dedupe) before sendLinqChatMessage / sendResolvingNewChat, never the group, and a refusal stamps the row failed',
  'apps/web/lib/channel/linq/carpool.ts':
    'VIL-445 night-before and one-ask group lines; deliverLinqGroupNotice inserts the channel_messages row (template linq:carpool_ask_driver or linq:carpool_night_before) before sendLinqChatMessage, and a failed compose is group_line_unsent with nothing sent',
  'apps/web/lib/channel/coparent/duty/asks.ts':
    'duty asks in the co-parent group; deliverDutyGroupLine inserts the channel_messages row (category duty_ask, provider chat id is the group) before sendLinqChatMessage, and a family with no group returns no_group without calling the transport',
  'apps/web/lib/channel/coparent/duty/ack.ts':
    'duty tapback and one-line restate on the chat the parent just used; acknowledgeDutyWrite inserts the channel_messages row (category reply, template linq:duty_tapback or linq:duty_restate) before reactToLinqMessage or sendLinqChatMessage, and a missing chat id returns no_proactive_1to1 without calling the transport',
  'apps/web/lib/channel/linq/family-outbound.ts':
    'the household outbound resolver; proactive callers ledger the row beside deliverFamilyOutbound, postGroupDecisionSync inserts its own channel_messages row before the Linq send, and sendClaimedGroupLine does the same before mirroring a memory decision into the claimed group only',
  'apps/web/lib/channel/intake/email-handle.ts':
    "VIL-777 replies into the 1:1 chat an Apple ID email wrote in. Where a parent's own phone has written in that chat, every send Linq accepts writes a body-less channel_messages row and its audit row with the completed turn. RESIDUE: anywhere else that sender has no family, user or session, so no row can exist; a send's completed turn claim (one per provider message id, the send's key) is written only after Linq accepts. A stop is recorded before its confirmation is tried",
  'apps/web/lib/channel/linq/poll.ts':
    'sends the placeholder question and the poll, then writes linq:poll and linq_poll_sent',
  'apps/web/lib/channel/router/reply-transport.ts':
    'iMessage arm of the router reply transport; every send ledgered in router route.ts sendReply',
  'apps/web/lib/channel/connect/connected-notice.ts':
    'records its own row BEFORE the send and claims the dedupe key with it (reply category, connector:connected) — the connect callback awaits this inside the redirect Google hands back',
  'apps/web/lib/integrations/team-schedule/apply.ts':
    'VIL-662 coach schedule change ask: claims a channel_messages row (category email_alert, template team_schedule:parent, dedupe key) before sendLinqChatMessage / sendResolvingNewChat and stamps it sent or failed after; a gate hold writes its held row',
  'apps/web/lib/integrations/team-schedule/driver.ts':
    'VIL-662 driver heads-up: inserts a channel_messages row (category plan_check_in, template team_schedule:driver) before sendLinqChatMessage / sendResolvingNewChat and stamps it sent or failed after',
  'apps/web/lib/channel/calendar-write/send.ts':
    'VIL-454 calendar write notice: claims a channel_messages row (templateKey calendar_write_notice) before sendLinqChatMessage / sendResolvingNewChat and stamps it sent or failed after',
  'apps/web/lib/channel/group-plan/send.ts':
    "VIL-443 group plan report: claims every message's channel_messages row in one transaction before any sendLinqChatMessage (category calendar_alert, template group_plan_calendar, the revision's dedupe key on the last message and that key plus #n on each other, provider chat id is the family's claimed group), stamps the provider id after, stops at the first message that does not land and stamps it and every row after it with failedSendPatch, and audits group_plan.calendar_reported only once the last message, the one with the link, has landed",
  'apps/web/lib/loop/reminders/group/line.ts':
    'VIL-448 group reminder lines (the confirmation and the reminder itself); postGroupReminderLine inserts the channel_messages row (reply, template linq:group_reminder_confirm or linq:group_reminder, dedupe key) on the primary parent before sendLinqChatMessage, stamps the provider id and audits sms_reply_sent after it lands, and a refusal marks the row failed and releases the key',
  'apps/web/lib/channel/connect/fresh-link.ts':
    'records its own channel_messages row BEFORE the send (reply category, template connector:fresh_link) and writes providerMessageId after the Linq or SMS send lands; a refused send patches that same row with failedSendPatch',
  'apps/web/lib/channel/linq/group-plan-rsvp/send.ts':
    'VIL-442 group-plan RSVP tally and follow-up: sendGroupPlanRsvpLine inserts the channel_messages row (reply, template linq:group_plan_rsvp, linq:group_plan_rsvp_followup, or VIL-471 linq:group_poll) on the covering family primary parent (or the live plan host in a shared chat) before sendLinqChatMessage, stamps the provider id and audits sms_reply_sent after it lands, and a refusal marks that same row failed',
  'apps/web/lib/channel/linq/group-experience/send.ts':
    'VIL-399 group experience lines: sendGroupExperienceLine inserts the channel_messages row (reply, template linq:group_experience) on the covering family primary parent before sendLinqChatMessage, stamps the provider id after it lands, and a refusal marks that same row failed',
};

/** The trees a send could hide in. Worker is scanned even though it has no phone
 * transport today — the day someone gives it one, this test is the reviewer. */
const SCAN_ROOTS = [
  'apps/web/app',
  'apps/web/lib',
  'apps/web/components',
  'apps/web/scripts',
  'apps/worker/src',
  'apps/worker/scripts',
  'packages',
];

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo']);
const SOURCE_EXT = /\.(ts|tsx|mjs|js)$/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!SOURCE_EXT.test(name)) continue;
    if (name.includes('.test.') || name.endsWith('.d.ts')) continue;
    out.push(full);
  }
  return out;
}

function filesReachingProvider(): string[] {
  const found: string[] = [];
  for (const root of SCAN_ROOTS) {
    const abs = join(REPO_ROOT, root);
    if (!existsSync(abs)) continue;
    for (const file of sourceFiles(abs)) {
      const text = readFileSync(file, 'utf8');
      if (PROVIDER_TOKENS.some((token) => text.includes(token))) {
        found.push(file.slice(REPO_ROOT.length + 1));
      }
    }
  }
  return found.sort();
}

describe('one door to the provider (rule #6)', () => {
  const found = filesReachingProvider();

  it('positive control: the scanner sees the door itself', () => {
    // A scan that cannot find transport.ts is a broken scanner, not a clean repo —
    // every assertion below would pass vacuously ("a refusal is not evidence").
    expect(found).toContain('apps/web/lib/channel/linq/transport.ts');
  });

  it('no file reaches Twilio or Linq outside the allowlisted, ledger-accountable set', () => {
    const strangers = found.filter((file) => !(file in ONE_DOOR_ALLOWLIST));
    expect(
      strangers,
      `These files reach a phone provider (Linq) but are not in ONE_DOOR_ALLOWLIST.
Every send must write a channel_messages row (rule #6). Route the send through an existing ledgered path, or add the file here WITH the justification that names where its ledger row is written:
  ${strangers.join('\n  ')}`,
    ).toEqual([]);
  });

  it('the allowlist carries no stale entries', () => {
    const foundSet = new Set(found);
    const stale = Object.keys(ONE_DOOR_ALLOWLIST).filter((file) => !foundSet.has(file));
    expect(
      stale,
      `These ONE_DOOR_ALLOWLIST entries no longer reach the provider — remove them so the list stays the real inventory:
  ${stale.join('\n  ')}`,
    ).toEqual([]);
  });
});
