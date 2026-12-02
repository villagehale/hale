import type { Database } from '@hale/db';
import type { ReplyLanguage } from '~/lib/channel/language';
import type { ParentReaction } from '~/lib/channel/linq/tapback';
import type { HoldingLineRead, HoldingLineWithheld } from '~/lib/channel/router/holding-line';
import type { HoldingTapbackComposer } from '~/lib/channel/router/holding-tapback';
import type { AckComposeFallback, AckLineWriter } from './compose';
import type { AckPromiseInput, AckPromiseRecordOutcome } from './promise';
import type { AckTask, AckTaskReader, AckTaskUnread } from './read';

/**
 * VIL-717 · THE ACK, ARMED ON ONE SLOW 1:1 TURN — built on the holding line, not beside it.
 *
 * Armed where the holding tapback is armed (route.ts, past every gate, never on a re-drive,
 * never in a group). The tapback stays on HOLDING_LINE_AFTER_MS. The text waits until the
 * caller’s `ackAfterMs` (production: 20s less the burst wait) and says how long this job
 * still needs, never the queue. A crisis or medical text, or one the screen has not read,
 * gets nothing at all. An answer that lands first cancels it, so a quick answer never has one.
 *
 * When it is due:
 *   1. the slow-job read (read.ts) says which kind of slow work the text asks for;
 *   2. for a registration, research or a find, the writer (compose.ts) writes the ack from
 *      that category, the window and the language, and it goes out as a text on SMS and on
 *      iMessage alike. `withinMinutes` is how long this job still needs, not the queue.
 *      Once the transport took it, the promise is written down (promise.ts);
 *   3. otherwise the holding tapback goes exactly as it would with the flag off: on 1:1
 *      iMessage when reactions are lit, and on SMS nothing.
 *
 * When `ackAfterMs` is later than `afterMs`, the tapback still goes at `afterMs` and the
 * text waits until `ackAfterMs`. A fast answer cancels the text. Callers that omit
 * `ackAfterMs` keep the text on the tapback's clock, in place of the tapback.
 *
 * When the read or the writer cannot produce a sendable line, no ack is sent and #ops is
 * paged; there is no fixed line underneath. The tapback still goes where it would have gone
 * with the flag off, so turning this on never leaves a parent with less than today.
 */

/** What became of the ack on one turn (rule #11). */
export type AckEtaOutcome =
  /** The answer went first: nothing was due yet, or what was being composed was dropped. */
  | 'answered_first'
  | HoldingLineWithheld
  /** The screen read threw when the ack came due: nobody knows it is not a crisis. */
  | 'read_failed'
  | 'ack_sent'
  /** Linq took the ack and its ledger row failed: no promise, so no late note can follow. */
  | 'ack_sent_unrecorded'
  /** An earlier delivery of this text already sent its ack: nothing more goes. */
  | 'ack_already_sent'
  | 'ack_send_failed'
  /** Not a slow ask, and no tapback is lit for this turn. */
  | 'not_a_slow_ask'
  /** The slow-job read did not answer; #ops was paged and no tapback is lit. */
  | 'task_unread'
  /** No sendable ack came back; #ops was paged and no tapback is lit. */
  | 'ack_unwritten'
  /** The holding tapback went: not a slow ask, or the ack lane could not write one. */
  | 'tapback_sent'
  | 'tapback_unsent';

/** What #ops is told when no ack could be written, from the closed page vocabulary. */
export type AckUnwrittenPage =
  | { stage: 'read'; reason: AckTaskUnread }
  | { stage: 'ack'; reason: AckComposeFallback };

/**
 * What the router needs for the ack (route.ts `ChannelRouterDeps.ackEta`). Non-nullable
 * there (rule #11): dark is the flag's own answer, never an absent port. Production is
 * `ackEtaRouterPorts` (production.ts), on the screen's lazy client.
 */
export interface AckEtaRouterPorts {
  reader: AckTaskReader;
  writer: AckLineWriter;
  record(database: Database, input: AckPromiseInput): Promise<AckPromiseRecordOutcome>;
  /** Whether this text already carries a promise (promise.ts `ackPromiseFor`). */
  promiseFor(database: Database, inboundChannelMessageId: string): Promise<boolean>;
  page(database: Database, page: AckUnwrittenPage): Promise<unknown>;
}

export interface AckEtaLine {
  /**
   * Called before the turn's answer goes out, and when the turn ends: cancels an ack not
   * yet started, waits for one already being SENT (and its promise write) so it never
   * lands after the answer, and drops one still being composed. Idempotent.
   */
  settle(): Promise<AckEtaOutcome>;
}

export interface AckEtaArm {
  afterMs: number;
  /**
   * When the text ack may go, if that is later than {@link afterMs}. The tapback still
   * goes at `afterMs`. Omit to send the text at `afterMs` instead of the tapback.
   */
  ackAfterMs?: number;
  /** The words the turn is answering. Read by the slow-job read only. */
  parentText: string;
  /** How long this job still needs, in minutes (window.ts `ackWorkMinutes`). */
  withinMinutes: number;
  /** Read when the ack is DUE. Waits for this turn's screen, which a burst's wait can put
   * after the clock, and ends with the turn. */
  read: () => Promise<HoldingLineRead>;
  reader: AckTaskReader;
  writer: AckLineWriter;
  /** Whether an earlier delivery of this text already sent its ack and wrote its promise. */
  alreadyPromised: () => Promise<boolean>;
  /** Sends the ack as this turn's non-answer line and returns its ledger row, or null when
   * the transport took it and the row did not land. Throws only when the transport did not
   * take it. */
  sendLine: (line: string) => Promise<{ channelMessageId: string | null }>;
  /** Writes the promise against the ack's row. Never throws (promise.ts). */
  recordPromise: (input: {
    task: AckTask;
    ackChannelMessageId: string;
    language: ReplyLanguage | null;
  }) => Promise<AckPromiseRecordOutcome>;
  /** Pages #ops once per hour per site (failure-page.ts `pageOps`). Never throws. */
  page: (page: AckUnwrittenPage) => Promise<unknown>;
  /**
   * The holding tapback for a turn the ack does not cover, or null where there is none to
   * send: SMS, reactions dark, no parent message id, or the holding line switched off.
   */
  tapback: {
    composer: HoldingTapbackComposer;
    send: (reaction: ParentReaction) => Promise<void>;
  } | null;
  log: Pick<Console, 'info' | 'warn'>;
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

/** Arm the one ack for one turn. It fires at most once. */
export function armAckEta(input: AckEtaArm): AckEtaLine {
  let settled = false;
  let reported = false;
  let outcome: AckEtaOutcome | null = null;

  const holdingTapback = async (why: 'not_a_slow_ask' | 'task_unread' | 'ack_unwritten') => {
    if (settled) return;
    if (!input.tapback) {
      outcome = why;
      input.log.info({ outcome }, 'ack eta: no ack for this turn');
      return;
    }
    const picked = await input.tapback.composer.compose();
    if (settled) return;
    if (picked.status !== 'composed') {
      outcome = 'tapback_unsent';
      input.log.warn(
        { outcome, why, reason: picked.reason },
        'ack eta: no ack, and no tapback either',
      );
      return;
    }
    const tapback = input.tapback;
    track(
      tapback.send(picked.reaction).then(
        () => {
          if (outcome === null) outcome = 'tapback_sent';
          input.log.info({ outcome, why }, 'ack eta: no ack for this turn, the tapback went');
        },
        (err: unknown) => {
          if (outcome === null) outcome = 'tapback_unsent';
          input.log.warn(
            { outcome, why, err: errName(err) },
            'ack eta: no ack, and the tapback did not land',
          );
        },
      ),
    );
  };

  type AckKind =
    | { kind: 'stop' }
    | { kind: 'slow'; task: AckTask; language: ReplyLanguage | null }
    | { kind: 'tapback'; why: 'not_a_slow_ask' | 'task_unread' };

  let decided: Promise<AckKind> | null = null;
  const inflight: Promise<void>[] = [];

  function track(pending: Promise<void>): Promise<void> {
    inflight.push(pending);
    return pending;
  }

  function decide(): Promise<AckKind> {
    decided ??= (async (): Promise<AckKind> => {
      let read: HoldingLineRead;
      try {
        read = await input.read();
      } catch (err) {
        if (!settled) {
          outcome = 'read_failed';
          input.log.warn(
            { outcome, err: errName(err) },
            'ack eta: the screen read failed, nothing sent, the answer is still coming',
          );
        }
        return { kind: 'stop' };
      }
      if (settled) return { kind: 'stop' };
      if (read.status === 'withheld') {
        outcome = read.reason;
        input.log.info({ outcome }, 'ack eta: withheld, the answer is still coming');
        return { kind: 'stop' };
      }
      // The queue is at-least-once. A failed read goes on: the send's per-text Linq key
      // still holds this text to one ack.
      const promised = await input.alreadyPromised().catch((err: unknown) => {
        input.log.warn({ err: errName(err) }, 'ack eta: the promise read failed');
        return false;
      });
      if (settled) return { kind: 'stop' };
      if (promised) {
        outcome = 'ack_already_sent';
        input.log.info({ outcome }, 'ack eta: this text already has its ack');
        return { kind: 'stop' };
      }
      const reading = await input.reader.read(input.parentText);
      if (settled) return { kind: 'stop' };
      if (reading.status === 'unread') {
        await input.page({ stage: 'read', reason: reading.reason });
        return { kind: 'tapback', why: 'task_unread' };
      }
      if (reading.task === 'none') return { kind: 'tapback', why: 'not_a_slow_ask' };
      return { kind: 'slow', task: reading.task, language: read.language };
    })();
    return decided;
  }

  async function sendAck(task: AckTask, language: ReplyLanguage | null): Promise<void> {
    const composed = await input.writer.ack({
      task,
      withinMinutes: input.withinMinutes,
      language,
    });
    if (settled) return;
    if (composed.status !== 'composed') {
      await input.page({ stage: 'ack', reason: composed.reason });
      await holdingTapback('ack_unwritten');
      return;
    }
    await track(
      (async () => {
        let sent: { channelMessageId: string | null };
        try {
          sent = await input.sendLine(composed.line);
        } catch (err) {
          outcome = 'ack_send_failed';
          input.log.warn(
            { outcome, task, err: errName(err) },
            'ack eta: the ack did not go, the answer is still coming',
          );
          return;
        }
        if (sent.channelMessageId === null) {
          outcome = 'ack_sent_unrecorded';
          input.log.warn(
            { outcome, task },
            'ack eta: the ack went, its ledger row did not, so no late note can follow it',
          );
          return;
        }
        outcome = 'ack_sent';
        const recorded = await input.recordPromise({
          task,
          ackChannelMessageId: sent.channelMessageId,
          language,
        });
        input.log.info(
          {
            outcome,
            task,
            withinMinutes: input.withinMinutes,
            promise: recorded.status,
            ...(recorded.status === 'not_recorded' ? { reason: recorded.reason } : {}),
          },
          'ack eta: the ack went while the answer is composed',
        );
      })(),
    );
  }

  /** The 7s tapback on a slow ask whose text ack is still waiting. Does not replace it. */
  async function silentTapback(): Promise<void> {
    if (settled || !input.tapback) return;
    const picked = await input.tapback.composer.compose();
    if (settled || picked.status !== 'composed') return;
    const tapback = input.tapback;
    await track(
      tapback.send(picked.reaction).then(
        () => {
          if (outcome === null) outcome = 'tapback_sent';
          input.log.info({ outcome: 'tapback_sent' }, 'ack eta: tapback went, the text ack waits');
        },
        (err: unknown) => {
          input.log.warn(
            { err: errName(err) },
            'ack eta: the tapback did not land, the text ack still waits',
          );
        },
      ),
    );
  }

  const fire = async () => {
    const kind = await decide();
    if (settled || kind.kind === 'stop') return;
    if (kind.kind === 'tapback') {
      await holdingTapback(kind.why);
      return;
    }
    await sendAck(kind.task, kind.language);
  };

  const split = input.ackAfterMs !== undefined && input.ackAfterMs > input.afterMs;
  const timers = [
    setTimeout(() => {
      void (split ? earlyTapback() : fire());
    }, input.afterMs),
  ];
  if (split && input.ackAfterMs !== undefined) {
    const ackAfterMs = input.ackAfterMs;
    timers.push(
      setTimeout(() => {
        void lateAck();
      }, ackAfterMs),
    );
  }
  for (const timer of timers) {
    if (typeof timer.unref === 'function') timer.unref();
  }

  async function earlyTapback(): Promise<void> {
    const kind = await decide();
    if (settled || kind.kind === 'stop') return;
    if (kind.kind === 'slow') {
      await silentTapback();
      return;
    }
    await holdingTapback(kind.why);
  }

  async function lateAck(): Promise<void> {
    const kind = await decide();
    if (settled || kind.kind !== 'slow') return;
    await sendAck(kind.task, kind.language);
  }

  return {
    async settle() {
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      if (inflight.length > 0) await Promise.all(inflight);
      if (outcome) return outcome;
      if (!reported) {
        reported = true;
        input.log.info({ outcome: 'answered_first' }, 'ack eta: the answer came first');
      }
      return 'answered_first';
    },
  };
}
