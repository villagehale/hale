import { describe, expect, it } from 'vitest';
import {
  SHARED_RECORDING_CAP_USD,
  intakeAppendMode,
  withAppendMode,
  withLaterTurnAppend,
} from './intake-append-eval.mjs';

function appendApi() {
  return {
    intakeAppendPromptLogAfter({ priorMessages, userMessage, currentJson, haleReply }) {
      const messages = [
        ...priorMessages.map((message) => ({ role: message.role, content: message.content })),
        { role: 'user', content: userMessage },
      ];
      if (haleReply && haleReply.trim().length > 0) {
        messages.push({ role: 'assistant', content: haleReply });
      }
      return { messages, lastStateJson: currentJson };
    },
    priorForIntakeAppend(log) {
      if (!log || log.messages.length === 0 || !log.lastStateJson) return {};
      return { priorIntakePrompt: log.messages, priorIntakeState: log.lastStateJson };
    },
  };
}

function voiceApi() {
  return {
    intakeComposerAppend(input) {
      const currentJson = JSON.stringify({
        parentWords: input.parentWords,
        recentTurns: input.recentTurns ?? [],
        findLines: input.findLines ?? [],
      });
      const prior = input.priorIntakePrompt ?? [];
      if (prior.length === 0 || !input.priorIntakeState) {
        return { priorMessages: [], userMessage: currentJson, currentJson };
      }
      return {
        priorMessages: prior,
        userMessage: JSON.stringify({ parentWords: input.parentWords, delta: true }),
        currentJson,
      };
    },
  };
}

describe('later-turn append replay', () => {
  it('replays earlier contents when a later turn has recentTurns', () => {
    const voice = voiceApi();
    const input = {
      parentWords: 'anything Saturday under $1?',
      recentTurns: [
        {
          role: 'hale',
          body: 'That Saturday workshop looks fun. Light Circuit is at 10. Want that one?',
        },
      ],
      findLines: ['{"name":"Light Circuit"}'],
    };
    const later = withLaterTurnAppend(voice, appendApi(), input);
    const fields = voice.intakeComposerAppend(later);
    expect(fields.priorMessages.length).toBeGreaterThan(0);
    expect(fields.priorMessages.at(-1)).toEqual({
      role: 'assistant',
      content: 'That Saturday workshop looks fun. Light Circuit is at 10. Want that one?',
    });
    expect(fields.userMessage).not.toBe(fields.currentJson);
    expect(fields.userMessage).toContain('"delta":true');
  });

  it('leaves a first turn with no recentTurns as the full current JSON', () => {
    const voice = voiceApi();
    const input = { parentWords: 'hi', recentTurns: [], findLines: [] };
    const first = withLaterTurnAppend(voice, appendApi(), input);
    const fields = voice.intakeComposerAppend(first);
    expect(fields.priorMessages).toEqual([]);
    expect(fields.userMessage).toBe(fields.currentJson);
  });

  it('leaves a first speak as the full current JSON when recentTurns is only that message', () => {
    const voice = voiceApi();
    const ask = 'anything Saturday under $20?';
    const input = {
      parentWords: ask,
      recentTurns: [{ role: 'parent', body: ask }],
      findLines: [],
    };
    const first = withLaterTurnAppend(voice, appendApi(), input);
    const fields = voice.intakeComposerAppend(first);
    expect(fields.priorMessages).toEqual([]);
    expect(fields.userMessage).toBe(fields.currentJson);
  });

  it('replays the same ask when the find returned on this speak', () => {
    const voice = voiceApi();
    const ask = 'anything Saturday under $1?';
    const input = {
      parentWords: ask,
      recentTurns: [
        {
          role: 'hale',
          body: 'That Saturday workshop looks fun. Light Circuit is at 10. Want that one?',
        },
      ],
      findLines: ['{"name":"Light Circuit"}'],
      search: { ran: true, empty: true },
    };
    const later = withLaterTurnAppend(voice, appendApi(), input);
    const fields = voice.intakeComposerAppend(later);
    expect(fields.priorMessages.length).toBeGreaterThan(0);
    expect(fields.priorMessages[0]?.content).toContain(ask);
    expect(fields.priorMessages[0]?.content).not.toContain('Light Circuit');
    expect(fields.userMessage).toContain('"delta":true');
  });
});

describe('intake append eval mode', () => {
  it('defaults to append on, and --append-off selects the prod path', () => {
    expect(intakeAppendMode(['node', 'eval.mjs', '--cached-only'])).toBe('on');
    expect(intakeAppendMode(['node', 'eval.mjs', '--live', '--append-on'])).toBe('on');
    expect(intakeAppendMode(['node', 'eval.mjs', '--live', '--append-off'])).toBe('off');
    expect(SHARED_RECORDING_CAP_USD).toBe(13);
  });

  it('refuses both append flags together', () => {
    expect(() => intakeAppendMode(['node', 'eval.mjs', '--append-on', '--append-off'])).toThrow(
      /append-on.*append-off|append-off.*append-on/,
    );
  });

  it('replays later-turn append only when the mode is on', () => {
    const voice = voiceApi();
    const input = {
      parentWords: 'anything Saturday under $1?',
      recentTurns: [
        {
          role: 'hale',
          body: 'That Saturday workshop looks fun. Light Circuit is at 10. Want that one?',
        },
      ],
      findLines: ['{"name":"Light Circuit"}'],
    };
    const on = withAppendMode(voice, appendApi(), input, 'on');
    const off = withAppendMode(voice, appendApi(), input, 'off');
    expect(voice.intakeComposerAppend(on).userMessage).toContain('"delta":true');
    expect(off).toBe(input);
    expect(off.priorIntakePrompt).toBeUndefined();
  });
});
