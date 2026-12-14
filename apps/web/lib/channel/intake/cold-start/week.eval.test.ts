import { describe, expect, it } from 'vitest';
import type { ActivityFinder, ActivityPick } from '~/lib/channel/activity/lane';
import { findOneThisWeek } from '../first-touch-find';
import { type ColdStartHint, readColdStartMessage } from './city';
import { katThread } from './week';

/**
 * C1–C12. Recorded finder picks and recorded prose. No model call.
 * Re-record the prose on the DEV key; these strings are the cached fixtures.
 */

const pick = (name: string, url: string, ageFit = 'ages 4-7'): ActivityPick => ({
  name,
  ageFit,
  when: 'Saturday 9:00am',
  price: null,
  sourceName: name,
  source: 'web',
  url,
});

interface ColdCase {
  id: string;
  text: string;
  hint?: ColdStartHint;
  picks: ActivityPick[];
  prose: string;
  ask: string | null;
  city: string | null;
  ages: number[];
  ambiguous?: boolean;
  province?: string;
  countryCode?: 'CA' | 'US';
}

const CASES: ColdCase[] = [
  {
    id: 'C1',
    text: 'Boise ID, 4 and 7',
    picks: [pick('Boise Rec Swim', 'https://www.cityofboise.org/recreation/swim')],
    prose: 'Boise Rec Swim is on Saturday at 9, for 4 and 7.',
    ask: 'What are their names?',
    city: 'Boise',
    ages: [48, 84],
  },
  {
    id: 'C2',
    text: 'Moncton NB, 5 and 8',
    picks: [pick('Moncton YMCA Swim', 'https://www.ymcamoncton.ca/swim', 'ages 5-8')],
    prose: 'Moncton YMCA Swim is Saturday morning, for 5 and 8.',
    ask: 'What are their names?',
    city: 'Moncton',
    ages: [60, 96],
  },
  {
    id: 'C3',
    text: 'Kelowna BC, 2 and 9',
    picks: [pick('Kelowna Rec Dance', 'https://www.kelowna.ca/parks/dance', 'ages 2-9')],
    prose: 'Kelowna Rec Dance is on Saturday, for 2 and 9.',
    ask: 'What are their names?',
    city: 'Kelowna',
    ages: [24, 108],
  },
  {
    id: 'C4',
    text: 'Caledon (L0P), the twins are both 3',
    hint: {
      children: [
        { name: null, ageMonths: 36, agePrecision: 'years' },
        { name: null, ageMonths: 36, agePrecision: 'years' },
      ],
    },
    picks: [pick('Caledon Skate', 'https://www.caledon.ca/recreation/skate', 'ages 3-4')],
    prose: 'Caledon Skate is on Saturday, for the 3 year olds.',
    ask: 'What are their names?',
    city: 'Caledon',
    ages: [36, 36],
  },
  {
    id: 'C5',
    text: '4 and 7 in Toronto',
    picks: [],
    prose: 'Nothing is posted in Toronto for kids this week.\nWhat are their names?',
    ask: null,
    city: 'Toronto',
    ages: [48, 84],
    province: 'Ontario',
    countryCode: 'CA',
  },
  {
    id: 'C6',
    text: 'Salut, on est à Moncton, les enfants ont 3 ans et 6 ans',
    picks: [pick('Natation au YMCA', 'https://www.ymcamoncton.ca/loisirs', '3 et 6 ans')],
    prose: 'Natation au YMCA, samedi matin, pour 3 et 6 ans.',
    ask: "Comment ils s'appellent?",
    city: 'Moncton',
    ages: [36, 72],
  },
  {
    id: 'C7',
    text: '多伦多，一个4岁一个7岁',
    hint: { city: 'Toronto' },
    picks: [],
    prose: 'Nothing is posted in Toronto this week.\n他们叫什么名字？',
    ask: null,
    city: 'Toronto',
    ages: [48, 84],
    province: 'Ontario',
    countryCode: 'CA',
  },
  {
    id: 'C8',
    text: 'almost 5 and a 18 month old in Kelowna',
    picks: [pick('Kelowna Toddlers', 'https://www.kelowna.ca/parks/toddlers', 'under 5')],
    prose: 'Kelowna Toddlers is on Saturday, for an almost-5 and an 18 month old.',
    ask: 'What are their names?',
    city: 'Kelowna',
    ages: [60, 18],
  },
  {
    id: 'C9',
    text: 'Boise ID, kids are 6 and 9',
    picks: [],
    prose: 'Nothing is posted in Boise for kids this week.\nWhat are their names?',
    ask: null,
    city: 'Boise',
    ages: [72, 108],
  },
  {
    id: 'C10',
    text: 'Kelowna',
    picks: [pick('Kelowna Drop-in', 'https://www.kelowna.ca/parks/drop-in', 'all ages')],
    prose: 'Kelowna Drop-in is on Saturday.',
    ask: 'How old are the kids?',
    city: 'Kelowna',
    ages: [],
  },
  {
    id: 'C11',
    text: 'London',
    picks: [],
    prose: 'Nothing is posted in London for this week.',
    ask: 'What are their names?',
    city: 'London',
    ages: [],
    province: 'Ontario',
    countryCode: 'CA',
  },
  {
    id: 'C12',
    text: 'London, Kentucky, 4 and 7',
    picks: [pick('London Rec Swim', 'https://www.londonky.gov/recreation/swim')],
    prose: 'London Rec Swim is on Saturday, for 4 and 7.',
    ask: 'What are their names?',
    city: 'London',
    ages: [48, 84],
    province: 'Kentucky',
    countryCode: 'US',
  },
];

function rubric(bubbles: string[], sample: ColdCase, url: string | null): void {
  expect(bubbles.length).toBeGreaterThan(0);
  const joined = bubbles.join('\n');
  expect(joined.match(/[?？]/g) ?? []).toHaveLength(
    sample.ask || /[?？]/.test(sample.prose) ? 1 : 0,
  );
  expect(joined).not.toMatch(/I can help|what I can do|je peux vous|我可以/i);
  for (const bubble of bubbles) {
    expect(bubble).not.toMatch(/\n/);
    expect(bubble.length).toBeLessThan(180);
    if (!bubble.startsWith('https://')) expect(bubble).not.toMatch(/https?:\/\//);
  }
  if (sample.ambiguous) {
    expect(url).toBeNull();
    expect(bubbles.some((bubble) => bubble.startsWith('https://'))).toBe(false);
    expect(joined).not.toMatch(/sorry|apolog|désolé|desole|抱歉|对不起|postal|zip code/i);
    expect(joined).not.toMatch(/\b(Canada|Ontario|Kentucky|United States)\b/i);
    return;
  }
  if (sample.picks.length === 0) {
    expect(url).toBeNull();
    expect(bubbles.some((bubble) => bubble.startsWith('https://'))).toBe(false);
    expect(joined).not.toMatch(/sorry|apolog|désolé|desole|抱歉|对不起/i);
    expect(joined.toLowerCase()).toMatch(/nothing|posted/);
    return;
  }
  expect(bubbles[0]).not.toMatch(/^(sorry|désolé|抱歉)/i);
  expect(joined).toContain(sample.picks[0]?.name);
  expect(bubbles).toContain(url);
  expect(bubbles.filter((bubble) => bubble === url)).toHaveLength(1);
}

// C6 walks every window of a French sentence against both postal tables.
// On web shard 2/8 that crossed Vitest's 5s default (5.8s).
describe('cold start C1-C12', { timeout: 20_000 }, () => {
  it('does not invent a reply when the model wrote nothing', () => {
    expect(katThread({ prose: '  ', url: 'https://example.com/x', ask: 'How old?' })).toEqual([]);
  });

  it('puts an https page on its own bubble and leaves http out of the prose', () => {
    expect(
      katThread({
        prose: 'Saturday swim is on https://rec.example/swim.',
        url: null,
        ask: null,
      }),
    ).toEqual(['Saturday swim is on', 'https://rec.example/swim']);
    expect(
      katThread({
        prose: 'See http://insecure.example/x tomorrow',
        url: null,
        ask: null,
      }),
    ).toEqual(['See tomorrow']);
  });

  it.each(CASES)('$id $text', async (sample) => {
    const read = await readColdStartMessage(sample.text, sample.hint);
    expect(read.children.map((child) => child.ageMonths)).toEqual(sample.ages);
    if (sample.ambiguous) {
      expect(read.place).toBeNull();
      expect(read.placeStatus).toBe('ambiguous');
      const bubbles = katThread({ prose: sample.prose, url: null, ask: sample.ask });
      rubric(bubbles, sample, null);
      return;
    }
    if (sample.id === 'C7') {
      const translated = await readColdStartMessage(sample.text, { city: '多伦多' });
      expect(translated.place).toBeNull();
      expect(translated.placeStatus).toBe('none');
      const bubbles = katThread({ prose: sample.prose, url: null, ask: sample.ask });
      expect(bubbles.join('\n')).toMatch(/\p{Script=Han}/u);
    }
    const place = read.place;
    expect(place?.city).toBe(sample.city);
    expect(read.placeStatus).toBe('known');
    if (!place) return;
    if (sample.province) expect(place.province).toBe(sample.province);
    if (sample.countryCode) expect(place.countryCode).toBe(sample.countryCode);
    let town: string | null = null;
    const finder: ActivityFinder = {
      async find(query) {
        town = query.town;
        if (sample.picks.length === 0) return { found: false, reason: 'no_picks' };
        return { found: true, picks: sample.picks };
      },
    };
    const week = await findOneThisWeek({
      finder,
      place,
      ageMonths: sample.ages,
    });
    expect(town).toMatch(new RegExp(sample.city ?? ''));
    expect(week.outcome).toBe(sample.picks.length === 0 ? 'empty' : 'found');
    const bubbles = katThread({ prose: sample.prose, url: week.url, ask: sample.ask });
    rubric(bubbles, sample, week.url);
    if (sample.id === 'C6') expect(bubbles.join('\n')).toMatch(/samedi|pour|ans/);
    if (sample.id === 'C4') expect(read.place?.postalCode).toMatch(/^L0P/);
    if (sample.id === 'C10') expect(bubbles.join('\n').match(/[?？]/g)).toHaveLength(1);
  });
});
