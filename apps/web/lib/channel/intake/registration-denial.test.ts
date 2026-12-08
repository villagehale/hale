import { describe, expect, it } from 'vitest';
import { livePageStatesNoDate } from '~/lib/registration/live-window';
import {
  openingStatesDate,
  registrationDateDenied,
  registrationUnposted,
} from './registration-denial';

const PREVIEW =
  "I checked the official page for Toronto Winter 2027, and it doesn't state an opening date yet.";
const OPENING =
  'Toronto Winter 2027 registration opens Tue Dec 8 at 7 a.m. for Toronto and East York.';

describe('a reply that says there is no registration date (VIL-943)', () => {
  it('catches the preview wording, and leaves a real date and a missing time alone', () => {
    expect(registrationDateDenied(PREVIEW)).toBe(true);
    expect(registrationDateDenied("it doesn't list an opening date yet")).toBe(true);
    expect(registrationDateDenied('The date hasn’t been posted yet.')).toBe(true);
    expect(registrationDateDenied("I can't tell you when.")).toBe(true);
    expect(registrationDateDenied('not something I can tell you')).toBe(true);
    expect(registrationDateDenied('it states no opening date')).toBe(true);
    expect(registrationDateDenied('there is no date yet')).toBe(true);
    expect(registrationDateDenied("doesn't say the date")).toBe(true);
    expect(registrationDateDenied('not yet posted')).toBe(true);

    expect(registrationDateDenied("doesn't list a time")).toBe(false);
    expect(registrationDateDenied(OPENING)).toBe(false);
    expect(registrationDateDenied(OPENING.replace('opens', 'opened'))).toBe(false);
    expect(registrationDateDenied("I couldn't check Toronto just now.")).toBe(false);
    expect(registrationDateDenied('Which part of Toronto?')).toBe(false);
    expect(registrationDateDenied("please don't miss the date")).toBe(false);
  });

  it('keeps the old phrases for an opening that states no date', () => {
    const none = livePageStatesNoDate('Toronto', 'Winter 2027');
    expect(openingStatesDate(OPENING)).toBe(true);
    expect(openingStatesDate(none)).toBe(false);
    expect(registrationUnposted(PREVIEW)).toBe(false);
    expect(registrationUnposted("The date hasn't been posted yet.")).toBe(true);
    expect(registrationDateDenied(none)).toBe(true);
  });
});
