import { afterEach, describe, expect, it } from 'vitest';
import { placeFromMessage } from '../first-touch-place';
import { readColdStartAges, readColdStartMessage } from './city';
import { planV2Enabled } from './flags';

afterEach(() => {
  process.env.PLAN_V2_ENABLED = undefined;
});

describe('plan v2 flag', () => {
  it('is on only for the exact string true', () => {
    expect(planV2Enabled({})).toBe(false);
    expect(planV2Enabled({ PLAN_V2_ENABLED: 'TRUE' })).toBe(false);
    expect(planV2Enabled({ PLAN_V2_ENABLED: 'true\n' })).toBe(false);
    expect(planV2Enabled({ PLAN_V2_ENABLED: 'true' })).toBe(true);
  });
});

describe('readColdStartAges', () => {
  it('reads two ages in either order and odd wordings', () => {
    expect(readColdStartAges('4 and 7').children.map((child) => child.ageMonths)).toEqual([48, 84]);
    expect(readColdStartAges('4, 7 and 2').children.map((child) => child.ageMonths)).toEqual([
      48, 84, 24,
    ]);
    expect(readColdStartAges('almost 5 and a 18 month old').children).toEqual([
      { name: null, ageMonths: 60, agePrecision: 'months' },
      { name: null, ageMonths: 18, agePrecision: 'months' },
    ]);
    expect(readColdStartAges('4½ and 7').children.map((child) => child.ageMonths)).toEqual([
      54, 84,
    ]);
    expect(readColdStartAges('the twins are both 3').children).toEqual([
      { name: null, ageMonths: 36, agePrecision: 'years' },
      { name: null, ageMonths: 36, agePrecision: 'years' },
    ]);
    expect(readColdStartAges('3 ans et 6 ans').children.map((child) => child.ageMonths)).toEqual([
      36, 72,
    ]);
    expect(readColdStartAges('一个4岁一个7岁').children.map((child) => child.ageMonths)).toEqual([
      48, 84,
    ]);
  });

  it('does not treat a ZIP or a year as an age', () => {
    expect(readColdStartAges('10001').children).toEqual([]);
    expect(readColdStartAges('summer 2026').children).toEqual([]);
  });
});

describe('readColdStartMessage', () => {
  it('still leaves a bare city to the postal reader when that reader is used alone', () => {
    expect(placeFromMessage('Toronto')).toBeNull();
    expect(placeFromMessage('the Danforth')).toBeNull();
    expect(placeFromMessage('Chicago')).toBeNull();
  });

  it('places Boise, Moncton, Kelowna, Caledon and Toronto', async () => {
    const boise = await readColdStartMessage('Boise ID, 4 and 7');
    expect(boise.place).toMatchObject({
      city: 'Boise',
      countryCode: 'US',
      province: 'Idaho',
    });
    expect(boise.children.map((child) => child.ageMonths)).toEqual([48, 84]);

    const moncton = await readColdStartMessage('Moncton NB, 5 and 8');
    expect(moncton.place).toMatchObject({
      city: 'Moncton',
      countryCode: 'CA',
      province: 'New Brunswick',
    });

    const kelowna = await readColdStartMessage('Kelowna BC, 2 and 9');
    expect(kelowna.place).toMatchObject({
      city: 'Kelowna',
      countryCode: 'CA',
      province: 'British Columbia',
    });

    const caledon = await readColdStartMessage('Caledon (L0P), the twins are both 3');
    expect(caledon.place).toMatchObject({
      city: 'Caledon',
      countryCode: 'CA',
      province: 'Ontario',
      kind: 'city',
    });
    expect(caledon.place?.postalCode).toMatch(/^L0P/);
    expect(caledon.children).toHaveLength(2);

    const toronto = await readColdStartMessage('4 and 7 in Toronto');
    expect(toronto.place).toMatchObject({ city: 'Toronto', countryCode: 'CA' });
    expect(toronto.children.map((child) => child.ageMonths)).toEqual([48, 84]);
  });

  it('does not guess a shared name, and a unique country wins when the other is shared', async () => {
    expect((await readColdStartMessage('Kingston')).place).toBeNull();
    const london = await readColdStartMessage('London');
    expect(london.place).toMatchObject({
      city: 'London',
      countryCode: 'CA',
      province: 'Ontario',
    });
    const halifax = await readColdStartMessage('Halifax, 4 and 7');
    expect(halifax.place).toMatchObject({ city: 'Halifax', countryCode: 'CA' });
  });

  it('keeps a postal code when no city was named', async () => {
    const postal = await readColdStartMessage('M5V 2T6, Maya is 4');
    expect(postal.place).toMatchObject({ kind: 'postal', countryCode: 'CA' });
    expect(postal.place?.postalCode).toMatch(/M5V/);
  });

  it('uses a model hint for a city name the table does not spell', async () => {
    const read = await readColdStartMessage('多伦多，一个4岁一个7岁', { city: 'Toronto' });
    expect(read.place).toMatchObject({ city: 'Toronto', countryCode: 'CA' });
    expect(read.children.map((child) => child.ageMonths)).toEqual([48, 84]);
  });

  it('reads a French place and ages', async () => {
    const read = await readColdStartMessage(
      'Salut, on est à Moncton, les enfants ont 3 ans et 6 ans',
    );
    expect(read.place).toMatchObject({ city: 'Moncton', countryCode: 'CA' });
    expect(read.children.map((child) => child.ageMonths)).toEqual([36, 72]);
  });
});
