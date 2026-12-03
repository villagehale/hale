import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { smsNumberOf } from '../billing/new-visitor-join.js';
import { stripDepartedPayerNotices } from '../billing/notices/retention.js';
import { POLICY_VERSION } from '../consent.js';
import { type OpsPagerOutcome, pageOps } from '../monitoring/failure-page.js';
import type { RateLimitRoute } from '../rate-limit/config.js';
import {
  type PortalLoginWait,
  emptyPortalLoginWait,
  notePortalLoginWait,
  pagePortalLogins,
  releasePortalLogins,
  remoteProfileDeleterFromEnv,
} from '../signup/browser-use/vault.js';
import {
  IDENTITY_COLUMNS,
  NO_IDENTITY,
  countStranded,
  dropAgedStranded,
  forgetSettled,
  forgetStranded,
  holdsIdentity,
  lockPerson,
  strandedUserIds,
} from './stranded-people.js';

/**
 * VIL-355 follow-up · the account that outlived every household it belonged to.
 *
 * `runDeletionSweep` erases FAMILIES and lets the FK cascade do the rest, which is right
 * for everything keyed on a family and covers nothing that is not. A `users` row is not:
 * it has no family FK at all. So a co-parent who left, a caregiver whose grant was
 * revoked and a parent whose household was erased all ended in the same place — a row
 * nothing would ever remove, holding a name, an address, a sign-in secret and, in the
 * case this exists for, a LIVE verified phone channel that no household stands behind.
 * `departCoParent` names this gap in its own header; this is the change it points at.
 *
 * THE ERASED HOUSEHOLD CANNOT BE FOUND FROM ITS CHANNELS, and that is why {@link
 * selectOrphanedUsers} reads `stranded_people` too. `parent_channels` cascades from
 * `families`, so by the time a family erasure has committed, the channel row that is
 * this sweep's evidence somebody HELD one is gone with it and the ex-parent is invisible
 * — invisible with their name, their address and their sign-in identity intact, which is
 * the PIPEDA right-to-erasure gap, not a tidiness one. `runDeletionSweep` writes those
 * people down in the transaction of the DELETE (stranded-people.ts), and they are tried
 * on every run until they are closed. Nothing else may write them, because "had a channel
 * once" is a fact only the caller who watched it disappear can vouch for.
 *
 * WHAT IT DOES, AND WHAT IT DELIBERATELY DOES NOT. It closes every door and empties
 * every user-scoped table, then ANONYMISES the users row rather than deleting it. The
 * deletion is the tempting version and it is wrong: `parent_channels` cascades from
 * `users`, and that row's encrypted number is the evidence of express consent CASL
 * requires be producible for three years after it ends. Deleting the person would
 * destroy the only proof that the message Hale sent them was lawful.
 *
 * WHO IT CAN REACH, and why a brand-new signup cannot be one of them: the subject has to
 * HAVE HELD a channel. "No seat" alone would match every account between sign-up and
 * creating a family. There is no race with provisioning either — `provisionFromIntake`
 * and `acceptInvite` both write the seat and the channel in ONE transaction, so a
 * half-built member never exists to be seen.
 *
 * WHO IT KEEPS ({@link ORPHAN_KEEP_REASONS}). Someone with no seat can still be on their
 * way to one: onboarding again, checking out, holding a paid plan nobody has bound, or
 * texting a line that has not answered them. What this sweep takes cannot be given back,
 * so every such fact keeps them, and a person whose facts cannot be read is not closed.
 * Each person is read once at selection and again, with their row locked, inside the
 * transaction that would close them.
 *
 * WHOSE FACT IT IS. A number changes hands, and what its next holder does on it says
 * nothing about the last one. A fact on a number counts only if it is older than the time
 * the person let that number go, or names their account ({@link reasonToKeep}).
 *
 * ONE PERSON'S ERROR IS THEIRS ALONE. It is counted (`failed`), logged by its name, and
 * answered to the cron, which pages #ops and reads the hour as failed; the person stays
 * selectable and is tried again, and everyone after them is still read and closed.
 *
 * IT IS OBSERVE-ONLY UNTIL IT IS ARMED ({@link orphanUserSweepEnabled}). Every other
 * sweep in this product can be wrong for an hour; this one cannot be wrong at all, and
 * its FIRST tick is its largest — every co-parent who ever departed and every caregiver
 * whose grant was revoked, all at once. So off by default it selects and counts exactly
 * what it would close and writes nothing, and the number is in the summary and the log.
 *
 * IT NEEDS NO DONE-MARKER COLUMN. The work it does is exactly what makes a row stop
 * matching {@link selectOrphanedUsers}: no live channel, no identity, no user-scoped
 * rows. A second pass is a no-op because there is nothing left to do, not because a flag
 * says so — which is also the only definition of "finished" that stays true if a pass
 * dies halfway through.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long an account has to have been left alone before this sweep may close it, counted
 * from the newest of: the account, its channels (made, verified or revoked) and the codes
 * it asked for. A month, so a departure or a revoked grant that was a mistake can be put
 * right, and so nobody is closed on the tick that first sees them.
 */
export const ORPHAN_MIN_AGE_MS = 30 * DAY_MS;

/**
 * How long a checkout keeps its person after it was paid, bound, ended or sent a code. A
 * month is one monthly charge: a refund, a dispute or a second try falls inside it.
 */
export const ORPHAN_CHECKOUT_WINDOW_MS = 30 * DAY_MS;

/**
 * How long a text from their number keeps someone, whatever came of it. VIL-777's ignored
 * inbounds store no row of their own (the reason goes to the log and the counter), so the
 * text is read off the number's intake limiter row, which stands until that number texts
 * again. The same month as the floor: a text is a sign of life like any other.
 */
export const ORPHAN_TEXT_WINDOW_MS = 30 * DAY_MS;

/** The intake limiter's route (intake/machine.ts), keyed by the number's blind index. */
const INTAKE_LIMITER_ROUTE: RateLimitRoute = 'sms-inbound';

/** Why a seatless account is left as it is. One per person, the first that holds. */
export const ORPHAN_KEEP_REASONS = [
  'seated',
  'account_unread',
  'open_intake',
  'unbound_purchase',
  'unread_text',
  'recent_checkout',
  'recent_text',
  'too_new',
] as const;
export type OrphanKeepReason = (typeof ORPHAN_KEEP_REASONS)[number];

export interface OrphanSweepSummary {
  /** People whose last doors were closed on this run. */
  swept: number;
  /** Live SMS channels revoked — the ones a household no longer stands behind. */
  channelsRevoked: number;
  /** `granted=false` rows appended, one per messaging scope still standing. */
  consentWithdrawn: number;
  /** Rows removed from the four tables that hang off `users.id` alone. */
  scopedRowsDeleted: number;
  /** `users` rows stripped of name, address and sign-in identity. */
  identitiesAnonymised: number;
  /** Their finished billing notices that lost their amounts and Stripe ids. The notice is
   * keyed on a family that stands, so no cascade reaches it. */
  billingNoticesStripped: number;
  /**
   * How many of `swept` left NO audit row, because the only household they belonged to
   * was erased.
   *
   * `audit_log.family_id` is NOT NULL and cascades from `families`, so for these people
   * there is no row that can outlive the erasure — a row written under the doomed family
   * a millisecond before the DELETE would be removed by the same cascade that hid them.
   * Rather than write a row that deletes itself, or park one under some other household
   * they never belonged to, the count is reported and the cron logs it (counts only, no
   * ids — rule #1), which is the convention `runDeletionSweep` already keeps for the
   * family erasure's own execution. Named and never folded into `swept` (rule #11): a
   * person erased with no trail is a different fact from one erased with one.
   */
  sweptWithoutTrail: number;
  /**
   * Accounts this run WOULD have closed and did not, because the sweep is observe-only.
   *
   * The OFF state's whole output, and the reason it is a count rather than a silence:
   * `swept: 0` on its own reads identically to "there was nothing to do", which is the
   * one thing the founder needs to be able to tell apart before arming this.
   */
  observedOnly: number;
  /**
   * `email_opt_outs` rows this run left standing, for the people it swept.
   *
   * A kept thing, counted, on the discipline `departCoParent` set: a tally that reports
   * only what was destroyed lets a deliberate retention read as an oversight. See
   * {@link USER_SCOPED_TABLES}.
   */
  emailSuppressionRetained: number;
  /** Accounts left as they are, by reason. Never folded into `swept` or `observedOnly`. */
  kept: Record<OrphanKeepReason, number>;
  /** People whose facts could not be read or whose closing threw. Each is tried again. */
  failed: number;
  /** People an erasure stranded who are still not closed at the end of this run. */
  strandedWaiting: number;
  /** How many of those have waited longer than `STRANDED_WAIT_PAGE_MS`, and what paging #ops
   * about them did. `sweep_off`: nobody is closed while the flag is off, so nobody is late. */
  strandedOverdue: number;
  strandedPage: OpsPagerOutcome | 'nothing_to_page' | 'sweep_off';
  /** People kept because a portal login at Browser Use could not be deleted. The remote
   * profile goes before their session row, and they are not closed while it is still there. */
  portalLogins: PortalLoginWait;
}

function nobodyKept(): Record<OrphanKeepReason, number> {
  return {
    seated: 0,
    account_unread: 0,
    open_intake: 0,
    unbound_purchase: 0,
    unread_text: 0,
    recent_checkout: 0,
    recent_text: 0,
    too_new: 0,
  };
}

export function emptyOrphanSweepSummary(): OrphanSweepSummary {
  return {
    swept: 0,
    channelsRevoked: 0,
    consentWithdrawn: 0,
    scopedRowsDeleted: 0,
    identitiesAnonymised: 0,
    billingNoticesStripped: 0,
    sweptWithoutTrail: 0,
    observedOnly: 0,
    emailSuppressionRetained: 0,
    kept: nobodyKept(),
    failed: 0,
    strandedWaiting: 0,
    strandedOverdue: 0,
    strandedPage: 'nothing_to_page',
    portalLogins: emptyPortalLoginWait(),
  };
}

export const ORPHAN_USER_SWEEP_ENABLED_ENV = 'ORPHAN_USER_SWEEP_ENABLED';

/**
 * Whether the sweep may WRITE. Off by default, and off is the whole point.
 *
 * Everything this sweep does is irreversible — a name, an address and a sign-in identity
 * set to null — and its first production tick does not meet a handful of accounts, it
 * meets every co-parent who ever departed and every caregiver whose grant was revoked
 * since the product existed. So the default is observe-only: the candidates are selected
 * and counted exactly as they would be, the count is logged, and nothing is written, so
 * the founder can read one night's number before the first row changes.
 *
 * STRICT equality on the literal 'true', the house rule: `vercel env add` from a piped
 * `echo` stores a TRAILING NEWLINE, so a value that prints as `true` is really `'true\n'`
 * and a truthiness check reads that as ON.
 */
export function orphanUserSweepEnabled(): boolean {
  return isEnabled('orphan-user-sweep');
}

export interface OrphanedUser {
  userId: string;
  /** The household whose channel record they still hold — the audit row's home, because
   * `audit_log.family_id` is NOT NULL and a person with no seat has no other address in
   * the trail. Their newest channel's family, so a separated parent's row lands in the
   * household the evidence belongs to. NULL for the person whose only household was
   * erased: the cascade took the channel row and the trail's home with it, and the
   * sweep counts that case rather than inventing an address for it. */
  familyId: string | null;
}

/**
 * The tables keyed on `users.id` with no family column of their own — nothing a family
 * cascade will ever reach — whose rows this sweep DELETES. One list because every place
 * below has to agree about it.
 *
 * IT IS NOT EVERY USER-SCOPED TABLE, and the difference is the point. `email_opt_outs`
 * is keyed on `user_id` alone too, and it is KEPT: it is a suppression record, and the
 * only thing deleting one can ever do is make a future send lawful-looking that was not.
 * CASL's withdrawal of consent does not expire, so the row is evidence the unsubscribe
 * was honoured, in the same class as the revoked `parent_channels` row and the
 * `caregiver_invites` row that `departCoParent` keeps for the same reason. Named here
 * rather than absent (rule #11), and `emailSuppressionRetained` in the summary is what
 * says so out loud. `email_sends` is the sibling ledger and is kept on the same grounds.
 */
const USER_SCOPED_TABLES = [
  schema.channelSigninTokens,
  schema.phoneVerifications,
  schema.loopPrefs,
  schema.notificationPrefs,
] as const;

/**
 * Everyone with a channel record or a stranded row, no seat anywhere, and something still
 * open.
 *
 * Read wholesale and joined in memory rather than as three SQL anti-joins: the
 * populations are small (a household's parents), the predicate is the whole point of the
 * function, and one readable pass is worth more here than a query plan.
 */
export async function selectOrphanedUsers(database: Database): Promise<OrphanedUser[]> {
  const stranded = await strandedUserIds(database);
  const channels = (
    await database
      .select({
        userId: schema.parentChannels.userId,
        familyId: schema.parentChannels.familyId,
        revokedAt: schema.parentChannels.revokedAt,
        createdAt: schema.parentChannels.createdAt,
      })
      .from(schema.parentChannels)
  )
    .slice()
    // Newest first, so the first row a user contributes names the household their
    // channel evidence belongs to. Sorted here rather than in SQL because the whole
    // read is already in memory and the ordering is part of the predicate, not a plan.
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  if (channels.length === 0 && stranded.length === 0) return [];

  const seated = new Set(
    (await database.select({ userId: schema.familyMembers.userId }).from(schema.familyMembers)).map(
      (r) => r.userId,
    ),
  );

  const candidates = new Map<string, { familyId: string | null; liveChannel: boolean }>();
  // The stranded go in FIRST with no household, so a channel row in a household that
  // SURVIVED still wins the audit home below — a separated parent who lost one family
  // keeps their trail in the other.
  for (const userId of stranded) {
    if (seated.has(userId)) continue;
    candidates.set(userId, { familyId: null, liveChannel: false });
  }
  for (const row of channels) {
    if (seated.has(row.userId)) continue;
    const held = candidates.get(row.userId);
    if (!held || held.familyId === null) {
      candidates.set(row.userId, {
        familyId: row.familyId,
        liveChannel: held?.liveChannel ?? false,
      });
    }
    if (row.revokedAt === null) {
      const entry = candidates.get(row.userId);
      if (entry) entry.liveChannel = true;
    }
  }
  if (candidates.size === 0) return [];

  const identities = await database
    .select({ id: schema.users.id, account: IDENTITY_COLUMNS })
    .from(schema.users);
  const identified = new Set(
    identities.filter(({ account }) => holdsIdentity(account)).map(({ id }) => id),
  );

  const scoped = new Set<string>();
  for (const table of USER_SCOPED_TABLES) {
    for (const row of await database.select({ userId: table.userId }).from(table)) {
      scoped.add(row.userId);
    }
  }

  return [...candidates.entries()]
    .filter(([userId, c]) => c.liveChannel || identified.has(userId) || scoped.has(userId))
    .map(([userId, c]) => ({ userId, familyId: c.familyId }))
    .sort((a, b) => a.userId.localeCompare(b.userId));
}

/** When each number was let go: null while they hold it. */
type LetGo = ReadonlyMap<string, Date | null>;

/**
 * The person's numbers. A number on several records was let go at the newest, and not at all
 * while any of them is live. A sign-in number no record names went with the household that
 * was erased, and is held while none was.
 */
function numbersOf(
  channels: readonly { phoneHash: string; revokedAt: Date | null }[],
  stranded: readonly { phoneHash: string; letGoAt: Date; createdAt: Date }[],
  identity: string | null,
): LetGo {
  const letGo = new Map<string, Date | null>();
  const note = (hash: string, at: Date | null) => {
    const known = letGo.get(hash);
    if (known === null) return;
    if (known === undefined || at === null || at > known) letGo.set(hash, at);
  };
  for (const row of channels) note(row.phoneHash, row.revokedAt);
  for (const row of stranded) note(row.phoneHash, row.letGoAt);
  const hash = smsNumberOf(identity);
  if (hash !== null && !letGo.has(hash)) {
    const erasures = stranded.map((row) => row.createdAt.getTime());
    letGo.set(hash, erasures.length === 0 ? null : new Date(Math.max(...erasures)));
  }
  return letGo;
}

/** Whether something that happened on a number at this time is its person's. */
function happenedOnTheirs(letGo: LetGo, hash: string | null, at: Date | null): boolean {
  if (hash === null || at === null) return false;
  const until = letGo.get(hash);
  return until === null || (until !== undefined && at < until);
}

/**
 * Why this person must not be closed now, or null when nothing keeps them. Reads only, and
 * a read that throws is the caller's to count: nobody is closed on a fact nobody read.
 *
 * Someone an erasure stranded (no channel record left, so `familyId` is null) asked for this
 * and has waited out the household's own deletion grace, so the two waits and the checkout
 * window do not apply to them; what is still open does.
 */
async function reasonToKeep(
  database: Database,
  orphan: OrphanedUser,
  now: Date,
): Promise<OrphanKeepReason | null> {
  const { userId } = orphan;
  const [seat] = await database
    .select({ userId: schema.familyMembers.userId })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.userId, userId))
    .limit(1);
  if (seat) return 'seated';

  const [account] = await database
    .select({ externalAuthId: schema.users.externalAuthId, createdAt: schema.users.createdAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  const channels = await database
    .select({
      phoneHash: schema.parentChannels.phoneE164Hash,
      createdAt: schema.parentChannels.createdAt,
      verifiedAt: schema.parentChannels.verifiedAt,
      revokedAt: schema.parentChannels.revokedAt,
    })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.userId, userId));
  const stranded = await database
    .select({
      phoneHash: schema.strandedPeople.phoneHash,
      letGoAt: schema.strandedPeople.letGoAt,
      createdAt: schema.strandedPeople.createdAt,
    })
    .from(schema.strandedPeople)
    .where(eq(schema.strandedPeople.userId, userId));
  const letGo = numbersOf(channels, stranded, account?.externalAuthId ?? null);
  const hashes = [...letGo.keys()];
  // No row or no number: every fact below would read as absent rather than as unknown.
  if (!account || hashes.length === 0) return 'account_unread';
  const theirs = (hash: string | null, at: Date | null) => happenedOnTheirs(letGo, hash, at);

  const sessions = schema.smsIntakeSessions;
  const openIntakes = await database
    .select({
      userId: sessions.userId,
      phoneHash: sessions.phoneHash,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .where(
      and(
        isNull(sessions.closedAt),
        or(inArray(sessions.phoneHash, hashes), eq(sessions.userId, userId)),
      ),
    );

  const purchase = schema.pricingCheckoutPayments;
  const codes = (
    await database
      .select({
        sessionId: schema.pricingCheckoutCodes.stripeSessionId,
        phoneHash: schema.pricingCheckoutCodes.phoneE164Hash,
        createdAt: schema.pricingCheckoutCodes.createdAt,
      })
      .from(schema.pricingCheckoutCodes)
      .where(inArray(schema.pricingCheckoutCodes.phoneE164Hash, hashes))
  ).filter((row) => theirs(row.phoneHash, row.createdAt));
  const codeSessions = new Set(codes.map((row) => row.sessionId));
  const purchases = (
    await database
      .select({
        sessionId: purchase.stripeSessionId,
        phoneHash: purchase.phoneE164Hash,
        boundPhoneHash: purchase.boundPhoneE164Hash,
        createdAt: purchase.createdAt,
        boundAt: purchase.boundAt,
        endedAt: purchase.endedAt,
      })
      .from(purchase)
      .where(
        or(
          inArray(purchase.phoneE164Hash, hashes),
          inArray(purchase.boundPhoneE164Hash, hashes),
          inArray(purchase.stripeSessionId, [...codeSessions]),
        ),
      )
  ).filter(
    (row) =>
      codeSessions.has(row.sessionId) ||
      theirs(row.phoneHash, row.createdAt) ||
      theirs(row.boundPhoneHash, row.boundAt),
  );

  const heldTexts = await database
    .select({
      phoneHash: schema.optOutHeldMessages.phoneHash,
      heldAt: schema.optOutHeldMessages.heldAt,
    })
    .from(schema.optOutHeldMessages)
    .where(inArray(schema.optOutHeldMessages.phoneHash, hashes));
  const legacyHolds = await database
    .select({
      phoneHash: schema.optOutReadHolds.phoneHash,
      heldAt: schema.optOutReadHolds.heldAt,
    })
    .from(schema.optOutReadHolds)
    .where(inArray(schema.optOutReadHolds.phoneHash, hashes));
  const texts = await database
    .select({ phoneHash: schema.rateLimits.identifier, at: schema.rateLimits.windowStart })
    .from(schema.rateLimits)
    .where(
      and(
        inArray(schema.rateLimits.identifier, hashes),
        eq(schema.rateLimits.route, INTAKE_LIMITER_ROUTE),
      ),
    );
  const verifications = await database
    .select({
      createdAt: schema.phoneVerifications.createdAt,
      lastSentAt: schema.phoneVerifications.lastSentAt,
    })
    .from(schema.phoneVerifications)
    .where(eq(schema.phoneVerifications.userId, userId));

  if (openIntakes.some((row) => row.userId === userId || theirs(row.phoneHash, row.createdAt))) {
    return 'open_intake';
  }
  if (purchases.some((row) => row.boundAt === null && row.endedAt === null)) {
    return 'unbound_purchase';
  }
  if ([...heldTexts, ...legacyHolds].some((row) => theirs(row.phoneHash, row.heldAt))) {
    return 'unread_text';
  }
  if (orphan.familyId === null) return null;

  const anyWithin = (windowMs: number, times: readonly (Date | null)[]) =>
    times.some((at) => at !== null && now.getTime() - at.getTime() < windowMs);
  if (
    anyWithin(ORPHAN_CHECKOUT_WINDOW_MS, [
      ...purchases.flatMap((row) => [row.createdAt, row.boundAt, row.endedAt]),
      ...codes.map((row) => row.createdAt),
    ])
  ) {
    return 'recent_checkout';
  }
  if (
    anyWithin(
      ORPHAN_TEXT_WINDOW_MS,
      texts.filter((row) => theirs(row.phoneHash, row.at)).map((row) => row.at),
    )
  ) {
    return 'recent_text';
  }
  return anyWithin(ORPHAN_MIN_AGE_MS, [
    account.createdAt,
    ...channels.flatMap((row) => [row.createdAt, row.verifiedAt, row.revokedAt]),
    ...verifications.flatMap((row) => [row.createdAt, row.lastSentAt]),
  ])
    ? 'too_new'
    : null;
}

/**
 * The messaging consents this person still holds, latest row per (family, scope).
 *
 * The same latest-row-wins convention `departCoParent` reads by, for the same reason: a
 * withdrawal is an APPENDED `granted=false` row, so the ledger carries both answers and
 * only the newest one is true. Equal `granted_at` breaks on id descending, the same
 * tie the departure reader uses. Appending a withdrawal for a scope that was never
 * granted would be a false row; leaving a standing one would be a worse one.
 */
async function standingMessagingConsents(
  tx: Database,
  userId: string,
): Promise<Array<{ familyId: string | null; consentScope: string | null }>> {
  const rows = await tx
    .select({
      familyId: schema.consentRecords.familyId,
      consentScope: schema.consentRecords.consentScope,
      granted: schema.consentRecords.granted,
    })
    .from(schema.consentRecords)
    .where(
      and(
        eq(schema.consentRecords.userId, userId),
        eq(schema.consentRecords.consentType, 'sms_service_messages'),
      ),
    )
    .orderBy(desc(schema.consentRecords.grantedAt), desc(schema.consentRecords.id));

  const latest = new Map<
    string,
    { granted: boolean; familyId: string | null; consentScope: string | null }
  >();
  for (const row of rows) {
    const key = `${row.familyId ?? ''}|${row.consentScope ?? ''}`;
    if (latest.has(key)) continue;
    latest.set(key, row);
  }
  return [...latest.values()]
    .filter((v) => v.granted)
    .map((v) => ({ familyId: v.familyId, consentScope: v.consentScope }));
}

async function sweepOne(
  database: Database,
  orphan: OrphanedUser,
  now: Date,
): Promise<OrphanSweepSummary> {
  const { userId, familyId } = orphan;
  return database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const result = emptyOrphanSweepSummary();

    // Locked before the facts are read again: a seat or a session naming this person
    // commits before the read and is seen, or waits for this transaction.
    await lockPerson(tx, userId);
    const keep = await reasonToKeep(tx, orphan, now);
    if (keep !== null) {
      result.kept[keep] += 1;
      if (keep === 'seated') await forgetStranded(tx, userId);
      return result;
    }
    result.swept = 1;
    await forgetStranded(tx, userId);

    const revoked = await tx
      .update(schema.parentChannels)
      .set({ revokedAt: now, updatedAt: now })
      .where(and(eq(schema.parentChannels.userId, userId), isNull(schema.parentChannels.revokedAt)))
      .returning({ id: schema.parentChannels.id });
    result.channelsRevoked = revoked.length;

    const standing = await standingMessagingConsents(tx, userId);
    if (standing.length > 0) {
      const appended = await tx
        .insert(schema.consentRecords)
        .values(
          standing.map((held) => ({
            userId,
            familyId: held.familyId,
            consentType: 'sms_service_messages' as const,
            granted: false,
            consentScope: held.consentScope,
            policyVersion: POLICY_VERSION,
            grantedAt: now,
            evidence: {
              interpretation:
                'no household holds a seat for this person any more; their messaging consent ends',
            },
          })),
        )
        .returning({ id: schema.consentRecords.id });
      result.consentWithdrawn = appended.length;
    }

    for (const table of USER_SCOPED_TABLES) {
      const removed = await tx
        .delete(table)
        .where(eq(table.userId, userId))
        .returning({ userId: table.userId });
      result.scopedRowsDeleted += removed.length;
    }

    // Counted, not deleted — see USER_SCOPED_TABLES for why a suppression record is the
    // one user-scoped row an erasure must leave alone.
    result.emailSuppressionRetained = (
      await tx
        .select({ id: schema.emailOptOuts.id })
        .from(schema.emailOptOuts)
        .where(eq(schema.emailOptOuts.userId, userId))
    ).length;

    // ANONYMISED, not deleted — the channel row below them is the CASL evidence, and it
    // cascades from this row. What goes is everything that names a person: the address,
    // the name, and the sign-in identity (which for an SMS account is a blind index of
    // their number).
    const anonymised = await tx
      .update(schema.users)
      .set({ ...NO_IDENTITY, updatedAt: now })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id });
    result.identitiesAnonymised = anonymised.length;

    result.billingNoticesStripped = await stripDepartedPayerNotices(tx, userId);

    if (familyId === null) {
      // Nowhere to write it: their only household was erased and `audit_log.family_id`
      // cascades from it. Counted instead — see the field.
      result.sweptWithoutTrail = 1;
      return result;
    }

    await tx.insert(schema.auditLog).values({
      familyId,
      actor: 'system',
      actionTaken: 'orphan_user_erased',
      targetTable: 'users',
      targetId: userId,
      // Counts only. Nothing that names the person the row is about (rule #1).
      after: {
        channelsRevoked: result.channelsRevoked,
        consentWithdrawn: result.consentWithdrawn,
        scopedRowsDeleted: result.scopedRowsDeleted,
        billingNoticesStripped: result.billingNoticesStripped,
        // The ROW survives (the channel below it is the CASL evidence and cascades from
        // it); what it holds does not. Named for the row, not for the person — an
        // `identityRetained` here would read as the opposite of what just happened.
        usersRowRetained: true,
      },
    });

    return result;
  });
}

/** The error's name only: its message can echo a row (rule #1). */
function logFailed(err: unknown): void {
  console.error(
    { err: err instanceof Error ? err.name : 'unknown' },
    'orphan sweep: one person could not be read or closed; the rest go on, and they are tried again',
  );
}

/**
 * While the sweep is off, takes the rows past their window and answers how many. Its own step
 * of the cron, because the sweep runs behind every household's erasure and one that throws
 * there must not keep a row past what the site promises.
 */
export async function dropStrandedWhileOff(database: Database, now: Date): Promise<number> {
  return orphanUserSweepEnabled() ? 0 : dropAgedStranded(database, now);
}

export async function runOrphanUserSweep(
  database: Database,
  now: Date = new Date(),
): Promise<OrphanSweepSummary> {
  const total = emptyOrphanSweepSummary();
  const armed = orphanUserSweepEnabled();

  const orphans = await selectOrphanedUsers(database);
  const selected = new Set(orphans.map((orphan) => orphan.userId));
  for (const userId of await strandedUserIds(database)) {
    if (selected.has(userId)) continue;
    try {
      await forgetSettled(database, userId);
    } catch (err) {
      logFailed(err);
      total.failed += 1;
    }
  }

  // Everyone is read before anyone is closed.
  const candidates: OrphanedUser[] = [];
  for (const orphan of orphans) {
    try {
      const keep = await reasonToKeep(database, orphan, now);
      if (keep === null) candidates.push(orphan);
      else total.kept[keep] += 1;
    } catch (err) {
      logFailed(err);
      total.failed += 1;
    }
  }

  if (!armed) {
    // OBSERVE ONLY. The selection ran in full — the same predicate, over the same rows —
    // and no account was written. Counts only, never an id of the person the row is about
    // (rule #1), which is also why this is the whole of the OFF state's output.
    total.observedOnly = candidates.length;
    if (candidates.length > 0) {
      console.info(
        { observedOnly: candidates.length, flag: ORPHAN_USER_SWEEP_ENABLED_ENV },
        'orphan sweep: observe-only - accounts that WOULD be closed, nothing written',
      );
    }
    await settleWaiting(database, total, now, armed);
    return total;
  }

  const portalRemote = remoteProfileDeleterFromEnv();
  for (const orphan of candidates) {
    const released = await releasePortalLogins(
      database,
      { parentUserId: orphan.userId },
      portalRemote,
    );
    if (released.status === 'waiting') {
      notePortalLoginWait(total.portalLogins, released);
      continue;
    }
    let one: OrphanSweepSummary;
    try {
      one = await sweepOne(database, orphan, now);
    } catch (err) {
      logFailed(err);
      total.failed += 1;
      continue;
    }
    total.swept += one.swept;
    total.channelsRevoked += one.channelsRevoked;
    total.consentWithdrawn += one.consentWithdrawn;
    total.scopedRowsDeleted += one.scopedRowsDeleted;
    total.identitiesAnonymised += one.identitiesAnonymised;
    total.billingNoticesStripped += one.billingNoticesStripped;
    total.sweptWithoutTrail += one.sweptWithoutTrail;
    total.emailSuppressionRetained += one.emailSuppressionRetained;
    for (const reason of ORPHAN_KEEP_REASONS) total.kept[reason] += one.kept[reason];
  }
  if (total.sweptWithoutTrail > 0) {
    // The missing audit rows, said out loud where they can still be read (rule #11).
    // Counts only, no ids — the people this line is about are the ones being erased.
    console.info(
      { sweptWithoutTrail: total.sweptWithoutTrail },
      'orphan sweep: accounts closed with no surviving household to hold their audit row',
    );
  }
  await pagePortalLogins(database, total.portalLogins);
  await settleWaiting(database, total, now, armed);
  return total;
}

/** Who is left and for how long. Counts only, never an id of a person (rule #1). */
async function settleWaiting(
  database: Database,
  total: OrphanSweepSummary,
  now: Date,
  armed: boolean,
): Promise<void> {
  const { waiting, overdue } = await countStranded(database, now);
  total.strandedWaiting = waiting;
  total.strandedOverdue = overdue;
  if (Object.values(total.kept).some((count) => count > 0)) {
    console.info({ kept: total.kept }, 'orphan sweep: seatless accounts left as they are');
  }
  if (waiting > 0) {
    console.info(
      { strandedWaiting: waiting, strandedOverdue: overdue },
      'orphan sweep: people of erased households not closed yet',
    );
  }
  if (overdue === 0) return;
  total.strandedPage = armed
    ? await pageOps(database, { site: 'erased_person_waiting', facts: {}, count: overdue }, { now })
    : 'sweep_off';
}
