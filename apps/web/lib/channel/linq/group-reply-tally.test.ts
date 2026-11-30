import { describe, expect, it } from 'vitest';
import { groupReplyTally, noteGroupReplySent } from './group-reply-tally';

/** VIL-767 · what one group turn answered, and nothing another turn or another chat sent. */

const pause = () => new Promise((resolve) => setTimeout(resolve, 1));

describe('groupReplyTally', () => {
  it('counts what Linq accepted into this chat, once per provider message', async () => {
    const tally = groupReplyTally('chat-a');
    await tally.run(async () => {
      noteGroupReplySent('chat-a', 'm-1');
      await pause();
      noteGroupReplySent('chat-a', 'm-1');
      noteGroupReplySent('chat-a', 'm-2');
    });
    expect(tally.count()).toBe(2);
  });

  it('never counts a text into another chat, such as a 1:1', async () => {
    const tally = groupReplyTally('chat-a');
    await tally.run(async () => noteGroupReplySent('chat-1to1', 'm-1'));
    expect(tally.count()).toBe(0);
  });

  it('never counts a send outside the turn, however close in time', async () => {
    const tally = groupReplyTally('chat-a');
    const turn = tally.run(async () => {
      await pause();
      noteGroupReplySent('chat-a', 'reply');
    });
    noteGroupReplySent('chat-a', 'reminder');
    await turn;
    noteGroupReplySent('chat-a', 'later');
    expect(tally.count()).toBe(1);
  });

  it('keeps two turns in one chat apart', async () => {
    const one = groupReplyTally('chat-a');
    const two = groupReplyTally('chat-a');
    await Promise.all([
      one.run(async () => {
        await pause();
        noteGroupReplySent('chat-a', 'one');
      }),
      two.run(async () => {
        noteGroupReplySent('chat-a', 'two-a');
        await pause();
        noteGroupReplySent('chat-a', 'two-b');
      }),
    ]);
    expect([one.count(), two.count()]).toEqual([1, 2]);
  });

  it('counts a turn handed to the coach as its one answer', () => {
    const tally = groupReplyTally('chat-a');
    tally.noteQueued();
    expect(tally.count()).toBe(1);
  });
});
