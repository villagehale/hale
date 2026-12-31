import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  type End,
  NOT_PRODUCTION,
  type SourceTree,
  Tracer,
  bare,
  isAccess,
  memberName,
  parseSource,
  placeOf,
  readSources,
  shortFile,
  squash,
} from './recipient-door-trace.fixture';

/**
 * VIL-838 · You text first. Every value that becomes the recipient of a Linq call that can
 * reach a phone by number traces, in the syntax tree, to a named proof of who that number
 * belongs to. A value the trace cannot follow is a failure.
 *
 * Three calls reach a phone by number: `send` and `sendImage` of a phone transport (with
 * `sendResolvingNewChat` in front of it), `createLinqChat` `to`, and `addLinqParticipant`
 * `handle`. Flags do not matter here: a branch behind any flag is in the tree and is judged.
 *
 * The one exception is the sign-in code, to the number the person typed, through its two
 * senders (TYPED_CODE).
 *
 * capture-door.test.ts asks "can this send skip the capture switch?". This test asks "who is
 * at that number?".
 */

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
const ROOTS = ['apps/web', 'apps/worker/src', 'packages'];
const DOOR = 'apps/web/lib/channel/outbound-transport.ts';
const LINQ = 'apps/web/lib/channel/linq/transport.ts';

const RESOLVE_SENDABLE = 'lib/channels/sms-consent-core.ts#resolveSendablePhone';
const RULES = {
  stops: new Set([RESOLVE_SENDABLE]),
  same: new Set([
    'lib/channels/phone.ts#normalizePhoneE164',
    'lib/crypto/string-cipher.ts#encryptString',
  ]),
  reads: new Set([
    'lib/crypto/string-cipher.ts#decryptString',
    'lib/channel/caregiver/invites.ts#throughExpiry',
    'lib/channel/linq/coparent-invite.ts#parseCoParentNumberReply',
  ]),
  // A test port of the group door, and the model call behind a spoken line.
  harmless: new Set([
    'lib/channel/linq/inbound.ts#answerCounted.sendGroupText: sendGroupText(input)',
    'lib/channel/spoken-line.ts#speakMarked: sharedSpokenLineWriter().write(request)',
  ]),
};

const LINQ_BODY =
  'lib/channel/linq/inbound.ts#handleLinqInboundRequest: global JSON .parse.().data';
const PREVIEW = 'parameter req (entry POST) .json.().from';

/** Where a number may come from. A source that is not here, at any wire, is a finding. */
const PROOF_SOURCES: Record<string, string> = {
  [RESOLVE_SENDABLE]:
    'The verified, unrevoked channel of a user, else null (recipient-door.pglite.test.ts). A channel is made only by the writers in CHANNEL_WRITERS.',
  [`${LINQ_BODY}.sender_handle.handle`]: 'The sender of the text Linq just delivered.',
  [`${LINQ_BODY}.from.handle`]: 'The sender of the text Linq just delivered, older shape.',
  [`${LINQ_BODY}.from`]: 'The sender of the text Linq just delivered, oldest shape.',
  [`${LINQ_BODY}.shared_by`]: 'The person who just shared their location in the chat.',
  [`app/api/channels/preview/inbound/route.ts#POST: ${PREVIEW}`]:
    'The sender of a fake inbound. The route is a 404 outside Preview.',
  [`app/api/channels/preview/group-inbound/route.ts#POST: ${PREVIEW}`]:
    'The sender of a fake group inbound. The route is a 404 outside Preview.',
  "literal ''": 'What an inbound with no sender becomes. It is not a number.',
  "literal 'unaddressed'": 'What a chat-addressed receipt puts in `to`. It is not a number.',
  'lib/channel/intake/first-reply-recovery.ts#runFirstReplyRecoveryCron: decryptString(row.phoneEncrypted)':
    'An intake session of a number that texted, after a read of the hold and the stop.',
  'lib/channel/intake/sitting-reminder.ts#runSittingReminderCron: decryptString(row.phoneEncrypted)':
    'An intake session of a number that texted, after a read of the hold and the stop.',
  'lib/channel/intake/opt-out-recovery.ts#resolveHeldText: decryptString(channel.phoneE164Encrypted)':
    'The number of the held inbound itself, matched by its hash.',
  'lib/channel/intake/opt-out-recovery.ts#resolveHeldText: decryptString(candidate.phoneEncrypted)':
    'The number of the held inbound itself, from its own intake session.',
  'lib/channel/founder/channel.ts#resolveFounderChannel: decryptString(row.phoneE164Encrypted)':
    "The founder's own verified, unrevoked channel.",
  'lib/channel/autonomy/notice.ts#tellParentKindArmed: no caller .resolvePhone.()':
    'Nothing in production calls it. A caller replaces this row with where its port comes from.',
  'lib/channel/autonomy/notice.ts#tellParentHaleActed: no caller .resolvePhone.()':
    'Nothing in production calls it. A caller replaces this row with where its port comes from.',
};

/** The exception: the code, to the number the person typed, through these two senders only. */
const TYPED_CODE_WIRES = [
  'lib/auth/claim-code-sender.ts#createClaimCodeSender.sendSms send',
  'lib/channels/otp-sender.ts#linqTransport.sendSms send',
];
const TYPED_CODE_SOURCES: Record<string, string> = {
  'app/api/auth/claim-phone/request/route.ts#POST: parameter req (entry POST) .json.().phone':
    'Typed into the sign-in form.',
  'app/api/promo/join/request/route.ts#POST: parameter req (entry POST) .json.().phone':
    'Typed into the join form.',
  'app/api/billing/pricing-checkout/code/route.ts#readBody: global JSON .parse.().phone':
    'Typed on the checkout success page.',
  'lib/billing/pricing-checkout.ts#phoneOnCode: decryptString(row.phoneE164Encrypted)':
    'The number the last code of this checkout went to.',
  'lib/billing/pricing-checkout.ts#storedPhone: decryptString(row.phoneE164Encrypted)':
    'Typed into Stripe Checkout (VIL-859, line 10, asks whether the exception covers it).',
  'lib/channels/sms-consent.ts#requestSmsOtp: no caller':
    'Nothing in production calls it. Its number is the one the parent typed.',
};

/**
 * Paths on main that break the rule. Each row is a line of VIL-859. The list can only go down:
 * a row leaves with the hole it names, and a new pair is a finding, not a new row.
 */
const KNOWN_HOLES: ReadonlyArray<{ issue: 'VIL-859'; line: number; wire: string; source: string }> =
  [
    {
      issue: 'VIL-859',
      line: 1,
      wire: 'lib/channel/linq/group.ts#openHouseholdLinqGroup createLinqChat',
      source:
        'lib/channel/linq/open-chosen-group.ts#confirmedCoParentPhone: decryptString(noted.phoneE164Encrypted)',
    },
    {
      issue: 'VIL-859',
      line: 1,
      wire: 'lib/channel/linq/group.ts#openHouseholdLinqGroup addLinqParticipant',
      source:
        'lib/channel/linq/open-chosen-group.ts#confirmedCoParentPhone: decryptString(noted.phoneE164Encrypted)',
    },
    {
      issue: 'VIL-859',
      line: 2,
      wire: 'lib/channel/router/wiring.ts#defaultHandlers.sendSms sendResolvingNewChat',
      source:
        'lib/channel/linq/coparent-invite.ts#deliverCoParentNumberInvite: parseCoParentNumberReply(input.body) .phoneE164',
    },
    {
      issue: 'VIL-859',
      line: 3,
      wire: 'lib/channel/linq/group.ts#openHouseholdLinqGroup createLinqChat',
      source:
        'lib/channel/caregiver/invites.ts#loadPendingAssent: throughExpiry(database, row, now) .phoneE164',
    },
    {
      issue: 'VIL-859',
      line: 3,
      wire: 'lib/channel/linq/group.ts#openHouseholdLinqGroup addLinqParticipant',
      source:
        'lib/channel/caregiver/invites.ts#loadPendingAssent: throughExpiry(database, row, now) .phoneE164',
    },
    {
      issue: 'VIL-859',
      line: 4,
      wire: 'lib/party/reminders.ts#sendToGuest sendResolvingNewChat',
      source: 'lib/party/reminders.ts#sendToGuest: decryptString(args.guest.phoneE164Encrypted)',
    },
    {
      issue: 'VIL-859',
      line: 17,
      wire: 'lib/channel/caregiver/route.ts#reply send',
      source:
        'lib/channel/caregiver/invites.ts#loadPendingAssent: throughExpiry(database, row, now) .phoneE164',
    },
  ];

/** Every place that builds or names a phone door, with the condition it sits under. */
const DOORS = [
  'app/api/cron/drain/route.ts#runTeamScheduleDriverLeg.portsFor createOutboundTransport',
  'lib/auth/claim-code-sender.ts#createClaimCodeSender createOutboundTransport',
  'lib/channel/activity/sweep.ts#defaultActivityFollowUpDeps createOutboundTransport',
  'lib/channel/adapters/phone-sms.ts#createSmsChannel createOutboundTransport if deps.transport ??',
  'lib/channel/autonomy/ports.ts#autonomyNoticePorts createOutboundTransport',
  'lib/channel/calendar-write/send.ts#productionCalendarWriteNoticePorts createOutboundTransport',
  'lib/channel/connect/connected-notice.ts#defaultConnectedNoticePorts createOutboundTransport',
  'lib/channel/connect/fresh-link.ts#defaultFreshLinkPorts createOutboundTransport',
  'lib/channel/coparent/duty/asks.ts#defaultDutySendPorts.sendDirect createOutboundTransport',
  'lib/channel/followup/run.ts#defaultFollowupSweepDeps createOutboundTransport',
  'lib/channel/founder/reply.ts#defaultFounderReplyDeps createOutboundTransport',
  "lib/channel/inbound-deps.ts#buildIntakeDeps createChatReplyTransport if inboundTransport === 'imessage':true",
  "lib/channel/inbound-deps.ts#buildIntakeDeps createOutboundTransport if inboundTransport === 'imessage':false",
  'lib/channel/inbound-deps.ts#departureNoticePorts createOutboundTransport',
  'lib/channel/inbound-deps.ts#optOutRecoveryPorts createOutboundTransport',
  'lib/channel/inbound-deps.ts#welcomeCardRedrivePorts createOutboundTransport',
  'lib/channel/intake/first-reply-recovery.ts#firstReplyRecoveryDeps createOutboundTransport',
  'lib/channel/intake/sitting-reminder.ts#defaultSittingReminderDeps createOutboundTransport',
  'lib/channel/linq/carpool.ts#createCarpoolDriverSend createOutboundTransport',
  'lib/channel/linq/connect-link-1to1.ts#defaultOneToOneSend createOutboundTransport',
  'lib/channel/linq/group.ts#openHouseholdLinqGroup addLinqParticipant if groupId:true',
  'lib/channel/linq/group.ts#openHouseholdLinqGroup createLinqChat',
  'lib/channel/linq/household-calendar.ts#sendCrossParentOneToOne createOutboundTransport if chatId:false',
  'lib/channel/linq/transport.ts#createLinqPhoneTransport.send createLinqChat if !hasUrl && media.length === 0:true',
  'lib/channel/nudge/run.ts#defaultNudgeRunDeps createOutboundTransport',
  'lib/channel/outbound-transport.ts#addLinqParticipant addLinqParticipant',
  'lib/channel/outbound-transport.ts#createChatReplyTransport createLinqTextTransport if !previewCaptureRequested() || previewGroupCaptureOpen():true',
  'lib/channel/outbound-transport.ts#createLinqChat createLinqChat',
  'lib/channel/outbound-transport.ts#createOutboundTransport createLinqPhoneTransport',
  'lib/channel/plan/check-in.ts#defaultPlanCheckInDeps createOutboundTransport',
  'lib/channel/proactive/review.ts#defaultProactiveReviewDeps createOutboundTransport',
  'lib/channel/router/wiring.ts#channelRouterDeps createOutboundTransport',
  'lib/channel/router/wiring.ts#defaultHandlers.sendSms createOutboundTransport',
  'lib/channel/spots/sweep.ts#defaultWatchedSpotsSweepDeps createOutboundTransport',
  'lib/channels/otp-sender.ts#linqTransport createOutboundTransport',
  'lib/cron/connector-sync.ts#proactiveSendPorts createOutboundTransport',
  'lib/cron/drain.ts#runDrainCron.teamScheduleEffects createOutboundTransport',
  'lib/loop/reminders/group/fire.ts#groupReminderTickPorts createOutboundTransport',
  'lib/memory/workstream-followup.ts#runWorkstreamFollowupSweep createOutboundTransport if deps.transport ??',
  'lib/party/reminders.ts#defaultPartyReminderDeps createOutboundTransport',
  'lib/registration/sequence/run.ts#defaultSequenceRunDeps createOutboundTransport',
  'lib/signup/payment-handoff/from-env.ts#answerPaymentHandoffFromEnv createOutboundTransport',
  'lib/signup/payment-handoff/from-env.ts#pollPaymentHandoffsFromEnv createOutboundTransport',
  'lib/signup/plan/notice.ts#signupPlanDepsFromEnv createOutboundTransport',
  'lib/signup/plan/notice.ts#signupPlanPrepDepsFromEnv createOutboundTransport',
  'lib/signup/plan/takeover.ts#takeoverDepsFromEnv createOutboundTransport',
  'lib/signup/run.ts#sendPriceReask createOutboundTransport if deps.transport ??',
  'lib/signup/signal.ts#deliverRunOnThread createOutboundTransport if ports.transport ??',
  'lib/travel/sweep.ts#defaultTravelBriefDeps createOutboundTransport',
  'lib/village/intros/run.ts#defaultIntroSweepDeps createOutboundTransport',
  'lib/village/intros/group.ts#createLinqIntroGroupOpener createLinqChat',
];

/** The sends inside the two door modules. Each is judged where the door is used. */
const DOOR_INTERNALS = [
  'lib/channel/outbound-transport.ts#createChatReplyTransport.send send',
  'lib/channel/outbound-transport.ts#createOutboundTransport sendImage',
  'lib/channel/outbound-transport.ts#createOutboundTransport.send send',
  'lib/channel/outbound-transport.ts#sendResolvingNewChat send',
  'lib/channel/outbound-transport.ts#sendResolvingNewChat send',
  // Lit URL_OWN_BUBBLE_ENABLED: each lifted bubble is its own send, and a new chat
  // that refuses the link retries that bubble once. Both use the caller's `to`.
  'lib/channel/outbound-transport.ts#sendResolvingNewChat send',
  'lib/channel/outbound-transport.ts#sendResolvingNewChat send',
];

/**
 * Every place in linq/transport.ts that writes a property a request could carry a number in.
 * Two of them put a number on the wire with words behind it: createLinqChat and
 * addLinqParticipant. A third one here is a fourth call that reaches a phone by number.
 */
const NUMBERS_ON_THE_WIRE = [
  'lib/channel/linq/transport.ts#addLinqParticipant handle: input.handle',
  'lib/channel/linq/transport.ts#checkLinqIMessageCapability address',
  'lib/channel/linq/transport.ts#createLinqChat to: [...input.to]',
  'lib/channel/linq/transport.ts#createLinqPhoneTransport.send to',
  'lib/channel/linq/transport.ts#createLinqPhoneTransport.send to',
  // Lit URL_OWN_BUBBLE_ENABLED: each lifted bubble is sent again to the same `to`.
  'lib/channel/linq/transport.ts#createLinqPhoneTransport.send to',
  'lib/channel/linq/transport.ts#createLinqPhoneTransport.send to: [to]',
  'lib/channel/linq/transport.ts#createLinqPhoneTransport.sendImage to',
  'lib/channel/linq/transport.ts#findLinqDirectChat to: input.to',
  'lib/channel/linq/transport.ts#readLinqThreadForRecovery to: phoneE164',
  'lib/channel/linq/transport.ts#listLinqParticipantHandles handles: readLinqChatHandles(result.payload)',
  "lib/channel/linq/transport.ts#readContactCards.readOne phone: typeof card.phone_number === 'string' ? card.phone_number : null",
  'lib/channel/linq/transport.ts#removeLinqParticipant handle: input.handle',
];

/** A wire that takes a recipient and is never handed one. */
const NEVER_HANDED_A_NUMBER: Record<string, string> = {
  'lib/channel/outbound-transport.ts#defaultTextSender sendResolvingNewChat':
    'sendTexts with a person target and no `send` of its own. Neither caller gives a target.',
};

/** The exports that send nothing, and the ones DOORS and the pairs cover. A new export is a send. */
const NOT_CHAT_SENDS = new Set([
  'createOutboundTransport',
  'createChatReplyTransport',
  'createLinqChat',
  'addLinqParticipant',
  'sendResolvingNewChat',
  'sendTexts',
  'configuredOutboundChannel',
  'readSendRefusal',
  'refusalStopsRetry',
  'failedSendPatch',
  'refusalIsRateLimit',
  'plainTextWithoutLinks',
  'textDedupeKey',
  'outboundChatConfigured',
  'outboundLineFrom',
  'findHaleDirectChat',
  'readLinqThreadForRecovery',
  'markLinqChatRead',
  'startLinqTyping',
  'stopLinqTyping',
  'checkLinqIMessageCapability',
  'uploadLinqAttachment',
  'AMBIGUOUS_SEND_CODES',
  'HELD_CONSENT_UNENDED',
  'PREVIEW_CAPTURE_LINE',
  'previewCaptureLine',
  'linqRefusedForCertain',
  'linqSendMayHaveLanded',
]);

/** Every chat-addressed send. Who is in the chat is not proved here (VIL-859, lines 5 to 9). */
const CHAT_SEND_PLACES = [
  'lib/channel/calendar-write/send.ts#productionCalendarWriteNoticePorts.send sendLinqChatMessage',
  'lib/channel/connect/connected-notice.ts#defaultConnectedNoticePorts.imessage sendLinqChatMessage',
  'lib/channel/connect/fresh-link.ts#defaultFreshLinkPorts.imessage sendLinqChatMessage',
  'lib/channel/coparent/duty/ack.ts#acknowledgeDutyWrite reactToLinqMessage',
  'lib/channel/coparent/duty/asks.ts#defaultDutySendPorts.send sendLinqChatMessage',
  'lib/channel/group-plan/send.ts#productionGroupPlanReportPorts.send sendLinqChatMessage',
  'lib/channel/intake/email-handle.ts#handleEmailHandleTurn sendLinqChatMessage',
  'lib/channel/linq/app-card.ts#sendLinqAppCard sendLinqExperience',
  'lib/channel/linq/carpool.ts#createCarpoolDriverSend sendLinqChatMessage',
  'lib/channel/linq/carpool.ts#defaultGroupSend sendLinqChatMessage',
  'lib/channel/linq/connect-link-1to1.ts#defaultOneToOneSend.link sendLinqParts',
  'lib/channel/linq/contact-card.ts#applyHaleContactCard setupLinqContactCard',
  'lib/channel/linq/contact-card.ts#applyHaleContactCard setupLinqContactCard',
  'lib/channel/linq/contact-card.ts#deliverHaleLinqContactCard shareLinqContactCard',
  'lib/channel/linq/contact-card.ts#deliverHaleLinqContactCard shareLinqContactCard',
  'lib/channel/linq/contact-card.ts#ensureActiveHaleCard patchLinqContactCard',
  'lib/channel/linq/edit.ts#applyLinqEdit editLinqMessage',
  'lib/channel/linq/effect.ts#applyLinqEffect sendLinqEffect',
  'lib/channel/linq/family-outbound.ts#deliverOneBody sendLinqChatMessage',
  'lib/channel/linq/family-outbound.ts#flushGroupDecisionSyncs sendLinqChatMessage',
  'lib/channel/linq/family-outbound.ts#sendClaimedGroupLine sendLinqChatMessage',
  'lib/channel/linq/group-audience.ts#sendFlooredChatMessage sendLinqChatMessage',
  'lib/channel/linq/group-audience.ts#sendFlooredPoll sendLinqPoll',
  'lib/channel/linq/group-coparent.ts#groupLineSend.send sendLinqChatMessage',
  'lib/channel/linq/group-coparent.ts#sendLine sendLinqChatMessage',
  'lib/channel/linq/group-experience/send.ts#sendGroupExperienceLine sendLinqChatMessage',
  'lib/channel/linq/group-leave.ts#defaultPorts leaveLinqChat',
  'lib/channel/linq/group-members.ts#sendOnce sendLinqChatMessage',
  'lib/channel/linq/group-onboarding-voice.ts#deliver sendLinqChatMessage',
  'lib/channel/linq/group-plan-rsvp/send.ts#sendGroupPlanRsvpLine sendLinqChatMessage',
  'lib/channel/linq/group.ts#deliverLinqGroupNotice sendLinqChatMessage',
  'lib/channel/linq/group.ts#module removeLinqParticipant',
  'lib/channel/linq/group.ts#openHouseholdLinqGroup updateLinqGroupChat',
  'lib/channel/linq/group.ts#setHouseholdGroupBackgroundOnce setLinqChatBackground',
  'lib/channel/linq/group.ts#tellParentTheGroupDidNotOpen sendLinqChatMessage',
  'lib/channel/linq/household-calendar.ts#deliverGroupNotice.send sendLinqChatMessage',
  'lib/channel/linq/household-calendar.ts#sendCrossParentOneToOne sendLinqChatMessage',
  'lib/channel/linq/household-calendar.ts#sendGroupNotice sendLinqChatMessage',
  'lib/channel/linq/link-preview.ts#sendLinqLinkPreview sendLinqParts',
  'lib/channel/linq/sticker.ts#applyLinqSticker peelLinqSticker',
  'lib/channel/linq/tapback.ts#applyLinqTapback reactToLinqMessage',
  'lib/channel/linq/tapback.ts#reactToParentMessage reactToLinqMessage',
  'lib/channel/linq/voice-reply.ts#sendReplyAsVoiceMemo sendLinqVoiceMemo',
  'lib/channel/outbound-transport.ts#defaultTextSender sendLinqChatMessage',
  'lib/channel/preview-voice-memo.ts#handlePreviewVoiceMemo sendLinqVoiceMemo',
  'lib/channel/router/reply-transport.ts#createReplyTransport sendLinqChatMessage',
  'lib/integrations/team-schedule/apply.ts#sendParentNotice sendLinqChatMessage',
  'lib/integrations/team-schedule/driver.ts#notifyDrivers sendLinqChatMessage',
  'lib/integrations/team-schedule/driver.ts#productionDriverNotifyPorts sendLinqChatMessage',
  'lib/loop/reminders/group/line.ts#postGroupReminderLine sendLinqChatMessage',
];

const INVITE_OF_THE_TEXTER =
  'lib/channel/caregiver/invites.ts#loadOpenInviteByPhone: throughExpiry(database, row, now) .phoneE164';

/**
 * A 1:1 iMessage Apple ID, stored as the parent key. It is not a phone, so it is
 * not a proof that a send may dial it. Writers below may store it; a send may not.
 */
const EMAIL_PARENT_KEY =
  'lib/channel/intake/imessage-email.ts#canonicalImessageEmail: trimmed.toLowerCase()';

/**
 * `verified` is used as "has texted Hale", and an intake session as "this number texted", so
 * these are the only places that may write either. What an insert stores as the number is
 * traced like a recipient; `from` names the one source a writer may add to PROOF_SOURCES.
 */
const WRITERS: Record<string, { why: string; from?: string; also?: readonly string[] }> = {
  'lib/channel/intake/provision.ts#provisionFromIntake insert parentChannels': {
    why: 'The first text of a new family.',
    also: [EMAIL_PARENT_KEY],
  },
  'lib/channel/intake/channel-state.ts#reenrolOnStart insert parentChannels': {
    why: 'A number that stopped texts Hale to start again.',
    also: [EMAIL_PARENT_KEY],
  },
  'lib/channel/join/invites.ts#redeemJoinInvite insert parentChannels': {
    why: 'A person texts a join code from their own number.',
    also: [EMAIL_PARENT_KEY],
  },
  'lib/channel/linq/group-coparent.ts#seatAppearingCoparent insert parentChannels': {
    why: 'A second parent texts in the family group.',
  },
  'lib/channel/linq/roster-seat.ts#seatConfirmedMember insert parentChannels': {
    why: 'A group member answers the roster ask in their own text.',
    from: 'lib/channel/linq/roster-seat.ts#loadAskedMember: row.0.phoneE164Encrypted',
  },
  'lib/channel/caregiver/invites.ts#acceptInvite insert parentChannels': {
    why: 'An invited caregiver answers from the invited number.',
    from: INVITE_OF_THE_TEXTER,
  },
  'lib/channel/coparent/accept.ts#acceptCoParentInvite insert parentChannels': {
    why: 'An invited co-parent answers from the invited number.',
    from: INVITE_OF_THE_TEXTER,
  },
  'lib/channel/canary/seed.ts#seedCanaryHousehold insert parentChannels': {
    why: 'The canary household, on a number no carrier assigns.',
    from: "literal '+14375550100'",
  },
  'lib/channels/sms-consent-core.ts#enrolVerifiedChannel insert parentChannels': {
    why: 'The web code door, which proves the number and not a text. Nothing calls it (checked below).',
    from: 'lib/channels/sms-consent-core.ts#verifyPhoneOtp: decryptString(pending.phoneE164Encrypted)',
  },
  'lib/channels/sms-consent-core.ts#enrolVerifiedChannel update parentChannels': {
    why: 'The same door releases the channel it replaces.',
  },
  'lib/channels/sms-consent-core.ts#revokeSmsChannel update parentChannels': { why: 'STOP.' },
  'lib/channel/coparent/depart.ts#departCoParent update parentChannels': {
    why: 'A co-parent who leaves is revoked.',
  },
  'lib/rights/orphan-users.ts#sweepOne update parentChannels': {
    why: 'An orphan user is revoked before it is erased.',
  },
  'lib/channel/linq/contact-card.ts#shareHaleContactCardOnce update parentChannels': {
    why: 'Claims the contact card.',
  },
  'lib/channel/linq/contact-card.ts#clearContactCardClaim update parentChannels': {
    why: 'Frees the contact card claim.',
  },
  'lib/channel/intake/session.ts#claimIntakeSession insert smsIntakeSessions': {
    why: 'The one writer of an intake session: the number that just texted.',
    also: [EMAIL_PARENT_KEY],
  },
  'lib/channel/intake/session.ts#saveSession update smsIntakeSessions': { why: 'State.' },
  'lib/channel/intake/session.ts#saveIntakeAppendPrompt update smsIntakeSessions': {
    why: 'Records the lit append-prompt log on the session blob. It does not write a phone.',
  },
  'lib/channel/linq/intake-turn.ts#reopenUnsentTurn update smsIntakeSessions': {
    why: 'Clears the provider id on a turn that sent nothing, so the retry can write the reply.',
  },
  'lib/channel/intake/machine.ts#forgetUnsentProvider update smsIntakeSessions': {
    why: 'Clears the provider id when provision wrote the family and then no reply, so the retry is not a duplicate.',
  },
  'lib/channel/intake/first-reply-recovery.ts#claimFirstReplyRecovery update smsIntakeSessions': {
    why: 'State.',
  },
  'lib/channel/intake/first-reply-recovery.ts#releaseFirstReplyRecovery update smsIntakeSessions': {
    why: 'State.',
  },
  'lib/channel/intake/first-reply-recovery.ts#reopenColdStartTurn update smsIntakeSessions': {
    why: 'Clears the provider id on a cold-start text that got no reply, so the sweep can re-run the turn.',
  },
  'lib/channel/intake/session.ts#bumpFirstReplyRecoveryFailures update smsIntakeSessions': {
    why: 'Counts a recovery send that failed, so the retry stops after two.',
  },
  'lib/channel/intake/session.ts#markFirstReplyAnsweredByHand update smsIntakeSessions': {
    why: 'Records that the Linq chat already has a later outbound.',
  },
  'lib/channel/intake/sitting-reminder.ts#claimSittingReminder update smsIntakeSessions': {
    why: 'State.',
  },
  'lib/channel/intake/sitting-reminder.ts#releaseSittingReminder update smsIntakeSessions': {
    why: 'State.',
  },
  'lib/channel/intake/opt-out-hold.ts#redactErasedIntake update smsIntakeSessions': {
    why: 'Erasure.',
  },
  'lib/rights/message-retention.ts#redactIntakeSessionsById update smsIntakeSessions': {
    why: 'Erasure.',
  },
  'lib/billing/one-open-checkout.ts#unconfirmedPurchase holds parentChannels': { why: 'Reads.' },
  'lib/channel/canary/config.ts#notCanaryTraffic holds parentChannels': { why: 'Reads.' },
  'lib/channel/intake/opt-out-recovery.ts#module holds parentChannels': { why: 'Reads.' },
  'lib/channel/intake/opt-out-recovery.ts#module holds smsIntakeSessions': { why: 'Reads.' },
  'lib/monitoring/ops-daily.ts#countFirstHelloFailures holds smsIntakeSessions': { why: 'Reads.' },
  'lib/rights/orphan-users.ts#reasonToKeep holds smsIntakeSessions': { why: 'Reads.' },
  'scripts/preview-private-aside-proof.mjs#module raw sql': {
    why: 'A Preview proof script, run by hand against the Preview database.',
  },
};

/** A module loaded by a path that is not written down. It is a recording script, run by hand. */
const IMPORTS_IT_CANNOT_READ = [
  'lib/channel/intake/__recordings__/mint-late-crisis-reply.mjs#importTs',
];

/** The exports behind CHAT_SEND_PLACES. */
const CHAT_SEND_EXPORTS = [...new Set(CHAT_SEND_PLACES.map((row) => row.split(' ')[1] ?? ''))];

type Scan = {
  tracer: Tracer;
  doors: string[];
  internals: string[];
  onTheWire: string[];
  pairs: Array<{ wire: string; source: string }>;
  noRecipient: string[];
  chatSends: string[];
  exports: string[];
  writers: string[];
  unresolved: string[];
};

const sourceOf = (end: End): string | null => {
  if (end.kind === 'absent') return null;
  return end.kind === 'literal' ? `literal '${end.text}'` : end.key;
};

/** The conditions a node sits under, innermost last, up to the top of its file. */
function conditionsOf(node: ts.Node): string {
  const out: string[] = [];
  for (let n = node; n.parent; n = n.parent) {
    const p = n.parent;
    if (ts.isConditionalExpression(p) && p.condition !== n)
      out.unshift(`${squash(p.condition.getText())}:${p.whenTrue === n}`);
    else if (ts.isIfStatement(p) && p.expression !== n)
      out.unshift(`${squash(p.expression.getText())}:${p.thenStatement === n}`);
    else if (ts.isCaseClause(p) && p.expression !== n)
      out.unshift(`case ${squash(p.expression.getText())}`);
    else if (ts.isBinaryExpression(p) && p.right === n) {
      const op = p.operatorToken.getText();
      if (/^(&&|\|\||\?\?)$/.test(op)) out.unshift(`${squash(p.left.getText())} ${op}`);
    }
  }
  return out.length ? ` if ${out.join(' | ')}` : '';
}

const DOOR_NAMES: ReadonlyArray<readonly [string, string]> = [
  [DOOR, 'createOutboundTransport'],
  [DOOR, 'createChatReplyTransport'],
  [DOOR, 'createLinqChat'],
  [DOOR, 'addLinqParticipant'],
  [LINQ, 'createLinqPhoneTransport'],
  [LINQ, 'createLinqTextTransport'],
  [LINQ, 'createLinqChat'],
  [LINQ, 'addLinqParticipant'],
];

const SINKS: ReadonlyArray<readonly [string, string, number, readonly string[]]> = [
  [DOOR, 'sendResolvingNewChat', 1, ['to']],
  [DOOR, 'createLinqChat', 0, ['to', '[]']],
  [DOOR, 'addLinqParticipant', 0, ['handle']],
];

const TABLES = new Map([
  ['parentChannels', 'phoneE164Encrypted'],
  ['smsIntakeSessions', 'phoneEncrypted'],
]);
const RAW_TABLE = /\b(?:insert\s+into|update)\s+"?(?:parent_channels|sms_intake_sessions)\b/i;

function scan(tree: SourceTree): Scan {
  const tracer = new Tracer(tree, RULES);
  const pairs = new Map<string, { wire: string; source: string }>();
  const noRecipient = new Set<string>();
  const internals: string[] = [];
  const writers: string[] = [];
  const unresolved: string[] = [];

  const judge = (
    wire: string,
    arg: ts.Expression | undefined,
    path: readonly string[],
    must: boolean,
  ) => {
    const ends = arg ? tracer.trace(arg, path) : [];
    let seen = 0;
    for (const end of ends) {
      const source = sourceOf(end);
      if (source === null) continue;
      seen += 1;
      pairs.set(`${wire} <- ${source}`, { wire, source });
    }
    if (ends.length === 0 || ((must || names(arg, path[0])) && seen === 0)) noRecipient.add(wire);
  };

  for (const [rel, name, index, path] of SINKS) {
    const decl = tracer.exportOf(rel, name);
    if (!decl) throw new Error(`recipient-door: ${rel} does not export ${name}`);
    for (const site of tracer.usesOf(decl, [])) {
      if (site.kind === 'call')
        judge(`${placeOf(site.call)} ${name}`, site.call.arguments[index], path, true);
      else
        pairs.set(`${name} escapes ${placeOf(site.at)}`, {
          wire: `${placeOf(site.at)} ${name}`,
          source: `carried away (${site.why})`,
        });
    }
  }

  for (const file of tree.values()) {
    for (const node of tracer.facts(file).unresolvedImports) unresolved.push(placeOf(node));
    for (const call of tracer.facts(file).computedCalls)
      if (mayBeSend(tracer, call))
        judge(`${placeOf(call)} [name]`, call.arguments[0], ['to'], false);
    for (const member of tracer.facts(file).namedMembers) {
      const name = isAccess(member)
        ? memberName(member)
        : (
            (member as ts.BindingElement).propertyName ?? (member as ts.BindingElement).name
          ).getText();
      const call = member.parent;
      const called = isAccess(member) && ts.isCallExpression(call) && call.expression === member;
      if (file.fileName === DOOR || file.fileName === LINQ) {
        if (called && file.fileName === DOOR) internals.push(`${placeOf(member)} ${name}`);
        else if (ts.isBindingElement(member)) internals.push(`${placeOf(member)} ${name}`);
        continue;
      }
      const text = tracer.takesText(member);
      if (text && !(called && names((call as ts.CallExpression).arguments[0], 'to'))) continue;
      if (called) {
        judge(`${placeOf(call)} ${name}`, call.arguments[0], ['to'], false);
        continue;
      }
      const sites = ts.isBindingElement(member)
        ? tracer.usesOf(member, [])
        : tracer.flow(member, []);
      for (const site of sites) {
        if (site.kind === 'call') {
          if (!tracer.takesText(site.call.expression) || names(site.call.arguments[0], 'to'))
            judge(`${placeOf(site.call)} ${name}`, site.call.arguments[0], ['to'], false);
          continue;
        }
        const wire = `${placeOf(member)} ${name}`;
        const source = `carried away (${site.why})`;
        pairs.set(`${wire} <- ${source}`, { wire, source });
      }
    }
    if (!file.fileName.startsWith('packages/db/src/schema/'))
      writers.push(...writersIn(tracer, file));
  }

  const doors = DOOR_NAMES.flatMap(([rel, name]) =>
    tracer.references(rel, name).map((ref) => `${placeOf(ref)} ${name}${conditionsOf(ref)}`),
  );
  const exported = tracer.file(DOOR).statements.flatMap(exportedNames);
  const chatSends = exported
    .filter((name) => !NOT_CHAT_SENDS.has(name))
    .flatMap((name) => tracer.references(DOOR, name).map((ref) => `${placeOf(ref)} ${name}`));

  return {
    tracer,
    doors: doors.sort(),
    internals: internals.sort(),
    onTheWire: numbersOnTheWire(tracer),
    pairs: [...pairs.values()],
    noRecipient: [...noRecipient].sort(),
    chatSends: chatSends.sort(),
    exports: exported,
    writers: [...new Set(writers)].sort(),
    unresolved,
  };
}

function numbersOnTheWire(tracer: Tracer): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    const name =
      ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) ? n.name.getText() : '';
    if (/^(to|handle|handles|address|phone|recipient|recipients|participants)$/.test(name))
      out.push(`${placeOf(n)} ${squash(n.getText())}`);
    ts.forEachChild(n, visit);
  };
  visit(tracer.file(LINQ));
  return out.sort();
}

/** True when an argument writes the property itself: `{ to: … }`. */
function names(node: ts.Expression | undefined, prop: string | undefined): boolean {
  const arg = node && bare(node);
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  return arg.properties.some((p) => p.name?.getText() === prop);
}

/** `x[name](…)`: a send when the name is a constant that says so, or when the call names a `to`. */
function mayBeSend(tracer: Tracer, call: ts.CallExpression): boolean {
  if (names(call.arguments[0], 'to')) return true;
  const name = (call.expression as ts.ElementAccessExpression).argumentExpression;
  const decl = ts.isIdentifier(name) ? tracer.target(name) : null;
  const made = decl && ts.isVariableDeclaration(decl) ? decl.initializer : undefined;
  return made !== undefined && /^['"`]send(Image)?['"`]/.test(made.getText());
}

function exportedNames(st: ts.Statement): string[] {
  if (ts.isExportDeclaration(st) || ts.isExportAssignment(st)) return [squash(st.getText())];
  const modifiers = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
  if (!modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return [];
  if (ts.isFunctionDeclaration(st)) return [st.name?.text ?? 'default'];
  return ts.isVariableStatement(st)
    ? st.declarationList.declarations.map((decl) => decl.name.getText())
    : [];
}

/** Every place that writes, or could write, a channel or an intake session. */
function writersIn(tracer: Tracer, file: ts.SourceFile): string[] {
  if (!/parentChannels|smsIntakeSessions|parent_channels|sms_intake_sessions/.test(file.text))
    return [];
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && TABLES.has(n.text)) {
      const table = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
      out.push(...writesOf(tracer, table, n.text));
    }
    if (
      (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) &&
      RAW_TABLE.test(n.text)
    )
      out.push(`${placeOf(n)} raw sql`);
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

function writesOf(tracer: Tracer, table: ts.Node, name: string): string[] {
  const p = table.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === table) return [];
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken)
    return [];
  if (ts.isCallExpression(p) && p.arguments[0] === table && isAccess(p.expression)) {
    const method = memberName(p.expression);
    if (method !== null && /^(from|\w*[jJ]oin|delete)$/.test(method)) return [];
    if (method === 'update') return [`${placeOf(table)} update ${name}`];
    if (method === 'insert') {
      const values = p.parent.parent;
      const row =
        isAccess(p.parent) && memberName(p.parent) === 'values' && ts.isCallExpression(values)
          ? values.arguments[0]
          : undefined;
      const ends = row ? tracer.trace(row, [TABLES.get(name) as string]) : [];
      const sources = ends.map(sourceOf).filter((s): s is string => s !== null);
      return (sources.length ? sources : ['nothing it can see']).map(
        (source) => `${placeOf(table)} insert ${name} <- ${source}`,
      );
    }
  }
  return [`${placeOf(table)} holds ${name}`];
}

function difference(
  seen: readonly string[],
  listed: readonly string[],
  added: string,
  gone: string,
): string[] {
  const left = [...listed];
  const out: string[] = [];
  for (const item of seen) {
    const at = left.indexOf(item);
    if (at >= 0) left.splice(at, 1);
    else out.push(`${added}: ${item}`);
  }
  return [...out, ...left.map((item) => `${gone}: ${item}`)];
}

/** Everything in a scan that breaks the rule or is no longer true of the lists above. */
function findings(s: Scan): string[] {
  const holes = KNOWN_HOLES.map((hole) => `${hole.wire} <- ${hole.source}`);
  const proved = new Set<string>();
  const unproven: string[] = [];
  const codes: string[] = [];
  for (const { wire, source } of s.pairs) {
    if (source in PROOF_SOURCES) proved.add(source);
    else if (TYPED_CODE_WIRES.includes(wire)) codes.push(source);
    else unproven.push(`${wire} <- ${source}`);
  }
  const places = new Set<string>();
  const writers = s.writers.filter((w) => {
    const [place = '', source] = w.split(' <- ');
    const known = WRITERS[place];
    places.add(place);
    if (!known) return true;
    if (source === undefined) return false;
    return !(
      source === known.from ||
      known.also?.includes(source) ||
      (source in PROOF_SOURCES && !known.from)
    );
  });
  const wires = new Set(s.pairs.map((pair) => pair.wire));
  return [
    ...difference(s.doors, DOORS, 'new phone door', 'phone door gone'),
    ...difference(unproven.sort(), holes, 'unproven number', 'known hole gone'),
    ...difference(
      [...new Set(codes)].sort(),
      Object.keys(TYPED_CODE_SOURCES),
      'unproven code number',
      'code source gone',
    ),
    ...TYPED_CODE_WIRES.filter((wire) => !wires.has(wire)).map(
      (wire) => `code sender gone: ${wire}`,
    ),
    ...Object.keys(PROOF_SOURCES)
      .filter((k) => !proved.has(k))
      .map((k) => `proof source gone: ${k}`),
    ...difference(
      s.noRecipient,
      Object.keys(NEVER_HANDED_A_NUMBER),
      'no recipient seen',
      'recipient now seen',
    ),
    ...difference(
      s.internals,
      DOOR_INTERNALS,
      'new send inside the door',
      'send inside the door gone',
    ),
    ...difference(
      s.onTheWire,
      NUMBERS_ON_THE_WIRE,
      'new number on the wire',
      'number on the wire gone',
    ),
    ...difference(s.chatSends, CHAT_SEND_PLACES, 'new chat send', 'chat send gone'),
    ...writers.map((w) => `new writer: ${w}`),
    ...Object.keys(WRITERS)
      .filter((w) => !places.has(w))
      .map((w) => `writer gone: ${w}`),
    ...difference(
      [...s.tracer.harmlessSeen].sort(),
      [...RULES.harmless],
      'new harmless call',
      'harmless call gone',
    ),
    ...difference(s.unresolved, IMPORTS_IT_CANNOT_READ, 'import it cannot read', 'import now gone'),
  ];
}

/** A file's new text, or replacements in it. Each `from` must be there exactly once. */
type Edit = string | ReadonlyArray<readonly [from: string, to: string]>;
/** Main with some files changed in memory, and every finding that must come of it. */
type Fixture = { edits: Record<string, Edit>; finds: string[] };

const planted = (name: string) => `apps/web/lib/channel/planted/${name}.ts`;
const at = (name: string, fn = 'planted') => `lib/channel/planted/${name}.ts#${fn}`;
const CUT = "text.replace(/[^0-9]/g, '')";
const CHAT = "{ from: 'hale', to: [phone], text: 'hello' }";

/** A new file that cuts a number out of a text, and calls a door with it. */
const spelling = (name: string, imports: string, call: string, finds: string[]): Fixture => ({
  edits: {
    [planted(name)]: `${imports}
      export async function planted(text: string) {
        const phone = ${CUT};
        ${call}
      }`,
  },
  finds,
});
const opensChat = (name: string) => [
  `new phone door: ${at(name)} createLinqChat`,
  `unproven number: ${at(name)} createLinqChat <- ${at(name)}: ${CUT}`,
];
/** A production binding of an injected port, changed to something that is not a proof. */
const rebound = (
  rel: string,
  from: string,
  to: string,
  source: string,
  wires: string[],
): Fixture => ({
  edits: { [rel]: [[from, to]] },
  finds: wires.map((wire) => `unproven number: ${wire} <- ${source}`),
});

const ROUTE = 'apps/web/lib/channel/caregiver/route.ts';
const IMPORT_PARSE = "import { looksLikeAddCommand, parseAddCaregiver } from './parse';";
const IMPORT_DOOR = `${IMPORT_PARSE}\nimport { createOutboundTransport } from '../outbound-transport';`;
const REPLY_SEND = 'await deps.transport.send({ to: input.to, body: input.body });';
const PENDING =
  'lib/channel/caregiver/invites.ts#loadPendingAssent: throughExpiry(database, row, now) .phoneE164';
const INVITE_REPLY = `  await reply(database, deps, {
    to: pending.phoneE164,
    body: sent.body,
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'co_parent',
    now,
  });`;
const OLD_CONDITION = "inboundTransport === 'imessage'";
const NEW_CONDITION = `${OLD_CONDITION} && !someNewFlagEnabled()`;
const INTAKE_DOOR = 'lib/channel/inbound-deps.ts#buildIntakeDeps';
const OPEN_GROUP = 'lib/channel/linq/group.ts#openHouseholdLinqGroup';
const REDEEM = 'lib/channel/join/invites.ts#redeemJoinInvite';

const FIXTURES: Record<string, Fixture> = {
  "#1355's own hunks: a new phone door, and an invite to the number the parent typed": {
    edits: {
      'apps/web/lib/channel/caregiver/invite-send.ts': `
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        import { createOutboundTransport } from '~/lib/channel/outbound-transport';

        export function transportToPerson(transport: ChannelTransport): ChannelTransport {
          return transport.boundToChat ? createOutboundTransport() : transport;
        }`,
      [ROUTE]: [
        [
          IMPORT_PARSE,
          `${IMPORT_PARSE}
import { sendResolvingNewChat } from '~/lib/channel/outbound-transport';
import { transportToPerson } from './invite-send';

const inviteSendKey = (invite: CaregiverInvite) => invite.id;
async function sendInviteToPerson(
  database: Database,
  deps: CaregiverDeps,
  input: { invite: CaregiverInvite; body: string; parentUserId: string; lane: Lane; now: Date },
): Promise<{ opsPage: OpsPagerOutcome } | null> {
  const { invite, now } = input;
  let providerMessageId: string;
  try {
    ({ providerMessageId } = await sendResolvingNewChat(transportToPerson(deps.transport), {
      to: invite.phoneE164,
      body: input.body,
      sendKey: inviteSendKey(invite),
    }));
  } catch (err) {
    return { opsPage: await pagerFor(deps)({ key: invite.id, problem: String(err) }) };
  }
  return null;
}`,
        ],
        [
          INVITE_REPLY,
          `  if (thirdPartyInviteRouteEnabled()) {
    const unsent = await sendInviteToPerson(database, deps, {
      invite: pending,
      body: sent.body,
      parentUserId: owner.userId,
      lane: 'co_parent',
      now,
    });
    if (unsent) return { status: 'co_parent_invite_unsent', opsPage: unsent.opsPage };
  } else {
${INVITE_REPLY}
  }`,
        ],
      ],
    },
    finds: [
      'new phone door: lib/channel/caregiver/invite-send.ts#transportToPerson createOutboundTransport if transport.boundToChat:true',
      `unproven number: lib/channel/caregiver/route.ts#sendInviteToPerson sendResolvingNewChat <- ${PENDING}`,
    ],
  },
  'the phone door built in line in the caregiver route': {
    edits: {
      [ROUTE]: [
        [REPLY_SEND, REPLY_SEND.replace('deps.transport', 'createOutboundTransport()')],
        [IMPORT_PARSE, IMPORT_DOOR],
      ],
    },
    finds: ['new phone door: lib/channel/caregiver/route.ts#reply createOutboundTransport'],
  },
  'the same, behind a new flag': {
    edits: {
      [ROUTE]: [
        [
          REPLY_SEND,
          REPLY_SEND.replace(
            'deps.transport',
            '(someNewFlagEnabled() ? createOutboundTransport() : deps.transport)',
          ),
        ],
        [IMPORT_PARSE, IMPORT_DOOR],
      ],
    },
    finds: [
      'new phone door: lib/channel/caregiver/route.ts#reply createOutboundTransport if someNewFlagEnabled():true',
    ],
  },
  'a changed condition on the door of an inbound turn': {
    edits: {
      'apps/web/lib/channel/inbound-deps.ts': [
        [`    ${OLD_CONDITION}\n      ? create`, `    ${NEW_CONDITION}\n      ? create`],
      ],
    },
    finds: [
      `new phone door: ${INTAKE_DOOR} createChatReplyTransport if ${NEW_CONDITION}:true`,
      `new phone door: ${INTAKE_DOOR} createOutboundTransport if ${NEW_CONDITION}:false`,
      `phone door gone: ${INTAKE_DOOR} createChatReplyTransport if ${OLD_CONDITION}:true`,
      `phone door gone: ${INTAKE_DOOR} createOutboundTransport if ${OLD_CONDITION}:false`,
    ],
  },
  "a handler that sends the parsed number on the router's own phone transport": {
    edits: {
      [planted('handler')]: `
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        import { parseAddCaregiver } from '~/lib/channel/caregiver/parse';
        export function planted(deps: { phone: ChannelTransport }) {
          return {
            async handle(ctx: { body: string }) {
              const parsed = parseAddCaregiver(ctx.body);
              if (parsed.ok) await deps.phone.send({ to: parsed.phoneE164, body: 'hello' });
            },
          };
        }`,
    },
    finds: [
      `unproven number: ${at('handler', 'planted.handle')} send <- lib/channel/caregiver/parse.ts#parseAddCaregiver: ADD_COMMAND.exec(body.trim()) .groups.phone`,
    ],
  },
  'a hole closed with its row left behind': {
    edits: {
      'apps/web/lib/party/reminders.ts': [['decryptString(args.guest.phoneE164Encrypted)', "''"]],
    },
    finds: [
      'known hole gone: lib/party/reminders.ts#sendToGuest sendResolvingNewChat <- lib/party/reminders.ts#sendToGuest: decryptString(args.guest.phoneE164Encrypted)',
    ],
  },

  'addLinqParticipant under an alias': spelling(
    'alias',
    "import { addLinqParticipant as add } from '~/lib/channel/outbound-transport';",
    "await add({ chatId: 'c', handle: phone });",
    [
      `new phone door: ${at('alias')} addLinqParticipant`,
      `unproven number: ${at('alias')} addLinqParticipant <- ${at('alias')}: ${CUT}`,
    ],
  ),
  'createLinqChat through a namespace': spelling(
    'namespace',
    "import * as door from '../outbound-transport';",
    `await door.createLinqChat(${CHAT});`,
    opensChat('namespace'),
  ),
  'createLinqChat through a dynamic import': spelling(
    'dynamic',
    '',
    `const { createLinqChat: open } = await import('~/lib/channel/outbound-transport');
     await open(${CHAT});`,
    opensChat('dynamic'),
  ),
  'createLinqChat through a dynamic import kept whole': spelling(
    'dynamic-whole',
    '',
    `const door = await import('~/lib/channel/outbound-transport');
     await door.createLinqChat(${CHAT});`,
    opensChat('dynamic-whole'),
  ),
  'createLinqChat through a re-export': {
    edits: {
      [planted('barrel')]:
        "export { createLinqChat as open } from '~/lib/channel/outbound-transport';",
      ...spelling('reexport', "import { open } from './barrel';", `await open(${CHAT});`, []).edits,
    },
    finds: opensChat('reexport'),
  },
  'the send behind a default re-export': {
    edits: {
      [planted('default-barrel')]:
        "import { sendResolvingNewChat } from '../outbound-transport';\nexport default sendResolvingNewChat;",
      ...spelling(
        'default',
        "import textThem from './default-barrel';",
        "await textThem(deps.phone, { to: phone, body: 'hello' });",
        [],
      ).edits,
    },
    finds: [`unproven number: ${at('default')} sendResolvingNewChat <- ${at('default')}: ${CUT}`],
  },
  'createLinqChat through a require': spelling(
    'required',
    "const door = require('~/lib/channel/outbound-transport');",
    `await door.createLinqChat(${CHAT});`,
    opensChat('required'),
  ),
  'createLinqChat through bracket access': spelling(
    'bracket',
    "import * as door from '../outbound-transport';",
    `await door['createLinqChat'](${CHAT});`,
    opensChat('bracket'),
  ),
  'bracket access by a name it cannot read is every door': {
    edits: {
      // Names the door file, so that no fixture that adds an export to it shares this scan.
      [DOOR]: [['/** A typed Linq refusal,', '/** A typed Linq refusal,']],
      ...spelling(
        'computed',
        "import * as door from '../outbound-transport';",
        `await door[text](${CHAT});`,
        [],
      ).edits,
    },
    finds: [
      `new phone door: ${at('computed')} createOutboundTransport`,
      `new phone door: ${at('computed')} createChatReplyTransport`,
      ...opensChat('computed'),
      `unproven number: ${at('computed')} [name] <- ${at('computed')}: [phone]`,
      `new phone door: ${at('computed')} addLinqParticipant`,
      `no recipient seen: ${at('computed')} addLinqParticipant`,
      `no recipient seen: ${at('computed')} sendResolvingNewChat`,
      ...CHAT_SEND_EXPORTS.map((name) => `new chat send: ${at('computed')} ${name}`),
    ],
  },
  'the door passed as a value': spelling(
    'value',
    "import { createOutboundTransport } from '../outbound-transport';",
    `const textThem = async (make: () => { send(m: object): Promise<unknown> }) =>
       make().send({ to: phone, body: 'hello' });
     await textThem(createOutboundTransport);`,
    [
      `new phone door: ${at('value')} createOutboundTransport`,
      `unproven number: ${at('value', 'planted.textThem')} send <- ${at('value')}: ${CUT}`,
    ],
  ),
  'the send taken off the transport': spelling(
    'taken',
    "import { createOutboundTransport } from '../outbound-transport';",
    `const { send: textThem } = createOutboundTransport();
     await textThem({ to: phone, body: 'hello' });`,
    [
      `new phone door: ${at('taken')} createOutboundTransport`,
      `unproven number: ${at('taken')} send <- ${at('taken')}: ${CUT}`,
    ],
  ),
  'the send bound, and given away': spelling(
    'bound',
    "import type { ChannelTransport } from '~/lib/channel/intake/transport';\nconst given = (phone: ChannelTransport) => Reflect.apply(phone.send, phone, []);",
    'void phone; void given;',
    [`unproven number: ${at('bound', 'given')} send <- carried away (given to Reflect.apply)`],
  ),
  'an import by a path that is not written down': spelling(
    'unwritten',
    '',
    'const door = await import(text); await door.createLinqChat({ to: [phone] });',
    [`import it cannot read: ${at('unwritten')}`],
  ),
  'a new export of the door that sends to a chat': {
    edits: {
      [DOOR]: [
        [
          'export function outboundChatConfigured()',
          'export const sendLinqPostcard = (input: object) => linq.sendLinqParts(input as never);\n\nexport function outboundChatConfigured()',
        ],
      ],
      [planted('postcard')]:
        "import { sendLinqPostcard } from '../outbound-transport';\nexport const planted = () => sendLinqPostcard({ chatId: 'c' });",
    },
    finds: [`new chat send: ${at('postcard')} sendLinqPostcard`],
  },
  'a new export of the door that texts a number': {
    edits: {
      [DOOR]: [
        [
          'export function outboundChatConfigured()',
          'export const textAnyone = (to: string) =>\n  createLinqPhoneTransport().send({ to, body: "hello" });\n\nexport function outboundChatConfigured()',
        ],
      ],
    },
    finds: [
      'new phone door: lib/channel/outbound-transport.ts#textAnyone createLinqPhoneTransport',
      'new send inside the door: lib/channel/outbound-transport.ts#textAnyone send',
    ],
  },

  'a recipient it cannot resolve': {
    edits: {
      [planted('unresolved')]: `
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        class Person { get phone() { return process.env.X ?? ''; } }
        export const planted = (phone: ChannelTransport) =>
          phone.send({ to: new Person().phone, body: 'hello' });`,
    },
    finds: [
      `unproven number: ${at('unresolved')} send <- ${at('unresolved')}: new Person() .phone`,
    ],
  },
  'a number written in the source': {
    edits: {
      [planted('written')]: `
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        export const planted = (phone: ChannelTransport) =>
          phone.send({ to: '+14165550123', body: 'hello' });`,
    },
    finds: [`unproven number: ${at('written')} send <- literal '+14165550123'`],
  },
  'a second recipient in the array': {
    edits: {
      'apps/web/lib/channel/linq/group.ts': [
        ['to: [parent, coParent],', 'to: [parent, coParent, decryptString(args.extraEncrypted)],'],
        [
          'const coParent = normalizePhoneE164(args.coParentPhoneE164);',
          "const coParent = normalizePhoneE164(args.coParentPhoneE164);\n  const { decryptString } = await import('~/lib/crypto/string-cipher');",
        ],
      ],
    },
    finds: [
      `unproven number: ${OPEN_GROUP} createLinqChat <- ${OPEN_GROUP}: decryptString(args.extraEncrypted)`,
    ],
  },
  'a recipient pushed onto a proved array, or set on a proved message by a helper': {
    edits: {
      [planted('later')]: `
        import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        import { createLinqChat } from '../outbound-transport';
        const aim = (message: { to: string }, text: string) => {
          message.to = text.replace('a', '');
        };
        export async function planted(db: never, phone: ChannelTransport, text: string) {
          const people = [await resolveSendablePhone(db, 'u')];
          people.push(text.replace('b', ''));
          await createLinqChat({ from: 'hale', to: people, text: 'hello' });
          const message = { to: await resolveSendablePhone(db, 'u'), body: 'hello' };
          aim(message, text);
          await phone.send(message);
        }`,
    },
    finds: [
      `new phone door: ${at('later')} createLinqChat`,
      `unproven number: ${at('later')} createLinqChat <- ${at('later')}: text.replace('b', '')`,
      `unproven number: ${at('later')} send <- ${at('later', 'aim')}: text.replace('a', '')`,
    ],
  },
  'a proved message changed in another file': {
    edits: {
      [planted('kept')]: `
        import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
        export const kept = { to: await resolveSendablePhone(null as never, 'u'), body: 'hello' };`,
      [planted('kept-sender')]: `
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        import { kept } from './kept';
        export const planted = (phone: ChannelTransport, text: string) => {
          kept.to = text.replace('f', '');
          return phone.send(kept);
        };`,
    },
    finds: [
      `unproven number: ${at('kept-sender')} send <- ${at('kept-sender')}: text.replace('f', '')`,
    ],
  },
  "the words of the parent's text, not its sender": {
    edits: {
      'apps/web/lib/channel/intake/machine.ts': [
        [
          'reply: (body) => deps.transport.send({ to: dialableOrUnaddressed(inbound.from), body }),',
          'reply: (body) => deps.transport.send({ to: inbound.body, body }),',
        ],
      ],
    },
    finds: [
      'app/api/channels/preview/inbound/route.ts#POST: parameter req (entry POST) .json.().text',
      "lib/channel/intake/inbound-burst.ts#claimFold: parts.join('\\n')",
      'lib/channel/intake/first-reply-recovery.ts#runFirstReplyRecoveryCron: [] .entries.().[].1.pendingColdStart.body',
      "lib/channel/linq/payload.ts#parseLinqWebhook: texts.join('\\n')",
      'lib/channel/linq/poll.ts#lookupLinqPollOption: row.[].optionText',
      'lib/channel/linq/transport.ts#linqRequest: global globalThis .fetch.().json.().data.features.[].properties.locality',
      'lib/channel/linq/transport.ts#linqRequest: global globalThis .fetch.().json.().features.[].properties.locality',
    ].map(
      (source) =>
        `unproven number: lib/channel/intake/machine.ts#runIntakeTurn.reply send <- ${source}`,
    ),
  },
  'a send whose name is worked out': {
    edits: {
      [planted('worked-out')]: `
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        const verb = 'send';
        export const planted = async (phone: ChannelTransport, text: string, key: 'send') => {
          await phone[verb](JSON.parse(text));
          await phone[key]({ to: text, body: 'hello' });
        };`,
    },
    finds: [
      `unproven number: ${at('worked-out')} [name] <- ${at('worked-out')}: global JSON .parse.().to`,
      `unproven number: ${at('worked-out')} [name] <- ${at('worked-out')}: no caller`,
    ],
  },
  'a recipient added to, filled in, or set deep inside': {
    edits: {
      [planted('filled')]: `
        import type { ChannelTransport } from '~/lib/channel/intake/transport';
        export async function planted(phone: ChannelTransport, text: string) {
          let added = '';
          added += text;
          await phone.send({ to: added, body: 'hello' });
          let filled: string | undefined;
          await phone.send({ to: (filled ??= text.replace('c', '')), body: 'hello' });
          const plan = { message: { to: '', body: 'hello' } };
          (plan as { message: { to: string } }).message.to = text.replace('d', '');
          await phone.send(plan.message);
          const merged = { to: '', body: 'hello' };
          Object.assign(merged, { to: text.replace('e', '') });
          await phone.send(merged);
        }`,
    },
    finds: [
      'added += text',
      "text.replace('c', '')",
      "text.replace('d', '')",
      "text.replace('e', '')",
    ].map((made) => `unproven number: ${at('filled')} send <- ${at('filled')}: ${made}`),
  },
  'a code text to a new kind of number': {
    edits: {
      'apps/web/lib/channels/otp-sender.ts': [
        [
          'await outbound.send({ to, body });',
          'await outbound.send({ to: to || numberOf(body), body });',
        ],
      ],
    },
    finds: [
      'unproven code number: lib/channels/otp-sender.ts#linqTransport.sendSms: global numberOf .()',
    ],
  },
  'a message that is not the code, sent to a typed number': {
    edits: {
      [planted('not-the-code')]: `
        import { createOutboundTransport } from '../outbound-transport';
        export const planted = async (req: Request) => {
          const { phone } = await req.json();
          await createOutboundTransport().send({ to: phone, body: 'hello' });
        };`,
    },
    finds: [
      `new phone door: ${at('not-the-code')} createOutboundTransport`,
      `unproven number: ${at('not-the-code')} send <- ${at('not-the-code')}: no caller .json.().phone`,
    ],
  },

  'resolvePhone bound to another function': rebound(
    'apps/web/lib/integrations/team-schedule/apply.ts',
    'resolvePhone: resolveSendablePhone,',
    'resolvePhone: numberTheParentNamed,',
    'lib/integrations/team-schedule/apply.ts#teamSchedulePortsFor: global numberTheParentNamed .()',
    ['lib/integrations/team-schedule/apply.ts#sendParentNotice sendResolvingNewChat'],
  ),
  'resolveTarget bound to another function': rebound(
    'apps/web/lib/channel/adapters/production.ts',
    'resolveTarget: (userId: string) => resolveSendablePhone(database, userId),',
    'resolveTarget: async () => numberTheParentNamed(),',
    'lib/channel/adapters/production.ts#productionChannels.resolveTarget: global numberTheParentNamed .()',
    [
      'lib/channel/adapters/phone-sms.ts#createSmsChannel.send sendResolvingNewChat',
      'lib/channel/linq/family-outbound.ts#deliverOneBody sendResolvingNewChat',
    ],
  ),
  'phoneFor bound to another function': rebound(
    'apps/web/lib/memory/workstream-followup.ts',
    'const phoneFor = deps.resolvePhone ?? resolveSendablePhone;',
    'const phoneFor = deps.resolvePhone ?? numberTheParentNamed;',
    'lib/memory/workstream-followup.ts#runWorkstreamFollowupSweep: global numberTheParentNamed .()',
    ['lib/channel/linq/family-outbound.ts#deliverOneBody sendResolvingNewChat'],
  ),
  'resolveFounder bound to another function': {
    edits: {
      'apps/web/lib/channel/founder/ping.ts': [
        ['resolveFounder: resolveFounderChannel,', 'resolveFounder: numberTheParentNamed,'],
      ],
    },
    finds: [
      'unproven number: lib/channel/founder/ping.ts#offerFounderWelcome sendResolvingNewChat <- lib/channel/founder/ping.ts#defaultFounderPingPorts: global numberTheParentNamed .().phoneE164',
      'proof source gone: lib/channel/founder/channel.ts#resolveFounderChannel: decryptString(row.phoneE164Encrypted)',
    ],
  },
  'resolveRecipient bound to another function': rebound(
    'apps/web/lib/channel/founder/reply.ts',
    'resolveRecipient: resolveFounderNoteRecipient,',
    'resolveRecipient: numberTheParentNamed,',
    'lib/channel/founder/reply.ts#defaultFounderReplyDeps: global numberTheParentNamed .().phoneE164',
    ['lib/channel/founder/reply.ts#handleFounderWelcomeReply sendResolvingNewChat'],
  ),

  'a new writer of a channel': {
    edits: {
      [planted('writer')]: `
        import { type Database, schema } from '@hale/db';
        import { encryptString } from '~/lib/crypto/string-cipher';
        export async function planted(db: Database, input: { typed: string }) {
          await db.insert(schema.parentChannels).values({
            phoneE164Encrypted: encryptString(input.typed),
            verifiedAt: new Date(),
          });
        }`,
    },
    finds: [
      `new writer: ${at('writer')} insert parentChannels <- ${at('writer')}: no caller .typed`,
    ],
  },
  'a known writer, with a number nobody texted from': {
    edits: {
      'apps/web/lib/channel/join/invites.ts': [
        [
          'phoneE164Encrypted: encryptString(phoneE164)',
          'phoneE164Encrypted: encryptString(phoneE164 || typed())',
        ],
      ],
    },
    finds: [`new writer: ${REDEEM} insert parentChannels <- ${REDEEM}: global typed .()`],
  },
  'a writer hidden behind a name, and one in raw SQL': {
    edits: {
      [planted('hidden-writer')]: `
        import { schema } from '@hale/db';
        export const planted = (db: never) => {
          const table = schema.parentChannels;
          return [table, 'INSERT INTO parent_channels (user_id) VALUES (1)'];
        };`,
    },
    finds: [
      `new writer: ${at('hidden-writer')} holds parentChannels`,
      `new writer: ${at('hidden-writer')} raw sql`,
    ],
  },
};

/** Every other way round to a number nobody proved. Each must be a finding in its own file. */
const ROUNDABOUT: Record<string, string> = {
  'a member of a class': `class W { constructor(private t: T, private to: string) {} go() { return this.t.send({ to: this.to, body: '' }); } }
export const p = (t: T, x: string) => new W(t, cut(x)).go();`,
  'a generator': `function* g(x: string) { yield cut(x); }
export async function p(t: T, x: string) { for (const to of g(x)) await t.send({ to, body: '' }); }`,
  'the second parameter of a callback': `export const p = (t: T, x: string) => ['a'].map((_v, i) => t.send({ to: x.split(',')[i], body: '' }));`,
  'the entries of an object': `export async function p(t: T, x: string) { for (const [, to] of Object.entries(JSON.parse(x))) await t.send({ to, body: '' }); }`,
  'a port replaced in a spread': `export async function p(t: T, x: string) { const q = { ...{ phone: ok }, phone: async () => cut(x) }; await t.send({ to: await q.phone(), body: '' }); }`,
  'a port replaced by assignment': `export async function p(t: T, x: string) { const q = { phone: ok }; q.phone = async () => cut(x); await t.send({ to: await q.phone(), body: '' }); }`,
  'a default parameter': `const go = (t: T, x: string, to = cut(x)) => t.send({ to, body: '' });
export const p = async (t: T, x: string) => go(t, x, await ok());`,
  'a column of a row': `export async function p(t: T, db: Db) { const [row] = await db.select().from(schema.caregiverInvites); await t.send({ to: row.phone, body: '' }); }`,
  'a let set in a callback': `export async function p(t: T, x: string, db: Db) { let to = await ok(); await db.transaction(async () => { to = cut(x); }); await t.send({ to, body: '' }); }`,
  'a map': `export async function p(t: T, x: string) { const m = new Map(); m.set('a', await ok()); m.set('b', cut(x)); await t.send({ to: m.get('a'), body: '' }); }`,
  'an array taken apart': `export async function p(t: T, x: string) { const [a, to] = [await ok(), cut(x)]; void a; await t.send({ to, body: '' }); }`,
  'an optional call': `export const p = (t: T, x: string) => t.send?.({ to: cut(x), body: '' });`,
  'send.call': `export const p = (t: T, x: string) => t.send.call(t, { to: cut(x), body: '' });`,
  'a spread after the proved number': `export async function p(t: T, x: string) { await t.send({ to: await ok(), body: '', ...(x ? { to: cut(x) } : {}) }); }`,
  'a computed property after the proved number': `export async function p(t: T, x: string, k: string) { await t.send({ to: await ok(), body: '', [k]: x }); }`,
  'a getter': `export const p = (t: T, x: string) => t.send({ get to() { return cut(x); }, body: '' });`,
  'a message taken out of another and changed': `export async function p(t: T, x: string) { const plan = { m: { to: await ok(), body: '' } }; const { m } = plan; m.to = cut(x); await t.send(plan.m); }`,
  'an index assignment':
    'export async function p(t: T, x: string) { const a = [await ok()]; a[1] = cut(x); await createLinqChat({ to: a }); }',
  concat:
    'export async function p(t: T, x: string) { await createLinqChat({ to: [await ok()].concat(cut(x)) }); }',
  'Object.defineProperty': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; Object.defineProperty(m, 'to', { value: x }); await t.send(m); }`,
  'a helper handed the message inside another object': `const fill = (c: { m: { to: string } }, x: string) => { c.m.to = cut(x); };
export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; fill({ m }, x); await t.send(m); }`,
  'a clone': `export const p = (t: T, x: string) => t.send(structuredClone({ to: cut(x), body: '' }));`,
  'a destructured assignment': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; ({ to: m.to } = { to: cut(x) }); await t.send(m); }`,
  'a variable of the module': `let kept = '';
export const keep = (x: string) => { kept = cut(x); };
export const p = (t: T) => t.send({ to: kept, body: '' });`,
  'a catch': `export async function p(t: T, x: string) { const to = await ok().catch(() => cut(x)); await t.send({ to, body: '' }); }`,
  'a then': `export async function p(t: T, x: string) { const to = await ok().then((v) => v ?? cut(x)); await t.send({ to, body: '' }); }`,
  'a race': `export async function p(t: T, x: string) { const to = await Promise.race([ok(), cut(x)]); await t.send({ to, body: '' }); }`,
  'a generic helper': `const last = <V,>(a: V, b: V) => b;
export async function p(t: T, x: string) { await t.send({ to: last(await ok(), cut(x)), body: '' }); }`,
  'rest parameters': `const last = (...all: string[]) => all.at(-1);
export async function p(t: T, x: string) { await t.send({ to: last(await ok(), cut(x)), body: '' }); }`,
  'a port with positional arguments': `const make = (t: T) => ({ text: (to: string) => t.send({ to, body: '' }) });
const use = (d: ReturnType<typeof make>, x: string) => d.text(cut(x));
export const p = (t: T, x: string) => use(make(t), x);`,
  'a piece of a proved number': `export async function p(t: T) { await t.send({ to: (await ok()).replace('4', '5'), body: '' }); }`,
  'a send that is thrown': `export async function p(t: T, x: string) { try { throw t.send; } catch (send) { await send({ to: cut(x), body: '' }); } }`,
  'a transport in a list': `export async function p(t: T, x: string) { for (const each of [t]) await each.send({ to: cut(x), body: '' }); }`,
  'then, on a promise of an object': `const f = async (x: string) => { return { phone: cut(x) }; };
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f(x).then((r) => r.phone)); await t.send({ to, body: '' }); }`,
  'then, on a promise of null': `const f = async (_x: string) => null;
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f(x).then(() => cut(x))); await t.send({ to, body: '' }); }`,
  'then, on a promise of nothing': `const f = async (x: string) => { console.log(x); };
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f(x).then(() => cut(x))); await t.send({ to, body: '' }); }`,
  'then, on a promise of a boolean': `const f = async () => true;
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f().then(() => cut(x))); await t.send({ to, body: '' }); }`,
  'then, on a promise of a number': `const f = async () => 1;
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f().then(() => cut(x))); await t.send({ to, body: '' }); }`,
  'catch, on a promise of an object': `const f = async (x: string) => { return { phone: x }; };
export async function p(t: T, x: string) { const m = (await ok()) ?? (await f(x).catch(() => ({ phone: cut(x) }))).phone; await t.send({ to: m, body: '' }); }`,
  'catch, on a promise of null': `const f = async () => null;
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f().catch(() => cut(x))); await t.send({ to, body: '' }); }`,
  'catch, on a promise of nothing': `const f = async () => {};
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f().catch(() => cut(x))); await t.send({ to, body: '' }); }`,
  'what a catch is handed': `const f = async (x: string) => { throw { phone: cut(x) }; };
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f(x).catch((e) => e.phone)); await t.send({ to, body: '' }); }`,
  'then, after a catch': `const f = async () => null;
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f().catch(() => null).then(() => cut(x))); await t.send({ to, body: '' }); }`,
  'finally, on a promise of an object': `const f = async (x: string) => { return { phone: cut(x) }; };
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f(x).finally(() => {})).phone; await t.send({ to, body: '' }); }`,
  'finally, on a promise of null': `const f = async () => null;
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f().finally(() => {}).then(() => cut(x))); await t.send({ to, body: '' }); }`,
  'finally, on a promise of nothing': `const f = async () => {};
export async function p(t: T, x: string) { const to = (await ok()) ?? (await f().finally(() => {}).then(() => cut(x))); await t.send({ to, body: '' }); }`,
  'a method that is named finally': `const o = { finally: (x: string) => ({ to: cut(x), body: '' }) };
export async function p(t: T, x: string) { await t.send({ to: await ok(), ...o.finally(x) }); }`,
  'a method that is named join': `const o = { join: (x: string) => ({ to: cut(x), body: '' }) };
export async function p(t: T, x: string) { await t.send({ to: await ok(), ...o.join(x) }); }`,
  'a method that is named values': `const o = { values: (x: string) => ({ to: cut(x), body: '' }) };
export async function p(t: T, x: string) { await t.send({ to: await ok(), ...o.values(x) }); }`,
  'a number made of text': `export async function p(t: T, x: string) { await t.send({ to: (await ok()) ?? +x, body: '' }); }`,
  'a number that is not text': `export async function p(t: T) { await t.send({ to: (await ok()) ?? 14165550123, body: '' }); }`,
  'a prototype': `export async function p(t: T, x: string) { const m = x ? { to: await ok(), body: '' } : { __proto__: { to: cut(x) }, body: '' }; await t.send(m); }`,
  'a list with its head cut off': `export async function p(t: T, x: string) { const a = [await ok(), cut(x)]; a.shift(); await t.send({ to: a[0], body: '' }); }`,
  'a list turned round in place': `export async function p(t: T, x: string) { const a = [await ok(), cut(x)]; a.reverse(); const [to] = a; await t.send({ to, body: '' }); }`,
  'a list turned round': `export async function p(t: T, x: string) { const [to] = [await ok(), cut(x)].reverse(); await t.send({ to, body: '' }); }`,
  'the rest of a list': `export async function p(t: T, x: string) { const [, ...[to]] = [await ok(), cut(x)]; await t.send({ to, body: '' }); }`,
  'the end of two lists': `export async function p(t: T, x: string) { const to = [await ok()].concat([cut(x)])[1]; await t.send({ to: (await ok()) ?? to, body: '' }); }`,
  'two lists spread into one': `export async function p(t: T, x: string) { const [, b] = [...[await ok()], ...[cut(x)]]; await t.send({ to: (await ok()) ?? b, body: '' }); }`,
  'a message handed out by a function and changed': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; const g = () => m; g().to = cut(x); await t.send(m); }`,
  'a message changed in a forEach': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; [m].forEach((e) => { e.to = cut(x); }); await t.send(m); }`,
  'a message changed in a for…of': `export async function p(t: T, x: string) { const ms = [{ to: await ok(), body: '' }]; for (const e of ms) e.to = cut(x); for (const e of ms) await t.send(e); }`,
  'a message changed under a condition': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; const n = { to: await ok(), body: '' }; (x ? m : n).to = cut(x); await t.send(m); }`,
  'a message changed behind ??': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; const a = m ?? null; a.to = cut(x); await t.send(m); }`,
  'a message found in a list and changed': `export async function p(t: T, x: string) { const ms = [{ to: await ok(), body: '' }]; const e = ms.find(Boolean); e.to = cut(x); await t.send(ms[0]); }`,
  'a list filled':
    'export async function p(t: T, x: string) { const a = [await ok()]; a.fill(cut(x)); await createLinqChat({ to: a }); }',
  'a list handed to its own callback':
    'export async function p(t: T, x: string) { const a = [await ok()]; a.forEach((_v, i, all) => { all[i] = cut(x); }); await createLinqChat({ to: a }); }',
  'a message handed to a package': `import { set } from 'lodash';
export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; set(m, 'to', cut(x)); await t.send(m); }`,
  'a message handed to a port': `export async function p(t: T, x: string, d: { fill(a: { to: string }, x: string): void }) { const m = { to: await ok(), body: '' }; d.fill(m, x); await t.send(m); }`,
  'a property set by a name worked out': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; for (const k in m) m[k] = cut(x); await t.send(m); }`,
  'a for…in': `export async function p(t: T, x: string) { let to = await ok(); for (to in JSON.parse(x)) void to; await t.send({ to, body: '' }); }`,
  'a message changed through Object.values': `export async function p(t: T, x: string) { const c = { m: { to: await ok(), body: '' } }; Object.values(c)[0].to = cut(x); await t.send(c.m); }`,
  'a method that calls another through this': `export async function p(t: T, x: string) { const o = { go(to: string) { return t.send({ to, body: '' }); }, both(y: string) { return this.go(cut(y)); } }; await o.go(await ok()); await o.both(x); }`,
  'a function kept in an object, called through this': `export async function p(t: T, x: string) { const o = { go: function (to: string) { return t.send({ to, body: '' }); }, both: function (y: string) { return this.go(cut(y)); } }; await o.go(await ok()); await o.both(x); }`,
  'a message that changes itself': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '', set(y: string) { this.to = cut(y); } }; m.set(x); await t.send(m); }`,
  'a function called with new': `function W(t: T, to: string) { void t.send({ to, body: '' }); }
export async function p(t: T, x: string) { W(t, await ok()); new W(t, cut(x)); }`,
  'a send taken off by a name worked out': `const k = 'send';
export async function p(t: T, x: string) { const { [k]: s } = t; await s({ to: cut(x), body: '' }); }`,
  'a message kept in a class and changed': `class B { constructor(public m: { to: string }) {} }
export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; new B(m).m.to = cut(x); await t.send(m); }`,
  'a message taken out of a list and changed': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; const [a] = [m]; a.to = cut(x); await t.send(m); }`,
  'a message pushed to a list and changed': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; const q: (typeof m)[] = []; q.push(m); q[0].to = cut(x); await t.send(m); }`,
  'a message given a second name and changed': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; let q; q = m; q.to = cut(x); await t.send(m); }`,
  'a message kept in another object and changed': `export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; const q = { m: null as never }; q.m = m; q.m.to = cut(x); await t.send(m); }`,
  'a message handed to rest parameters': `const fill = (...all: { to: string }[]) => { all[0].to = 'x'.replace('x', ''); };
export async function p(t: T) { const m = { to: await ok(), body: '' }; fill(m); await t.send(m); }`,
  'a message handed over in a spread': `const fill = (a: { to: string }, x: string) => { a.to = cut(x); };
export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; fill(...([m, x] as const)); await t.send(m); }`,
  'a message a helper hands back, changed': `const same = (a: { to: string }) => a;
export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; same(m).to = cut(x); await t.send(m); }`,
  'a message handed to a method': `const filler = { fill(a: { to: string }, x: string) { a.to = cut(x); } };
export async function p(t: T, x: string) { const m = { to: await ok(), body: '' }; filler.fill(m, x); await t.send(m); }`,
  'a message sent by a send declared to take text': `export async function p(x: string, d: { phone: { send: (line: string) => Promise<void> } }) { await d.phone.send({ to: cut(x), body: '' } as never); }`,
};

const roundabout = (index: number) => planted(`roundabout-${index}`);
const roundaboutFile = (code: string) => `
  import type { ChannelTransport as T } from '~/lib/channel/intake/transport';
  import { type Database as Db, schema } from '@hale/db';
  import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
  import { createLinqChat } from '../outbound-transport';
  const ok = async () => resolveSendablePhone(schema as never, 'u');
  const cut = (text: string) => text.replace('a', '');
  ${code}`;

function edited(rel: string, edit: Edit): string {
  if (typeof edit === 'string') return edit;
  let text = sources.get(rel) ?? '';
  for (const [from, to] of edit) {
    if (text.split(from).length !== 2) throw new Error(`${rel}: not there exactly once: ${from}`);
    text = text.replace(from, () => to);
  }
  return text;
}

/** Fixtures that change different files are judged in one scan. */
function together(): Fixture[][] {
  const groups: Array<{ files: Set<string>; fixtures: Fixture[] }> = [];
  for (const fixture of Object.values(FIXTURES)) {
    const files = Object.keys(fixture.edits);
    let group = groups.find((g) => !files.some((rel) => g.files.has(rel)));
    if (!group) {
      group = { files: new Set(), fixtures: [] };
      groups.push(group);
    }
    for (const rel of files) group.files.add(rel);
    group.fixtures.push(fixture);
  }
  return groups.map((g) => g.fixtures);
}

let sources: Map<string, string>;
let tree: Map<string, ts.SourceFile>;
let main: Scan;
const foundIn = new Map<Fixture, string[]>();
let notExpected: string[];
let inRoundabout: string[];
let proved: Scan;
let withoutParty: string[];

beforeAll(() => {
  sources = readSources(REPO_ROOT, ROOTS);
  tree = new Map([...sources].map(([rel, text]) => [rel, parseSource(rel, text)]));
  main = scan(tree);
  withoutParty = findings(
    scan(new Map([...tree].filter(([rel]) => rel !== 'apps/web/lib/party/reminders.ts'))),
  );
}, 300_000);

const HOW_TO_READ =
  'Say where each number below comes from. Through resolveSendablePhone, a new sender needs its row in DOORS or CHAT_SEND_PLACES and no more. A new export of outbound-transport that sends nothing goes in NOT_CHAT_SENDS. KNOWN_HOLES takes no new row.';

describe('main', () => {
  it('has no finding', () => {
    expect(findings(main), HOW_TO_READ).toEqual([]);
  });

  it('has seven known holes, and the number can only go down', () => {
    expect(KNOWN_HOLES).toHaveLength(7);
    expect(KNOWN_HOLES.map((hole) => `${hole.issue} line ${hole.line}`)).toEqual([
      'VIL-859 line 1',
      'VIL-859 line 1',
      'VIL-859 line 2',
      'VIL-859 line 3',
      'VIL-859 line 3',
      'VIL-859 line 4',
      'VIL-859 line 17',
    ]);
  });

  it('positive control: the scan sees the doors and the proved recipients by name', () => {
    expect(tree.size).toBeGreaterThan(1500);
    expect(main.doors).toContain(
      "lib/channel/inbound-deps.ts#buildIntakeDeps createOutboundTransport if inboundTransport === 'imessage':false",
    );
    const proved = main.pairs.filter((pair) => pair.source === RESOLVE_SENDABLE).map((p) => p.wire);
    expect(proved).toEqual(
      expect.arrayContaining([
        'lib/channel/adapters/phone-sms.ts#createSmsChannel.send sendResolvingNewChat',
        'lib/channel/router/reply-transport.ts#createReplyTransport.send sendResolvingNewChat',
        'lib/signup/plan/notice.ts#deliverReceipt sendImage',
        'lib/village/intros/group.ts#createLinqIntroGroupOpener createLinqChat',
      ]),
    );
  });

  it('an empty tree and a file that does not parse do not pass', () => {
    expect(() => scan(new Map())).toThrow(
      'recipient-door: apps/web/lib/channel/outbound-transport.ts does not export',
    );
    expect(() => parseSource('apps/web/lib/broken.ts', 'export const x = {')).toThrow(
      'apps/web/lib/broken.ts does not parse',
    );
  });

  it('a tree without one door file has findings', () => {
    expect(withoutParty).toEqual(
      expect.arrayContaining([
        'phone door gone: lib/party/reminders.ts#defaultPartyReminderDeps createOutboundTransport',
        expect.stringContaining('known hole gone: lib/party/reminders.ts#sendToGuest'),
      ]),
    );
  });
});

describe('what the named reasons rest on', () => {
  it('nothing in production loads what the scan leaves out as a test file', () => {
    const loaders = new Set<string>();
    for (const file of tree.values())
      for (const { target } of main.tracer.facts(file).links)
        if (/^apps\/web\/lib\/testing\//.test(target) || NOT_PRODUCTION.test(`${target}.ts`))
          loaders.add(shortFile(file.fileName));
    // The timeline eval harness, which only tests and evals load.
    expect([...loaders]).toEqual(['lib/memory/timeline/replay.ts']);
    expect(
      main.tracer.references('apps/web/lib/memory/timeline/replay.ts', 'replayTimeline'),
    ).toEqual([]);
  });

  it('nothing calls the web code door that makes a channel without a text', () => {
    expect(main.tracer.references('apps/web/lib/channels/sms-consent.ts', 'verifySmsOtp')).toEqual(
      [],
    );
    expect(
      main.tracer
        .references('apps/web/lib/channels/sms-consent-core.ts', 'verifyPhoneOtp')
        .map(placeOf),
    ).toEqual(['lib/channels/sms-consent.ts#verifySmsOtp']);
  });

  it('a roster seat is given on the turn of a text in the group, and nowhere else', () => {
    expect(
      main.tracer
        .references('apps/web/lib/channel/linq/roster-seat.ts', 'seatConfirmedMember')
        .map(placeOf),
    ).toEqual(['lib/channel/linq/roster-turn.ts#takeRosterTurn']);
  });

  it.each([
    ['apps/web/lib/channel/intake/first-reply-recovery.ts', 'runFirstReplyRecoveryCron'],
    ['apps/web/lib/channel/intake/sitting-reminder.ts', 'runSittingReminderCron'],
  ])('%s reads the hold and the stop before it sends', (rel, name) => {
    const cron = main.tracer.exportOf(rel, name)?.getText() ?? '';
    const order = ['isSenderHeld(', 'findRevokedChannelOwner(', 'sendResolvingNewChat('].map(
      (call) => cron.indexOf(call),
    );
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe('a change that breaks the rule', () => {
  beforeAll(() => {
    notExpected = [];
    for (const group of together()) {
      const changed = new Map(tree);
      for (const { edits } of group)
        for (const [rel, edit] of Object.entries(edits))
          changed.set(rel, parseSource(rel, edited(rel, edit)));
      const found = findings(scan(changed));
      for (const fixture of group) foundIn.set(fixture, found);
      notExpected.push(
        ...difference(
          found,
          group.flatMap((f) => f.finds),
          'not expected',
          'not found',
        ),
      );
    }
    const round = new Map(tree);
    Object.values(ROUNDABOUT).forEach((code, i) =>
      round.set(roundabout(i), parseSource(roundabout(i), roundaboutFile(code))),
    );
    inRoundabout = findings(scan(round));
    const control = `export async function p(t: T) { await t.send({ to: await ok(), body: '' }); }`;
    proved = scan(
      new Map(tree).set(planted('proved'), parseSource(planted('proved'), roundaboutFile(control))),
    );
  }, 300_000);

  it.each(Object.entries(FIXTURES))('%s', (_name, fixture) => {
    expect(fixture.finds.length).toBeGreaterThan(0);
    const found = foundIn.get(fixture) ?? [];
    expect(fixture.finds.filter((finding) => !found.includes(finding))).toEqual([]);
  });

  it.each(Object.keys(ROUNDABOUT).map((name, i) => [name, i] as const))('by %s', (_name, i) => {
    const file = `${shortFile(roundabout(i))}#`;
    const found = inRoundabout.filter((f) => f.startsWith(`unproven number: ${file}`));
    expect(found).not.toEqual([]);
  });

  it('positive control: the same file sending to the proved number is not a finding', () => {
    expect(proved.pairs).toContainEqual({
      wire: `${at('proved', 'p')} send`,
      source: RESOLVE_SENDABLE,
    });
    expect(findings(proved)).toEqual([]);
  });

  it('and nothing else is found in any of them', () => {
    expect(notExpected).toEqual([]);
  });
});
