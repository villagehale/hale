import { describe, expect, it } from 'vitest';
import { coachRegistrationDistrict } from './toronto-district';

describe('coachRegistrationDistrict', () => {
  it('names Toronto and East York for M6G, and does not ask', () => {
    expect(coachRegistrationDistrict('M6G')).toEqual({ district: 'Toronto and East York' });
    expect(coachRegistrationDistrict('M6G 2L7')).toEqual({ district: 'Toronto and East York' });
  });

  it('names the December 9 districts', () => {
    expect(coachRegistrationDistrict('M2N')).toEqual({ district: 'North York' });
    expect(coachRegistrationDistrict('M1B')).toEqual({ district: 'Scarborough' });
  });

  it('marks an FSA that spans both mornings, and stays quiet everywhere else', () => {
    expect(coachRegistrationDistrict('M4N')).toEqual({ ambiguous: true });
    expect(coachRegistrationDistrict('L7G')).toBeNull();
    expect(coachRegistrationDistrict(null)).toBeNull();
  });
});
