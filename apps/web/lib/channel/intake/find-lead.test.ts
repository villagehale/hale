import { describe, expect, it, vi } from 'vitest';
import { type FindLeadClock, runFindLead } from './find-lead';

function manualClock(): { clock: FindLeadClock; armed: () => number; fire(): void } {
  const pending: Array<() => void> = [];
  return {
    clock: {
      now: () => 0,
      delay(_ms, onFire) {
        pending.push(onFire);
        return () => {
          const at = pending.indexOf(onFire);
          if (at >= 0) pending.splice(at, 1);
        };
      },
    },
    armed: () => pending.length,
    fire() {
      pending.shift()?.();
    },
  };
}

describe('runFindLead', () => {
  it('waits for a slow find and sends one reply, with no later stitch', async () => {
    const sent: string[][] = [];
    let release: (value: { line: string }) => void = () => {};
    const find = new Promise<{ line: string }>((resolve) => {
      release = resolve;
    });
    const clock = manualClock();
    const lead = runFindLead({
      find,
      known: async () => ['How old are your kids?'],
      hasLine: (value) => value.line.length > 0,
      isEmpty: () => false,
      composeResults: async (value) => [
        value.line,
        'https://example.com/swim',
        'How old are your kids?',
      ],
      composeEmpty: async () => ['Nothing posted for this week.'],
      deliver: async (bubbles) => {
        sent.push([...bubbles]);
      },
      budgetMs: 8_000,
      clock: clock.clock,
      keepTyping: () => {},
    });
    await vi.waitUntil(() => clock.armed() > 0);
    clock.fire();
    expect(sent).toEqual([]);
    release({ line: 'Saturday swim, ages 3-5' });
    const outcome = await lead;
    expect(outcome.knownSent).toBe(false);
    expect(outcome.resultsSent).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.join('\n')).toContain('https://example.com/swim');
    expect(sent[0]?.join('\n')).toContain('How old are your kids?');
  });

  it('holds the known reply until a slow find lands, then delivers one burst', async () => {
    const sent: string[][] = [];
    let release: (value: { line: string }) => void = () => {};
    const find = new Promise<{ line: string }>((resolve) => {
      release = resolve;
    });
    const clock = manualClock();
    const lead = runFindLead({
      find,
      known: async () => ['How old are your kids?'],
      hasLine: (value) => value.line.length > 0,
      isEmpty: () => false,
      composeResults: async (value) => [value.line, 'https://example.com/swim'],
      composeEmpty: async () => ['Nothing posted for this week.'],
      deliver: async (bubbles) => {
        sent.push([...bubbles]);
      },
      budgetMs: 8_000,
      clock: clock.clock,
    });
    await vi.waitUntil(() => clock.armed() > 0);
    clock.fire();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([]);
    release({ line: 'Saturday swim, ages 3-5' });
    const outcome = await lead;
    expect(outcome.resultsSent).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.join('\n')).toContain('Saturday swim, ages 3-5');
    expect(sent[0]?.join('\n')).toContain('How old are your kids?');
    expect(sent.join('\n')).not.toMatch(/I'll look|look for next/);
  });

  it('does not send a placeholder when the known reply is empty', async () => {
    const sent: string[][] = [];
    const clock = manualClock();
    let release: (value: { line: string }) => void = () => {};
    let knew = false;
    const lead = runFindLead({
      find: new Promise<{ line: string }>((resolve) => {
        release = resolve;
      }),
      known: async () => {
        knew = true;
        return [];
      },
      hasLine: (value) => value.line.length > 0,
      isEmpty: () => false,
      composeResults: async (value) => [value.line],
      composeEmpty: async () => [],
      deliver: async (bubbles) => {
        sent.push([...bubbles]);
      },
      budgetMs: 8_000,
      clock: clock.clock,
    });
    await vi.waitUntil(() => clock.armed() > 0);
    clock.fire();
    expect(sent).toEqual([]);
    expect(knew).toBe(false);
    release({ line: 'Saturday swim' });
    const outcome = await lead;
    expect(outcome.knownSent).toBe(false);
    expect(outcome.resultsSent).toBe(true);
    expect(sent).toEqual([['Saturday swim']]);
  });

  it('leaves a slow find for the caller to send', async () => {
    const sent: string[][] = [];
    let release: (value: { line: string }) => void = () => {};
    const clock = manualClock();
    const lead = runFindLead({
      find: new Promise<{ line: string }>((resolve) => {
        release = resolve;
      }),
      known: async () => {
        throw new Error('known reply is not composed when the caller sends');
      },
      hasLine: () => true,
      isEmpty: () => false,
      composeResults: async () => {
        throw new Error('compose is the callers on the deferred path');
      },
      composeEmpty: async () => [],
      deliver: async (bubbles) => {
        sent.push([...bubbles]);
      },
      budgetMs: 8_000,
      clock: clock.clock,
      deferFastPath: true,
    });
    await vi.waitUntil(() => clock.armed() > 0);
    clock.fire();
    await Promise.resolve();
    expect(sent).toEqual([]);
    release({ line: 'Saturday swim' });
    const outcome = await lead;
    expect(outcome.decision).toBe('results_first');
    expect(outcome.value).toEqual({ line: 'Saturday swim' });
    expect(sent).toEqual([]);
    expect(outcome.knownSent).toBe(false);
    expect(outcome.resultsSent).toBe(false);
  });

  it('leaves a fast find for the caller to send', async () => {
    const sent: string[][] = [];
    const outcome = await runFindLead({
      find: Promise.resolve({ line: 'Saturday swim' }),
      known: async () => {
        throw new Error('known reply is not composed when the find is in time');
      },
      hasLine: () => true,
      isEmpty: () => false,
      composeResults: async () => {
        throw new Error('compose is the callers on the fast path');
      },
      composeEmpty: async () => [],
      deliver: async (bubbles) => {
        sent.push([...bubbles]);
      },
      budgetMs: 8_000,
      deferFastPath: true,
    });
    expect(outcome.decision).toBe('results_first');
    expect(outcome.value).toEqual({ line: 'Saturday swim' });
    expect(sent).toEqual([]);
    expect(outcome.knownSent).toBe(false);
    expect(outcome.resultsSent).toBe(false);
  });
});
