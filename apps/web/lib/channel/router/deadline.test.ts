import { describe, expect, it } from 'vitest';
import {
  DeadlineError,
  assertTurnLive,
  holdTurnForTail,
  runTurn,
  runTurnThen,
  turnDeadlineSignal,
  turnQuerySignal,
  withTimeout,
} from './deadline';

describe('withTimeout', () => {
  it('rejects with the named reason when the work does not settle', async () => {
    await expect(withTimeout(new Promise(() => {}), 20, 'reader_timeout')).rejects.toMatchObject({
      name: 'DeadlineError',
      reason: 'reader_timeout',
    });
  });

  it('returns the value when the work finishes first', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 50, 'reader_timeout')).resolves.toBe('ok');
  });
});

describe('runTurn', () => {
  it('rejects when the signal aborts and does not leave the work unhandled', async () => {
    const signal = AbortSignal.timeout(20);
    const pending = runTurn(signal, () => new Promise(() => {}));
    await expect(pending).rejects.toBeInstanceOf(DeadlineError);
  });

  it('a held tail lets the turn finish after the deadline and still send', async () => {
    const signal = turnDeadlineSignal(30);
    const pending = runTurn(signal, async () => {
      holdTurnForTail(200);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assertTurnLive();
      return 'sent';
    });
    await expect(pending).resolves.toBe('sent');
    expect(signal.aborted).toBe(true);
  });

  it('a held tail still ends when the tail itself runs out', async () => {
    const signal = turnDeadlineSignal(20);
    const pending = runTurn(signal, () => {
      holdTurnForTail(40);
      return new Promise(() => {});
    });
    await expect(pending).rejects.toBeInstanceOf(DeadlineError);
  });

  it('the query signal stays open through a held tail and aborts when nothing is held', async () => {
    const held = turnDeadlineSignal(30);
    const queries = turnQuerySignal(held);
    await runTurn(held, async () => {
      holdTurnForTail(200);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(queries.aborted).toBe(false);
      return 'ok';
    });
    expect(held.aborted).toBe(true);
    expect(queries.aborted).toBe(false);

    const bare = turnDeadlineSignal(20);
    const bareQueries = turnQuerySignal(bare);
    await expect(runTurn(bare, () => new Promise(() => {}))).rejects.toBeInstanceOf(DeadlineError);
    expect(bareQueries.aborted).toBe(true);
  });
});

describe('runTurnThen', () => {
  it('returns the turn even when the deadline fires while trailed work is still going', async () => {
    const signal = AbortSignal.timeout(30);
    let finished = false;
    const trailed = new Promise<void>((resolve) => {
      setTimeout(() => {
        finished = true;
        resolve();
      }, 60);
    });
    await expect(runTurnThen(signal, async () => 'sent', [trailed])).resolves.toBe('sent');
    expect(finished).toBe(true);
    expect(signal.aborted).toBe(true);
  });
});
