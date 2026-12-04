import { describe, expect, it } from 'vitest';
import type { DateMovedFacts } from './date-moved-compose';
import { dateMovedBody, dateMovedRefusals } from './date-moved-compose';

const LINK = 'https://rec.example.org/springfield';

describe('VIL-423 · the change note: the writer is handed no link, and code appends the page', () => {
  it.each(['  ', `It moved to Friday: ${LINK}`, 'It moved, see bit.ly/x'])(
    'refuses an empty draft or any link shape: %s',
    (text) => {
      expect(dateMovedRefusals(text)).not.toEqual([]);
    },
  );

  it('refuses midnight when neither opening was given a clock', () => {
    const facts = {
      was: { date: 'Friday, December 4, 2026', time: null },
      opens: { date: 'Tuesday, December 8, 2026', time: null },
    } as DateMovedFacts;
    expect(dateMovedRefusals('It moved to Friday at 12:00 a.m.', facts)).toEqual([
      'unpublished_midnight',
    ]);
    expect(dateMovedRefusals('It moved to Tuesday, December 8.', facts)).toEqual([]);
  });

  it('passes a plain draft with clock times and abbreviations', () => {
    expect(
      dateMovedRefusals('Springfield swim moved from Sun. Sept 20 to Fri. Sept 18 at 10:00 a.m.'),
    ).toEqual([]);
  });

  it('puts the page once, on its own line, after the text', () => {
    expect(dateMovedBody('  It moved to Friday.  ', LINK)).toBe(`It moved to Friday.\n${LINK}`);
  });
});
