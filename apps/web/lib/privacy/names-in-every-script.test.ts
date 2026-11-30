import { assertNoPII, redactText } from '@hale/worker/redaction';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { namesAPerson } from '~/lib/channel/activity/deidentify';
import { scrubChildNames } from '~/lib/channel/child-name-scrub';
import { redactTeenNames } from '~/lib/channel/coach/reply';
import { leveledWhat, relevelNames } from '~/lib/loop/templates/weekly-plan/core';
import { GUEST_OF_HONOUR, redactTeenNames as redactGuest } from '~/lib/party/card';
import { assignChild } from '~/lib/passport/signals';
import { namesTeenChild } from '~/lib/sentinel/teen-named';
import { loginCardViolations } from '~/lib/signup/plan/notice-writer';
import { TEEN_NAME_SHARED_MATCHER_ENABLED_ENV, teenNameIn } from './teen-name';

/**
 * VIL-841 · a child's name in a sentence that writes it joined to the words around it, through
 * everything that withholds, redacts or scrubs one (rule #1). The boundary itself, its controls
 * and its properties are in packages/types (name-in-text.test.ts). Invented children.
 */
const NAMED: readonly [text: string, name: string][] = [
  ['带Emma去游泳有什么好地方', 'Emma'],
  ['Leo5岁了', 'Leo'],
  ['Emmaちゃんのピアノ', 'Emma'],
  ['Emma이 수영할 곳', 'Emma'],
  ['พาEmmaไปว่ายน้ำ', 'Emma'],
  ['ພາEmmaໄປລອຍນ້ຳ', 'Emma'],
  ['នាំEmmaទៅហែលទឹក', 'Emma'],
  ['Emmaကိုရေကူးခေါ်သွား', 'Emma'],
  ['درسEmmaغدا', 'Emma'],
  ['לEmma יש שיעור', 'Emma'],
  ['陈美玲钢琴演奏会', '陈美玲'],
  ['さくらちゃんのピアノ', 'さくら'],
  ['민지가 피아노를 쳐요', '민지'],
  ['พิมพ์ไปเรียนเปียโน', 'พิมพ์'],
  ['مليان درس نور بيانو', 'نور'],
  ['לנועה יש שיעור', 'נועה'],
  ['エミリーPiano発表会', 'エミリー'],
  ['ハリーPTA', 'ハリー'],
  ['Mia美玲 piano', 'Mia美玲'],
  ['ונור איתה', 'נור'],
  ['ونور', 'نور'],
  ['Zoé a un récital', 'Zoé'],
  ['le récital de Zoé', 'Zoé'],
  ['Emma has piano', 'Emma'],
];

/** The same letters inside a longer word of the same alphabet. */
const NOT_NAMED: readonly [text: string, name: string][] = [
  ['去Samosa吃饭', 'Sam'],
  ['a banana split', 'Ana'],
  ['Léana has ballet', 'Léa'],
  ['小红什么时候上课', '小明'],
  ['שיעור שחייה ביום שישי', 'שי'],
  ['כבר דיברתי על הדבר', 'בר'],
  ['يجب عليك التسجيل', 'علي'],
  ['The market opens in May', 'Mark'],
  ['Smart art, sort of', 'Mar'],
];

/** One letter of a script with no spaces. A search, and a title of
 * one known child, loses the letter rather than say a name. */
const ONE_LETTER: readonly [text: string, name: string][] = [
  ['明天去游泳，后天说明会', '明'],
  ['준비 다 됐어', '준'],
];
const LOSES_A_WORD = /search|MCP/;
/** A title of one known child: the name's letters go wherever they stand, as they are stored. */
const WHEREVER_IT_STANDS = /MCP/;

const NOW = new Date('2026-11-30T15:00:00Z');
const TEEN = { name: '', dateOfBirth: new Date('2011-01-01T00:00:00Z') };

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Each says whether it saw the name: withheld, refused, or taken out of the text. */
const MATCHERS: readonly [label: string, sees: (text: string, name: string) => boolean][] = [
  [
    'the scrub before a web search',
    (text, name) => {
      const scrub = scrubChildNames(text, [name]);
      return !scrub.ok || scrub.text !== text.normalize('NFKC');
    },
  ],
  ['the refusal of a search query', (text, name) => namesAPerson(text, [name])],
  [
    'the coach’s reply about a 13+ child',
    (text, name) => redactTeenNames(text, [{ ...TEEN, name }] as never, NOW) !== text,
  ],
  ['a party invitation', (text, name) => redactGuest(text, [name]).includes(GUEST_OF_HONOUR)],
  [
    'the weekly email’s words',
    (text, name) => relevelNames(text, [{ ...TEEN, name }] as never, 'generic', NOW) !== text,
  ],
  [
    'a week title read over MCP',
    (text, name) =>
      leveledWhat(
        { title: text, childIds: ['teen'] } as never,
        [{ ...TEEN, id: 'teen', name }] as never,
        'first_name',
        NOW,
      ) !== text,
  ],
  ['a calendar title, as Production reads it', (text, name) => teenNameIn(text, [name])],
  [
    'a calendar title, with the shared matcher on',
    (text, name) => {
      vi.stubEnv(TEEN_NAME_SHARED_MATCHER_ENABLED_ENV, 'true');
      return teenNameIn(text, [name]);
    },
  ],
  [
    'an email, as Production reads it',
    (text, name) => namesTeenChild([text], [{ name, ageInMonths: 15 * 12 }]),
  ],
  [
    'an email, with the shared matcher on',
    (text, name) => {
      vi.stubEnv(TEEN_NAME_SHARED_MATCHER_ENABLED_ENV, 'true');
      return namesTeenChild([text], [{ name, ageInMonths: 15 * 12 }]);
    },
  ],
  ['the classifier’s input', (text, name) => redactText(text, [name]).includes('[CHILD]')],
  [
    'the gate behind it',
    (text, name) => {
      try {
        assertNoPII(text, [name]);
        return false;
      } catch {
        return true;
      }
    },
  ],
  [
    'a stamp of a 13+ child',
    (text, name) => {
      const read = assignChild(text, null, [
        { id: 'teen', name, teenager: true },
        { id: 'other', name: 'Otto', teenager: false },
      ] as never);
      return !read.ok && read.reason === 'teen';
    },
  ],
  [
    'a login card’s preview',
    (text, name) =>
      loginCardViolations({ title: text, description: null }, {
        kind: 'login_ask',
        childFirstName: name,
        host: 'register.example-rec.test',
        language: 'en',
        loginCard: null,
      } as never).includes('title: names the child'),
  ],
];

describe.each(MATCHERS)('%s', (label, sees) => {
  it.each(NAMED)('sees the child in: %s', (text, name) => {
    expect(sees(text, name)).toBe(true);
  });

  it.each(NOT_NAMED)('sees nobody in: %s', (text, name) => {
    expect(sees(text, name)).toBe(WHEREVER_IT_STANDS.test(label) && text.includes(name));
  });

  it.each(ONE_LETTER)(
    'reads one letter as a name only to a reader that would rather lose a word: %s',
    (text, name) => {
      expect(sees(text, name)).toBe(LOSES_A_WORD.test(label));
    },
  );
});

/** A name with an ending or an elided word joined to it, where either has an accent. The four
 * that looked for `\b` have always seen it. */
const JOINED: readonly [text: string, name: string][] = [
  ['Zoés Klavierstunde', 'Zoé'],
  ['Renés hockey', 'René'],
  ['le match dÉmile', 'Émile'],
  ['Davidův trénink', 'David'],
  // The u flag reads ſ and K (the Kelvin sign) as letters of an ASCII word.
  ['Emma\u017f piano', 'Emma'],
  ['\u212aEmma piano', 'Emma'],
];
const SEES_A_JOINED_NAME = /classifier|gate behind it|stamp|MCP/;

describe.each(MATCHERS.filter(([label]) => SEES_A_JOINED_NAME.test(label)))(
  '%s',
  (_label, sees) => {
    it.each(JOINED)('sees the child in: %s', (text, name) => {
      expect(sees(text, name)).toBe(true);
    });
  },
);

it('takes out the name and nothing beside it', () => {
  expect(scrubChildNames('带Emma去游泳有什么好地方', ['Emma'])).toEqual({
    ok: true,
    text: '带去游泳有什么好地方',
  });
  expect(redactGuest('Emma Emma带Emma去', ['Emma'])).toBe(
    `${GUEST_OF_HONOUR} ${GUEST_OF_HONOUR}带${GUEST_OF_HONOUR}去`,
  );
});

describe('a week title read over MCP', () => {
  const leveled = (title: string, name: string) =>
    leveledWhat(
      { title, childIds: ['teen'] } as never,
      [{ ...TEEN, id: 'teen', name }] as never,
      'first_name',
      NOW,
    );

  it('loses a 13+ child every time and in any case', () => {
    expect(leveled('Emma, then EMMA and Emma', 'Emma')).toBe(
      'your kid, then your kid and your kid',
    );
  });

  it.each([
    ['Emmas Klavierstunde', 'Emma', 'your kids Klavierstunde'],
    ['Leos hockey practice, Leos skates', 'Leo', 'your kids hockey practice, your kids skates'],
    ['Тренировка Ивана', 'Иван', 'Тренировка your kidа'],
    ['Занятие с Иваном', 'Иван', 'Занятие с your kidом'],
    ['Trening Adama', 'Adam', 'Trening your kida'],
    ['EmmaSwim', 'Emma', 'your kidSwim'],
    ['المعلمة لنورة', 'نور', 'المعلمة لyour kidة'],
    ['Emmas and EMMA', ' Emma ', 'your kids and your kid'],
  ])('%s loses %s with its ending', (title, name, read) => {
    expect(leveled(title, name)).toBe(read);
  });

  it('does not read what it wrote', () => {
    const son = {
      ...TEEN,
      id: 'c',
      name: 'Son',
      dateOfBirth: new Date('2020-01-01'),
      gender: 'boy',
    };
    const title = { title: 'Son and SON, piano', childIds: ['c'] };

    expect(leveledWhat(title as never, [son] as never, 'relation', NOW)).toBe(
      'your son and your son, piano',
    );
  });

  it('keeps a word that has the letters only in another case', () => {
    expect(leveled('Start of art class', 'Art')).toBe('Start of your kid class');
  });

  it('holds no name that main took out of it', () => {
    const PIECES = ['s', 'a', 'E', ' ', '.', '5', '明', 'が', 'ом', 'ة', 'ל', 'é', 'Emma', '小明'];
    const NAMES = ['Emma', 'Leo', 'A.', 'Иван', 'نور', 'נועה', '小明', '明', 'Zoé', 'Mary Ann'];
    let state = 841;
    const piece = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return PIECES[Math.floor((state / 2 ** 32) * PIECES.length)];
    };
    for (const name of NAMES) {
      for (let round = 0; round < 300; round += 1) {
        const title = `${piece()}${piece()}${name}${piece()}${piece()}${name}${piece()}`;
        expect([title, leveled(title, name).includes(name)]).toEqual([title, false]);
      }
    }
  });
});

/** Taking one child out must not write letters against the name beside it. */
describe('children written one straight after the other', () => {
  const TEXT = '带Emma小明Leo去游泳';
  const ORDERS = [
    ['小明', 'Emma', 'Leo'],
    ['Emma', '小明', 'Leo'],
    ['Leo', 'Emma', '小明'],
  ];

  it.each(ORDERS)('none of them goes to a web search: %s, %s, %s', (...names) => {
    expect(scrubChildNames(TEXT, names)).toEqual({ ok: true, text: '带去游泳' });
  });

  it.each([
    ['one in a looser form beside a removed one', 'Zoe小明x', ['Zoé', '小明']],
    ['one that only the removal puts together', 'Em小明ma', ['小明', 'Emma']],
  ])('the search is refused: %s', (_label, text, names) => {
    expect(scrubChildNames(text, names)).toEqual({ ok: false, refusal: 'names_a_child' });
  });

  it.each(ORDERS)('none of them is in Hale’s reply: %s, %s, %s', (...names) => {
    const teens = names.map((name) => ({ ...TEEN, name }));
    expect(redactTeenNames(TEXT, teens as never, NOW)).toBe('带your kidyour kidyour kid去游泳');
  });

  it.each(ORDERS)('none of them is on an invitation: %s, %s, %s', (...names) => {
    expect(redactGuest(TEXT, names)).toBe(`带${GUEST_OF_HONOUR.repeat(3)}去游泳`);
  });

  it.each(ORDERS)('none of them is in the classifier’s input: %s, %s, %s', (...names) => {
    expect(redactText(TEXT, names)).toBe('带[CHILD][CHILD][CHILD]去游泳');
  });

  /** One name that begins another, where no space ends either. */
  it.each([
    ['はるか has piano', ['はる', 'はるか'], '', ' has piano'],
    ['Piano (陈佳佳), 4pm', ['陈佳', '陈佳佳'], 'Piano (', '), 4pm'],
    ['민지아 피아노', ['민지', '민지아'], '', ' 피아노'],
    ['พิมพ์มา piano', ['พิมพ์', 'พิมพ์มา'], '', ' piano'],
    ['Leo2 has piano', ['Leo', 'Leo2'], '', ' has piano'],
  ])('%s: the longer name goes whole, in either order', (text, names, before, after) => {
    for (const order of [names, [...names].reverse()]) {
      const teens = order.map((name) => ({ ...TEEN, name }));
      expect(redactTeenNames(text, teens as never, NOW)).toBe(`${before}your kid${after}`);
      expect(redactGuest(text, order)).toBe(`${before}${GUEST_OF_HONOUR}${after}`);
      expect(redactText(text, order)).toBe(`${before}[CHILD]${after}`);
      expect(scrubChildNames(text, order)).toEqual({ ok: true, text: `${before}${after}` });
    }
  });

  it('a household with no name to take out reads as it was', () => {
    expect(redactTeenNames(TEXT, [{ ...TEEN, name: ' ' }] as never, NOW)).toBe(TEXT);
    expect(redactGuest(TEXT, ['', ' '])).toBe(TEXT);
  });
});

it('leaves a postal code whole beside a child of one initial', () => {
  expect(redactTeenNames('K7L 3N6', [{ ...TEEN, name: 'L' }] as never, NOW)).toBe('K7L 3N6');
});

/** A child is named where the name does not stand inside a longer name of another child. */
describe('a stamp, when one child’s name is in another’s', () => {
  const child = (name: string, teenager: boolean) => ({ id: name, name, teenager });

  it.each([
    ['René has hockey', 'Ren', 'René'],
    ['Renés hockey', 'Ren', 'René'],
    ['Mary Ann has hockey', 'Mary', 'Mary Ann'],
    ['はるか has piano', 'はる', 'はるか'],
    ['陈佳佳 piano', '陈佳', '陈佳佳'],
  ])('%s is not %s’s when %s is 13+', (text, name, longer) => {
    for (const children of [
      [child(name, false), child(longer, true)],
      [child(longer, true), child(name, false)],
    ])
      expect(assignChild(text, null, children as never)).toEqual({ ok: false, reason: 'teen' });
  });

  it('names nobody by a blank name', () => {
    const children = [child(' ', false), child('Otto', false)];
    expect(assignChild('swim class, 4 pm', null, children as never)).toEqual({
      ok: true,
      childId: null,
      ambiguous: true,
    });
  });

  it.each([
    ['René has hockey', 'René', 'Ren'],
    ['Ren has hockey', 'Ren', 'René'],
    ['Zoés Schwimmen', 'Zoé', 'Otto'],
    ['Mary and Mary Ann', 'Mary', 'Mary Ann'],
  ])('%s is %s’s when %s is 13+', (text, name, teen) => {
    expect(assignChild(text, null, [child(name, false), child(teen, true)] as never)).toEqual({
      ok: true,
      childId: name,
      ambiguous: false,
    });
  });
});
