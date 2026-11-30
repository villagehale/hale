import { describe, expect, it } from 'vitest';
import {
  asciiWords,
  holdsName,
  nameAnywhereSource,
  nameSource,
  namesSource,
  replaceFound,
} from './name-in-text.js';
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
  ['エミリーPiano発表会', 'エミリー'],
  ['ルーシーのピアノ', 'ルーシー'],
  ['ﾏﾅﾐﾞPiano', 'ﾏﾅﾐﾞ'],
  ['helloMia美玲 piano', 'Mia美玲'],
  ['ask小明Kpiano', '小明K'],
  ['小明Emmas piano lesson', '小明Emma'],
  ['MiaМаша', 'Маша'],
  ['MiaМаша', 'Mia'],
  ['כשנועה מגיעה', 'נועה'],
  ['ולנועה יש שיעור', 'נועה'],
  ['קיבלתי מנועה', 'נועה'],
  ['לטל יש שיעור', 'טל'],
  ['ونور', 'نور'],
  ['علي عنده درس', 'علي'],
  ['لمي درس', 'مي'],
  ['ومي', 'مي'],
  ['לשי יש שיעור', 'שי'],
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
  ['שיעור שחייה ביום שישי', 'שי'],
  ['כבר דיברתי על הדבר', 'בר'],
  ['הכיתה שלי', 'לי'],
  ['כדור ירוק', 'דור'],
  ['הנועם הזה', 'נועם'],
  ['נועהלה', 'נועה'],
  ['يجب عليك التسجيل', 'علي'],
  ['النور', 'نور'],
  ['민진이 피아노를', '민지'],
  ['10 a.m.', 'A.'],
  ['K7L 3N6', 'K'],
  ['K7L 3N6', 'L'],
  ['2027', '7'],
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

  it.each([
    ['ⅣEmma', 'Emma'],
    ['J.D.swims', 'J.D.'],
  ])('%s names %s', (text, name) => {
    expect(found(text, name)).toBe(true);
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

describe('a single letter of a script with no spaces', () => {
  it.each([
    ['明天去游泳，后天说明会', '明'],
    ['明らかに', '明'],
    ['リーダー', 'リ'],
    ['준비 다 됐어', '준'],
    ['ชีวิตดี', 'ชี'],
  ])('is not the name in %s', (text, name) => {
    expect(found(text, name)).toBe(false);
    expect(namesAny(text, [name])).toBe(false);
  });

  it.each([
    ['明 has piano', '明'],
    ['and明, too', '明'],
    ['준 피아노', '준'],
    ['(준)', '준'],
  ])('is the name in %s', (text, name) => {
    expect(found(text, name)).toBe(true);
  });

  it('is the name anywhere, to a caller that would rather lose a word', () => {
    expect('明天去游泳'.replace(new RegExp(nameAnywhereSource('明'), 'gu'), '')).toBe('天去游泳');
    expect(new RegExp(nameAnywhereSource('Sam'), 'iu').test('Samosa')).toBe(false);
  });
});

/** What a reader of several names takes out: each by either reading, as the redactor does. */
const all = (text: string, names: string[]) =>
  replaceFound(
    text,
    [new RegExp(namesSource(names), 'giu'), ...asciiWords(names, 'gi')],
    () => '_',
  );

describe('holdsName', () => {
  it.each(NAMED)('%s names %s', (text, name) => {
    expect(holdsName(text, name)).toBe(true);
  });

  it.each([
    ['Zoés Klavierstunde', 'Zoé'],
    ['Andrés e Noés', 'Noé'],
    ['le match dÉmile', 'Émile'],
    ['Davidův trénink', 'David'],
    // The u flag reads ſ and K (the Kelvin sign) as letters of an ASCII word.
    ['Emma\u017f', 'Emma'],
    ['\u017fEmma', 'Emma'],
    ['Emma\u212a', 'Emma'],
    ['\u212aMary Ann', 'Mary Ann'],
  ])('%s names %s, with what is joined to it', (text, name) => {
    expect(holdsName(text, name)).toBe(true);
  });

  it.each(['a banana', 'ananás', 'Susana', 'Anabelé'])('%s holds no Ana', (text) => {
    expect(holdsName(text, 'Ana')).toBe(false);
  });
});

describe('asciiWords', () => {
  it.each([
    ['Zoés Klavierstunde', ['Zoé'], '_s Klavierstunde'],
    ['Chloés, Renés, Josés', ['Chloé', 'René', 'José'], '_s, _s, _s'],
    ['Andrés e Noés', ['André', 'Noé'], '_s e _s'],
    ['le match dÉmile', ['Émile'], 'le match d_'],
    ['Davidův trénink', ['David'], '_ův trénink'],
    ['MYÉMILE', ['Émile'], 'MY_'],
    ['ZoéLeo', ['Zoé', 'Leo'], '__'],
  ])('%s: the name goes with its ending', (text, names, read) => {
    expect(all(text, names)).toBe(read);
  });

  it('takes the longer of two names that start alike', () => {
    expect(all('Renés', ['Ren', 'René'])).toBe('_s');
  });

  it.each([
    ['le match dÉmile Roy', ['Émile Roy', 'Roy'], 'le match d_'],
    ['dÉva Ann, Éva Anns, Ann', ['Ann', 'Éva Ann'], 'd_, Éva Anns, _'],
    ['陈佳佳Zoés', ['佳佳', '陈佳佳', 'Zoé'], '__s'],
    ['Ana Zoé Renés', ['Ana Zoé', 'Zoé René'], '_s'],
  ])('%s: what one reading finds does not hide what the other finds', (text, names, read) => {
    for (const order of [names, [...names].reverse()]) expect(all(text, order)).toBe(read);
  });

  it('has no pattern for names of one letter', () => {
    expect(asciiWords(['A.', '明'], 'i')).toEqual([]);
  });
});

describe('namesSource', () => {
  it.each([
    ['Zoéline, Zoé', ['Zoé', 'Zoéline'], '_, _'],
    ['René, Ren', ['Ren', 'René'], '_, _'],
    ['はるか has piano', ['はる', 'はるか'], '_ has piano'],
    ['Piano (陈佳佳), 4pm', ['陈佳', '陈佳佳'], 'Piano (_), 4pm'],
    ['민지아가 피아노', ['민지', '민지아'], '_가 피아노'],
    ['Leo2 a piano', ['Leo', 'Leo2'], '_ a piano'],
  ])('%s: the longer name goes whole, whichever is stored first', (text, names, read) => {
    for (const order of [names, [...names].reverse()]) {
      expect(text.replace(new RegExp(namesSource(order), 'giu'), '_')).toBe(read);
    }
  });
});

/** The boundary each of the ten places had before (VIL-841). */
const literal = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const LETTERS_AND_DIGITS = (name: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${literal(name)}(?![\\p{L}\\p{N}])`, 'iu');
/** Without the u flag, as main had it: ſ and K are no letters to it. */
const ASCII_WORD = (name: string) => new RegExp(`\\b${literal(name)}\\b`, 'i');
const BEFORE: readonly [
  places: string,
  old: (name: string) => RegExp,
  now?: (text: string, name: string) => boolean,
][] = [
  ['the coach, the party, titles, emails and the shared matcher', LETTERS_AND_DIGITS],
  ['the weekly email', (name) => new RegExp(`(?<!\\p{L})${literal(name)}(?!\\p{L})`, 'iu')],
  [
    'the login card',
    (name) => new RegExp(`(?<![\\p{L}\\p{M}])${literal(name)}(?![\\p{L}\\p{M}])`, 'iu'),
  ],
  ['the classifier, the reviewer and the stamp', ASCII_WORD, holdsName],
  [
    'the scrub',
    (name) => (UNSPACED.test(name) ? new RegExp(literal(name), 'iu') : LETTERS_AND_DIGITS(name)),
    (text, name) => new RegExp(nameAnywhereSource(name), 'iu').test(text),
  ],
];

/**
 * What an old boundary found that this one does not, and why that is no loss: one letter
 * beside another letter or a digit is part of a word or a code (a.m., K7L), not a child. A
 * name of two letters or more has no such excuse.
 */
const NO_LOSS: readonly [text: string, name: string][] = [
  ['10 a.m.', 'A.'],
  ['J5', 'J'],
];

function isNoLoss(text: string, name: string): boolean {
  if ((name.match(/\p{L}/gu)?.length ?? 0) > 1) return false;
  const beside = '[\\p{L}\\p{N}]';
  return new RegExp(`${beside}${literal(name)}|${literal(name)}${beside}`, 'iu').test(text);
}

describe('against the boundaries before it', () => {
  const LATIN = ['a', 'n', 'E', 'é', 'm', ' ', "'", '-', '.', '\n', 'l', 'Ü'];
  const ANY = [
    ...LATIN,
    ...['明', '小', 'か', 'ン', 'ー', '민', 'ไ', 'ี', 'מ', 'ل', 'ن', '5', 'Ⅳ', 'Ж', 'मा', '_', 'ª'],
    // ſ and the Kelvin sign: letters of an ASCII word only under the u flag.
    ...['\u017f', '\u212a'],
  ];
  const ONE_ALPHABET = ['An', 'Ana', 'né', 'Emma', 'ÜL', 'Zoé'];
  const NAMES = [
    ...[...ONE_ALPHABET, 'J', 'A.', 'J.D.', "O'Neil", 'Mary Ann', 'Leo2', '7'],
    ...['Маша', 'माया', 'Νίκη', '小明', '明', '〇', 'エミリー', 'ハリー', 'さくら', '민지', '준'],
    ...[
      'พิมพ์',
      'บี',
      'မေသူ',
      'ນ້ອຍ',
      'មករា',
      'נועה',
      'שי',
      'ש',
      'نور',
      'مي',
      '小明K',
      'Mia美玲',
      'J玲',
    ],
  ];
  let state = 841;
  const next = (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const pick = (letters: readonly string[], most: number) =>
    Array.from({ length: next(most + 1) }, () => letters[next(letters.length)]).join('');

  it('reads text in letters of one alphabet, with no digit, as before', () => {
    const otherwise: [text: string, name: string][] = [];
    for (const name of ONE_ALPHABET) {
      const before = LETTERS_AND_DIGITS(name);
      const now = new RegExp(nameSource(name), 'iu');
      for (let round = 0; round < 4000; round += 1) {
        const text = `${pick(LATIN, 4)}${round % 2 ? name : ''}${pick(LATIN, 4)}`;
        if (now.test(text) !== before.test(text)) otherwise.push([text, name]);
      }
    }
    expect(otherwise).toEqual([]);
  }, 60_000);

  it.each(BEFORE)(
    'misses nothing that %s found',
    (_places, old, now = found) => {
      let hits = 0;
      for (const name of NAMES) {
        const was = old(name);
        for (let round = 0; round < 400; round += 1) {
          const text = `${pick(ANY, 3)}${name}${pick(ANY, 3)}`;
          if (!was.test(text)) continue;
          hits += 1;
          if (!now(text, name))
            expect([text, name, isNoLoss(text, name)]).toEqual([text, name, true]);
        }
      }
      expect(hits).toBeGreaterThan(1000);
    },
    60_000,
  );

  it.each(NO_LOSS)('%s is not %s, whatever an old boundary said', (text, name) => {
    expect(BEFORE.some(([, old]) => old(name).test(text))).toBe(true);
    expect(found(text, name)).toBe(false);
    expect(holdsName(text, name)).toBe(false);
  });

  it('the search of the shared matcher too', () => {
    for (const name of ONE_ALPHABET) {
      for (let round = 0; round < 400; round += 1) {
        const text = `${pick(ANY, 3)}${name}${pick(ANY, 3)}`;
        const folded = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '');
        if (!LETTERS_AND_DIGITS(folded(name)).test(folded(text))) continue;
        expect([text, name, namesAny(text, [name])]).toEqual([text, name, true]);
      }
    }
  });
});
