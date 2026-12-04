import { describe, expect, it } from 'vitest';
import { deniesFoundListings } from './listings-in-hand';

describe('deniesFoundListings', () => {
  it('catches a listings denial', () => {
    expect(deniesFoundListings("I can't pull up this week's listings.")).toBe(true);
    expect(deniesFoundListings('I could not pull up the listings just now.')).toBe(true);
  });

  it('leaves a calendar sentence alone', () => {
    expect(deniesFoundListings("I can't see Thursday on the calendar.")).toBe(false);
  });
});
