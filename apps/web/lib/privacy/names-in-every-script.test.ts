import { assertNoPII, redactText } from '@hale/worker/redaction';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { namesAPerson } from '~/lib/channel/activity/deidentify';
import { scrubChildNames } from '~/lib/channel/child-name-scrub';
import { redactTeenNames } from '~/lib/channel/coach/reply';
import { relevelNames } from '~/lib/loop/templates/weekly-plan/core';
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
];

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

describe.each(MATCHERS)('%s', (_label, sees) => {
  it.each(NAMED)('sees the child in: %s', (text, name) => {
    expect(sees(text, name)).toBe(true);
  });

  it.each(NOT_NAMED)('sees nobody in: %s', (text, name) => {
    expect(sees(text, name)).toBe(false);
  });
});

it('takes out the name and nothing beside it', () => {
  expect(scrubChildNames('带Emma去游泳有什么好地方', ['Emma'])).toEqual({
    ok: true,
    text: '带去游泳有什么好地方',
  });
  expect(redactGuest('Emma Emma带Emma去', ['Emma'])).toBe(
    `${GUEST_OF_HONOUR} ${GUEST_OF_HONOUR}带${GUEST_OF_HONOUR}去`,
  );
});
