import { type Database, schema } from '@hale/db';
import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { FamilySendKey } from '~/lib/channel/family-send-key';
import { isGarbledRefusal, recordGarbledRefusal } from '~/lib/channel/garbled-refusal';
import { CONSUMED_SEND_STATUSES, SENT_STATUSES, acceptedStatus } from '~/lib/channel/ledger';
import { parentSendReceiptEnabled } from '~/lib/channel/linq/config';
import { LinqSendError } from '~/lib/channel/linq/transport';
import { linqRefusedForCertain } from '~/lib/channel/outbound-transport';
import { PreviewCaptureRefused } from '~/lib/channel/preview-capture-transport';
import { COMPOSE_HOLD_FIRST_GAP_MS } from '~/lib/loop/reminders/schedule';
import type { OpsPager } from '~/lib/monitoring/failure-page';

/**
 * VIL-749 and VIL-753. One send for a parent-facing text.
 *
 * An earlier attempt (8e791f3c3, reverted in 05bb18d88) wrote an "unconfirmed" row
 * and stopped. Readers still treated that row as the question having been seen, as
 * the notice having been delivered, or wrote the marker outside the audit transaction.
 * This path does not do that:
 *
 * - The row starts `failed` / `send_in_flight`. That is not a sent status, so a crash
 *   between the claim and Linq leaves nothing that reads as delivered.
 * - It becomes sent only after Linq returns a message id, in the same transaction as
 *   the audit row.
 * - A certain refusal stays `failed` with Linq's code, is not a send, and pages #ops.
 *   It cannot have landed, so the next call uses a new Linq key. Linq remembering the
 *   refused one must not block the text the parent is still owed.
 * - A timeout, a 5xx, a 408, a 409 or a 425 stays `failed` under `unconfirmed:`. It is
 *   not a send. The next call uses the same Linq key, which is the family id and the
 *   logical key, hashed before it leaves. Linq then cannot put a second bubble down.
 * - A certain refusal of a retry says nothing about the try before it. When that one may
 *   have landed, the row stays `unconfirmed:` on the same key. It still pages.
 * - `not_configured` and a garbled draft release the key. Nothing was handed to Linq,
 *   and a later call must be able to try. Neither pages as an unsent text. A try that
 *   continued one which may have landed goes back to saying so, and keeps the key.
 * - A garbled draft of an `endsOnAnswer` text ends it: the words come from stored facts
 *   and would come out garbled on every run. The key stays, and #ops is paged.
 * - A crashed claim nobody retries is settled by {@link settleStrandedParentSends}.
 *
 * With {@link parentSendReceiptEnabled} off, callers do not enter here. The exception is
 * `sendHouseholdPrivateLine` (linq/connect-link-1to1.ts), whose callers are behind their own
 * flag and settle their own rows.
 */

export const PARENT_SEND_IN_FLIGHT = 'send_in_flight';
const UNCONFIRMED_PREFIX = 'unconfirmed:';

/** A day covers a whole night of quiet hours, so a held retry is not settled under it. */
const STRANDED_AFTER_MS = 24 * 60 * 60_000;

export type ParentSendSurface = 'one_to_one' | 'group_line';

/** The Linq idempotency identity for one logical message. Hashed before it leaves. */
export function parentLinqKey(familyId: string, logicalKey: string): string {
  return `${familyId}:${logicalKey}`;
}

/** A row the parent was actually sent. A refusal or an unconfirmed try is not one. */
export function parentSendClosed(row: {
  status: string;
  errorCode: string | null;
  providerMessageId: string | null;
}): boolean {
  if (row.providerMessageId !== null) return true;
  return (SENT_STATUSES as readonly string[]).includes(row.status);
}

type ChannelCategory = (typeof schema.channelMessages.$inferInsert)['category'];

export type ParentSendResult =
  | {
      outcome: 'sent';
      rowId: string;
      providerMessageId: string;
      chatId: string | null;
    }
  | { outcome: 'already_sent'; rowId: string }
  | { outcome: 'in_flight' }
  | { outcome: 'refused'; code: string; rowId: string }
  | { outcome: 'unknown'; code: string; rowId: string }
  | { outcome: 'released'; code: string };

interface ParentSendInput {
  familyId: string;
  parentUserId: string;
  /** Stable identity of this text. Retries pass the same string. */
  logicalKey: string;
  channel: 'imessage' | 'sms';
  category: ChannelCategory;
  templateKey: string;
  providerChatId: string | null;
  now: Date;
  /** Stored on the row only after Linq accepts. Null keeps the body empty. */
  recordBody: string | null;
  surface: ParentSendSurface;
  /**
   * This caller will not try again. An answer that does not prove a refusal pages
   * #ops. A caller that will retry leaves this false, and the next call reuses the key.
   */
  final: boolean;
  /**
   * One answer from Linq ends this text, whatever it was, and so does a garbled draft: only
   * a claim that crashed is taken over. For a sender that writes new words on every run.
   */
  endsOnAnswer?: boolean;
  /** The one adult every audit row of this text is about. Absent: family rows, as they were. */
  audience?: string;
  /**
   * For a question whose yes is read against the newest 1:1 line: a retry that may be a
   * second try of a bubble already there is not counted as newer than a line sent since.
   */
  keepsPlace?: boolean;
  /** The audit row an accepted send writes. Default: `sms_reply_sent` by the parent. */
  audit?: {
    actor: string;
    actionTaken: 'calendar_alert_sent' | 'parent_name_asked' | 'sms_reply_sent';
    after: Record<string, unknown>;
  };
  pager: OpsPager;
  send: (sendKey: string) => Promise<{ providerMessageId: string; chatId?: string | null }>;
}

const ROW = {
  id: schema.channelMessages.id,
  status: schema.channelMessages.status,
  errorCode: schema.channelMessages.errorCode,
  providerMessageId: schema.channelMessages.providerMessageId,
  createdAt: schema.channelMessages.createdAt,
  templateKey: schema.channelMessages.templateKey,
};

type SendRow = {
  id: string;
  templateKey: string | null;
  status: string;
  errorCode: string | null;
  providerMessageId: string | null;
  createdAt: Date;
};

const RETRY_MARK = ':retry:';

function splitStored(errorCode: string | null): { code: string | null; retry: number } {
  if (!errorCode) return { code: null, retry: 0 };
  const at = errorCode.lastIndexOf(RETRY_MARK);
  if (at === -1) return { code: errorCode, retry: 0 };
  const retry = Number(errorCode.slice(at + RETRY_MARK.length));
  if (!Number.isInteger(retry) || retry < 1) return { code: errorCode, retry: 0 };
  return { code: errorCode.slice(0, at), retry };
}

function withRetry(code: string, retry: number): string {
  return retry === 0 ? code : `${code}${RETRY_MARK}${retry}`;
}

/** The key this try hands Linq. An unclear try reuses it. A certain refusal gets the next. */
function linqKeyFor(familyId: string, logicalKey: string, retry: number): string {
  const base = parentLinqKey(familyId, logicalKey);
  return retry === 0 ? base : `${base}${RETRY_MARK}${retry}`;
}

function nextRetry(row: SendRow | null): number {
  if (!row) return 0;
  const { retry } = splitStored(row.errorCode);
  return mayHaveLanded(row) ? retry : retry + 1;
}

function inFlight(row: SendRow): boolean {
  return (
    row.status === 'failed' &&
    row.providerMessageId === null &&
    splitStored(row.errorCode).code === PARENT_SEND_IN_FLIGHT
  );
}

/** A crash or an unclear answer. A certain refusal is not one. */
export function mayHaveLanded(row: { errorCode: string | null }): boolean {
  const { code } = splitStored(row.errorCode);
  return code === PARENT_SEND_IN_FLIGHT || code?.startsWith(UNCONFIRMED_PREFIX) === true;
}

function freshInFlight(row: SendRow, now: Date): boolean {
  return (
    splitStored(row.errorCode).code === PARENT_SEND_IN_FLIGHT &&
    now.getTime() - row.createdAt.getTime() <= COMPOSE_HOLD_FIRST_GAP_MS
  );
}

async function readRow(
  database: Database,
  input: { familyId: string; logicalKey: string },
): Promise<SendRow | null> {
  const [row] = await database
    .select(ROW)
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.dedupeKey, input.logicalKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function pageUnsent(
  pager: OpsPager,
  surface: ParentSendSurface,
  reason: 'send_refused' | 'not_confirmed' | 'garbled',
): Promise<void> {
  await pager.page({
    site: 'parent_send_unsent',
    facts: { surface, reason },
    count: 1,
  });
}

/** One caller owns this row until it settles. `claimAt` is the fence the next writer must match. */
export interface OwnedParentSend {
  claimId: string;
  claimAt: Date;
  retry: number;
  sendKey: string;
  inFlightCode: string;
  /** The earlier try on this row, restored if this one ends before Linq hears of it. */
  prior: {
    code: string | null;
    templateKey: string | null;
    claimedAt: Date;
    mayHaveLanded: boolean;
  } | null;
}

export type BegunParentSend =
  | { state: 'owned'; owned: OwnedParentSend }
  | { state: 'already_sent'; rowId: string }
  | { state: 'in_flight' };

/**
 * Claim the row before any work that must not run twice, such as minting a sign-in
 * link. A fresh in-flight row, or a claim another caller just took, returns without
 * a send. The timestamp on the row changes on every claim, so two callers that read
 * the same stale row cannot both take it.
 */
export async function beginParentSend(
  database: Database,
  input: Omit<ParentSendInput, 'send' | 'pager' | 'final'>,
): Promise<BegunParentSend> {
  const existing = await readRow(database, input);
  if (existing && parentSendClosed(existing)) {
    return { state: 'already_sent', rowId: existing.id };
  }
  if (existing && freshInFlight(existing, input.now)) {
    return { state: 'in_flight' };
  }
  if (existing && input.endsOnAnswer && !inFlight(existing)) {
    return { state: 'already_sent', rowId: existing.id };
  }

  const retry = nextRetry(existing);
  const inFlightCode = withRetry(PARENT_SEND_IN_FLIGHT, retry);
  const claimed = existing
    ? await takeOver(database, existing, input, inFlightCode)
    : await insertClaim(database, input, inFlightCode);
  if (!claimed) {
    const raced = await readRow(database, input);
    if (raced && parentSendClosed(raced)) return { state: 'already_sent', rowId: raced.id };
    return { state: 'in_flight' };
  }
  return {
    state: 'owned',
    owned: {
      claimId: claimed.id,
      claimAt: claimed.createdAt,
      retry,
      sendKey: linqKeyFor(input.familyId, input.logicalKey, retry),
      inFlightCode,
      prior: existing && {
        code: existing.errorCode,
        templateKey: existing.templateKey,
        claimedAt: existing.createdAt,
        mayHaveLanded: mayHaveLanded(existing),
      },
    },
  };
}

/**
 * Send one logical text, or continue the row a previous try left. An unclear try
 * reuses {@link parentLinqKey} of this family and `logicalKey`. A certain refusal
 * uses the next key, because that try cannot have landed.
 */
export async function deliverParentText(
  database: Database,
  input: ParentSendInput,
): Promise<ParentSendResult> {
  const begun = await beginParentSend(database, input);
  if (begun.state === 'already_sent') return { outcome: 'already_sent', rowId: begun.rowId };
  if (begun.state === 'in_flight') return { outcome: 'in_flight' };
  return completeParentSend(database, begun.owned, input);
}

/**
 * A text whose sender keeps no claim row, after an answer that does not prove a refusal: it
 * ends here. The row is not a send, its audit row is in the same transaction, and #ops is
 * paged once the two are written.
 */
export async function endUnconfirmedParentSend(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    category: ChannelCategory;
    templateKey: string;
    /** Null where nothing reads the row back by key. */
    logicalKey: string | null;
    providerChatId: string | null;
    surface: ParentSendSurface;
    code: string;
    pager: OpsPager;
  },
): Promise<void> {
  await database.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.channelMessages)
      .values({
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        channel: 'imessage',
        direction: 'out',
        category: input.category,
        templateKey: input.templateKey,
        dedupeKey: input.logicalKey,
        providerChatId: input.providerChatId,
        status: 'failed',
        errorCode: `${UNCONFIRMED_PREFIX}${input.code}`,
        body: null,
      })
      .onConflictDoNothing()
      .returning({ id: schema.channelMessages.id });
    const ended = row ?? (await endEarlierTry(tx as unknown as Database, input));
    if (!ended) return;
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'parent_send_unsent',
      targetTable: 'channel_messages',
      targetId: ended.id,
      audience: input.surface === 'one_to_one' ? input.parentUserId : null,
      after: { surface: input.surface, failure: 'not_confirmed' },
    });
  });
  await pageUnsent(input.pager, input.surface, 'not_confirmed');
}

/** The key is an earlier try's. A certain refusal becomes this unclear answer, so the text is
 * not sent again under a new key. A try that says it may have landed already stands. */
async function endEarlierTry(
  tx: Database,
  input: { familyId: string; logicalKey: string | null; templateKey: string; code: string },
): Promise<{ id: string } | null> {
  if (input.logicalKey === null) return null;
  const earlier = await readRow(tx, { familyId: input.familyId, logicalKey: input.logicalKey });
  if (!earlier || parentSendClosed(earlier) || mayHaveLanded(earlier)) return earlier;
  const { retry } = splitStored(earlier.errorCode);
  await tx
    .update(schema.channelMessages)
    .set({
      errorCode: withRetry(`${UNCONFIRMED_PREFIX}${input.code}`, retry),
      templateKey: input.templateKey,
    })
    .where(
      and(
        eq(schema.channelMessages.id, earlier.id),
        eq(schema.channelMessages.errorCode, earlier.errorCode ?? ''),
      ),
    );
  return earlier;
}

/** Drop a claim that never reached Linq, so a later try can start clean. */
export async function releaseParentSend(database: Database, owned: OwnedParentSend): Promise<void> {
  await database
    .update(schema.channelMessages)
    .set(releasedAs(owned, 'released'))
    .where(owns(owned));
}

function releasedAs(owned: OwnedParentSend, code: string) {
  return owned.prior
    ? {
        errorCode: owned.prior.code,
        templateKey: owned.prior.templateKey,
        createdAt: owned.prior.claimedAt,
      }
    : { status: 'failed' as const, errorCode: code, dedupeKey: null, body: null };
}

/**
 * Whether an `endsOnAnswer` text is spent under this key: sent, refused, garbled, unclear or running.
 * Only a claim that crashed before it recorded an answer is not.
 */
export async function parentSendSpent(
  database: Database,
  input: { familyId: string; key: FamilySendKey; now: Date },
): Promise<boolean> {
  const { dedupeKey, legacyDedupeKey } = input.key;
  const rows = await database
    .select({ ...ROW, dedupeKey: schema.channelMessages.dedupeKey })
    .from(schema.channelMessages)
    .where(
      and(
        legacyDedupeKey === null
          ? eq(schema.channelMessages.dedupeKey, dedupeKey)
          : and(
              eq(schema.channelMessages.familyId, input.familyId),
              inArray(schema.channelMessages.dedupeKey, [dedupeKey, legacyDedupeKey]),
            ),
        inArray(schema.channelMessages.status, [...CONSUMED_SEND_STATUSES]),
      ),
    );
  return rows.some(
    (row) => row.dedupeKey !== dedupeKey || !inFlight(row) || freshInFlight(row, input.now),
  );
}

/**
 * A claim that crashed and that no run has retried for a day. It may have reached Linq, so
 * it becomes `unconfirmed:` (an `endsOnAnswer` text is then over, any other keeps its key),
 * with an audit row and one #ops page. Returns how many.
 */
export async function settleStrandedParentSends(
  database: Database,
  input: {
    now: Date;
    pager: OpsPager;
    /** Texts to a family's group. */
    groupTemplateKeys: readonly string[];
    /** Texts to one parent, whose audit row only that parent may read. */
    parentTemplateKeys: readonly string[];
  },
): Promise<number> {
  if (!parentSendReceiptEnabled()) return 0;
  const templateKeys = [...input.groupTemplateKeys, ...input.parentTemplateKeys];
  const stranded = await database
    .select({
      ...ROW,
      familyId: schema.channelMessages.familyId,
      parentUserId: schema.channelMessages.parentUserId,
      templateKey: schema.channelMessages.templateKey,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.direction, 'out'),
        eq(schema.channelMessages.status, 'failed'),
        inArray(schema.channelMessages.templateKey, templateKeys),
        or(
          eq(schema.channelMessages.errorCode, PARENT_SEND_IN_FLIGHT),
          sql`left(${schema.channelMessages.errorCode}, ${PARENT_SEND_IN_FLIGHT.length + RETRY_MARK.length}) = ${PARENT_SEND_IN_FLIGHT + RETRY_MARK}`,
        ),
        lt(schema.channelMessages.createdAt, new Date(input.now.getTime() - STRANDED_AFTER_MS)),
      ),
    );
  let settled = 0;
  let surface: ParentSendSurface = 'one_to_one';
  for (const row of stranded) {
    if (!inFlight(row)) continue;
    const { retry } = splitStored(row.errorCode);
    const toOneParent = input.parentTemplateKeys.includes(row.templateKey ?? '');
    const rowSurface: ParentSendSurface = toOneParent ? 'one_to_one' : 'group_line';
    const taken = await database.transaction(async (tx) => {
      const [written] = await tx
        .update(schema.channelMessages)
        .set({ errorCode: withRetry(`${UNCONFIRMED_PREFIX}crashed`, retry) })
        .where(
          and(
            eq(schema.channelMessages.id, row.id),
            eq(schema.channelMessages.errorCode, row.errorCode ?? ''),
            claimedAt(row.createdAt),
          ),
        )
        .returning({ id: schema.channelMessages.id });
      if (!written) return false;
      await tx.insert(schema.auditLog).values({
        familyId: row.familyId,
        actor: 'system',
        actionTaken: 'parent_send_unsent',
        targetTable: 'channel_messages',
        targetId: row.id,
        audience: toOneParent ? row.parentUserId : null,
        after: { surface: rowSurface, failure: 'not_confirmed' },
      });
      return true;
    });
    if (!taken) continue;
    settled += 1;
    if (rowSurface === 'group_line') surface = rowSurface;
  }
  // One page: #ops claims this site once an hour, so a second would be swallowed.
  if (settled > 0) {
    await input.pager.page({
      site: 'parent_send_unsent',
      facts: { surface, reason: 'not_confirmed' },
      count: settled,
    });
  }
  return settled;
}

/** Postgres keeps microseconds and a Date read back from it keeps milliseconds. */
function claimedAt(at: Date) {
  return sql`date_trunc('milliseconds', ${schema.channelMessages.createdAt}) = ${at.toISOString()}::timestamptz`;
}

function owns(owned: OwnedParentSend) {
  return and(
    eq(schema.channelMessages.id, owned.claimId),
    eq(schema.channelMessages.errorCode, owned.inFlightCode),
    claimedAt(owned.claimAt),
  );
}

/**
 * A try that continued one which may have landed keeps that one's place in the thread. Linq
 * puts no second bubble down, so a line Hale sent in between is newer than this one, and
 * it is what the parent's next words answer.
 */
function keptPlace(owned: OwnedParentSend, input: Pick<ParentSendInput, 'keepsPlace'>) {
  return input.keepsPlace && owned.prior?.mayHaveLanded ? { createdAt: owned.prior.claimedAt } : {};
}

async function insertClaim(
  database: Database,
  input: Omit<ParentSendInput, 'send' | 'pager' | 'final'>,
  inFlightCode: string,
): Promise<{ id: string; createdAt: Date } | null> {
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: input.channel,
      direction: 'out',
      category: input.category,
      templateKey: input.templateKey,
      dedupeKey: input.logicalKey,
      providerChatId: input.providerChatId,
      status: 'failed',
      errorCode: inFlightCode,
      body: null,
    })
    .onConflictDoNothing()
    .returning({
      id: schema.channelMessages.id,
      createdAt: schema.channelMessages.createdAt,
    });
  return claimed ?? null;
}

/**
 * An earlier try's row, for this one: it names the text this one sends, which may be another
 * of the same message (the open name ask after a refused confirm). Null: another caller took
 * the row first.
 */
async function takeOver(
  database: Database,
  row: SendRow,
  input: { now: Date; templateKey: string },
  inFlightCode: string,
): Promise<{ id: string; createdAt: Date } | null> {
  const [taken] = await database
    .update(schema.channelMessages)
    .set({ errorCode: inFlightCode, templateKey: input.templateKey, createdAt: input.now })
    .where(
      and(
        eq(schema.channelMessages.id, row.id),
        eq(schema.channelMessages.errorCode, row.errorCode ?? ''),
        claimedAt(row.createdAt),
      ),
    )
    .returning({
      id: schema.channelMessages.id,
      createdAt: schema.channelMessages.createdAt,
    });
  return taken ?? null;
}

export async function completeParentSend(
  database: Database,
  owned: OwnedParentSend,
  input: ParentSendInput,
): Promise<ParentSendResult> {
  try {
    const sent = await input.send(owned.sendKey);
    const wrote = await database.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.channelMessages)
        .set({
          status: acceptedStatus(input.channel),
          errorCode: null,
          providerMessageId: sent.providerMessageId,
          providerChatId: sent.chatId ?? input.providerChatId,
          sentAt: input.now,
          body: input.recordBody,
          ...keptPlace(owned, input),
        })
        .where(owns(owned))
        .returning({ id: schema.channelMessages.id });
      if (!row) return false;
      await tx.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: input.audit?.actor ?? input.parentUserId,
        actionTaken: input.audit?.actionTaken ?? 'sms_reply_sent',
        targetTable: 'channel_messages',
        targetId: owned.claimId,
        audience: input.audience,
        after: input.audit?.after ?? { templateKey: input.templateKey, surface: input.surface },
      });
      return true;
    });
    if (!wrote) return { outcome: 'in_flight' };
    return {
      outcome: 'sent',
      rowId: owned.claimId,
      providerMessageId: sent.providerMessageId,
      chatId: sent.chatId ?? input.providerChatId,
    };
  } catch (err) {
    return settleFailure(database, input, owned, err);
  }
}

type FailureKind = 'garbled' | 'release' | 'refused' | 'unknown';

function failureKind(err: unknown): FailureKind {
  if (isGarbledRefusal(err)) return 'garbled';
  if (err instanceof PreviewCaptureRefused) return 'release';
  if (
    err instanceof LinqSendError &&
    (err.code === 'not_configured' || err.code === 'preview_capture')
  ) {
    return 'release';
  }
  if (linqRefusedForCertain(err)) return 'refused';
  return 'unknown';
}

function failureCode(err: unknown): string {
  if (err instanceof LinqSendError) return err.code;
  if (err instanceof PreviewCaptureRefused) return err.reason;
  return 'unknown';
}

async function settleFailure(
  database: Database,
  input: ParentSendInput,
  owned: OwnedParentSend,
  err: unknown,
): Promise<ParentSendResult> {
  const kind = failureKind(err);
  const code = failureCode(err);
  const garbledEnd = kind === 'garbled' && input.endsOnAnswer === true;
  if (kind === 'release' || (kind === 'garbled' && !garbledEnd)) {
    const [released] = await database
      .update(schema.channelMessages)
      .set(releasedAs(owned, code))
      .where(owns(owned))
      .returning({ id: schema.channelMessages.id });
    if (!released) return { outcome: 'in_flight' };
    console.warn(
      { familyId: input.familyId, surface: input.surface, code },
      'parent send: nothing sent',
    );
    return { outcome: 'released', code };
  }

  const unconfirmed = kind === 'unknown' || owned.prior?.mayHaveLanded === true;
  const failure = unconfirmed ? 'not_confirmed' : 'send_refused';
  const stored = withRetry(unconfirmed ? `${UNCONFIRMED_PREFIX}${code}` : code, owned.retry);
  const page = kind !== 'unknown' || input.final;
  const wrote = await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const [row] = await tx
      .update(schema.channelMessages)
      .set({ status: 'failed', errorCode: stored, body: null, ...keptPlace(owned, input) })
      .where(owns(owned))
      .returning({ id: schema.channelMessages.id });
    if (!row) return false;
    if (garbledEnd) {
      await recordGarbledRefusal(tx, {
        familyId: input.familyId,
        surface: input.surface === 'group_line' ? 'family_outbound' : 'one_to_one',
        audience: input.audience,
      });
      return true;
    }
    if (!page) return true;
    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: 'system',
      actionTaken: 'parent_send_unsent',
      targetTable: 'channel_messages',
      targetId: owned.claimId,
      audience: input.audience,
      after: { surface: input.surface, failure },
    });
    return true;
  });
  if (!wrote) return { outcome: 'in_flight' };
  if (page) await pageUnsent(input.pager, input.surface, garbledEnd ? 'garbled' : failure);
  console.error(
    { familyId: input.familyId, surface: input.surface, code: stored },
    'parent send: Linq did not accept, not marked sent',
  );
  return { outcome: unconfirmed ? 'unknown' : 'refused', code, rowId: owned.claimId };
}

export { parentSendReceiptEnabled };
