import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OptOutReader } from '~/lib/channel/intake/opt-out-reader';
import {
  optOutReadingClearsStop,
  rereadUnreadOptOut,
  unreadOptOutBodiesForTurn,
  unreadOptOutRereadTexts,
} from './opt-out-reread';

afterEach(() => {
  vi.useRealTimers();
});

describe('signup opt-out re-read', () => {
  it('clears only a reading that is clearly not a stop', () => {
    expect(optOutReadingClearsStop({ intent: 'none', confirmation: '', language: null })).toBe(
      true,
    );
    expect(optOutReadingClearsStop({ intent: 'start', confirmation: '', language: null })).toBe(
      true,
    );
    expect(optOutReadingClearsStop({ intent: 'stop', confirmation: '', language: null })).toBe(
      false,
    );
    expect(
      optOutReadingClearsStop({ intent: 'crisis_emergency', confirmation: '', language: null }),
    ).toBe(false);
    expect(
      optOutReadingClearsStop({ intent: 'leave_group', confirmation: '', language: null }),
    ).toBe(false);
    expect(optOutReadingClearsStop(null)).toBe(false);
  });

  it('names a malformed re-read when the reader returns null', async () => {
    const reader: OptOutReader = { read: async () => null };
    const result = await rereadUnreadOptOut(`malformed ${Math.random()}`, reader, 50);
    expect(result.reading).toBeNull();
    expect(result.fail).toBe('malformed');
  });

  it('names a slow re-read when the reader misses the budget', async () => {
    vi.useFakeTimers();
    const reader: OptOutReader = {
      read: () => new Promise(() => {}),
    };
    const pending = rereadUnreadOptOut(`slow ${Math.random()}`, reader, 25);
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;
    expect(result.reading).toBeNull();
    expect(result.fail).toBe('slow');
  });

  it('stays unread when the re-read throws', async () => {
    const reader: OptOutReader = {
      read: async () => {
        throw new Error('reader down');
      },
    };
    const result = await rereadUnreadOptOut(`threw ${Math.random()}`, reader, 50);
    expect(result.reading).toBeNull();
    expect(result.fail).toBe('threw');
  });

  it('re-reads each unread burst member, even when the joined body carries them', () => {
    expect(
      unreadOptOutRereadTexts('yes, sign Ada up\nplease', ['yes, sign Ada up', 'please']),
    ).toEqual(['yes, sign Ada up', 'please']);
  });

  it('re-reads each unread member when the turn body left one out', () => {
    expect(unreadOptOutRereadTexts('yes, sign Ada up', ['yes, sign Ada up', 'stop'])).toEqual([
      'yes, sign Ada up',
      'stop',
    ]);
  });

  it('stays fail-closed when an unread member has no words', () => {
    expect(unreadOptOutRereadTexts('yes, sign Ada up', ['yes, sign Ada up', ''])).toBeNull();
  });

  it('never falls back to the joined burst body', () => {
    expect(
      unreadOptOutRereadTexts('yes, sign Ada up\nplease stop', undefined, { joinedBurst: true }),
    ).toBeNull();
    expect(
      unreadOptOutRereadTexts('yes, sign Ada up\nplease stop', [], { joinedBurst: true }),
    ).toBeNull();
  });

  it('includes the anchor body when the job is unread even if its row flag is false', () => {
    expect(
      unreadOptOutBodiesForTurn({
        jobUnread: true,
        loneBody: 'yes, sign Ada up\n$900',
        burstMembers: [
          { body: 'yes, sign Ada up', optOutUnread: false },
          { body: '$900', optOutUnread: false },
        ],
      }),
    ).toEqual(['yes, sign Ada up']);
  });

  it('re-reads a folded unread member without the joined body', () => {
    expect(
      unreadOptOutBodiesForTurn({
        jobUnread: false,
        loneBody: 'yes, sign Ada up\n$900',
        burstMembers: [
          { body: 'yes, sign Ada up', optOutUnread: false },
          { body: '$900', optOutUnread: true },
        ],
      }),
    ).toEqual(['$900']);
  });
});
