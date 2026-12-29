import { describe, expect, it } from 'vitest';
import { emailAlertOfferDraft } from './email-alert';
import { ianaZone, readOccasionClock, venueZone, zoneFromAddress } from './email-alert-zone';

const FAMILY = 'America/Toronto';
const NOW = new Date('2026-12-01T15:00:00.000Z');
const WALL = '2026-12-17T10:30:00-05:00';
const HAWAII = '2026-12-17T20:30:00.000Z';

describe('venueZone', () => {
  it('reads an IANA zone the model named, or a postal code on the address', () => {
    expect(ianaZone('Pacific/Honolulu')).toBe('Pacific/Honolulu');
    expect(ianaZone('US/Hawaii')).toBe('Pacific/Honolulu');
    expect(ianaZone('HST')).toBeNull();
    expect(ianaZone('estimated')).toBeNull();
    expect(ianaZone('Not/AZone')).toBeNull();
    expect(zoneFromAddress('41-202 Kalanianaole Hwy, Waimanalo, HI 96795')).toBe(
      'Pacific/Honolulu',
    );
    expect(zoneFromAddress('100 Queen St W, Toronto ON M5H 2N2')).toBe('America/Toronto');
    expect(zoneFromAddress('the gym')).toBeNull();
    expect(
      venueZone({
        named: 'Pacific/Honolulu',
        address: '100 Queen St W, Toronto ON M5H 2N2',
      }),
    ).toBe('Pacific/Honolulu');
    expect(venueZone({ named: null, address: 'the gym' })).toBeNull();
  });
});

describe('readOccasionClock', () => {
  it('rereads a family-offset wall clock in the venue zone, and does not shift one that is already there', () => {
    expect(readOccasionClock(WALL, FAMILY, 'Pacific/Honolulu')?.at.toISOString()).toBe(HAWAII);
    expect(readOccasionClock(WALL, FAMILY, 'Pacific/Honolulu')?.zone).toBe('Pacific/Honolulu');
    expect(
      readOccasionClock('2026-12-17T10:30:00-10:00', FAMILY, 'Pacific/Honolulu')?.at.toISOString(),
    ).toBe(HAWAII);
    expect(readOccasionClock(WALL, FAMILY, null)?.at.toISOString()).toBe(
      '2026-12-17T15:30:00.000Z',
    );
  });

  it('does not label a zone it did not read the clock in', () => {
    const clock = readOccasionClock('2026-12-17T10:30:00Z', FAMILY, 'Pacific/Honolulu');
    expect(clock?.at.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(clock?.zone).toBeNull();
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

  it('stores 10:30 in the zone the clock was read in', () => {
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
      venueZone: 'Pacific/Honolulu',
    });
    expect(draft?.startsAt.toISOString()).toBe(HAWAII);
    expect(draft?.eventTimeZone).toBe('Pacific/Honolulu');
  });

  it('leaves the instant unlabelled when that zone did not move it', () => {
    const draft = emailAlertOfferDraft({
      kind: 'new_event',
      event: { ...event, newTime: '2026-12-17T10:30:00Z' },
      teenContent: false,
      teenAttributed: false,
      matchedEventRef: null,
      booked: false,
      from: 'Sea Life Park <visits@sealife.example>',
      now: NOW,
      familyZone: FAMILY,
      venueZone: 'Pacific/Honolulu',
    });
    expect(draft?.startsAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(draft?.eventTimeZone).toBeUndefined();
  });

  it('offers nothing for a reminder, so a know-before-you-go note is not asked to add', () => {
    expect(
      emailAlertOfferDraft({
        kind: 'reminder_only',
        event: {
          title: "Sheraton Hawai'i Bowl",
          childRef: null,
          originalTime: '2026-12-24T19:00:00.000Z',
          newTime: null,
          location: 'the stadium',
        },
        teenContent: false,
        teenAttributed: false,
        matchedEventRef: null,
        booked: false,
        from: "Sheraton Hawai'i Bowl <tickets@hawaii-bowl.example>",
        now: NOW,
      }),
    ).toBeNull();
  });

  it('leaves the instant alone when no zone was named', () => {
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
      venueZone: null,
    });
    expect(draft?.startsAt.toISOString()).toBe('2026-12-17T15:30:00.000Z');
    expect(draft?.eventTimeZone).toBeUndefined();
  });
});
