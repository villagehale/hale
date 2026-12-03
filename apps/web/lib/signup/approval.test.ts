import { describe, expect, it } from 'vitest';
import {
  approvalWindow,
  shownPriceDecision,
  signupReactionDecision,
  soleOpenSessionIndex,
} from './approval';
import type { SignupSession } from './types';

const swim = (
  id: string,
  label: string,
  priceCents: number | null,
  full = false,
): SignupSession => ({
  id,
  label,
  startsAt: '2026-12-13T14:00:00.000Z',
  endsAt: '2026-12-13T15:00:00.000Z',
  full,
  priceCents,
});

describe('signup tapback', () => {
  const asked = {
    onAsk: true,
    status: 'pending',
    proposedSessionId: 'sat-9',
    openSessionCount: 1,
  };

  it('a like or a love on the ask is a yes for that session', () => {
    expect(
      signupReactionDecision({ ...asked, event: 'reaction.added', reactionType: 'like' }),
    ).toEqual({ action: 'consent', sessionId: 'sat-9' });
    expect(
      signupReactionDecision({ ...asked, event: 'reaction.added', reactionType: 'love' }),
    ).toEqual({ action: 'consent', sessionId: 'sat-9' });
  });

  it('a like on any other message is ignored', () => {
    expect(
      signupReactionDecision({
        ...asked,
        onAsk: false,
        event: 'reaction.added',
        reactionType: 'like',
      }),
    ).toEqual({ action: 'ignore' });
  });

  it('a dislike declines and a question does not approve', () => {
    expect(
      signupReactionDecision({ ...asked, event: 'reaction.added', reactionType: 'dislike' }),
    ).toEqual({ action: 'decline' });
    expect(
      signupReactionDecision({ ...asked, event: 'reaction.added', reactionType: 'question' }),
    ).toEqual({ action: 'unclear' });
    for (const reactionType of ['laugh', 'emphasize', 'custom', 'sticker']) {
      expect(signupReactionDecision({ ...asked, event: 'reaction.added', reactionType })).toEqual({
        action: 'ignore',
      });
    }
  });

  it('does not pick a session when several are open and none was proposed', () => {
    expect(
      signupReactionDecision({
        ...asked,
        proposedSessionId: null,
        openSessionCount: 2,
        event: 'reaction.added',
        reactionType: 'like',
      }),
    ).toEqual({ action: 'unclear' });
  });

  it('taking the like back before submit voids the yes', () => {
    expect(
      signupReactionDecision({ ...asked, event: 'reaction.removed', reactionType: 'like' }),
    ).toEqual({ action: 'void' });
    expect(
      signupReactionDecision({
        ...asked,
        status: 'submitting',
        event: 'reaction.removed',
        reactionType: 'love',
      }),
    ).toEqual({ action: 'ignore' });
  });

  it('a like while the browser is already running is not a second yes', () => {
    expect(
      signupReactionDecision({
        ...asked,
        status: 'submitting',
        event: 'reaction.added',
        reactionType: 'like',
      }),
    ).toEqual({ action: 'ignore' });
  });
});

describe('numbered session pick', () => {
  const sessions = [swim('tue', 'Tue 4:30', 12000), swim('thu', 'Thu 4:30', 12000)];

  it('a reply that is only the index selects that open session', () => {
    expect(soleOpenSessionIndex('2', sessions)?.id).toBe('thu');
    expect(soleOpenSessionIndex(' 1 ', sessions)?.id).toBe('tue');
  });

  it('a hedge, a word, or an index that is not listed is not a pick', () => {
    expect(soleOpenSessionIndex('2 maybe', sessions)).toBeNull();
    expect(soleOpenSessionIndex('the Thursday one', sessions)).toBeNull();
    expect(soleOpenSessionIndex('3', sessions)).toBeNull();
    expect(soleOpenSessionIndex('0', sessions)).toBeNull();
    expect(soleOpenSessionIndex('02', sessions)).toBeNull();
  });

  it('skips a full session when it numbers the open ones', () => {
    const listed = [swim('full', 'Sat', 1000, true), swim('open', 'Sun', 1000)];
    expect(soleOpenSessionIndex('1', listed)?.id).toBe('open');
  });
});

describe('shown price', () => {
  it('leaves a legacy offer on the price already stored', () => {
    expect(
      shownPriceDecision({
        askRecorded: false,
        shownPriceCents: null,
        approvedPriceCents: null,
        sessionPriceCents: 1800,
      }),
    ).toEqual({ kind: 'keep', approvedPriceCents: null });
  });

  it('binds the price the ask showed when the session still lists it', () => {
    expect(
      shownPriceDecision({
        askRecorded: true,
        shownPriceCents: 8500,
        approvedPriceCents: null,
        sessionPriceCents: 8500,
      }),
    ).toEqual({ kind: 'bind', approvedPriceCents: 8500 });
  });

  it('a changed price voids the yes', () => {
    expect(
      shownPriceDecision({
        askRecorded: true,
        shownPriceCents: 12000,
        approvedPriceCents: null,
        sessionPriceCents: 13500,
      }),
    ).toEqual({ kind: 'drift', shownPriceCents: 13500 });
  });

  it('a free session binds no charge', () => {
    expect(
      shownPriceDecision({
        askRecorded: true,
        shownPriceCents: null,
        approvedPriceCents: null,
        sessionPriceCents: 0,
      }),
    ).toEqual({ kind: 'bind', approvedPriceCents: 0 });
  });
});

describe('approval window', () => {
  const now = new Date('2026-12-01T15:00:00.000Z');

  it('reminds two hours before a known session and lapses at the session', () => {
    const window = approvalWindow({
      now,
      sessions: [{ full: false, startsAt: '2026-12-01T20:00:00.000Z' }],
    });
    expect(window.replyBy.toISOString()).toBe('2026-12-01T20:00:00.000Z');
    expect(window.reminderAt?.toISOString()).toBe('2026-12-01T18:00:00.000Z');
  });

  it('without a close, reminds at 24 hours and lapses at 72', () => {
    const window = approvalWindow({ now, sessions: [] });
    expect(window.reminderAt?.toISOString()).toBe('2026-12-02T15:00:00.000Z');
    expect(window.replyBy.toISOString()).toBe('2026-12-04T15:00:00.000Z');
  });
});
