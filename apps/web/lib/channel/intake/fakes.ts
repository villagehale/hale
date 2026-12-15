import { type Database, schema } from '@hale/db';
import { Column, Param, SQL, StringChunk, is } from 'drizzle-orm';
import type {
  AddThemYourselfComposed,
  AddThemYourselfRequest,
  AddThemYourselfVoice,
} from '~/lib/channel/caregiver/add-them-yourself';
import type { OpenQuestionsForParent } from '~/lib/channel/caregiver/route';
import type {
  IdentityAskOutcome,
  IdentityAskRequest,
  IdentityAskVoice,
} from '~/lib/channel/identity/ask-voice';
import type { IntroAskRequest, IntroVoice, IntroVoiceOutcome } from '~/lib/village/intros/voice';
import type { IntakeAnswerComposer, IntakeAnswerInput, IntakeAnswerOutcome } from './answer';
import type { IntakeCollected, IntakeExtractor } from './extract';
import type { IntentReading, ReplyIntentReader } from './intent';
import type { RadarComposer } from './radar';

/**
 * VIL-237 · M2 — the Fakes the intake state machine is tested against. No provider, no
 * database, no model.
 *
 * The extractor and the intent reader are faked for MECHANICS only — routing, ordering,
 * and the guards. Their QUALITY is a separate eval against real cached Claude
 * (apps/worker/evals/run-intake-eval.mjs), because a mocked model can only ever confirm
 * that our own fixture came back (rule #8).
 */

/** A scripted extractor: returns the next queued reading, or the last one forever. */
export class FakeExtractor implements IntakeExtractor {
  readonly calls: Array<{ message: string; alreadyKnown: IntakeCollected }> = [];
  constructor(private readonly queue: IntakeCollected[]) {}

  async extract(input: { message: string; alreadyKnown: IntakeCollected }) {
    this.calls.push(input);
    const next = this.queue.length > 1 ? (this.queue.shift() as IntakeCollected) : this.queue[0];
    if (!next) throw new Error('FakeExtractor: no scripted result');
    return next;
  }
}

/** A scripted intent reader, same queue semantics. */
export class FakeIntentReader implements ReplyIntentReader {
  readonly calls: Array<{ question: string; reply: string }> = [];
  constructor(private readonly queue: IntentReading[]) {}

  async read(input: { question: string; reply: string }) {
    this.calls.push(input);
    const next = this.queue.length > 1 ? (this.queue.shift() as IntentReading) : this.queue[0];
    if (!next) throw new Error('FakeIntentReader: no scripted result');
    return { ...next, candidateRefusal: null };
  }
}

/** A radar stand-in with a fixed, obviously-synthetic message. It tells no checkpoint and
 * promises nothing: both markers belong to a message that really carried one
 * (lib/health/told.ts, lib/commitments/ledger.ts). */
export const fakeRadar: RadarComposer = {
  async compose() {
    return {
      message: 'RADAR',
      itemCount: 0,
      followUpNeeded: false,
      checkpointTold: null,
      weekendPickOffered: false,
      findWon: true,
      firstFindPromised: false,
      // No decision, so no move and nothing held it: the stand-in composes nothing and
      // says so, rather than reporting a move it never computed.
      actionMove: null,
      actionHeld: 'no_move',
      voiceFallback: null,
    };
  },
};

/**
 * An answer composer that always finds nothing to answer — the DETERMINISTIC outcome,
 * which is the script every routing test that predates the escape is asserting against.
 * A fake that composed a canned sentence would make every one of them assert on wording
 * instead; what Hale actually says is the gates' job (answer.test.ts) and the eval's
 * (rule #8).
 */
export const fakeSilentAnswerComposer: IntakeAnswerComposer = {
  async compose(): Promise<IntakeAnswerOutcome> {
    return { status: 'nothing_to_answer' };
  },
};

/**
 * A scripted answer composer, recording what it was HANDED — the assertion surface for
 * rule #1: a test proves the postal code and the session state never reached the model
 * by reading `calls`, not by reading the body.
 */
export class FakeAnswerComposer implements IntakeAnswerComposer {
  readonly calls: IntakeAnswerInput[] = [];
  constructor(private readonly outcome: IntakeAnswerOutcome) {}

  async compose(input: IntakeAnswerInput): Promise<IntakeAnswerOutcome> {
    this.calls.push(input);
    return this.outcome;
  }
}

/**
 * A scripted identity-ask composer. Its body is deliberately not a sentence — the machine
 * tests here assert MECHANICS (was the ask appended, was the ledger row stamped so the
 * capture can find it, does a deferral still send a whole acknowledgment), and a
 * plausible-looking canned line would invite them to assert on wording instead. What Hale
 * actually says is the gates' job (ask-voice.test.ts) and the eval's (rule #8).
 */
export class FakeIdentityAsk implements IdentityAskVoice {
  readonly calls: IdentityAskRequest[] = [];
  constructor(private readonly outcome: IdentityAskOutcome = { status: 'composed', body: 'ASK' }) {}

  async compose(request: IdentityAskRequest): Promise<IdentityAskOutcome> {
    this.calls.push(request);
    return this.outcome;
  }
}

/** The add-by-number reply composer, faked. Records what it was handed. */
export class FakeAddThemYourself implements AddThemYourselfVoice {
  readonly calls: AddThemYourselfRequest[] = [];
  constructor(
    private readonly outcome: AddThemYourselfComposed = {
      status: 'composed',
      body: 'ADD THEM YOURSELF',
    },
  ) {}

  async compose(request: AddThemYourselfRequest): Promise<AddThemYourselfComposed> {
    this.calls.push(request);
    return this.outcome;
  }
}

/**
 * The two intro asks' composer, faked. Records what it was HANDED, which is the assertion
 * surface that matters for rule #1: a test proves the counterpart's real name, area and
 * child never reached the model by reading `calls`, not by reading the body.
 */
export class FakeIntroVoice implements IntroVoice {
  readonly calls: IntroAskRequest[] = [];
  constructor(private readonly outcome?: IntroVoiceOutcome) {}

  async compose(request: IntroAskRequest): Promise<IntroVoiceOutcome> {
    this.calls.push(request);
    return this.outcome ?? { status: 'composed', body: echoIntroAsk(request) };
  }
}

/**
 * What the fake composer "writes": the request, spelled out. Deliberately NOT the copy
 * that used to be fixed — a fake that reproduces the real sentence would let a test pass
 * by asserting the old string is still around.
 *
 * It exists so the sweep's PRIVACY tests keep testing the sweep. Whether the counterpart's
 * name can reach a card is a question about what the sweep HANDS a composer, and echoing
 * the request back is the most direct way to ask it: anything that shows up in the body
 * was passed in, and anything that was not passed in cannot show up.
 */
export function echoIntroAsk(request: IntroAskRequest): string {
  if (request.kind === 'optin') return 'Want introductions to other Hale families nearby?';
  const anchor =
    request.anchorTitle === null
      ? ''
      : ` They're also eyeing ${request.anchorTitle} ${request.anchorDay}.`;
  return `A Hale family near you has a ${request.counterpartWord} around ${request.ownChildPossessive} age.${anchor} Want an intro?`;
}

/**
 * "Nothing else is outstanding" — the ordinary state, and the one every routing test that
 * predates VIL-355 was written against.
 *
 * A NAMED EMPTY LIST rather than an optional dependency, so a test that means to open a
 * second question has to say so. `soleOpenKind` reads an empty list as vacuously true,
 * which is the correct reading: with nothing outstanding there is nothing for a bare
 * "yes" to be ambiguous with.
 */
export const fakeNoOpenQuestions: OpenQuestionsForParent = async () => [];

/**
 * An UPDATE's `where` clause, evaluated against a stored row.
 *
 * SELECT's where is still ignored (every reader post-filters what it gets, and they all
 * do it as defense in depth against exactly that). An UPDATE has no second reader: its
 * predicate IS the decision, and some of those predicates are CLAIMS — the co-parent
 * link's `SET consumed_at = now WHERE consumed_at IS NULL` decides which of two
 * simultaneous redeemers gets the seat. A fake that wrote every row would hand both of
 * them the same one, which is the precise bug a test double must not be able to hide.
 *
 * Only the operators the code under test uses are modelled, and an unrecognised one
 * THROWS: a fake that quietly matched everything it could not read would be back to
 * updating the whole table, silently.
 */
type WhereToken =
  | { kind: 'column'; key: string }
  | { kind: 'value'; value: unknown }
  | { kind: 'text'; text: string };

/** Rows here are keyed by the drizzle PROPERTY name, so a `Column` has to be mapped back
 * to the key it was declared under rather than to its database name. */
function columnKey(table: unknown, column: unknown): string {
  const entry = Object.entries(table as Record<string, unknown>).find(([, v]) => v === column);
  if (!entry) throw new Error('fake where: column does not belong to the table being updated');
  return entry[0];
}

function tokenize(expr: unknown, table: unknown, out: WhereToken[]): WhereToken[] {
  if (is(expr, SQL)) {
    for (const chunk of expr.queryChunks) tokenize(chunk, table, out);
    return out;
  }
  if (is(expr, Column)) {
    out.push({ kind: 'column', key: columnKey(table, expr) });
    return out;
  }
  if (is(expr, Param)) {
    out.push({ kind: 'value', value: expr.value });
    return out;
  }
  if (typeof expr === 'string' || typeof expr === 'number' || typeof expr === 'boolean') {
    out.push({ kind: 'value', value: expr });
    return out;
  }
  if (is(expr, StringChunk)) {
    const text = expr.value.join('').trim();
    if (text !== '') out.push({ kind: 'text', text });
    return out;
  }
  throw new Error('fake where: unsupported SQL fragment');
}

const sameValue = (a: unknown, b: unknown): boolean =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;

/** Split on a boolean operator that is not inside a parenthesised group. */
function splitTopLevel(tokens: WhereToken[], operator: 'and' | 'or'): WhereToken[][] {
  const parts: WhereToken[][] = [];
  let depth = 0;
  let current: WhereToken[] = [];
  for (const token of tokens) {
    if (token.kind === 'text' && token.text === '(') depth += 1;
    if (token.kind === 'text' && token.text === ')') depth -= 1;
    if (depth === 0 && token.kind === 'text' && token.text === operator) {
      parts.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  parts.push(current);
  return parts;
}

/** Whether `tokens` wrap the whole expression in one group, rather than opening and
 * closing several. */
function isWrapped(tokens: WhereToken[]): boolean {
  const first = tokens[0];
  if (!(first?.kind === 'text' && first.text === '(')) return false;
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.kind === 'text' && token.text === '(') depth += 1;
    if (token.kind === 'text' && token.text === ')') {
      depth -= 1;
      if (depth === 0) return index === tokens.length - 1;
    }
  }
  return false;
}

function evaluate(tokens: WhereToken[], row: Record<string, unknown>): boolean {
  if (isWrapped(tokens)) return evaluate(tokens.slice(1, -1), row);
  for (const operator of ['or', 'and'] as const) {
    const parts = splitTopLevel(tokens, operator);
    if (parts.length > 1) {
      return operator === 'or'
        ? parts.some((part) => evaluate(part, row))
        : parts.every((part) => evaluate(part, row));
    }
  }
  const [left, operator, right] = tokens;
  if (left?.kind !== 'column' || operator?.kind !== 'text') {
    throw new Error('fake where: unsupported predicate shape');
  }
  const jsonField = operator.text.match(/^->>'([^']+)'\s*(=|is null)$/);
  if (jsonField) {
    const record = row[left.key];
    const field =
      record && typeof record === 'object' && !Array.isArray(record)
        ? (record as Record<string, unknown>)[jsonField[1] ?? '']
        : undefined;
    if (jsonField[2] === 'is null') return field === null || field === undefined;
    if (right?.kind !== 'value') throw new Error('fake where: jsonb compare has no value');
    return field === right.value;
  }
  const value = row[left.key];
  if (operator.text === 'is null') return value === null || value === undefined;
  if (operator.text === 'is not null') return value !== null && value !== undefined;
  if (right?.kind !== 'value') throw new Error(`fake where: unsupported operator ${operator.text}`);
  if (operator.text === '=') return sameValue(value, right.value);
  if (operator.text === '<>') return !sameValue(value, right.value);
  if (value instanceof Date && right.value instanceof Date) {
    if (operator.text === '>=') return value.getTime() >= right.value.getTime();
    if (operator.text === '<=') return value.getTime() <= right.value.getTime();
    if (operator.text === '<') return value.getTime() < right.value.getTime();
    if (operator.text === '>') return value.getTime() > right.value.getTime();
  }
  if (typeof value === 'string' && typeof right.value === 'string') {
    if (operator.text === '<') return value < right.value;
    if (operator.text === '>') return value > right.value;
  }
  throw new Error(`fake where: unsupported operator ${operator.text}`);
}

function matchesWhere(table: unknown, expr: unknown, row: Record<string, unknown>): boolean {
  return evaluate(tokenize(expr, table, []), row);
}

export interface RecordedWrite {
  op: 'insert' | 'update';
  table: unknown;
  payload: Record<string, unknown>;
}

export interface FakeDb {
  db: Database;
  /** Every insert/update, in call order — the assertion surface for "what was written,
   * and in what order" (consent before the stage flip, etc.). */
  writes: RecordedWrite[];
  /** Rows currently stored, per table. */
  rows(table: unknown): Record<string, unknown>[];
}

/**
 * A tiny in-memory stand-in for a Drizzle handle: inserts land in a per-table store and
 * selects read it back, so a multi-turn conversation actually persists between calls.
 *
 * It does NOT evaluate `where` clauses — it returns the whole table and lets the code
 * under test apply its own post-checks (which the real lookups already do as defense in
 * depth). These tables are the exception, because their predicate is the bound:
 * sms_intake_sessions (the open session on this number), parent_channels, users
 * (an intake user is keyed on its number), audit_log, children, and
 * text_start_tokens (a token hash is the whole lookup). Those SELECTs honor where, orderBy, and limit. Returning another
 * family's rows would hide an unbounded read. A session reader has no post-check:
 * the question is which row, and the where clause is the only thing that answers it.
 */
export function makeFakeDb(): FakeDb {
  const writes: RecordedWrite[] = [];
  const store = new Map<unknown, Record<string, unknown>[]>();
  let idSeq = 0;

  const nextId = () => {
    idSeq += 1;
    return `00000000-0000-4000-8000-${String(idSeq).padStart(12, '0')}`;
  };

  /** The column DEFAULTS the real schema applies on insert. sms_intake_sessions is
   * read back by the machine, and a missing `follow_up_count` would read as undefined
   * instead of 0. families.primary_language defaults to English the same way. */
  const defaultsFor = (table: unknown): Record<string, unknown> => {
    if (table === schema.smsIntakeSessions) {
      return {
        followUpCount: 0,
        clarifyCount: 0,
        sittingReminderSentAt: null,
        firstReplyRecoveredAt: null,
        sourceCode: null,
        familyId: null,
        userId: null,
        lastProviderId: null,
      };
    }
    // The column default. A household with no language stored is English, the
    // same default the real table applies. A French test sets the column.
    if (table === schema.families) return { primaryLanguage: 'en' };
    if (table === schema.textStartTokens) {
      return { sourceCode: null, resolvedAt: null, sessionId: null, phoneHash: null };
    }
    if (table === schema.optOutHeldMessages) return { kind: 'message', readAttempts: 0 };
    return {};
  };

  const rowsFor = (table: unknown): Record<string, unknown>[] => {
    const all = store.get(table) ?? [];
    if (table === schema.smsIntakeSessions) {
      return all.filter((r) => r.closedAt === null || r.closedAt === undefined);
    }
    return all;
  };

  const thenable = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {};
    for (const method of [
      'where',
      'orderBy',
      'from',
      'onConflictDoNothing',
      'onConflictDoUpdate',
      'for',
    ]) {
      chain[method] = () => chain;
    }
    chain.limit = () => Promise.resolve(rows);
    chain.returning = () => Promise.resolve(rows);
    // The real query builder is thenable, so a write with no terminal still resolves.
    // biome-ignore lint/suspicious/noThenProperty: test double of a thenable query builder
    chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(res, rej);
    return chain;
  };

  const compareValues = (left: unknown, right: unknown): number => {
    if (left instanceof Date && right instanceof Date) return left.getTime() - right.getTime();
    if (typeof left === 'string' && typeof right === 'string') {
      return left < right ? -1 : left > right ? 1 : 0;
    }
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    if (left == null && right == null) return 0;
    if (left == null) return -1;
    if (right == null) return 1;
    return 0;
  };

  const sortRows = (
    table: unknown,
    rows: Record<string, unknown>[],
    exprs: unknown[],
  ): Record<string, unknown>[] => {
    const specs = exprs.map((expr) => {
      const tokens = tokenize(expr, table, []);
      const column = tokens.find((token) => token.kind === 'column');
      const direction = tokens.find(
        (token) => token.kind === 'text' && (token.text === 'asc' || token.text === 'desc'),
      );
      if (!column) throw new Error('fake orderBy: no column');
      return {
        key: column.key,
        dir: direction?.kind === 'text' ? direction.text : 'asc',
      };
    });
    return [...rows].sort((left, right) => {
      for (const spec of specs) {
        const cmp = compareValues(left[spec.key], right[spec.key]);
        if (cmp !== 0) return spec.dir === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
  };

  /** where, orderBy, and limit. Used where the predicate is the bound, not a post-check. */
  const scopedSelect = (
    table: unknown,
    rows: Record<string, unknown>[],
  ): Record<string, unknown> => {
    const chain = thenable(rows);
    chain.where = (expr: unknown) =>
      scopedSelect(
        table,
        rows.filter((row) => matchesWhere(table, expr, row)),
      );
    chain.orderBy = (...exprs: unknown[]) => scopedSelect(table, sortRows(table, rows, exprs));
    chain.limit = (count: number) => Promise.resolve(rows.slice(0, count));
    return chain;
  };

  const selectsAreScoped = (table: unknown): boolean =>
    table === schema.smsIntakeSessions ||
    table === schema.parentChannels ||
    table === schema.users ||
    table === schema.auditLog ||
    table === schema.children ||
    table === schema.familyMembers ||
    table === schema.families ||
    table === schema.smsIntakeTurnClaims ||
    table === schema.consentRecords ||
    table === schema.textStartTokens ||
    table === schema.optOutHeldMessages;

  /** A SELECT's rows. See the module note for which predicates are evaluated. */
  const selectFrom = (table: unknown) => {
    const rows = rowsFor(table);
    if (!selectsAreScoped(table)) return thenable(rows);
    return scopedSelect(table, rows);
  };

  /**
   * The unique indexes this fake models. Each one is here because it is a CLAIM — the
   * winner of the insert is the request that gets to act — and a fake that let both
   * racers insert would pass a test the deployed code fails.
   *
   *   1. channel_messages(provider_message_id) WHERE direction = 'in' — the inbound
   *      hand-off: the winner is the request that enqueues for C1.
   *   2. sms_intake_sessions(phone_hash) WHERE closed_at IS NULL — one open conversation
   *      per number. The insert upserts: a second caller gets the open row back, not a
   *      second row and not a thrown violation.
   *   3. channel_messages(dedupe_key) WHERE dedupe_key IS NOT NULL — at-most-once per
   *      logical message: the winner is the only attempt that reaches a provider.
   *   4. parent_channels(phone_e164_hash) WHERE revoked_at IS NULL — one active channel
   *      per number. Not a race but an INVARIANT, and modelled for the same reason: four
   *      separate paths enrol a number (intake, re-enrol on START, a caregiver's yes, a
   *      co-parent's link), each one guards it by a check of its own, and a fake that
   *      accepted the second row would let a routing bug read as "two rows, both fine"
   *      here while 500-ing the webhook in production and handing the carrier a retry.
   *   4b. parent_channels(user_id, kind) WHERE revoked_at IS NULL — one active SMS
   *      channel per parent (VIL-532). Intake that retried after writing the first
   *      row 500'd on this index; the fake must raise the same violation.
   *
   * Faithful in BOTH directions: a conflicting insert that declared
   * `onConflictDoNothing` resolves to no rows, and one that did NOT raises the unique
   * violation real Postgres would. Otherwise a caller could drop the conflict clause
   * and still go green here while 23505-ing in production.
   */
  const conflictingIndex = (table: unknown, value: Record<string, unknown>): string | null => {
    const existing = store.get(table) ?? [];
    if (
      table === schema.textStartTokens &&
      typeof value.tokenHash === 'string' &&
      existing.some((row) => row.tokenHash === value.tokenHash)
    ) {
      return 'text_start_tokens_token_hash_unique';
    }
    if (
      table === schema.channelMessages &&
      value.direction === 'in' &&
      typeof value.providerMessageId === 'string' &&
      existing.some(
        (row) => row.direction === 'in' && row.providerMessageId === value.providerMessageId,
      )
    ) {
      return 'channel_messages_inbound_provider_msg_uniq';
    }
    if (
      table === schema.channelMessages &&
      typeof value.dedupeKey === 'string' &&
      existing.some((row) => row.dedupeKey === value.dedupeKey)
    ) {
      return 'channel_messages_dedupe_key_uniq';
    }
    if (
      table === schema.parentChannels &&
      (value.revokedAt === null || value.revokedAt === undefined) &&
      typeof value.userId === 'string' &&
      existing.some(
        (row) =>
          row.userId === value.userId &&
          row.kind === (value.kind ?? 'sms') &&
          (row.revokedAt === null || row.revokedAt === undefined),
      )
    ) {
      return 'parent_channels_user_kind_active_idx';
    }
    if (
      table === schema.parentChannels &&
      typeof value.phoneE164Hash === 'string' &&
      (value.revokedAt === null || value.revokedAt === undefined) &&
      existing.some(
        (row) =>
          row.phoneE164Hash === value.phoneE164Hash &&
          (row.revokedAt === null || row.revokedAt === undefined),
      )
    ) {
      return 'parent_channels_phone_hash_active_idx';
    }
    if (
      table === schema.smsIntakeSessions &&
      existing.some(
        (row) =>
          row.phoneHash === value.phoneHash &&
          (row.closedAt === null || row.closedAt === undefined),
      )
    ) {
      return 'sms_intake_sessions_phone_open_idx';
    }
    if (
      table === schema.smsIntakeTurnClaims &&
      typeof value.providerMessageId === 'string' &&
      existing.some((row) => row.providerMessageId === value.providerMessageId)
    ) {
      // 5. sms_intake_turn_claims(provider_message_id) — one turn per inbound text:
      //    the winner is the delivery that runs the machine (turn-claim.ts, P1-4).
      return 'sms_intake_turn_claims_provider_msg_uniq';
    }
    return null;
  };

  /** A conflicting insert: `onConflictDoNothing` swallows it, any other terminal throws. */
  const conflictChain = (constraint: string) => {
    const violation = () =>
      Promise.reject(new Error(`duplicate key value violates unique constraint "${constraint}"`));
    const chain: Record<string, unknown> = {
      onConflictDoNothing: () => thenable([]),
      returning: violation,
      // biome-ignore lint/suspicious/noThenProperty: test double of a thenable query builder
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        violation().then(res, rej),
    };
    return chain;
  };

  const handle = {
    select: () => ({ from: selectFrom }),
    // Releasing one claim is an equality on its id or provider_message_id and must
    // remove that row, or a deferred moment answers the retry `duplicate`. A `<`
    // the lease uses to take over a dead turn is evaluated; an unrecognised
    // predicate leaves the rows. The sweep is also proven against real DDL.
    delete: (table: unknown) => ({
      where: (expr: unknown) => {
        if (table === schema.smsIntakeTurnClaims || table === schema.familyMembers) {
          const stored = store.get(table) ?? [];
          const kept: Record<string, unknown>[] = [];
          for (const row of stored) {
            let drop = false;
            try {
              drop = matchesWhere(table, expr, row);
            } catch {
              drop = false;
            }
            if (!drop) kept.push(row);
          }
          store.set(table, kept);
        }
        return thenable([]);
      },
    }),
    insert: (table: unknown) => {
      const chain = thenable([]);
      chain.values = (payload: Record<string, unknown> | Record<string, unknown>[]) => {
        const list = Array.isArray(payload) ? payload : [payload];
        const constraint = list.map((value) => conflictingIndex(table, value)).find(Boolean);
        if (constraint === 'sms_intake_sessions_phone_open_idx' && !Array.isArray(payload)) {
          const existing = (store.get(table) ?? []).find(
            (row) =>
              row.phoneHash === payload.phoneHash &&
              (row.closedAt === null || row.closedAt === undefined),
          );
          return thenable(existing ? [existing] : []);
        }
        if (constraint) {
          return conflictChain(constraint);
        }
        const stored = store.get(table) ?? [];
        const inserted: Record<string, unknown>[] = [];
        for (const value of list) {
          writes.push({ op: 'insert', table, payload: value });
          const row = {
            id: nextId(),
            closedAt: null,
            revokedAt: null,
            ...defaultsFor(table),
            ...value,
          };
          stored.push(row);
          inserted.push(row);
        }
        store.set(table, stored);
        return thenable(inserted);
      };
      return chain;
    },
    update: (table: unknown) => {
      const chain = thenable([]);
      chain.set = (payload: Record<string, unknown>) => {
        writes.push({ op: 'update', table, payload });
        let predicate: unknown = null;
        const apply = () => {
          const matched = (store.get(table) ?? []).filter((row) =>
            predicate === null ? true : matchesWhere(table, predicate, row),
          );
          for (const row of matched) {
            Object.assign(row, payload);
          }
          return matched;
        };
        const updated: Record<string, unknown> = {
          where: (expr: unknown) => {
            predicate = expr;
            return updated;
          },
          returning: () => Promise.resolve(apply()),
          // biome-ignore lint/suspicious/noThenProperty: test double of a thenable query builder
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
            Promise.resolve(apply()).then(res, rej),
        };
        return updated;
      };
      return chain;
    },
  };

  /**
   * A transaction that ROLLS BACK. Without it the fake commits the writes of a
   * transaction that threw, which is the one thing a test of "these rows exist together
   * or not at all" must not be able to conclude wrongly: a write placed inside a
   * transaction and a write placed just outside it would look identical the moment
   * anything failed, and the difference between them is the whole point of putting it
   * there (rule #6 — a crash may not leave half a record behind).
   */
  const db = {
    ...handle,
    transaction: async (
      cb: (tx: typeof handle & { execute: () => Promise<unknown[]> }) => Promise<unknown>,
    ) => {
      const snapshot = [...store].map(
        ([table, rows]) => [table, rows.map((row) => ({ ...row }))] as const,
      );
      const committed = writes.length;
      try {
        // `execute` takes the advisory lock. One caller at a time is all this fake has.
        return await cb({ ...handle, execute: async () => [] });
      } catch (error) {
        store.clear();
        for (const [table, rows] of snapshot) store.set(table, rows);
        writes.length = committed;
        throw error;
      }
    },
  } as unknown as Database;

  return { db, writes, rows: (table) => store.get(table) ?? [] };
}
