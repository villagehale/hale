import { describe, expect, it, vi } from 'vitest';
import { SHARED_GROUP_VOICE_SKILL, sharedGroupLineInput } from './shared-group-line-input';
import { sharedLineUsable } from './shared-group-voice';

describe('shared group line input', () => {
  it('gives the intro one question and the stop no question', () => {
    const intro = sharedGroupLineInput({ kind: 'intro', adderFirstName: 'Mei' }, 'en');
    expect(intro.questions).toBe(1);
    expect(intro).not.toHaveProperty('maxChars');
    expect(intro.facts.adderFirstName).toBe('Mei');
    const stop = sharedGroupLineInput({ kind: 'member_stop', name: 'Jordan' }, 'en');
    expect(stop.questions).toBe(0);
    expect(stop.wayOut).toBe(true);
  });

  it('refuses a stop confirmation that names a keyword only with the flag on (VIL-744)', () => {
    const stop = sharedGroupLineInput({ kind: 'member_stop', name: 'Jordan' }, 'en');
    const teaches = 'Got it Jordan, I will leave you out. Reply START if you change your mind.';
    const plain = 'Got it Jordan, I will leave you out of this chat.';
    try {
      vi.stubEnv('NO_STOP_KEYWORD_COPY_ENABLED', 'false');
      expect(sharedLineUsable(teaches, stop)).toBe(true);
      vi.stubEnv('NO_STOP_KEYWORD_COPY_ENABLED', 'true');
      expect(sharedLineUsable(teaches, stop)).toBe(false);
      expect(sharedLineUsable(plain, stop)).toBe(true);

      const afterStop = sharedGroupLineInput({ kind: 'member_stop', name: 'Jordan' }, 'en', {
        parentWords: 'STOP',
        threadSaid: [{ speaker: 'Jordan', text: 'STOP' }],
      });
      expect(
        sharedLineUsable('Got it. "STOP" is noted, and I will leave you out.', afterStop),
      ).toBe(false);
      const shoutedName = sharedGroupLineInput({ kind: 'member_stop', name: 'HELP' }, 'en');
      expect(sharedLineUsable('Got it HELP, I will leave you out.', shoutedName)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never refuses a line for its length', () => {
    const answer = sharedGroupLineInput({ kind: 'answer', lookup: null }, 'en');
    expect(
      sharedLineUsable(`${'Saturday at the pool works for the group. '.repeat(20)}`, answer),
    ).toBe(true);
  });

  it('refuses a private token, a URL, and a second question', () => {
    const answer = sharedGroupLineInput({ kind: 'answer', lookup: null }, 'en');
    expect(sharedLineUsable('Saturday at the pool the thread already named.', answer)).toBe(true);
    expect(sharedLineUsable('Saturday morning at the park?', answer)).toBe(true);
    expect(sharedLineUsable('Zephyrina has soccer', answer, ['Zephyrina'])).toBe(false);
    expect(sharedLineUsable('See https://example.com', answer)).toBe(false);
    expect(sharedLineUsable('Are you in? What time?', answer)).toBe(false);
    expect(sharedLineUsable('TODO-Design: placeholder', answer)).toBe(false);
  });

  it('hands the model facts and a skill name, not a parent line', () => {
    const intro = sharedGroupLineInput({ kind: 'intro', adderFirstName: 'Mei' }, 'en');
    expect(intro.skill).toBe(SHARED_GROUP_VOICE_SKILL);
    expect(intro.facts).toEqual({ adderFirstName: 'Mei' });
    expect(intro).not.toHaveProperty('line');
  });
});
