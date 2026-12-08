import { type Database, schema } from '@hale/db';
import { and, eq, isNotNull, isNull, lte, or } from 'drizzle-orm';
import { groupsFromFindBody } from '~/lib/channel/intake/activity-map';
import { findRevokedChannelOwner } from '~/lib/channel/intake/channel-state';
import { parseIntakePostal } from '~/lib/channel/intake/derive';
import { type FriendVoiceComposer, speakFriend } from '~/lib/channel/intake/friend-voice';
import { agesAreComplete } from '~/lib/channel/intake/onboarding-turn';
import { isSenderHeld } from '~/lib/channel/intake/opt-out-hold';
import {
  type FirstTouchPersisted,
  type IntakeSession,
  type TranscriptEntry,
  appendTranscript,
  decodeIntakeForRecovery,
  loadOpenSession,
  saveSession,
} from '~/lib/channel/intake/session';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { PROACTIVE_QUIET_HOURS } from '~/lib/channel/outbound-gate';
import {
  createOutboundTransport,
  readSendRefusal,
  refusalStopsRetry,
  sendResolvingNewChat,
} from '~/lib/channel/outbound-transport';
import { decryptString } from '~/lib/crypto/string-cipher';
import { localParts } from '~/lib/loop/prefs';
import { dayKeyIn } from '~/lib/plan/spine';

/**
 * VIL-324 — one next-morning SMS for a first-hello that sat in awaiting_details.
 *
 * Not the same-thread followUpCount machine. That ask fires in the conversation
 * when details are incomplete, cap 1. This is a later, scheduled text for a
 * session that never came back.
 *
 * Clock (VIL-562): the NEXT calendar morning in the session's own zone, at the
 * existing proactive morning window (`PROACTIVE_QUIET_HOURS.end` = 08:00). Not
 * 24 hours later to the minute — an 8:25pm / 9:28pm first-hello must not get a
 * 10pm next-night ping. Not an invented 9:00. The zone is the one the parent's
 * postal code gives (the same parse provisioning writes into users.timezone); a
 * session with no postal place has no zone and is held, never sent on someone
 * else's clock. The hourly cron matches each zone's whole morning hour so a tick
 * a minute late still lands.
 *
 * Send path is createOutboundTransport (Linq). No second text stack. No family
 * is minted. No family metrics.
 */

function localHourFromHm(hm: string): number {
  const hour = Number(hm.split(':')[0]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`sitting reminder: invalid morning window: ${hm}`);
  }
  return hour;
}

export const SITTING_REMINDER_HOUR_LOCAL = localHourFromHm(PROACTIVE_QUIET_HOURS.end);

/**
 * VIL-562 · a cron timeout after the claim strands the nudge: `sitting_reminder_sent_at`
 * is set and the next tick never loads the row. Off unless this is exactly `true`
 * (no trim). On, a claim older than {@link SITTING_REMINDER_STALE_CLAIM_MS} with no
 * outbound since is cleared so the next morning can try again. A send that did
 * land is left claimed.
 */
export const SITTING_REMINDER_STALE_RELEASE_ENABLED_ENV = 'SITTING_REMINDER_STALE_RELEASE_ENABLED';

export function sittingReminderStaleReleaseEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[SITTING_REMINDER_STALE_RELEASE_ENABLED_ENV] === 'true';
}

/** Past the route's 60s maxDuration, short of a day so the next morning can retry. */
export const SITTING_REMINDER_STALE_CLAIM_MS = 50 * 60 * 1000;

const SITTING_STATES = [
  'awaiting_details',
  'awaiting_place',
  'awaiting_ages',
  'awaiting_cold_start',
] as const;

export interface SittingReminderDeps {
  /** The outbound text leg — REQUIRED (rule #11). The real adapter is Linq. */
  transport: ChannelTransport;
  /**
   * Friend-voice nudge. Absent, or a compose that fails, sends nothing canned.
   */
  friendVoice?: FriendVoiceComposer;
}

export interface SittingReminderResult {
  evaluated: number;
  sent: number;
  skipped: number;
  failed: number;
  /** Rows not claimed because a real opt-out hold is standing. A failed read is not one. */
  optOutHeld?: number;
  /** VIL-562 · owed rows with no postal place, so no zone to find their morning in. Not
   * claimed, still owed. */
  zoneUnknown?: number;
  /** VIL-562 · stranded claims released because the cron died after taking them. */
  staleReleased?: number;
}

export interface SittingSessionRow {
  state: string;
  closedAt: Date | null;
  sittingReminderSentAt: Date | null;
  firstReplyRecoveredAt: Date | null;
  familyId: string | null;
  createdAt: Date;
  /** The session's own zone (sittingSessionZone). */
  timeZone: string;
}

/** The zone a session's postal place gives, or null when it has none (no place, or a city). */
export function sittingSessionZone(firstTouch: FirstTouchPersisted | null): string | null {
  return placeZone(firstTouch?.place ?? null);
}

/** The zone a postal place gives. Null for no place or a city: no zone is guessed. */
export function placeZone(place: FirstTouchPersisted['place'] | null): string | null {
  if (!place || place.kind !== 'postal') return null;
  return parseIntakePostal(place.postalCode ?? place.areaCoarse)?.timezone ?? null;
}

/** Whether `now` sits in the morning hour (quiet-hours end) in `timeZone`. */
export function isSittingReminderSlot(now: Date, timeZone: string): boolean {
  return Math.floor(localParts(now, timeZone).minutes / 60) === SITTING_REMINDER_HOUR_LOCAL;
}

/** Whether `now` is a later calendar day in `timeZone` than `createdAt`. */
export function isNextLocalMorning(createdAt: Date, now: Date, timeZone: string): boolean {
  return dayKeyIn(now, timeZone) > dayKeyIn(createdAt, timeZone);
}

/** The state, claim and family checks alone, with no clock: owed a nudge on some morning. */
function sittingNudgeOwed(row: Omit<SittingSessionRow, 'timeZone'>): boolean {
  if (row.closedAt !== null || row.sittingReminderSentAt !== null) return false;
  if (row.state === 'awaiting_cold_start') return row.familyId !== null;
  return (SITTING_STATES as readonly string[]).includes(row.state) && row.familyId === null;
}

/**
 * Pure gate. Sitting sessions stay intakes: a provisioned family, a closed row,
 * STOP, a completed flow, or an already-claimed reminder all refuse. The clock
 * is the session's own morning window the calendar morning after first-hello.
 */
export function sittingSessionEligible(row: SittingSessionRow, now: Date): boolean {
  if (row.state !== 'awaiting_details') return false;
  if (row.closedAt !== null) return false;
  if (row.sittingReminderSentAt !== null) return false;
  if (row.familyId !== null) return false;
  if (!isSittingReminderSlot(now, row.timeZone)) return false;
  // VIL-332: a same-run recovery first-hello must not also get Still here.
  // Clock the reminder from the first-hello that actually left, when we know it.
  if (
    row.firstReplyRecoveredAt &&
    !isNextLocalMorning(row.firstReplyRecoveredAt, now, row.timeZone)
  ) {
    return false;
  }
  return isNextLocalMorning(row.createdAt, now, row.timeZone);
}

/**
 * VIL-413. One next-morning nudge for a parent stuck on the postal code or the
 * ages. Same clock as the details reminder. One claim, so it cannot repeat.
 * Flag off: these states are not candidates.
 */
export function firstTouchNudgeEligible(row: SittingSessionRow, now: Date): boolean {
  if (row.state !== 'awaiting_place' && row.state !== 'awaiting_ages') return false;
  if (row.closedAt !== null) return false;
  if (row.sittingReminderSentAt !== null) return false;
  if (row.familyId !== null) return false;
  if (!isSittingReminderSlot(now, row.timeZone)) return false;
  return isNextLocalMorning(row.createdAt, now, row.timeZone);
}

/**
 * One next-morning nudge after the find, while the parent has not picked.
 * Same clock as the other sitting nudges. One claim, so it cannot repeat.
 */
export function findNudgeEligible(row: SittingSessionRow, now: Date): boolean {
  if (row.state !== 'awaiting_cold_start') return false;
  if (row.closedAt !== null) return false;
  if (row.sittingReminderSentAt !== null) return false;
  if (row.familyId === null) return false;
  if (!isSittingReminderSlot(now, row.timeZone)) return false;
  return isNextLocalMorning(row.createdAt, now, row.timeZone);
}

export function defaultSittingReminderDeps(): SittingReminderDeps {
  return { transport: createOutboundTransport() };
}

export async function runSittingReminderCron(
  database: Database,
  deps: SittingReminderDeps = defaultSittingReminderDeps(),
  now: Date = new Date(),
): Promise<SittingReminderResult> {
  const result: SittingReminderResult = { evaluated: 0, sent: 0, skipped: 0, failed: 0 };
  let zoneUnknown = 0;

  if (sittingReminderStaleReleaseEnabled()) {
    const staleReleased = await releaseStaleSittingClaims(database, now);
    if (staleReleased > 0) {
      result.staleReleased = staleReleased;
      console.info({ staleReleased }, 'sitting reminder: stranded claim released');
    }
  }

  // Every candidate, every run: each row's slot is its own zone's morning, so no row can
  // be hidden behind others that are out of slot. The route's maxDuration bounds the work.
  const candidates = await loadSittingCandidates(database, SITTING_STATES);
  for (const candidate of candidates) {
    if (!sittingNudgeOwed(candidate)) {
      result.skipped += 1;
      continue;
    }
    // Decoded only once the row is owed. The blob is read without decrypting the phone.
    // An unreadable blob (GCM refuses a tampered or wrong-key one) fails this row loudly
    // and leaves it unclaimed; it must not stop every later row's morning.
    let firstTouch: FirstTouchPersisted | null;
    try {
      firstTouch = decodeIntakeForRecovery(candidate.dataEncrypted).firstTouch;
    } catch {
      result.failed += 1;
      console.error(
        { code: 'session_unreadable' },
        'sitting reminder: session unreadable, not sent',
      );
      continue;
    }
    const timeZone = sittingSessionZone(firstTouch);
    if (timeZone === null) {
      zoneUnknown += 1;
      continue;
    }
    const row = { ...candidate, timeZone };
    const nudge = firstTouchNudgeEligible(row, now) || findNudgeEligible(row, now);
    if (!nudge && !sittingSessionEligible(row, now)) {
      result.skipped += 1;
      continue;
    }
    if (await isSenderHeld(database, row.phoneHash)) {
      result.optOutHeld = (result.optOutHeld ?? 0) + 1;
      console.info({ skipped: 'opt_out_unread' }, 'sitting reminder: number held - not claimed');
      continue;
    }
    result.evaluated += 1;
    if (!(await claimSittingReminder(database, row.id, now, row.state))) {
      result.skipped += 1;
      continue;
    }

    try {
      const phoneE164 = decryptString(row.phoneEncrypted);
      if (await findRevokedChannelOwner(database, phoneE164)) {
        result.skipped += 1;
        continue;
      }
      const body = await firstTouchNudgeBody(database, phoneE164, row.state, deps.friendVoice);
      if (body == null) {
        result.skipped += 1;
        continue;
      }
      if (body.trim().length === 0) {
        await releaseSittingReminder(database, row.id);
        result.failed += 1;
        console.error({ reason: 'voice_unsent' }, 'sitting reminder: reply not sent');
        continue;
      }
      const { providerMessageId } = await sendResolvingNewChat(deps.transport, {
        to: phoneE164,
        body,
      });
      await recordSittingReminderOutbound(database, phoneE164, providerMessageId, now, body);
      result.sent += 1;
    } catch (err) {
      const refusal = readSendRefusal(err);
      if (refusalStopsRetry(err)) {
        result.skipped += 1;
        console.error({ code: refusal?.code }, 'sitting reminder send refused');
        continue;
      }
      await releaseSittingReminder(database, row.id);
      if (refusal?.code === 'not_configured') {
        result.skipped += 1;
        console.error({ code: refusal.code }, 'sitting reminder send skipped');
        continue;
      }
      result.failed += 1;
      console.error({ code: refusal?.code ?? 'unknown' }, 'sitting reminder send failed');
    }
  }
  if (zoneUnknown > 0) {
    result.zoneUnknown = zoneUnknown;
    console.info({ zoneUnknown }, 'sitting reminder: held, no zone for the session');
  }
  return result;
}

interface SittingCandidate extends Omit<SittingSessionRow, 'timeZone'> {
  id: string;
  phoneHash: string;
  phoneEncrypted: string;
  dataEncrypted: string;
}

async function loadSittingCandidates(
  database: Database,
  states: readonly string[],
): Promise<SittingCandidate[]> {
  return database
    .select({
      id: schema.smsIntakeSessions.id,
      phoneHash: schema.smsIntakeSessions.phoneHash,
      phoneEncrypted: schema.smsIntakeSessions.phoneEncrypted,
      dataEncrypted: schema.smsIntakeSessions.dataEncrypted,
      state: schema.smsIntakeSessions.state,
      closedAt: schema.smsIntakeSessions.closedAt,
      sittingReminderSentAt: schema.smsIntakeSessions.sittingReminderSentAt,
      firstReplyRecoveredAt: schema.smsIntakeSessions.firstReplyRecoveredAt,
      familyId: schema.smsIntakeSessions.familyId,
      createdAt: schema.smsIntakeSessions.createdAt,
    })
    .from(schema.smsIntakeSessions)
    .where(
      and(
        isNull(schema.smsIntakeSessions.closedAt),
        isNull(schema.smsIntakeSessions.sittingReminderSentAt),
        states.length === 1
          ? eq(schema.smsIntakeSessions.state, states[0] ?? 'awaiting_details')
          : or(...states.map((state) => eq(schema.smsIntakeSessions.state, state))),
      ),
    );
}

async function claimSittingReminder(
  database: Database,
  sessionId: string,
  now: Date,
  state: string,
): Promise<boolean> {
  const claimed = await database
    .update(schema.smsIntakeSessions)
    .set({ sittingReminderSentAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.smsIntakeSessions.id, sessionId),
        isNull(schema.smsIntakeSessions.sittingReminderSentAt),
        isNull(schema.smsIntakeSessions.closedAt),
        eq(schema.smsIntakeSessions.state, state),
      ),
    )
    .returning({ id: schema.smsIntakeSessions.id });
  return claimed.length > 0;
}

async function releaseSittingReminder(database: Database, sessionId: string): Promise<void> {
  await database
    .update(schema.smsIntakeSessions)
    .set({ sittingReminderSentAt: null })
    .where(eq(schema.smsIntakeSessions.id, sessionId));
}

/**
 * Claims the cron took and then died on, with no outbound recorded after the claim.
 * Fail closed on an unreadable blob: a send we cannot prove is not released.
 */
async function releaseStaleSittingClaims(database: Database, now: Date): Promise<number> {
  const staleBefore = new Date(now.getTime() - SITTING_REMINDER_STALE_CLAIM_MS);
  const claimed = await database
    .select({
      id: schema.smsIntakeSessions.id,
      sittingReminderSentAt: schema.smsIntakeSessions.sittingReminderSentAt,
      dataEncrypted: schema.smsIntakeSessions.dataEncrypted,
    })
    .from(schema.smsIntakeSessions)
    .where(
      and(
        isNull(schema.smsIntakeSessions.closedAt),
        isNotNull(schema.smsIntakeSessions.sittingReminderSentAt),
        lte(schema.smsIntakeSessions.sittingReminderSentAt, staleBefore),
        or(...SITTING_STATES.map((state) => eq(schema.smsIntakeSessions.state, state))),
      ),
    );

  let released = 0;
  for (const row of claimed) {
    if (!row.sittingReminderSentAt) continue;
    let transcript: TranscriptEntry[];
    try {
      transcript = decodeIntakeForRecovery(row.dataEncrypted).transcript;
    } catch {
      continue;
    }
    if (outboundSince(transcript, row.sittingReminderSentAt)) continue;
    await releaseSittingReminder(database, row.id);
    released += 1;
  }
  return released;
}

function outboundSince(transcript: readonly TranscriptEntry[], since: Date): boolean {
  const sinceMs = since.getTime();
  return transcript.some((entry) => {
    if (entry.direction !== 'out') return false;
    const at = Date.parse(entry.at);
    return Number.isFinite(at) && at >= sinceMs;
  });
}

/** The reminder is an intake outbound: it lives on the session transcript, not a family ledger. */
async function recordSittingReminderOutbound(
  database: Database,
  phoneE164: string,
  providerMessageId: string,
  now: Date,
  body: string,
): Promise<void> {
  const session = await loadOpenSession(database, phoneE164);
  if (!session) return;
  await saveSession(
    database,
    session,
    {
      transcript: appendTranscript(session, {
        direction: 'out',
        body,
        providerId: providerMessageId,
        at: now.toISOString(),
      }),
    },
    now,
  );
}

/**
 * After provisioning, a parent's reply is ledgered on channel_messages rather than the
 * transcript, and moves last_provider_id past the transcript's last inbound — the text
 * that provisioned them.
 */
function repliedSinceFind(session: IntakeSession): boolean {
  const lastInbound = [...session.transcript].reverse().find((entry) => entry.direction === 'in');
  return (lastInbound?.providerId ?? null) !== session.lastProviderId;
}

async function firstTouchNudgeBody(
  database: Database,
  phoneE164: string,
  state: string,
  composer: FriendVoiceComposer | undefined,
): Promise<string | null> {
  const session = await loadOpenSession(database, phoneE164);
  // Null keeps the claim. A step they already answered, in any wording, is not asked again.
  if (session && nudgeAlreadyAnswered(session, state)) return null;
  const language = session?.ladderLanguage ?? session?.firstTouch?.language ?? 'en';
  const cold = session?.firstTouch?.coldStart ?? null;
  // Null keeps the claim: there is no find to nudge about, or they already answered it.
  // Empty releases it so a missed model reply can retry the next morning.
  if (state === 'awaiting_cold_start' && (!session || !cold || repliedSinceFind(session))) {
    return null;
  }
  const mapOwed = state === 'awaiting_cold_start' && cold?.findDelivered === false;
  const findLines =
    state === 'awaiting_cold_start' && cold
      ? cold.findBody
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => /^\d+\.\s+/.test(line))
          .map((line) => line.replace(/^\d+\.\s+/, ''))
      : [];
  const spoken = await speakFriend(
    composer,
    {
      step: mapOwed
        ? 'find_show'
        : state === 'awaiting_ages'
          ? 'nudge_ages'
          : state === 'awaiting_cold_start'
            ? 'nudge_find'
            : 'nudge_place',
      language,
      address: 'tu',
      introduce: false,
      parentWords: '',
      recentTurns: [],
      placeLabel:
        session?.firstTouch?.place?.city || session?.firstTouch?.place?.areaCoarse || null,
      agesLabel: null,
      ageMonths: [],
      findLines,
      ...(mapOwed && cold ? { findGroups: groupsFromFindBody(cold.findBody) } : {}),
      listKind: mapOwed ? 'none' : findLines.length > 0 ? 'year' : 'none',
      activity: cold?.activity ?? null,
      day: cold?.day ?? null,
      parentName: session?.firstTouch?.given?.parentName ?? null,
    },
    {
      pageTrace: {
        sessionId: session?.id ?? null,
        familyId: session?.familyId ?? null,
        phoneE164,
      },
    },
  );
  return spoken.body;
}

/** An outbound that asked the age, then any inbound, means ages was answered. */
function askedAge(body: string): boolean {
  return /\bhow old\b|\bâge\b|\bages?\b/i.test(body);
}

/** An outbound that asked for a postal code or ZIP. */
function askedPlace(body: string): boolean {
  return /\bpostal\b|\bzip\b|\bcode postal\b/i.test(body);
}

function answeredAfterAsk(
  transcript: readonly { direction: string; body: string }[],
  asked: (body: string) => boolean,
): boolean {
  let askedAt = -1;
  transcript.forEach((entry, index) => {
    if (entry.direction === 'out' && asked(entry.body)) askedAt = index;
  });
  if (askedAt < 0) return false;
  return transcript
    .slice(askedAt + 1)
    .some((entry) => entry.direction === 'in' && entry.body.trim().length > 0);
}

/**
 * The morning nudge must not ask a step the parent already answered, even when
 * the answer was not the shape the walk expected. An empty transcript still nudges.
 */
function nudgeAlreadyAnswered(session: IntakeSession, state: string): boolean {
  const given = session.firstTouch?.given;
  const children = session.collected.children;
  if (state === 'awaiting_ages') {
    if (given?.expecting === true || Boolean(given?.dueDate)) return true;
    if (agesAreComplete(children) || children.some((child) => Boolean(child.dueDate))) return true;
    return answeredAfterAsk(session.transcript, askedAge);
  }
  if (state === 'awaiting_place') {
    if (given?.placeDeclined === true) return true;
    if (session.firstTouch?.place != null) return true;
    return answeredAfterAsk(session.transcript, askedPlace);
  }
  return false;
}
