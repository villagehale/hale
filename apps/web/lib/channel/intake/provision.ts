import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { and, eq, isNull } from 'drizzle-orm';
import { ensureAccount } from '~/lib/account-lock';
import { noteFamilySignedUp, noteMessage } from '~/lib/analytics/product-hooks';
import { supersedeOpenInviteOnEnrollment } from '~/lib/channel/caregiver/invites';
import type { ReplyLanguage } from '~/lib/channel/language';
import { HALE_CONTACT_FIRST_NAME, haleContactCardDay } from '~/lib/channel/linq/contact-card';
import { linqChatAuditKey } from '~/lib/channel/linq/family-audit';
import { resolveReferrerFamilyId } from '~/lib/channel/referral/attribution';
import { maskPhoneE164 } from '~/lib/channels/phone';
import { POLICY_VERSION } from '~/lib/consent';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TimezoneSource, zoneForNewFamily } from '../family-tz';
import { acceptCalendarDate } from './calendar-date';
import { deriveDateOfBirth, intakeFamilyName } from './derive';
import type { AgePrecision } from './extract';
import { LIFETIME_FAMILY_SOURCE_CODES } from './promo';
import {
  type LinqContactCardClaim,
  type TranscriptEntry,
  linqContactCardClaimHeld,
} from './session';
import type { IntakeLocation } from './stated-place';

/**
 * VIL-237 · M2 — provisioning a family from a text conversation. Mirrors
 * completeOnboarding's ONE-TRANSACTION discipline: the user, the family, the
 * children (their PII), the verified channel, the CASL consent, and the audit rows
 * commit together or not at all, so a crash can never leave a child's data in the
 * database without the consent row that authorises holding it (rule #1, rule #6).
 *
 * What differs from the web path, and why:
 *
 * - `users.email` is NULL. There is no address — the phone number IS the account.
 * - `external_auth_id` is `sms:<blind-index>`. The raw number appears NOWHERE in
 *   plaintext: not in the identity column, not in the audit rows (which carry only the
 *   masked form), not in logs. The hash is the same keyed blind index parent_channels
 *   resolves inbound `From` against, so the account and the channel agree by
 *   construction.
 * - `verified_at` is set immediately, WITHOUT an OTP. The web flow texts a code to
 *   prove the person typing owns the number; here the message ORIGINATED from the
 *   number — possession is proven by the fact of the inbound itself, which is strictly
 *   stronger evidence than echoing back a code we just sent. Sending an OTP would be
 *   asking someone to prove they hold the phone they are texting us from.
 * - Children carry `dob_precision = 'derived'` when the parent gave an age, and
 *   `'exact'` when they named a calendar day (VIL-531).
 */

const CHANNEL_KIND = 'sms';
/** The CASL basis recorded on the channel consent: the parent texted US first. */
export const INTAKE_CONSENT_SCOPE = 'sms_intake_origination';

/**
 * Where the family is, as established during intake — the same shape whichever of the
 * three routes established it: a full Canadian postal code, a bare FSA (D2), or a QR
 * venue whose OWN coarse area we know, or a city the parent named in the US or
 * Canada. A city whose areas do not share one zone has a null timezone: the
 * user keeps the column default, which means the clock was never set.
 */
export type { IntakeLocation };

/**
 * A child provisioning is allowed to write. The age is NON-NULL, and that is the
 * point: the caller has to have an age before it can build one of these, so there is
 * no branch in here that could invent a date for a child we were never told the age
 * of. The gate lives in the state machine (`withKnownAges`), and the type is what
 * keeps it from being forgotten.
 */
export interface ProvisionChild {
  name: string | null;
  ageMonths: number;
  agePrecision: AgePrecision;
  /** Calendar day YYYY-MM-DD when the parent named a birth date (VIL-531). */
  dateOfBirth?: string | null;
}

export interface ProvisionInput {
  phoneE164: string;
  phoneHash: string;
  children: readonly ProvisionChild[];
  /**
   * Null when the parent declined to give a place. The family row then holds no
   * country, code or area, and the user keeps the column's zone default: nothing is
   * guessed from the phone number.
   */
  location: IntakeLocation | null;
  sourceCode: string | null;
  /** The parent's first message, stored as the consent's evidence. */
  firstMessage: string;
  transcript: readonly TranscriptEntry[];
  now: Date;
  /** The kids-and-postal text's language. Receipts later have no sentence to read. */
  language?: ReplyLanguage | null;
  /**
   * A Name and Photo share that already happened, before this channel existed.
   * A held claim is stamped onto the new parent_channels row so a later turn
   * does not share the card again. An `unreachable` record is the failed
   * setup: it is audited and does not stamp the row, so a later turn can
   * still share. Null when the first outbound has not tried.
   */
  linqContactCardClaim?: LinqContactCardClaim | null;
}

export interface ProvisionResult {
  familyId: string;
  userId: string;
  channelId: string;
}

/**
 * The users row for this number, created if absent. Local rather than
 * `ensureUserRow` because that path requires an email address to mirror and maps a
 * duplicate address to EmailInUseError — neither of which exists here.
 */
async function ensureIntakeUser(
  tx: Database,
  externalAuthId: string,
  timezone: string | null,
  resolved: { zone: string; source: TimezoneSource } | null,
): Promise<string> {
  const userId = await ensureAccount(tx, {
    externalAuthId,
    email: null,
    name: null,
    ...(timezone ? { timezone } : {}),
    ...(resolved ? { resolvedTimezone: resolved.zone, timezoneSource: resolved.source } : {}),
  });
  // A row created before this place was known still has the column default.
  // The postal code is the source of the zone, so the signup write wins.
  // An inferred zone stays on resolved_timezone. The legacy column is written
  // only when the place itself named one zone, so a dark flag still reads UTC.
  if (timezone || resolved) {
    await tx
      .update(schema.users)
      .set({
        ...(timezone ? { timezone } : {}),
        ...(resolved ? { resolvedTimezone: resolved.zone, timezoneSource: resolved.source } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.users.externalAuthId, externalAuthId));
  }
  return userId;
}

/**
 * An active SMS channel already held by this user or this number. Intake
 * creates the row once; a later turn that retries after a post-commit throw
 * (VIL-532) must reuse it instead of inserting a second (user, kind) row.
 */
async function existingActiveSmsChannel(
  tx: Database,
  keys: { userId: string; phoneHash: string },
): Promise<ProvisionResult | null> {
  const columns = {
    id: schema.parentChannels.id,
    familyId: schema.parentChannels.familyId,
    userId: schema.parentChannels.userId,
  };
  const linked = (
    row: { id: string; familyId: string; userId: string } | undefined,
  ): ProvisionResult | null => {
    if (!row?.id || !row.familyId || !row.userId) return null;
    return { familyId: row.familyId, userId: row.userId, channelId: row.id };
  };

  const [byUser] = await tx
    .select(columns)
    .from(schema.parentChannels)
    .where(
      and(
        eq(schema.parentChannels.userId, keys.userId),
        eq(schema.parentChannels.kind, CHANNEL_KIND),
        isNull(schema.parentChannels.revokedAt),
      ),
    )
    .limit(1);
  const fromUser = linked(byUser);
  if (fromUser) return fromUser;

  const [byPhone] = await tx
    .select(columns)
    .from(schema.parentChannels)
    .where(
      and(
        eq(schema.parentChannels.phoneE164Hash, keys.phoneHash),
        isNull(schema.parentChannels.revokedAt),
      ),
    )
    .limit(1);
  return linked(byPhone);
}

/**
 * VIL-763 · store a name only when the parent gave one.
 *
 * Off unless `STATED_CHILD_NAME_ENABLED` is exactly `true`. Off keeps the previous
 * stand-in so a dark flag does not change a row written today. On, a missing name
 * is null. Callers must not invent a name to pass in: this only trims what they
 * already read out of the parent's words.
 */
export function childNameForStorage(name: string | null | undefined): string | null {
  const given = name?.trim() ?? '';
  const stated = given.length > 0 ? given : null;
  if (isEnabled('stated-child-name')) return stated;
  return stated ?? 'your child';
}

function childRowFromProvision(
  familyId: string,
  child: ProvisionChild,
  now: Date,
): {
  familyId: string;
  name: string | null;
  dateOfBirth: string;
  dobPrecision: 'exact' | 'derived';
} {
  const exact = child.dateOfBirth ? acceptCalendarDate(child.dateOfBirth) : null;
  return {
    familyId,
    name: childNameForStorage(child.name),
    dateOfBirth: exact ?? deriveDateOfBirth(child.ageMonths, child.agePrecision, now),
    dobPrecision: exact ? 'exact' : 'derived',
  };
}

/**
 * The household row for a number's first inbound, before any reply or offer.
 *
 * Children, the channel, and the CASL row still wait for provisioning: this
 * turn may not know a child or a place yet, and a crash must not store child
 * data without that consent. The later provision attaches to this family
 * instead of inserting a second one. No city is written.
 */
export async function openFamilyOnFirstText(
  database: Database,
  input: { phoneE164: string; sourceCode: string | null; firstMessage?: string },
): Promise<{ familyId: string; userId: string }> {
  const phoneHash = phoneBlindIndex(input.phoneE164);
  const externalAuthId = `sms:${phoneHash}`;
  const resolved = await zoneForNewFamily({ place: null, phone: input.phoneE164 });
  const lifetimeFamilyComp =
    input.sourceCode !== null && LIFETIME_FAMILY_SOURCE_CODES.has(input.sourceCode);

  return database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const userId = await ensureIntakeUser(tx, externalAuthId, null, resolved);
    const [membership] = await tx
      .select({ familyId: schema.familyMembers.familyId })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.userId, userId))
      .limit(1);
    if (membership?.familyId) return { familyId: membership.familyId, userId };

    const [family] = await tx
      .insert(schema.families)
      .values({
        displayName: intakeFamilyName([]),
        onboardingStage: 'sms_intake',
        primaryLanguage: 'en',
        ...(lifetimeFamilyComp ? { planTier: 'family' as const } : {}),
      })
      .returning({ id: schema.families.id });
    const familyId = family?.id;
    if (!familyId) throw new Error('openFamilyOnFirstText: families insert returned no row');
    await tx.insert(schema.familyMembers).values({ familyId, userId, role: 'primary_parent' });
    await tx.insert(schema.auditLog).values({
      familyId,
      actor: userId,
      actionTaken: 'intake_family_opened',
      targetTable: 'families',
      targetId: familyId,
    });
    // The channel is what lets a later text reach the conversation router (the hand-off
    // gate and the reply route both read it). A sign-up yes while intake is still open
    // is handed there, so the channel is written with the family. Same basis as
    // provisioning: the parent started the contact by texting Hale. Provisioning later
    // finds this row and does not write a second one.
    if (!(await existingActiveSmsChannel(tx, { userId, phoneHash }))) {
      const [consent] = await tx
        .insert(schema.consentRecords)
        .values({
          userId,
          familyId,
          consentType: 'sms_service_messages',
          granted: true,
          consentScope: INTAKE_CONSENT_SCOPE,
          policyVersion: POLICY_VERSION,
          evidence: {
            ...(input.firstMessage !== undefined ? { verbatimReply: input.firstMessage } : {}),
            interpretation: 'parent originated contact by texting Hale',
            sourceCode: input.sourceCode,
          },
        })
        .returning({ id: schema.consentRecords.id });
      await tx.insert(schema.parentChannels).values({
        userId,
        familyId,
        kind: CHANNEL_KIND,
        phoneE164Encrypted: encryptString(input.phoneE164),
        phoneE164Hash: phoneHash,
        verifiedAt: new Date(),
        consentRecordId: consent?.id ?? null,
      });
    }
    return { familyId, userId };
  });
}

export async function provisionFromIntake(
  database: Database,
  input: ProvisionInput,
): Promise<ProvisionResult> {
  const { phoneE164, phoneHash, location, now } = input;
  const externalAuthId = `sms:${phoneHash}`;

  // Resolved BEFORE the transaction and stamped into the audit row rather than
  // recomputed on demand, for one reason: the code is HMAC(family id) under a versioned
  // context label, so rotating that label would silently orphan every historical
  // attribution. Who referred whom is a fact about the moment of arrival; recording it
  // then is what makes it survive a key rotation, a code-shape change, or the referrer
  // exercising their right to erasure. Null for a QR venue, an untagged arrival, or a
  // tag that matches no family — all ordinary (see resolveReferrerFamilyId).
  const referredByFamilyId = await resolveReferrerFamilyId(database, input.sourceCode);

  // A comp poster (LIFETIME_FAMILY_SOURCE_CODES) grants the arriving family the Family
  // tier for life — set on the insert below and recorded in its own audit row.
  const lifetimeFamilyComp =
    input.sourceCode !== null && LIFETIME_FAMILY_SOURCE_CODES.has(input.sourceCode);

  const resolved = await zoneForNewFamily({
    place: location
      ? {
          timezone: location.timezone,
          countryCode: location.countryCode,
          postalCode: location.postalCode,
          areaCoarse: location.areaCoarse,
          city: location.city ?? null,
          province: location.province ?? null,
        }
      : null,
    phone: phoneE164,
  });

  const result = await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const userId = await ensureIntakeUser(tx, externalAuthId, location?.timezone ?? null, resolved);

    // VIL-532: a prior turn already wrote the channel and committed, then threw
    // before the session was linked. Retrying must not insert a second SMS row.
    const existing = await existingActiveSmsChannel(tx, { userId, phoneHash });
    // The first text now writes the channel with the family, before provisioning. Only a
    // channel whose family was already provisioned is the VIL-532 retry.
    let earlyChannel: ProvisionResult | null = null;
    if (existing) {
      const [provisioned] = await tx
        .select({ id: schema.auditLog.id })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.familyId, existing.familyId),
            eq(schema.auditLog.actionTaken, 'sms_intake_provisioned'),
          ),
        )
        .limit(1);
      if (provisioned) return existing;
      earlyChannel = existing;
    }

    // Ads new-visitor checkout creates the users+family rows before any channel.
    // The first inbound must attach here rather than mint a second household.
    const [membership] = await tx
      .select({ familyId: schema.familyMembers.familyId })
      .from(schema.familyMembers)
      .where(eq(schema.familyMembers.userId, userId))
      .limit(1);

    const reusedFamily = Boolean(membership?.familyId);
    let familyId = membership?.familyId ?? null;
    const familyPatch = {
      displayName: intakeFamilyName(input.children),
      // Provisioned into 'sms_intake'. The same request flips to 'sms_active'
      // once the live find is out and the implied watch is recorded. The stage
      // is what the sweeps select on, and it must not flip before that row.
      onboardingStage: 'sms_intake' as const,
      primaryLanguage: input.language && input.language.length > 0 ? input.language : 'en',
      ...(location
        ? {
            country: location.country,
            countryCode: location.countryCode,
            postalCode: location.postalCode,
            areaCoarse: location.areaCoarse,
            ...(location.city ? { city: location.city } : {}),
            ...(location.province ? { province: location.province } : {}),
          }
        : {}),
    };
    if (!familyId) {
      const [family] = await tx
        .insert(schema.families)
        .values({
          ...familyPatch,
          ...(lifetimeFamilyComp ? { planTier: 'family' as const } : {}),
        })
        .returning({ id: schema.families.id });
      familyId = family?.id ?? null;
      if (!familyId) {
        throw new Error('provisionFromIntake: families insert returned no row');
      }

      await tx.insert(schema.familyMembers).values({ familyId, userId, role: 'primary_parent' });
    } else {
      // Do not overwrite plan_tier — a founding checkout may already have set Plus.
      await tx.update(schema.families).set(familyPatch).where(eq(schema.families.id, familyId));
    }

    // The loop's exchange channel for a parent who arrived by TEXT is text. Without a
    // row the loop falls back to its documented default of 'email', and this parent has
    // no email address (see the module note) — so the default would address the loop to
    // a column that is NULL by construction. Everything else stays on the table's own
    // defaults, which are the same ones a web parent gets.
    await tx
      .insert(schema.loopPrefs)
      .values({ userId, loopChannel: 'sms' })
      .onConflictDoNothing({ target: schema.loopPrefs.userId });

    const childRows = input.children.map((child) => childRowFromProvision(familyId, child, now));
    if (childRows.length > 0) {
      await tx.insert(schema.children).values(childRows);
    }

    // The CASL record for the channel itself. `evidence` carries the parent's own
    // first message: the basis is that THEY initiated contact, so the artifact has to
    // hold the message that did it, not just an assertion that one existed.
    const [consent] = await tx
      .insert(schema.consentRecords)
      .values({
        userId,
        familyId,
        consentType: 'sms_service_messages',
        granted: true,
        consentScope: INTAKE_CONSENT_SCOPE,
        policyVersion: POLICY_VERSION,
        evidence: {
          verbatimReply: input.firstMessage,
          interpretation: 'parent originated contact by texting Hale',
          sourceCode: input.sourceCode,
        },
      })
      .returning({ id: schema.consentRecords.id });
    const consentId = consent?.id;
    if (!consentId) {
      throw new Error('provisionFromIntake: consent insert returned no row');
    }

    // The channel the first text wrote already carries this number's consent row.
    const [channel] =
      earlyChannel && earlyChannel.familyId === familyId
        ? [{ id: earlyChannel.channelId }]
        : await tx
            .insert(schema.parentChannels)
            .values({
              userId,
              familyId,
              kind: CHANNEL_KIND,
              phoneE164Encrypted: encryptString(phoneE164),
              phoneE164Hash: phoneHash,
              verifiedAt: now,
              consentRecordId: consentId,
              ...(input.linqContactCardClaim && linqContactCardClaimHeld(input.linqContactCardClaim)
                ? { linqContactCardSharedAt: new Date(input.linqContactCardClaim.at) }
                : {}),
            })
            .returning({ id: schema.parentChannels.id });
    const channelId = channel?.id;
    if (!channelId) {
      throw new Error('provisionFromIntake: parent_channels insert returned no row');
    }

    // A caregiver invite in flight on this same number is closed HERE, inside the
    // transaction that enrols it, because the two rows describe one phone and only one
    // of them can be true. An invite is opened against a number that has no channel —
    // which is also what a stranger part-way through their own intake looks like — and
    // an invite left armed OUTRANKS the channel just written (the machine reads invites
    // before channels, by design), so a crash between the enrolment and the closure
    // would leave a parent whose every message is answered with a caregiver's yes/no
    // question, and whose "yes" tries to enrol their number a second time.
    await supersedeOpenInviteOnEnrollment(tx, { phoneE164, via: 'sms_intake', now });

    // The intake transcript, replayed now that there is a family for it to belong to.
    // channel_messages.family_id / parent_user_id are NOT NULL, so these rows could
    // not have been written as the conversation happened; until this moment the
    // record lived encrypted on the intake session.
    //
    // The replayed status is what we KNOW, which is less than it looks. An inbound is
    // 'delivered' because we are holding it. An outbound is only 'queued': it was handed
    // to the provider, and any receipt that came back while the family did not yet exist
    // resolved `unknown_message` and could not be applied to a row that wasn't there.
    // Writing 'sent' asserted carrier acceptance nobody ever observed — and 'sent' is one
    // of the statuses the funnel scoreboard counts as having reached the parent, so a
    // carrier filtering every greeting read as a carrier delivering every greeting. Late
    // receipts still land: 'queued' is overwritable by sent/delivered/failed alike.
    const ledgers = await tx
      .select({ providerMessageId: schema.channelMessages.providerMessageId })
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, familyId));
    const alreadyLedged = new Set(
      ledgers
        .map((row) => row.providerMessageId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    for (const entry of input.transcript) {
      // The first text already opened the family, so its inbound is on the ledger.
      // Replaying it would violate the provider-id unique index and roll the kids back.
      if (entry.providerId && alreadyLedged.has(entry.providerId)) continue;
      await tx.insert(schema.channelMessages).values({
        familyId,
        parentUserId: userId,
        channel: entry.channel === 'imessage' ? 'imessage' : CHANNEL_KIND,
        direction: entry.direction,
        category: 'intake',
        providerMessageId: entry.providerId,
        providerChatId: entry.channel === 'imessage' ? (entry.chatId ?? null) : null,
        inGroup: entry.direction === 'in' ? (entry.inGroup ?? null) : null,
        status:
          entry.direction === 'in' ? 'delivered' : entry.channel === 'imessage' ? 'sent' : 'queued',
        // Verbatim bodies are stored for INBOUND only, matching the ledger's rule:
        // an outbound is reconstructable from the copy module, and storing rendered
        // child data is a liability (rule #1).
        body: entry.direction === 'in' ? entry.body : null,
        sentAt: new Date(entry.at),
        // Born marked: the machine already answered these turns as they happened.
        // The reconciler re-drives unmarked inbound rows to C1, and a replayed
        // onboarding text is a parent answered twice, out of context.
        handedOffAt: entry.direction === 'in' ? now : null,
      });
      noteMessage({
        direction: entry.direction,
        familyId,
        channel: entry.channel === 'imessage' ? 'imessage' : CHANNEL_KIND,
        isGroup: entry.inGroup,
        chatId: entry.chatId,
      });
    }

    await tx.insert(schema.auditLog).values([
      ...(reusedFamily
        ? []
        : [
            {
              familyId,
              actor: userId,
              actionTaken: 'family_created',
              targetTable: 'families',
              targetId: familyId,
            },
          ]),
      {
        familyId,
        actor: userId,
        actionTaken: 'sms_intake_provisioned',
        targetTable: 'families',
        targetId: familyId,
        after: {
          childCount: childRows.length,
          areaCoarse: location?.areaCoarse ?? null,
          sourceCode: input.sourceCode,
          referredByFamilyId,
          maskedPhone: maskPhoneE164(phoneE164),
        },
      },
      {
        familyId,
        actor: userId,
        actionTaken: 'channel_sms_enrolled',
        targetTable: 'parent_channels',
        targetId: channelId,
        after: {
          kind: CHANNEL_KIND,
          maskedPhone: maskPhoneE164(phoneE164),
          verification: 'inbound_origination',
        },
      },
      ...(lifetimeFamilyComp && !reusedFamily
        ? [
            {
              familyId,
              actor: userId,
              actionTaken: 'family_plan_comped',
              targetTable: 'families',
              targetId: familyId,
              before: { planTier: 'free' as const },
              after: { planTier: 'family' as const, source: input.sourceCode, lifetime: true },
            },
          ]
        : []),
      // The share itself was before this family existed, so audit_log could not
      // hold it then (family_id is required). The session claim is that record;
      // this row is the same action, written once the family is real.
      ...(input.linqContactCardClaim
        ? [
            {
              familyId,
              actor: userId,
              actionTaken: 'linq_contact_card_shared',
              targetTable: 'parent_channels',
              targetId: channelId,
              occurredAt: new Date(input.linqContactCardClaim.at),
              after: {
                ...(input.linqContactCardClaim.chatId
                  ? linqChatAuditKey(input.linqContactCardClaim.chatId)
                  : {}),
                sharedOn: haleContactCardDay(new Date(input.linqContactCardClaim.at)),
                ...(input.linqContactCardClaim.outcome === 'shared'
                  ? { outcome: 'shared', firstName: HALE_CONTACT_FIRST_NAME }
                  : input.linqContactCardClaim.outcome === 'share_refused'
                    ? {
                        outcome: 'share_refused',
                        code: input.linqContactCardClaim.code ?? 'unknown',
                      }
                    : {
                        outcome: 'unreachable',
                        code: input.linqContactCardClaim.code ?? 'unreachable',
                        ...(input.linqContactCardClaim.attempts
                          ? { attempts: input.linqContactCardClaim.attempts }
                          : {}),
                      }),
              },
            },
          ]
        : []),
    ]);

    return { familyId, userId, channelId };
  });
  noteFamilySignedUp({ familyId: result.familyId });
  return result;
}
