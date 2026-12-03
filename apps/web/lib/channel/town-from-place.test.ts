import { describe, expect, it } from 'vitest';
import { townFromStoredArea } from './town-from-area';
import { townFromPlace } from './town-from-place';

const row = (fields: {
  country?: string | null;
  province?: string | null;
  city?: string | null;
  postalCode?: string | null;
  areaCoarse?: string | null;
}) => ({
  country: null,
  province: null,
  city: null,
  postalCode: null,
  areaCoarse: null,
  ...fields,
});

describe('townFromPlace — a city anywhere in the US or Canada', () => {
  it('names Boise, Moncton and Kelowna from the postal code alone', async () => {
    expect(await townFromPlace(row({ country: 'United States', postalCode: '83702' }))).toBe(
      'Boise',
    );
    expect(await townFromPlace(row({ country: 'Canada', postalCode: 'E1C' }))).toBe('Moncton');
    expect(await townFromPlace(row({ country: 'Canada', postalCode: 'V1Y' }))).toBe('Kelowna');
  });

  it('names a rural L0P town the parent stated, and leaves L0P alone unnamed', async () => {
    expect(
      await townFromPlace(row({ country: 'Canada', city: 'Halton Hills', postalCode: 'L0P' })),
    ).toBe('Halton Hills');
    expect(await townFromPlace(row({ country: 'Canada', postalCode: 'L0P' }))).toBeNull();
  });

  it('keeps the GTA hint beside the postal city, and the hint is empty for L0P', () => {
    expect(townFromStoredArea('L3P')).toBe('Markham');
    expect(townFromStoredArea('L0P')).toBeNull();
    expect(townFromStoredArea('83702')).toBeNull();
  });
});
