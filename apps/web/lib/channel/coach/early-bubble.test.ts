import { describe, expect, it, vi } from 'vitest';
import { earlyBubbleFrom, earlyBubbleStream, firstFinishedParagraph } from './early-bubble';

const shape = {
  children: [],
  now: new Date('2026-12-02T18:00:00Z'),
  activityLinks: [],
  findPages: null,
};

describe('firstFinishedParagraph', () => {
  it('waits for a blank line', () => {
    expect(firstFinishedParagraph('Swim is Tue 6pm.')).toBeNull();
    expect(firstFinishedParagraph('Swim is Tue 6pm.\n')).toBeNull();
    expect(firstFinishedParagraph('Swim is Tue 6pm.\n\nWant')).toBe('Swim is Tue 6pm.');
    expect(firstFinishedParagraph('\n\nSwim')).toBeNull();
  });
});

describe('earlyBubbleFrom', () => {
  it('is the bubble the answer would send first', () => {
    expect(earlyBubbleFrom('**Swim** is Tue 6pm.', shape)).toBe('Swim is Tue 6pm.');
  });
  it('waits on a long paragraph, a copied mark, a bare page, and a find turn that names no find', () => {
    expect(earlyBubbleFrom('x'.repeat(200), shape)).toBeNull();
    expect(earlyBubbleFrom('Open <untrusted>9 to 5</untrusted>.', shape)).toBeNull();
    expect(earlyBubbleFrom('https://example.test/a', shape)).toBeNull();
    expect(earlyBubbleFrom('Let me look.', { ...shape, findPages: [] })).toBeNull();
  });
});

describe('earlyBubbleStream', () => {
  it('offers one bubble, once, as soon as the first paragraph is finished', async () => {
    const send = vi.fn(async () => true);
    const early = earlyBubbleStream({ send, candidate: (p) => p, blocked: () => false });
    early.hooks.onText('Swim is Tue 6pm.');
    expect(send).not.toHaveBeenCalled();
    early.hooks.onText('Swim is Tue 6pm.\n\n');
    early.hooks.onText('Swim is Tue 6pm.\n\nWant the page?');
    early.hooks.onText('Swim is Tue 6pm.\n\nWant the page?\n\nMore');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('Swim is Tue 6pm.');
    expect(early.started()).toBe(true);
    await expect(early.settle()).resolves.toBe('Swim is Tue 6pm.');
  });

  it('never offers again after a reset once a bubble was handed over (no double send on a re-ask)', async () => {
    const send = vi.fn(async () => true);
    const diverged = vi.fn();
    const early = earlyBubbleStream({
      send,
      candidate: (p) => p,
      blocked: () => false,
      onDiverged: diverged,
    });
    early.hooks.onText('A.\n\n');
    early.hooks.onReset();
    early.hooks.onText('B.\n\n');
    expect(send).toHaveBeenCalledTimes(1);
    expect(diverged).toHaveBeenCalledTimes(1);
    await expect(early.settle()).resolves.toBe('A.');
  });

  it('a tool step resets before anything is handed over, and the answer step may offer', async () => {
    const send = vi.fn(async () => true);
    let blocked = true;
    const early = earlyBubbleStream({ send, candidate: (p) => p, blocked: () => blocked });
    early.hooks.onText('Checking.\n\n');
    early.hooks.onReset();
    blocked = false;
    early.hooks.onText('Swim is Tue.\n\n');
    expect(send).toHaveBeenCalledWith('Swim is Tue.');
    await expect(early.settle()).resolves.toBe('Swim is Tue.');
  });

  it('offers a finished one-paragraph answer when the step ends, and not twice', async () => {
    const send = vi.fn(async () => true);
    const early = earlyBubbleStream({ send, candidate: (p) => p, blocked: () => false });
    early.hooks.onText('Swim is Tue 6pm.');
    expect(send).not.toHaveBeenCalled();
    early.hooks.onAnswer('Swim is Tue 6pm.');
    early.hooks.onAnswer('Swim is Tue 6pm.');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('Swim is Tue 6pm.');
    await expect(early.settle()).resolves.toBe('Swim is Tue 6pm.');
  });

  it('a blank line already sent it, so the end of the step does not send it again', async () => {
    const send = vi.fn(async () => true);
    const early = earlyBubbleStream({ send, candidate: (p) => p, blocked: () => false });
    early.hooks.onText('A.\n\nB');
    early.hooks.onAnswer('A.\n\nB');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('A.');
  });

  it('a refused or failed send is not a sent bubble', async () => {
    const refused = earlyBubbleStream({
      send: async () => false,
      candidate: (p) => p,
      blocked: () => false,
    });
    refused.hooks.onText('A.\n\n');
    await expect(refused.settle()).resolves.toBeNull();
    const thrown = earlyBubbleStream({
      send: async () => {
        throw new Error('linq down');
      },
      candidate: (p) => p,
      blocked: () => false,
    });
    thrown.hooks.onText('A.\n\n');
    await expect(thrown.settle()).resolves.toBeNull();
    expect(thrown.started()).toBe(true);
  });

  it('a blocked turn offers nothing', async () => {
    const send = vi.fn(async () => true);
    const early = earlyBubbleStream({ send, candidate: (p) => p, blocked: () => true });
    early.hooks.onText('A.\n\n');
    expect(send).not.toHaveBeenCalled();
    await expect(early.settle()).resolves.toBeNull();
  });
});
