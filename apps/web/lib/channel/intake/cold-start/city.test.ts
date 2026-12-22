import { describe, expect, it } from 'vitest';
import { placeFromMessage } from '../first-touch-place';
import { readColdStartAges, readColdStartMessage } from './city';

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
    expect(readColdStartAges('the twins are both 3').children).toEqual([]);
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

  it('reads a newborn stated in weeks beside a toddler stated in months', () => {
    const read = readColdStartAges(
      'My toddler is 25 months and newborn is 6 weeks old',
    );
    expect(read.children.map((child) => child.ageMonths)).toEqual([25, 1]);
  });
});

// Each candidate walks both postal tables. A busy CI shard crossed Vitest's
// 5s default on the two heaviest cases (5.8s and 5.9s).
describe('readColdStartMessage', { timeout: 20_000 }, () => {
  it('still leaves a bare city to the postal reader when that reader is used alone', () => {
    expect(placeFromMessage('Toronto')).toBeNull();
    expect(placeFromMessage('the Danforth')).toBeNull();
    expect(placeFromMessage('Chicago')).toBeNull();
  });

  it('places a unique city, and a shared name once the region is named', async () => {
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
    expect(caledon.children).toEqual([]);
    const counted = await readColdStartMessage('Caledon (L0P), the twins are both 3', {
      children: [
        { name: null, ageMonths: 36, agePrecision: 'years' },
        { name: null, ageMonths: 36, agePrecision: 'years' },
      ],
    });
    expect(counted.children.map((child) => child.ageMonths)).toEqual([36, 36]);

    const toronto = await readColdStartMessage('4 and 7 in Toronto');
    expect(toronto.place).toMatchObject({
      city: 'Toronto',
      countryCode: 'CA',
      province: 'Ontario',
    });
    expect(toronto.placeStatus).toBe('known');
    expect(toronto.children.map((child) => child.ageMonths)).toEqual([48, 84]);

    const kentucky = await readColdStartMessage('London, Kentucky, 4 and 7');
    expect(kentucky.place).toMatchObject({
      city: 'London',
      countryCode: 'US',
      province: 'Kentucky',
    });
    expect(kentucky.placeStatus).toBe('known');
    expect(kentucky.children.map((child) => child.ageMonths)).toEqual([48, 84]);

    const ontario = await readColdStartMessage('London, Ontario, 4 and 7');
    expect(ontario.place).toMatchObject({
      city: 'London',
      countryCode: 'CA',
      province: 'Ontario',
    });
    expect(ontario.placeStatus).toBe('known');
  });

  it('places Scarborough, North York, and Etobicoke as Toronto', async () => {
    for (const text of ['Scarborough, 3 years', 'North York, 3 years', 'Etobicoke, 3 years']) {
      const read = await readColdStartMessage(text);
      expect(read.placeStatus).toBe('known');
      expect(read.place).toMatchObject({
        city: 'Toronto',
        countryCode: 'CA',
        province: 'Ontario',
      });
      expect(read.children.map((child) => child.ageMonths)).toEqual([36]);
    }
  });

  it('leaves a name the census lists more than once ambiguous', async () => {
    for (const text of ['London', 'Kingston']) {
      const read = await readColdStartMessage(text);
      expect(read.place).toBeNull();
      expect(read.placeStatus).toBe('ambiguous');
    }
  });

  it('places a name the census lists once, and does not let a child name replace it', async () => {
    const toronto = await readColdStartMessage('Toronto');
    expect(toronto.place).toMatchObject({
      city: 'Toronto',
      countryCode: 'CA',
      province: 'Ontario',
    });
    const halifax = await readColdStartMessage('Halifax, 4 and 7');
    expect(halifax.place).toMatchObject({
      city: 'Halifax',
      countryCode: 'CA',
      province: 'Nova Scotia',
    });
    expect(halifax.children.map((child) => child.ageMonths)).toEqual([48, 84]);

    const leo = await readColdStartMessage("We're in Toronto. Two kids, Maya is 7 and Leo is 4");
    expect(leo.place).toMatchObject({ city: 'Toronto', countryCode: 'CA', province: 'Ontario' });
    const reversed = await readColdStartMessage('Leo is 4, we are in Toronto');
    expect(reversed.place).toMatchObject({ city: 'Toronto', countryCode: 'CA' });
    const towns = await readColdStartMessage("We're in Toronto, kids are Austin 6 and Madison 4");
    expect(towns.place).toMatchObject({ city: 'Toronto', countryCode: 'CA', province: 'Ontario' });

    const onlyLeo = await readColdStartMessage('Leo is 4');
    expect(onlyLeo.place).toBeNull();
    expect(onlyLeo.placeStatus).toBe('none');
    const livesInLeo = await readColdStartMessage("We're in Leo. Maya is 7");
    expect(livesInLeo.place).toMatchObject({
      city: 'Leo',
      countryCode: 'US',
      province: 'Indiana',
    });
  });

  it('keeps a postal code when no city was named', async () => {
    const postal = await readColdStartMessage('M5V 2T6, Maya is 4');
    expect(postal.place).toMatchObject({ kind: 'postal', countryCode: 'CA' });
    expect(postal.place?.postalCode).toMatch(/M5V/);
  });

  it('keeps the English table name, and does not guess a shared one', async () => {
    const translated = await readColdStartMessage('多伦多，一个4岁一个7岁', { city: '多伦多' });
    expect(translated.place).toBeNull();
    expect(translated.placeStatus).toBe('none');
    const english = await readColdStartMessage('多伦多，一个4岁一个7岁', { city: 'Toronto' });
    expect(english.place).toMatchObject({
      city: 'Toronto',
      countryCode: 'CA',
      province: 'Ontario',
    });
    expect(english.placeStatus).toBe('known');
    expect(english.children.map((child) => child.ageMonths)).toEqual([48, 84]);
    const placed = await readColdStartMessage('多伦多，一个4岁一个7岁', {
      city: 'Toronto',
      region: 'Ontario',
    });
    expect(placed.place).toMatchObject({
      city: 'Toronto',
      countryCode: 'CA',
      province: 'Ontario',
    });
    const accented = await readColdStartMessage('Montréal, Quebec');
    expect(accented.place).toMatchObject({
      city: 'Montréal',
      countryCode: 'CA',
      province: 'Quebec',
    });
    const folded = await readColdStartMessage('Montreal, Quebec');
    expect(folded.place?.city).toBe('Montréal');
  });

  it('reads a French place and ages', async () => {
    const read = await readColdStartMessage(
      'Salut, on est à Moncton, les enfants ont 3 ans et 6 ans',
    );
    expect(read.place).toMatchObject({ city: 'Moncton', countryCode: 'CA' });
    expect(read.children.map((child) => child.ageMonths)).toEqual([36, 72]);
  });

  it('does not treat a conversational word as a stated city', async () => {
    const hello = await readColdStartMessage('Hi! A friend told me about Hale');
    expect(hello.place).toBeNull();
    expect(hello.placeStatus).toBe('none');
    expect(hello.children).toEqual([]);

    const thanks = await readColdStartMessage('A friend recommended you');
    expect(thanks.place).toBeNull();
    expect(thanks.placeStatus).toBe('none');
  });

  it('does not store a cross street as the city when the model hints that name', async () => {
    const text =
      "We live in east end (O'Connor and Bermondsey). My toddler is 25 months and newborn is 6 weeks old";
    const fromText = await readColdStartMessage(text);
    expect(fromText.place?.city ?? null).not.toBe("O'Connor");

    const hinted = await readColdStartMessage(text, { city: "O'Connor" });
    expect(hinted.place?.city ?? null).not.toBe("O'Connor");
    expect(fromText.children.map((child) => child.ageMonths)).toEqual([25, 1]);
    expect(hinted.children.map((child) => child.ageMonths)).toEqual([25, 1]);

    const lived = await readColdStartMessage("We live in O'Connor. Maya is 4");
    expect(lived.place).toMatchObject({ city: "O'Connor", countryCode: 'CA' });
  });

  it('still places a small town when the parent located it', async () => {
    const located = await readColdStartMessage("We're in Leo. Maya is 7");
    expect(located.place).toMatchObject({
      city: 'Leo',
      countryCode: 'US',
      province: 'Indiana',
    });
    const named = await readColdStartMessage('Friend, Nebraska');
    expect(named.place).toMatchObject({
      city: 'Friend',
      countryCode: 'US',
      province: 'Nebraska',
    });
  });
});
