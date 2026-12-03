import type { SignupSession } from './types';

/**
 * VIL-927 · what a Linq tapback means for one signup ask.
 *
 * A like or a love on a stored ask message is a yes for the session that ask
 * proposed. A dislike is a no. A question is not a yes. Anything else, and a
 * tapback on any other message, is ignored. Taking the like back before the
 * browser opens voids the yes. Structured: no consent word list.
 */

export type SignupTapback = 'like' | 'love' | 'dislike' | 'question' | 'other';

export type SignupReactionDecision =
  | { action: 'consent'; sessionId: string | null }
  | { action: 'decline' }
  | { action: 'unclear' }
  | { action: 'void' }
  | { action: 'ignore' };

export function signupTapback(reactionType: string | null): SignupTapback {
  switch ((reactionType ?? '').trim().toLowerCase()) {
    case 'like':
      return 'like';
    case 'love':
      return 'love';
    case 'dislike':
      return 'dislike';
    case 'question':
      return 'question';
    default:
      return 'other';
  }
}

export function signupReactionDecision(input: {
  event: 'reaction.added' | 'reaction.removed';
  reactionType: string | null;
  /** The reaction's message id is one this ask stored. */
  onAsk: boolean;
  status: string;
  proposedSessionId: string | null;
  /** Open sessions on the offer. More than one, and no proposed session, is not a yes. */
  openSessionCount: number;
}): SignupReactionDecision {
  if (!input.onAsk) return { action: 'ignore' };
  const tap = signupTapback(input.reactionType);
  if (input.event === 'reaction.removed') {
    if ((tap === 'like' || tap === 'love') && input.status === 'pending') return { action: 'void' };
    return { action: 'ignore' };
  }
  if (input.status !== 'pending') return { action: 'ignore' };
  if (tap === 'dislike') return { action: 'decline' };
  if (tap === 'question') return { action: 'unclear' };
  if (tap !== 'like' && tap !== 'love') return { action: 'ignore' };
  if (!input.proposedSessionId && input.openSessionCount !== 1) return { action: 'unclear' };
  return { action: 'consent', sessionId: input.proposedSessionId };
}

/**
 * A reply whose whole text is the index of one open session ("1", "2").
 * That pick is the session. Anything else, including a hedge around a number,
 * is not a pick: the consent model reads it.
 */
export function soleOpenSessionIndex(
  text: string,
  sessions: readonly SignupSession[],
): SignupSession | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 2 || trimmed.startsWith('0')) return null;
  let index = 0;
  for (const char of trimmed) {
    const code = char.codePointAt(0);
    if (code === undefined || code < 48 || code > 57) return null;
    index = index * 10 + (code - 48);
  }
  if (index < 1) return null;
  const open = sessions.filter((session) => !session.full);
  if (index > open.length) return null;
  return open[index - 1] ?? null;
}

/**
 * The price a yes may bind.
 *
 * A row that was never asked under this column keeps the price already stored
 * (often none). An ask that showed one price binds that price only while the
 * session still lists it. A different price is a drift: the old yes is dead.
 * An ask that listed a price per session, with no single shown price, binds the
 * chosen session's listed price.
 */
export function shownPriceDecision(input: {
  askRecorded: boolean;
  shownPriceCents: number | null;
  approvedPriceCents: number | null;
  sessionPriceCents: number | null;
}):
  | { kind: 'keep'; approvedPriceCents: number | null }
  | { kind: 'bind'; approvedPriceCents: number | null }
  | { kind: 'drift'; shownPriceCents: number | null } {
  if (!input.askRecorded && input.shownPriceCents == null) {
    return { kind: 'keep', approvedPriceCents: input.approvedPriceCents };
  }
  const price = input.sessionPriceCents;
  if (price == null || price === 0) return { kind: 'bind', approvedPriceCents: price ?? null };
  if (input.shownPriceCents != null && input.shownPriceCents !== price) {
    return { kind: 'drift', shownPriceCents: price };
  }
  return { kind: 'bind', approvedPriceCents: price };
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * When the one reminder may go, and when silence hands the ask back.
 * A known session start is the deadline (or 72 hours, whichever is sooner).
 * Without one, the reminder is at 24 hours and the ask lapses at 72.
 */
export function approvalWindow(input: {
  now: Date;
  sessions: readonly { full: boolean; startsAt: string }[];
}): { replyBy: Date; reminderAt: Date | null } {
  const now = input.now.getTime();
  const starts = input.sessions
    .filter((session) => !session.full)
    .map((session) => Date.parse(session.startsAt))
    .filter((time) => Number.isFinite(time) && time > now);
  const lapse = now + 72 * HOUR_MS;
  const sessionStart = starts.length > 0 ? Math.min(...starts) : null;
  const replyByMs = sessionStart == null ? lapse : Math.min(sessionStart, lapse);
  if (replyByMs <= now) return { replyBy: new Date(now), reminderAt: null };
  const knownClose = sessionStart != null && sessionStart <= lapse;
  const reminderMs = knownClose ? replyByMs - 2 * HOUR_MS : now + 24 * HOUR_MS;
  if (reminderMs >= replyByMs) return { replyBy: new Date(replyByMs), reminderAt: null };
  return { replyBy: new Date(replyByMs), reminderAt: new Date(reminderMs) };
}
