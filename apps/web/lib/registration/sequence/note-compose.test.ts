import { describe, expect, it, vi } from 'vitest';
import { type RegistrationNoteFacts, noteRefusals, registrationNoteWriter } from './note-compose';

const NOW = { date: 'Monday, September 14, 2026', time: '6:00 p.m.' };
const CHECK_IN: RegistrationNoteFacts = {
  kind: 'check_in_ask',
  now: NOW,
  window: 'Springfield Fall 2026 swim lessons',
};
const CARD_LINK = 'https://example.org/register';
const CARD = {
  kind: 'approval_card',
  now: NOW,
  window: 'Springfield Fall 2026 swim lessons',
  opensOn: 'Tuesday, September 15, 2026',
  opensAt: '6:30 a.m.',
  link: CARD_LINK,
  residentsFirstDays: null,
  who: 'Max',
  ageBand: { published: false },
  texts: [{ text: 'evening_before' }],
  courseLinkTip: false,
} satisfies RegistrationNoteFacts;

describe('VIL-543 · noteRefusals', () => {
  it('refuses an empty draft', () => {
    expect(noteRefusals('  ', CHECK_IN)).toEqual(['empty']);
  });

  it('refuses any link on a note that was handed none', () => {
    expect(noteRefusals('How did it go? https://example.org/x', CHECK_IN)).toEqual(['other_link']);
  });

  it('passes the handed link on the card, and refuses any other', () => {
    expect(noteRefusals(`Opens Tuesday. Register here: ${CARD_LINK}`, CARD)).toEqual([]);
    expect(noteRefusals('Opens Tuesday: https://elsewhere.example.org', CARD)).toEqual([
      'other_link',
    ]);
  });

  it.each([
    ['a host glued onto the handed link', `Register here: ${CARD_LINK}.evil.tld`],
    ['the handed link as a user name', `Register here: ${CARD_LINK}@evil.tld/x`],
    ['a scheme-less domain beside it', `Register here: ${CARD_LINK} or bit.ly/x`],
  ])('refuses %s on the card (VIL-613)', (_label, text) => {
    expect(noteRefusals(text, CARD)).toEqual(['other_link']);
  });

  it('passes the handed link ending a sentence', () => {
    expect(noteRefusals(`Opens Tuesday. Register here: ${CARD_LINK}.`, CARD)).toEqual([]);
  });

  it('refuses a scheme-less domain on a note that was handed none (VIL-613)', () => {
    expect(noteRefusals('How did it go? See evil.app', CHECK_IN)).toEqual(['other_link']);
  });

  it('refuses a midnight clock on a date-only opening, and not on a note about no opening', () => {
    const dateOnly = { ...CARD, opensAt: null };
    expect(noteRefusals('Opens Friday, December 4, at 12:00 a.m.', dateOnly)).toEqual([
      'unpublished_midnight',
      'opening_day',
      'opening_clock',
    ]);
    expect(noteRefusals('Opens at midnight.', dateOnly)).toEqual(['unpublished_midnight']);
    expect(noteRefusals('Opens Friday, December 4.', dateOnly)).toEqual(['opening_day']);
    expect(noteRefusals('How did it go at midnight?', CHECK_IN)).toEqual([]);
  });

  it('passes a plain note', () => {
    expect(noteRefusals('How did Springfield swim go this morning?', CHECK_IN)).toEqual([]);
  });

  it('lets a course note name the class day and the other dates it was handed', () => {
    const course = {
      kind: 'course_bound',
      now: { date: 'Tuesday, September 1, 2026', time: '8:00 a.m.' },
      replaced: false,
      portal: "Springfield's portal",
      course: { name: 'Preschool Sports and Games', day: 'Wednesday', time: '10:30 AM' },
      ageBand: '3 to 5',
      ageFit: 'fits',
      who: 'Maya',
      price: '$280.60',
      courseCode: '00028147',
      opensOn: 'Tuesday, September 15, 2026',
      opensAt: '10:30 a.m.',
      clockName: 'public',
      residentsOn: 'Sep 8',
      haleHad: { date: 'Monday, September 14, 2026', time: '10:30 a.m.' },
      regForm: true,
      prerequisite: false,
    } satisfies RegistrationNoteFacts;
    const handed =
      'Preschool Sports and Games is on Wednesdays at 10:30 AM. Residents open Sep 8, and the public date is Tuesday, September 15 at 10:30 a.m. I had Monday, September 14 at 10:30 a.m. before.';
    expect(noteRefusals(handed, course)).toEqual([]);
    expect(noteRefusals('Registration opens Friday, December 4.', course)).toEqual(['opening_day']);
  });
});

describe('VIL-543 · registrationNoteWriter', () => {
  it('writes nothing and names the miss when no client is configured (rule #11)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const write = registrationNoteWriter(null);
      await expect(write({} as never, 'fam-1', CHECK_IN)).resolves.toBeNull();
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'registration_note_unwritten',
          reason: 'client_unavailable',
          kind: 'check_in_ask',
        }),
        expect.any(String),
      );
    } finally {
      error.mockRestore();
    }
  });
});
