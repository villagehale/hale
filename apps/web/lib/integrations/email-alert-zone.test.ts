import { describe, expect, it } from 'vitest';
import { emailAlertOfferDraft } from './email-alert';
import { readOccasionClock, venueZoneFrom } from './email-alert-zone';

const FAMILY = 'America/Toronto';
const NOW = new Date('2026-12-01T15:00:00.000Z');
const WALL = '2026-12-17T10:30:00-05:00';
const HAWAII = '2026-12-17T20:30:00.000Z';

describe('venueZoneFrom', () => {
  it('reads a zone the email named, and does not read estimated as EST', () => {
    expect(venueZoneFrom('Dolphin Aloha at 10:30 AM HST')).toBe('Pacific/Honolulu');
    expect(venueZoneFrom('Sea Life Park, Waimanalo, HI 96795')).toBe('Pacific/Honolulu');
    expect(venueZoneFrom('The estimated arrival is 10:30')).toBeNull();
    expect(venueZoneFrom('10:30 AM HST or 3:30 PM EST')).toBeNull();
    expect(venueZoneFrom('the gym')).toBeNull();
  });
});

describe('readOccasionClock', () => {
  it('rereads a family-offset wall clock in the venue zone, and does not shift one that is already there', () => {
    expect(readOccasionClock(WALL, FAMILY, 'Pacific/Honolulu')?.at.toISOString()).toBe(HAWAII);
    expect(
      readOccasionClock('2026-12-17T10:30:00-10:00', FAMILY, 'Pacific/Honolulu')?.at.toISOString(),
    ).toBe(HAWAII);
    expect(readOccasionClock(WALL, FAMILY, null)?.at.toISOString()).toBe(
      '2026-12-17T15:30:00.000Z',
    );
  });
});

describe('emailAlertOfferDraft', () => {
  const event = {
    title: 'Dolphin Aloha',
    childRef: null,
    originalTime: null,
    newTime: WALL,
    location: 'Sea Life Park',
  };

  it('stores 10:30 HST rather than 10:30 Toronto when the email names Hawaii', () => {
    const draft = emailAlertOfferDraft({
      kind: 'new_event',
      event,
      teenContent: false,
      teenAttributed: false,
      matchedEventRef: null,
      booked: false,
      from: 'Sea Life Park <visits@sealife.example>',
      now: NOW,
      familyZone: FAMILY,
      venueText: 'Dolphin Aloha, Thursday Dec 17 at 10:30 AM HST, Waimanalo, HI',
    });
    expect(draft?.startsAt.toISOString()).toBe(HAWAII);
    expect(draft?.eventTimeZone).toBe('Pacific/Honolulu');
  });

  it('leaves the instant alone when the email names no zone', () => {
    const draft = emailAlertOfferDraft({
      kind: 'new_event',
      event,
      teenContent: false,
      teenAttributed: false,
      matchedEventRef: null,
      booked: false,
      from: 'Sea Life Park <visits@sealife.example>',
      now: NOW,
      familyZone: FAMILY,
      venueText: 'Dolphin Aloha at the park',
    });
    expect(draft?.startsAt.toISOString()).toBe('2026-12-17T15:30:00.000Z');
    expect(draft?.eventTimeZone).toBeUndefined();
  });
});
