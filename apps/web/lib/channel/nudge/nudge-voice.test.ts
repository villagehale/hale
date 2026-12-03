import { describe, expect, it } from 'vitest';
import type { Nudge } from './nudge-decide.js';
import {
  nudgeFactSlots,
  nudgeVoiceContext,
  nudgeVoiceStrings,
  parseNudgeVoiceAnswer,
} from './nudge-voice.js';

/**
 * VIL-239 · M4 — the voice contract the nudge writer hands the model.
 *
 * What is proved:
 *   - the model is handed the decision's facts and no internal identifiers;
 *   - a voice answer that is not the strict `{ message }` object is rejected.
 */

const REGISTRATION: Nudge = {
  kind: 'registration',
  windowRef: {
    id: 'window-uuid-1',
    municipality: 'richmond_hill',
    programDomain: 'rec_program',
    cycleLabel: 'Fall 2026',
  },
  opensAtLocal: 'Aug 5, 10:30 a.m.',
  kidNames: ['Maya', 'Leo'],
  residentNote: 'residents can register first',
  ageApproximate: false,
};

const SWAP: Nudge = {
  kind: 'weather_swap',
  candidateRef: { id: 'cand-uuid-1', title: 'Library story time', venueName: 'Riverdale Library' },
  day: 'saturday',
  kidNames: ['Maya'],
  weatherFact: 'the weekend forecast is wet',
  whyFacts: ['free', 'indoor'],
};

const DROP_IN: Nudge = {
  kind: 'weekday_dropin',
  candidateRef: { id: 'cand-uuid-3', title: 'EarlyON drop-in', venueName: 'Armour Heights' },
  eventDate: '2026-08-04',
  weekday: 'tuesday',
  kidNames: ['Mia'],
};

describe('nudgeVoiceContext', () => {
  it('hands the model the facts and no internal identifiers', () => {
    const context = JSON.stringify(nudgeVoiceContext(SWAP));
    expect(context).toContain('Library story time');
    expect(context).toContain('the weekend forecast is wet');
    expect(context).not.toContain('cand-uuid-1');
  });

  it('names the town rather than the internal municipality token', () => {
    const context = JSON.stringify(nudgeVoiceContext(REGISTRATION));
    expect(context).toContain('Richmond Hill');
    expect(context).not.toContain('richmond_hill');
  });

  it('tells the model which kind of nudge it is writing', () => {
    expect((nudgeVoiceContext(REGISTRATION) as { kind: string }).kind).toBe('registration');
    expect((nudgeVoiceContext(SWAP) as { kind: string }).kind).toBe('weather_swap');
    expect((nudgeVoiceContext(DROP_IN) as { kind: string }).kind).toBe('weekday_dropin');
  });

  /** The weekday find's context carries a DAY and no date and no time: the row it came
   * from has neither in a form this message may state, and a model handed the ISO key
   * would put it in the text. */
  it('hands the weekday find its day and withholds the raw date', () => {
    const context = JSON.stringify(nudgeVoiceContext(DROP_IN));
    expect(context).toContain('tuesday');
    expect(context).toContain('EarlyON drop-in');
    expect(context).not.toContain('2026-08-04');
    expect(context).not.toContain('cand-uuid-3');
  });
});

describe('nudgeFactSlots', () => {
  it('lists every renderable fact so the lint can ground the voice against them', () => {
    expect(nudgeFactSlots(REGISTRATION)).toEqual(
      expect.arrayContaining(['Richmond Hill', 'Fall 2026', 'Aug 5, 10:30 a.m.', 'Maya', 'Leo']),
    );
    expect(nudgeFactSlots(SWAP)).toEqual(
      expect.arrayContaining([
        'Library story time',
        'Riverdale Library',
        'the weekend forecast is wet',
      ]),
    );
  });

  it('grounds the weekday find on its day, its title and its venue', () => {
    expect(nudgeFactSlots(DROP_IN)).toEqual(
      expect.arrayContaining(['EarlyON drop-in', 'tuesday', 'Armour Heights', 'Mia']),
    );
    expect(nudgeFactSlots(DROP_IN)).not.toContain('2026-08-04');
  });

  it('carries no internal identifier a model could echo', () => {
    expect(nudgeFactSlots(SWAP)).not.toContain('cand-uuid-1');
    expect(nudgeFactSlots(REGISTRATION)).not.toContain('window-uuid-1');
    expect(JSON.stringify(nudgeVoiceContext(REGISTRATION))).not.toContain('window-uuid-1');
  });
});

describe('parseNudgeVoiceAnswer', () => {
  it('reads the message out of a clean JSON object', () => {
    expect(parseNudgeVoiceAnswer('{"message":"Saturday looks good."}')).toEqual({
      message: 'Saturday looks good.',
    });
  });

  it('reads it out of an object wrapped in prose', () => {
    expect(parseNudgeVoiceAnswer('Sure:\n{"message":"ok"}\nhope that helps')).toEqual({
      message: 'ok',
    });
  });

  it('rejects an extra field — the schema is strict', () => {
    expect(parseNudgeVoiceAnswer('{"message":"ok","link":"https://x.test"}')).toBeNull();
  });

  it('rejects a non-object, an empty message, and no answer at all', () => {
    expect(parseNudgeVoiceAnswer('no json here')).toBeNull();
    expect(parseNudgeVoiceAnswer('{"message":"   "}')).toBeNull();
    expect(parseNudgeVoiceAnswer(null)).toBeNull();
  });
});

describe('nudgeVoiceStrings', () => {
  it('exposes the one user-facing string for the lint', () => {
    expect(nudgeVoiceStrings({ message: 'hello' })).toEqual(['hello']);
  });
});
