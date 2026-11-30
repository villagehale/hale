import { describe, expect, it } from 'vitest';
import { nameSource } from './name-in-text.js';
import { namesAny } from './teen-name.js';

const found = (text: string, name: string) => new RegExp(nameSource(name), 'iu').test(text);

/** A name in its sentence, as a parent of that language writes it. */
const NAMED: readonly [text: string, name: string][] = [
  ['带Emma去游泳有什么好地方', 'Emma'],
  ['Emma的钢琴课在哪里报名', 'Emma'],
  ['Leo5岁了', 'Leo'],
  ['Emmaちゃんのピアノ', 'Emma'],
  ['今日はemmaの発表会', 'Emma'],
  ['Emma이 수영할 곳', 'Emma'],
  ['พาEmmaไปว่ายน้ำ', 'Emma'],
  ['ພາEmmaໄປລອຍນ້ຳ', 'Emma'],
  ['នាំEmmaទៅហែលទឹក', 'Emma'],
  ['Emmaကိုရေကူးခေါ်သွား', 'Emma'],
  ['درسEmmaغدا', 'Emma'],
  ['לEmma יש שיעור', 'Emma'],
  ['ㄅEmmaㄆ', 'Emma'],
  ['小明什么时候上课', '小明'],
  ['陈美玲钢琴演奏会', '陈美玲'],
  ['陈美玲钢琴演奏会', '美玲'],
  ['さくらちゃんのピアノ', 'さくら'],
  ['ハルカのピアノ', 'ハルカ'],
  ['ハルカピアノ発表会', 'ハルカ'],
  ['민지가 피아노를 쳐요', '민지'],
  ['พิมพ์ไปเรียนเปียโน', 'พิมพ์'],
  ['ນ້ອຍໄປໂຮງຮຽນ', 'ນ້ອຍ'],
  ['មករាទៅរៀន', 'មករា'],
  ['မေသူကိုခေါ်', 'မေသူ'],
  ['لنور درس بيانو', 'نور'],
  ['למיה יש שיעור', 'מיה'],
  ['带Mia美玲去游泳', 'Mia美玲'],
  ['Mia美玲ok了', 'Mia美玲'],
  ['带小明Emma一起去', '小明'],
  ['Emma has piano', 'Emma'],
  ['avec Zoé demain', 'Zoé'],
  ['Émile a hockey', 'Émile'],
  ['la clase de Íñigo', 'Íñigo'],
  ['Emma’s recital', 'Emma'],
  ['Emmaʼs recital', 'Emma'],
  ['Emma_piano.pdf', 'Emma'],
  ['Emma3yrs', 'Emma'],
  ['у Маши урок, Маша', 'Маша'],
];

/** A longer word of the same alphabet is not the name. */
const NOT_NAMED: readonly [text: string, name: string][] = [
  ['a banana', 'Ana'],
  ['Benjamin is here', 'Ben'],
  ['Samosa Palace', 'Sam'],
  ['Léana has ballet', 'Léa'],
  ['Zoéline', 'Zoé'],
  ['去Samosa吃饭', 'Sam'],
  ['Анастасия пришла', 'Ана'],
  ['library on Sundays', 'Emma'],
  ['小红什么时候上课', '小明'],
];

describe('nameSource', () => {
  it.each(NAMED)('%s names %s', (text, name) => {
    expect(found(text, name)).toBe(true);
  });

  it.each(NOT_NAMED)('%s does not name %s', (text, name) => {
    expect(found(text, name)).toBe(false);
  });

  it('takes a name as it is written, not as a pattern', () => {
    expect(found('A. is here', 'A.')).toBe(true);
    expect(found('Ab is here', 'A.')).toBe(false);
    expect(found('J.D. (mine)', 'J.D.')).toBe(true);
  });

  it('finds every occurrence, one beside the other', () => {
    const all = (text: string, name: string) =>
      text.replace(new RegExp(nameSource(name), 'giu'), '_');
    expect(all('Emma Emma带Emma去Emma家', 'Emma')).toBe('_ _带_去_家');
    expect(all('小明小明', '小明')).toBe('__');
  });
});

describe('namesAny', () => {
  it.each(NAMED)('%s names %s', (text, name) => {
    expect(namesAny(text, [name])).toBe(true);
  });

  it.each(NOT_NAMED)('%s does not name %s', (text, name) => {
    expect(namesAny(text, [name])).toBe(false);
  });

  it.each([
    ['a Chinese name without its family name', '美玲的钢琴课', '陈美玲'],
    ['a compound family name', '美玲的钢琴课', '欧阳美玲'],
    ['a Korean one', '민지가 피아노를', '김민지'],
    ['either part of a name in two alphabets', '带Mia去', 'Mia美玲'],
    ['the other part of it', '美玲的课', 'Mia美玲'],
    ['a two-word name, each', '带Sofia去', 'Ana Sofia'],
    ['one letter beside one character, whole', 'J玲 has debate', 'J玲'],
    ['one Korean syllable that stands alone', '준 피아노', '준'],
  ])('%s', (_label, text, name) => {
    expect(namesAny(text, [name])).toBe(true);
  });

  it.each([
    ['one Chinese character inside another word', '明天有课', '明'],
    ['one Korean syllable inside another word', '준비 다 됐어', '준'],
    ['a family name alone', '陈老师的课', '陈美玲'],
    ['the last character alone', '玲珑塔', '陈美玲'],
    ['one letter', 'J has debate', 'J玲'],
  ])('passes %s', (_label, text, name) => {
    expect(namesAny(text, [name])).toBe(false);
  });
});

/** The boundary every matcher had before (VIL-841), for the two properties below. */
const asItWas = (text: string, name: string) =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`,
    'iu',
  ).test(text);

describe('against the boundary before it', () => {
  const pick = (letters: readonly string[], seed: number, length: number) =>
    Array.from(
      { length },
      (_, at) =>
        letters[Math.abs(Math.imul(seed + 7, 31 ** ((at % 5) + 1)) + at * 17) % letters.length],
    ).join('');
  const LATIN = ['a', 'n', 'E', 'é', 'm', ' ', "'", '-', '.', '\n', 'l', 'Ü'];
  const ANY = [...LATIN, '明', '小', 'か', 'ン', '민', 'ไ', 'מ', 'ن', '5', 'Ж', '_'];
  const NAMES = ['An', 'Ana', 'né', 'Emma', 'ÜL', '小明', 'Жа', '민'];

  it('reads text in letters of one alphabet, with no digit, as before', () => {
    for (let seed = 0; seed < 4000; seed += 1) {
      const text = pick(LATIN, seed, 14);
      for (const name of NAMES)
        expect([text, name, found(text, name)]).toEqual([text, name, asItWas(text, name)]);
    }
  });

  it('never misses what that one found, in any alphabet', () => {
    let hits = 0;
    for (let seed = 0; seed < 4000; seed += 1) {
      const text = pick(ANY, seed, 14);
      for (const name of NAMES) {
        if (!asItWas(text, name)) continue;
        hits += 1;
        expect([text, name, found(text, name)]).toEqual([text, name, true]);
      }
    }
    expect(hits).toBeGreaterThan(100);
  });
});
