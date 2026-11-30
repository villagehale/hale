import { type Database, schema } from '@hale/db';
import { and, desc, eq, isNotNull, or, sql } from 'drizzle-orm';
import { supersedeOpenInviteOnEnrollment } from '~/lib/channel/caregiver/invites';
import { maskPhoneE164 } from '~/lib/channels/phone';
import { SMS_CONSENT_SCOPE } from '~/lib/channels/sms-consent-copy';
import { resolveVerifiedChannelByPhone, revokeSmsChannel } from '~/lib/channels/sms-consent-core';
import { POLICY_VERSION } from '~/lib/consent';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { insertIntakeTurnClaim } from './turn-claim';

/**
 * VIL-237 · M2 — the two channel operations intake needs that the enrolment engine
 * (lib/channels/sms-consent-core) does not already provide. Everything else reuses it:
 * `resolveVerifiedChannelByPhone` for "who is this number", `revokeSmsChannel` for
 * STOP. Only the START path is new, because the web flow has no equivalent.
 */

export interface RevokedChannelOwner {
  userId: string;
  familyId: string;
}

/**
 * The family behind a number whose channel was revoked (a previous STOP). Looked up by
 * the blind index like every other number lookup — the raw value is never stored.
 * Newest first: a recycled number's most recent owner is the one who is texting now.
 */
export async function findRevokedChannelOwner(
  database: Database,
  phoneE164: string,
): Promise<RevokedChannelOwner | null> {
  const [row] = await database
    .select({
      userId: schema.parentChannels.userId,
      familyId: schema.parentChannels.familyId,
      revokedAt: schema.parentChannels.revokedAt,
    })
    .from(schema.parentChannels)
    .where(
      and(
        eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(phoneE164)),
        isNotNull(schema.parentChannels.revokedAt),
      ),
    )
    .orderBy(desc(schema.parentChannels.createdAt))
    .limit(1);
  // Defense in depth, mirroring resolveVerifiedChannelByPhone: only ever hand back a
  // genuinely REVOKED row.
  if (!row || row.revokedAt === null) return null;
  return { userId: row.userId, familyId: row.familyId };
}

/**
 * The family a START may actually re-enter: the revoked row's owner, ONLY while they
 * still hold a seat in that family.
 *
 * Two questions were being answered by one row. "Is this number unsubscribed?" is
 * number-keyed and membership-blind, and {@link findRevokedChannelOwner} must stay that
 * way — every proactive sender reads it to decide whom NOT to text. "Which household
 * does this number re-enter?" is a claim on a family, and the revoked row stopped
 * carrying that claim the moment departure took the seat (VIL-355): it kept naming a
 * household the person had left, so START re-enrolled them into it, with an active
 * channel and a granted consent, minutes after Hale promised to stop texting them about
 * that family. The keyword is express consent to be TEXTED; it is not a way back in.
 *
 * No seat, no re-enrolment: the number is a stranger and takes the fresh-intake door.
 *
 * Nor for a number, or a person, with a live channel: a start from someone Hale already
 * texts is a text like any other, and the number may be someone else's by now. Nor for a
 * start not sent after every stop: Linq delivers a text again for hours, and the last word
 * stands. A text that was read as a stop is not sent after itself.
 */
export async function findReenrollableChannelOwner(
  database: Database,
  phoneE164: string,
  sentAt: Date,
): Promise<RevokedChannelOwner | null> {
  const owner = await findRevokedChannelOwner(database, phoneE164);
  if (!owner) return null;
  const { userId, familyId } = owner;
  const [seat] = await database
    .select({ userId: schema.familyMembers.userId })
    .from(schema.familyMembers)
    .where(
      and(eq(schema.familyMembers.familyId, familyId), eq(schema.familyMembers.userId, userId)),
    )
    .limit(1);
  if (!seat) return null;
  const ofNumber = eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(phoneE164));
  const ofPerson = and(
    eq(schema.parentChannels.userId, userId),
    eq(schema.parentChannels.kind, 'sms'),
  );
  const channels = await database
    .select({ revokedAt: schema.parentChannels.revokedAt })
    .from(schema.parentChannels)
    .where(or(ofNumber, ofPerson));
  if (channels.some(({ revokedAt }) => revokedAt === null || revokedAt >= sentAt)) return null;
  const ledger = await database
    .select({ granted: schema.consentRecords.granted, evidence: schema.consentRecords.evidence })
    .from(schema.consentRecords)
    .where(
      and(
        eq(schema.consentRecords.userId, userId),
        eq(schema.consentRecords.consentType, 'sms_service_messages'),
      ),
    );
  const stoppedAgain = ledger.some(
    (row) => !row.granted && stopSentAt(row.evidence) >= sentAt.getTime(),
  );
  return stoppedAgain ? null : owner;
}

/** On the consent of every re-enrolment {@link reenrolOnStart} writes. */
const START_INTERPRETATION = 'CASL START keyword sent from the number itself';

/** When the stop of {@link recordStopAgain}'s row was sent. Zero for any other row. */
function stopSentAt(evidence: unknown): number {
  const sentAt = (evidence as { stopSentAt?: unknown } | null)?.stopSentAt;
  return typeof sentAt === 'string' ? Date.parse(sentAt) : 0;
}

/** A stop and a start of one number, one after the other: each sees what the other wrote.
 * The consent rows written after it are dated with the clock and not with the transaction,
 * which began before the wait. */
async function lockNumber(tx: Database, phoneE164: string): Promise<void> {
  const key = `sms_opt_out:${phoneBlindIndex(phoneE164)}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
}

/**
 * A stop from a number with no channel to revoke. One that a start wrote meanwhile is
 * revoked, and its owner returned. Otherwise the ledger says when the stop was sent, or
 * nothing would, and a start from before it could undo it. That row is only for a number a
 * start could re-enrol: a withdrawal must never be the last word on someone who is texted
 * on another number.
 */
export async function recordStopAgain(
  database: Database,
  input: { phoneE164: string; sentAt: Date },
  now: Date,
): Promise<RevokedChannelOwner | null> {
  return database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await lockNumber(tx, input.phoneE164);
    const live = await resolveVerifiedChannelByPhone(tx, input.phoneE164);
    if (live) {
      const restarted = { userId: live.userId, familyId: live.familyId };
      await revokeSmsChannel(tx, restarted, { now });
      return restarted;
    }
    const owner = await findReenrollableChannelOwner(tx, input.phoneE164, input.sentAt);
    if (!owner) return null;
    const [consent] = await tx
      .insert(schema.consentRecords)
      .values({
        ...owner,
        consentType: 'sms_service_messages',
        granted: false,
        consentScope: SMS_CONSENT_SCOPE,
        policyVersion: POLICY_VERSION,
        grantedAt: sql`clock_timestamp()`,
        evidence: { stopSentAt: input.sentAt.toISOString() },
      })
      .returning({ id: schema.consentRecords.id });
    if (!consent) throw new Error('recordStopAgain: consent insert returned no row');
    await tx.insert(schema.auditLog).values({
      familyId: owner.familyId,
      actor: owner.userId,
      actionTaken: 'channel_sms_revoked',
      targetTable: 'consent_records',
      targetId: consent.id,
      after: { revoked: true },
    });
    return null;
  });
}

/**
 * The channel this start wrote: the one verified at the moment it was claimed, on a consent
 * given by a start. An onboarding turn stamps its claim and its channel alike, and is not ours
 * to finish.
 */
export async function findRestartedChannel(
  database: Database,
  phoneE164: string,
  claimedAt: Date,
): Promise<(RevokedChannelOwner & { revokedAt: Date | null }) | null> {
  const written = await database
    .select({
      userId: schema.parentChannels.userId,
      familyId: schema.parentChannels.familyId,
      revokedAt: schema.parentChannels.revokedAt,
      consentRecordId: schema.parentChannels.consentRecordId,
    })
    .from(schema.parentChannels)
    .where(
      and(
        eq(schema.parentChannels.phoneE164Hash, phoneBlindIndex(phoneE164)),
        eq(schema.parentChannels.verifiedAt, claimedAt),
      ),
    );
  const channel = written.find((row) => row.revokedAt === null) ?? written[0];
  if (!channel?.consentRecordId) return null;
  const [consent] = await database
    .select({ evidence: schema.consentRecords.evidence })
    .from(schema.consentRecords)
    .where(eq(schema.consentRecords.id, channel.consentRecordId));
  const evidence = consent?.evidence as { interpretation?: unknown } | null | undefined;
  return evidence?.interpretation === START_INTERPRETATION ? channel : null;
}

/**
 * Re-enrol a number after a STOP, on the parent's own START.
 *
 * The keyword IS the express consent, and it is the strongest kind we can get: the
 * parent typed the word themselves, from the number in question, unprompted. So the
 * new consent row carries the verbatim keyword as its evidence rather than asserting
 * that consent was "restored". A fresh parent_channels row is inserted (never an
 * un-revoke of the old one) so the revoked row survives as the record that they were
 * once unsubscribed — history that CASL disputes turn on.
 *
 * Nothing is written for a number that may not be re-enrolled, or for a text that has its
 * claim. The claim is in the same transaction, so there is none without the re-enrolment
 * it stands for.
 */
export async function reenrolOnStart(
  database: Database,
  input: { phoneE164: string; verbatimReply: string; providerMessageId: string; sentAt: Date },
  now: Date,
): Promise<void> {
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await lockNumber(tx, input.phoneE164);
    const owner = await findReenrollableChannelOwner(tx, input.phoneE164, input.sentAt);
    if (!owner) return;
    if (!(await insertIntakeTurnClaim(tx, input.providerMessageId, now))) return;
    const [consent] = await tx
      .insert(schema.consentRecords)
      .values({
        userId: owner.userId,
        familyId: owner.familyId,
        consentType: 'sms_service_messages',
        granted: true,
        consentScope: SMS_CONSENT_SCOPE,
        policyVersion: POLICY_VERSION,
        grantedAt: sql`clock_timestamp()`,
        evidence: {
          verbatimReply: input.verbatimReply,
          interpretation: START_INTERPRETATION,
        },
      })
      .returning({ id: schema.consentRecords.id });
    const consentId = consent?.id;
    if (!consentId) {
      throw new Error('reenrolOnStart: consent insert returned no row');
    }

    const [channel] = await tx
      .insert(schema.parentChannels)
      .values({
        userId: owner.userId,
        familyId: owner.familyId,
        kind: 'sms',
        phoneE164Encrypted: encryptString(input.phoneE164),
        phoneE164Hash: phoneBlindIndex(input.phoneE164),
        verifiedAt: now,
        consentRecordId: consentId,
      })
      .returning({ id: schema.parentChannels.id });
    const channelId = channel?.id;
    if (!channelId) {
      throw new Error('reenrolOnStart: parent_channels insert returned no row');
    }

    // A STOPped number can be invited by another household, and that invite would
    // outrank the channel just written. Closed in this transaction; see
    // supersedeOpenInviteOnEnrollment for the invariant.
    await supersedeOpenInviteOnEnrollment(tx, {
      phoneE164: input.phoneE164,
      via: 'casl_start',
      now,
    });

    await tx.insert(schema.auditLog).values({
      familyId: owner.familyId,
      actor: owner.userId,
      actionTaken: 'channel_sms_enrolled',
      targetTable: 'parent_channels',
      targetId: channelId,
      after: {
        kind: 'sms',
        maskedPhone: maskPhoneE164(input.phoneE164),
        verification: 'casl_start_keyword',
      },
    });
  });
}
