import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * VIL-767 — what Hale answers one group turn with, for the group loop guard.
 *
 * The scope follows the turn, not the clock: a reminder another process sends, or Hale's
 * answer to somebody else in the same chat at the same moment, is outside it and is never
 * counted. Outside a tallied turn every call here does nothing, and only the door opens one,
 * with `GROUP_LOOP_GUARD_ENABLED` on.
 */
export interface GroupReplyTally {
  /** Runs the turn inside this tally. */
  run<T>(turn: () => Promise<T>): Promise<T>;
  /** The turn was handed to the coach, whose one answer leaves from another process. */
  noteQueued(): void;
  /** Messages Linq accepted into the chat, plus answers handed to the coach. */
  count(): number;
}

type TallyScope = { chatId: string; accepted: Set<string> };

const scope = new AsyncLocalStorage<TallyScope>();

export function groupReplyTally(chatId: string): GroupReplyTally {
  const tally: TallyScope = { chatId, accepted: new Set() };
  let queued = 0;
  return {
    run: (turn) => scope.run(tally, turn),
    noteQueued: () => {
      queued += 1;
    },
    count: () => tally.accepted.size + queued,
  };
}

/** Linq accepted a message into this chat. Counted once per provider message id. */
export function noteGroupReplySent(chatId: string, providerMessageId: string): void {
  const tally = scope.getStore();
  if (tally?.chatId === chatId) tally.accepted.add(providerMessageId);
}
