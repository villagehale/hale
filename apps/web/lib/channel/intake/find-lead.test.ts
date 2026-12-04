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
  it('sends the known reply before a slow find resolves, and never invents a line', async () => {
    const sent: string[][] = [];
    let released = false;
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
      keepTyping: () => {},
    });
    await vi.waitUntil(() => clock.armed() > 0);
    clock.fire();
    await vi.waitUntil(() => sent.length > 0);
    expect(sent[0]).toEqual(['How old are your kids?']);
    expect(released).toBe(false);
    expect(sent.join('\n')).not.toMatch(/I'll look|look for next/);
    released = true;
    release({ line: 'Saturday swim, ages 3-5' });
    const outcome = await lead;
    expect(outcome.knownSent).toBe(true);
    expect(outcome.resultsSent).toBe(true);
    expect(sent[1]?.join('\n')).toContain('https://example.com/swim');
    expect(sent[1]?.join('\n')).not.toContain('How old are your kids?');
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
    await vi.waitUntil(() => knew);
    expect(sent).toEqual([]);
    release({ line: 'Saturday swim' });
    const outcome = await lead;
    expect(outcome.knownSent).toBe(false);
    expect(outcome.resultsSent).toBe(true);
    expect(sent).toEqual([['Saturday swim']]);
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
