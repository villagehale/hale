import { describe, expect, it } from 'vitest';
import { venueForCode } from './copy';
import { placeFromMessage, placeFromVenue } from './first-touch-place';

describe('placeFromMessage', () => {
  it('reads a postal code out of a sentence and does not ask the phone', () => {
    const place = placeFromMessage("We're in M5V 2T6");
    expect(place).toMatchObject({
      kind: 'postal',
      areaCoarse: 'M5V',
      postalCode: 'M5V 2T6',
      municipality: 'toronto',
    });
    expect(placeFromMessage('M5V')).toMatchObject({ kind: 'postal', areaCoarse: 'M5V' });
    expect(placeFromMessage('+14165551234')).toBeNull();
    expect(placeFromMessage('416')).toBeNull();
  });

  it('reads a US ZIP and does not treat a city name as a place', () => {
    expect(placeFromMessage('we are in 10001')).toMatchObject({
      kind: 'postal',
      areaCoarse: '100',
      postalCode: '10001',
    });
    expect(placeFromMessage('90210')).toMatchObject({
      kind: 'postal',
      postalCode: '90210',
      areaCoarse: '902',
    });
    expect(placeFromMessage('Toronto')).toBeNull();
    expect(placeFromMessage('Chicago')).toBeNull();
    expect(placeFromMessage('north york please')).toBeNull();
    expect(placeFromMessage('SW1A 1AA')).toBeNull();
  });

  it('does not read a stray 5-digit run as a ZIP', () => {
    expect(placeFromMessage('order 23451')).toBeNull();
    expect(placeFromMessage('the class costs 12345')).toBeNull();
    expect(placeFromMessage("Hey Hale, what's going on? (via t_ab23456cde)")).toBeNull();
    expect(placeFromMessage('we are in 10001')).toMatchObject({ postalCode: '10001' });
    expect(placeFromMessage('90210')).toMatchObject({ postalCode: '90210' });
  });
});

describe('placeFromVenue', () => {
  it('seeds a place from a venue FSA and not from a name alone', () => {
    expect(placeFromVenue({ areaCoarse: 'M5V', poster: 'Queen & John' })).toMatchObject({
      kind: 'postal',
      areaCoarse: 'M5V',
      city: 'Queen & John',
    });
    expect(placeFromVenue({ areaCoarse: 'M5V' })?.city).toBeNull();
    expect(placeFromVenue({})).toBeNull();
    expect(placeFromVenue({ areaCoarse: '   ' })).toBeNull();
    expect(placeFromVenue({ areaCoarse: null })).toBeNull();
    expect(placeFromVenue({ poster: 'Queen & John' })).toBeNull();
  });

  it('seeds nothing for a newsletter or referral code', () => {
    for (const code of ['eemf', 'nicole', 'internal', 'familyfun', 'cr02']) {
      expect(placeFromVenue(venueForCode(code) ?? {})).toBeNull();
    }
  });
});
