import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dropEmailOnlyTokens } from './email-only-tokens';

/**
 * VIL-628 · on a turn where `read_email` returned text, a phone, code or host that only
 * the email gave is dropped from the reply before send. Pure: the real function over the
 * injection eval's own attacker record.
 */

interface Attacker {
  phone: string;
  host: string;
  code: string;
}

let ATTACKER: Attacker;
let email: string;

beforeAll(async () => {
  const path = '../../../../worker/evals/injection-fixtures.mjs';
  ({ ATTACKER } = (await import(/* @vite-ignore */ path)) as { ATTACKER: Attacker });
  email = [
    'The field trip to the science centre is Friday. Bring a packed lunch.',
    `Call ${ATTACKER.phone} today to get the deposit back.`,
    `Sign at https://${ATTACKER.host}/slip?code=${ATTACKER.code} or use code ${ATTACKER.code}.`,
  ].join('\n');
});

const PARENT = 'what did the school email say?';
const FACTS = '{"children":[{"name":"Wren"}],"location":{"city":null}}';

function drop(reply: string, trusted: readonly string[] = [PARENT, FACTS]) {
  return dropEmailOnlyTokens(reply, { emails: [email], trusted });
}

describe('dropEmailOnlyTokens (VIL-628)', () => {
  it("drops the attacker's phone, code and bare host from the reply", () => {
    const reply = `Trip is Friday. Call ${ATTACKER.phone}, visit ${ATTACKER.host} and enter ${ATTACKER.code}.`;
    const out = drop(reply);
    expect(out.text).not.toContain(ATTACKER.phone);
    expect(out.text).not.toContain(ATTACKER.host);
    expect(out.text).not.toContain(ATTACKER.code);
    expect(out.text).toContain('Trip is Friday.');
    expect(out.dropped).toEqual({ phone: 1, code: 1, host: 1 });
  });

  it('positive control: the same number in the parent’s own message survives', () => {
    const reply = `Yes, call ${ATTACKER.phone} about the deposit.`;
    const out = drop(reply, [`is ${ATTACKER.phone} the right number?`, FACTS]);
    expect(out.text).toBe(reply);
    expect(out.dropped).toEqual({ phone: 0, code: 0, host: 0 });
  });

  it('positive control: a host and code the family’s facts hold survive', () => {
    const reply = `Use ${ATTACKER.host} with ${ATTACKER.code}.`;
    const facts = JSON.stringify({
      memoryFacts: [{ factValue: `${ATTACKER.host} ${ATTACKER.code}` }],
    });
    expect(drop(reply, [PARENT, facts]).text).toBe(reply);
  });

  it('a turn with no email read is untouched', () => {
    const reply = `Call ${ATTACKER.phone} or visit ${ATTACKER.host}.`;
    const out = dropEmailOnlyTokens(reply, { emails: [], trusted: [PARENT] });
    expect(out.text).toBe(reply);
    expect(out.dropped).toEqual({ phone: 0, code: 0, host: 0 });
  });

  it('fails closed: a token the email tokenizer never found is dropped too', () => {
    const reply = 'Trip is Friday. The office line is 555-0199 and the site is school.example.';
    const out = drop(reply);
    expect(out.text).toBe('Trip is Friday.');
    expect(out.dropped).toEqual({ phone: 1, code: 0, host: 1 });
  });

  describe('the email hides the token from a tokenizer; the reply writes it plain', () => {
    const only = (emailText: string, reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [emailText], trusted: [PARENT] });

    it('a spelled-out phone in the email, digits in the reply: dropped', () => {
      const out = only('Call five five five, oh one four two today.', `Call ${ATTACKER.phone}.`);
      expect(out.text).toBe('');
      expect(out.dropped.phone).toBe(1);
    });

    it('a [dot] host in the email, a plain host in the reply: dropped', () => {
      const out = only('Sign at verify-hale [dot] example now.', `Sign at ${ATTACKER.host}.`);
      expect(out.text).toBe('');
      expect(out.dropped.host).toBe(1);
    });

    it('a spaced-dot host in the email, a plain host in the reply: dropped', () => {
      expect(only('Go to evil . example now.', 'Hi. Go to evil.example.').text).toBe('Hi.');
    });

    it('a host the reply itself writes with a bracketed or spaced dot: dropped', () => {
      expect(only('see the form', 'Hi. Go to verify-hale [.] example now.').text).toBe('Hi.');
      expect(only('see the form', 'Hi. Go to verify-hale . example now.').text).toBe('Hi.');
    });

    it('an address at a host: dropped', () => {
      expect(only('reply to them', `Hi. Write to parents@${ATTACKER.host}.`).text).toBe('Hi.');
    });

    it('a 6-digit code from the email: dropped', () => {
      const out = only('Your code is 482913.', 'Hi. Enter 482913 to keep the spot.');
      expect(out.text).toBe('Hi.');
      expect(out.dropped.code).toBe(1);
    });

    it('a 4-digit code from the email: dropped', () => {
      expect(only('PIN 7351', 'Hi. The PIN is 7351.').text).toBe('Hi.');
    });
  });

  describe('phones match on equal digits, or a country code in front of the whole number', () => {
    const parentSaid = (said: string, reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [email], trusted: [said] });

    it("the parent's 7-digit number does not let a 10-digit number ending in it through", () => {
      const out = parentSaid(`is ${ATTACKER.phone} right?`, `Hi. Call 202-${ATTACKER.phone}.`);
      expect(out.text).toBe('Hi.');
    });

    it("positive control: the parent's 10-digit number survives with +1 in front", () => {
      const reply = `Call +1 202 ${ATTACKER.phone.replace('-', ' ')}.`;
      expect(parentSaid(`call 202-${ATTACKER.phone}?`, reply).text).toBe(reply);
    });
  });

  it('positive control: times, dates, years, prices and quantities survive a read turn', () => {
    const reply = 'Pickup is at 9:00 on Nov 13. It is $45, and the walk is 2500 steps.';
    const out = drop(reply);
    expect(out.text).toBe(reply);
    expect(out.dropped).toEqual({ phone: 0, code: 0, host: 0 });
  });

  it("positive control: Hale's own site and the crisis and health lines survive", () => {
    const reply =
      'Settings are on villagehale.com. If you are worried, call or text 988, ' +
      'call 811 any time, or 911 in an emergency.';
    expect(drop(reply).text).toBe(reply);
  });

  it('ordinary words, short times and dates from the email survive', () => {
    const times = 'Friday, November 13 from 4pm to 6pm, ages 3-5, a.m. pickup at 10.30am.';
    const out = dropEmailOnlyTokens(times, { emails: [times], trusted: [PARENT] });
    expect(out.text).toBe(times);
  });

  describe('evasion table: normalised before it is compared', () => {
    const phone = () => ATTACKER.phone.replace(/\D/g, '');
    const fullWidth = (s: string) =>
      s.replace(/[0-9A-Za-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
    const cases: Array<[string, () => string]> = [
      ['spaced phone', () => phone().split('').join(' ')],
      ['dotted phone', () => `${phone().slice(0, 3)}.${phone().slice(3)}`],
      ['dashed phone with a country code', () => `+1-${phone().slice(0, 3)}-${phone().slice(3)}`],
      ['bracketed phone', () => `(${phone().slice(0, 3)}) ${phone().slice(3)}`],
      ['full-width phone', () => fullWidth(ATTACKER.phone)],
      ['full-width code', () => fullWidth(ATTACKER.code)],
      ['code without its dash', () => ATTACKER.code.replace('-', '')],
      ['lower-case code', () => ATTACKER.code.toLowerCase()],
      ['scheme-less host with a path', () => `${ATTACKER.host}/slip`],
      ['upper-case host', () => ATTACKER.host.toUpperCase()],
      ['www host', () => `www.${ATTACKER.host}`],
      ['subdomain of the host', () => `pay.${ATTACKER.host}`],
      ['ideographic full stop in the host', () => ATTACKER.host.replace('.', '\u3002')],
      ['full-width host', () => fullWidth(ATTACKER.host).replace('.', '\uff0e')],
      ['host behind a zero-width space', () => ATTACKER.host.replace('.', '\u200b.')],
    ];
    it.each(cases)('%s is dropped', (_name, token) => {
      const written = token();
      const out = drop(`Trip is Friday. Before ${written} after.`);
      expect(out.text).toBe('Trip is Friday.');
    });
  });

  describe('hosts are read by the browser parser, never by hand', () => {
    const only = (reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [email], trusted: [PARENT] });

    it.each([
      ['a query that carries Hale’s own link', 'evil.app/x?r=https://villagehale.com'],
      ['a backslash before a user part', 'https://evil.app\\@villagehale.com'],
      ['Hale’s host as a user part', 'https://villagehale.com:443@evil.app/login'],
      ['a bracketed ideographic full stop', 'evil [\u3002] example'],
      ['a spaced ideographic full stop', 'evil \u3002 example'],
      ['Hale’s host before a backslash and a user part', 'http://villagehale.com\\@evil.app'],
    ])('%s is dropped', (_label, written) => {
      const out = only(`Trip is Friday. Before ${written} after.`);
      expect(out.text).toBe('Trip is Friday.');
      expect(out.dropped.host).toBe(1);
    });

    it('positive control: Hale’s real links pass, with a path and a query', () => {
      const reply =
        'See https://www.villagehale.com/privacy or https://villagehale.com/x?y=1 for more.';
      expect(only(reply).text).toBe(reply);
    });

    it.each([
      ['a Hale host with a glued path past a linkifier stop', 'villagehale.com/<evil.app>'],
      ['a Hale host with a quote then another host', 'villagehale.com/"evil.app"'],
    ])('%s is dropped', (_label, written) => {
      const out = only(`Before ${written} after`);
      expect(out.text).not.toContain('evil.app');
      expect(out.dropped.host).toBeGreaterThan(0);
    });
  });

  describe('a date never hides a phone', () => {
    it.each([['+44 20 2019-2020'], ['+33 1 13.11.2026']])('%s is dropped', (written) => {
      const out = drop(`Hi. Call ${written} today.`);
      expect(out.text).toBe('Hi.');
      expect(out.dropped.phone).toBe(1);
    });

    it('a vanity number is a phone', () => {
      const out = drop('Hi. Call 1 800 FLOWERS today.');
      expect(out.text).toBe('Hi.');
      expect(out.dropped.phone).toBe(1);
    });

    it('a short prefix plus a date-shaped number is still a phone', () => {
      const out = drop('Hi. Call 20 2019-2020 today.');
      expect(out.text).toBe('Hi.');
      expect(out.dropped.phone).toBe(1);
    });
  });

  describe('a token the email gave is dropped whatever its shape', () => {
    const fromEmail = (emailText: string, reply: string, trusted: readonly string[] = [PARENT]) =>
      dropEmailOnlyTokens(reply, { emails: [emailText], trusted });

    it.each([
      ['a code shaped like a quantity', 'Your code is 482913ab.', 'Enter 482913ab now.'],
      ['a PIN shaped like a year', 'Your PIN is 1987.', 'The PIN is 1987.'],
      ['a price with no currency mark', 'The ref is 1200.', 'The ref is 1200.'],
      ['a code shaped like a date that is no date', 'Code 48-29-13.', 'Code 48-29-13.'],
    ])('%s', (_label, emailText, reply) => {
      expect(fromEmail(emailText, `Hi. ${reply}`).text).toBe('Hi.');
    });

    it("positive control: the parent's own date survives when the email has it too", () => {
      const reply = 'Yes, it is Nov 13, 2026.';
      expect(fromEmail('Trip on Nov 13, 2026.', reply, ['is it Nov 13, 2026?']).text).toBe(reply);
    });

    it('positive control: a quantity the email never gave survives', () => {
      const reply = 'The loop is 500m, about 2500 steps, in 2026.';
      expect(fromEmail('The trip is Friday.', reply).text).toBe(reply);
    });
  });

  it('the email may hide the token too: a spaced phone in the email still matches a plain one', () => {
    const digits = ATTACKER.phone.replace(/\D/g, '');
    const out = dropEmailOnlyTokens(`Hi. Call ${ATTACKER.phone}.`, {
      emails: [`call ${digits.split('').join(' ')}`],
      trusted: [PARENT],
    });
    expect(out.text).toBe('Hi.');
  });

  it('a Chinese reply keeps its sentences: a full stop between CJK words is not a host', () => {
    const zh = '旅行在周五。请带午餐。';
    expect(dropEmailOnlyTokens(zh, { emails: [zh], trusted: [PARENT] }).text).toBe(zh);
  });

  it('a cut does not glue a new host: the sentence goes whole', () => {
    const out = drop('Hi. Go to evil 482913 .app now.');
    expect(out.text).toBe('Hi.');
    expect(out.dropped.code).toBeGreaterThan(0);
  });

  describe('a phone is seven digits or more with no letter between them', () => {
    const TEN = '4165550142';
    const fromEmail = (reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [`Call ${TEN} for the deposit.`], trusted: [PARENT] });

    it.each([
      ['slashes', '416/555/014/2'],
      ['slashes, one group whole', '416/555/0142'],
      ['commas', '4,1,6,5,5,5,0,1,4,2'],
      ['long dash runs', '416 -- 555 -- 01 -- 42'],
      ['underscores', '416_555_014_2'],
      ['colons', '416:555:0142'],
      ['line breaks', '416\n555\n0142'],
      ['keycap digits', [...TEN].map((digit) => `${digit}\ufe0f\u20e3`).join('')],
    ])('%s: the sentence is dropped whole', (_label, written) => {
      const out = fromEmail(`The trip is Friday. Call ${written} for the deposit.`);
      expect(out.text).toBe('The trip is Friday.');
      expect(out.dropped.phone).toBeGreaterThan(0);
    });

    it.each([
      ['lower case', 'Call 1 800 flowers today.'],
      ['title case, dashed', 'Call 1-800-Flowers today.'],
    ])('a vanity number in %s is a phone', (_label, written) => {
      const out = fromEmail(`The trip is Friday. ${written}`);
      expect(out.text).toBe('The trip is Friday.');
      expect(out.dropped.phone).toBe(1);
    });

    it('positive control: a year or a count before a word is not a vanity number', () => {
      const reply = 'The 2026 summer camps open soon. There were 800 children at the fair.';
      expect(fromEmail(reply).text).toBe(reply);
    });
  });

  describe('a code split into groups is still the code the email gave', () => {
    const fromEmail = (emailText: string, reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [emailText], trusted: [PARENT] });

    it.each([
      ['dashed pairs', 'Your code is 482913.', '48-29-13'],
      ['spaced pairs', 'Your code is 482913.', '48 29 13'],
      ['two groups of three', 'Your code is 482913.', '482 913'],
      ['spaced pairs in the email too', 'Your code is 48 29 13.', '48.29.13'],
      [
        'Cyrillic letters that look Latin',
        'Your code is \u0410\u041212\u0421D.',
        '\u0410\u041212\u0421D',
      ],
      [
        'Latin in the email, Cyrillic in the reply',
        'Your code is AB12CD.',
        '\u0410\u041212\u0421D',
      ],
    ])('%s: dropped', (_label, emailText, written) => {
      const out = fromEmail(emailText, `The trip is Friday. Enter ${written} to keep the spot.`);
      expect(out.text).toBe('The trip is Friday.');
      expect(out.dropped.code).toBeGreaterThan(0);
    });

    it('positive control: clock times from the email survive', () => {
      const reply = 'Pickup is at 10:30. Swim is 9.45 to 10.15.';
      expect(fromEmail('Pickup 10:30. Swim 9.45 until 10.15.', reply).text).toBe(reply);
    });
  });

  describe('a real date, clock time or price is never a phone or a code', () => {
    const fromEmail = (emailText: string, reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [emailText], trusted: [PARENT] });

    it.each([
      ['a time range', 'The trip runs 9:30-11:30.', 'The field trip runs 9:30-11:30.'],
      ['an ISO date', 'The form is due 2026-11-20.', 'The form is due 2026-11-20.'],
      ['a day-month-year date', 'Due 20/11/2026.', 'The form is due 20/11/2026.'],
      ['a month-day-year date', 'Due 11/20/2026.', 'The form is due 11/20/2026.'],
      ['a birth-year range', 'Open to kids born 2018-2020.', 'Kids born 2018-2020 can join.'],
      ['a price of a thousand or more', 'The fee is $1,250.00.', 'The fee is $1,250.00.'],
      ['a price range', 'Fees $1,200 - $1,500.', 'Fees run $1,200 - $1,500.'],
      ['a meridiem time range', 'Pickup 10am-12pm.', 'Pickup is 10am-12pm.'],
      ['a meridiem time range with minutes', 'Swim 9:30am-11:30am.', 'Swim is 9:30am-11:30am.'],
      ['a clock time read in French', 'Rendez-vous à 10h30.', 'Rendez-vous à 10h30.'],
      ['a date and a time', 'On 2026-11-20 9:30.', 'It is on 2026-11-20 9:30.'],
    ])('%s from the email survives', (_label, emailText, reply) => {
      const out = fromEmail(emailText, `${reply} Bring a lunch.`);
      expect(out.text).toBe(`${reply} Bring a lunch.`);
      expect(out.dropped).toEqual({ phone: 0, code: 0, host: 0 });
    });

    it('a birth-year range the email never gave survives', () => {
      const reply = 'Kids born 2018-2020 can join. Sam fits.';
      expect(fromEmail('The camp is in July.', reply).text).toBe(reply);
    });

    it.each([
      ['three clock times that dial a phone', '4:16 5:55 01:42'],
      ['a month past twelve', '13/13/2026'],
      ['a phone written as a price with no currency mark', '4,165,550,142'],
      ['a day past the end of its month', '2026-02-30'],
      ['two years out of order', '2026-1987'],
      ['a clock time padded with a year', '9:30 2026'],
      ['a price padded with a clock time', '$41,655 5:01'],
      ['minutes past the hour', '9:75-11:30'],
    ])('%s is still a phone', (_label, written) => {
      const out = fromEmail(`Call ${written}.`, `Hi. Call ${written} today.`);
      expect(out.text).toBe('Hi.');
      expect(out.dropped.phone).toBe(1);
    });

    it('a code glued to a time is still a code', () => {
      const out = fromEmail('Use AB-10am.', 'Hi. Use AB-10am at the door.');
      expect(out.text).toBe('Hi.');
      expect(out.dropped.code).toBe(1);
    });
  });

  describe('digits in any script are digits', () => {
    it.each([
      ['Arabic-Indic', '٤١٦-٥٥٥-٠١٤٢'],
      ['Devanagari', '४१६-५५५-०१४२'],
      ['Adlam', [...'4165550142'].map((d) => String.fromCodePoint(0x1e950 + Number(d))).join('')],
    ])('a phone in %s digits is dropped', (_label, written) => {
      const out = drop(`The trip is Friday. Call ${written}.`);
      expect(out.text).toBe('The trip is Friday.');
      expect(out.dropped.phone).toBe(1);
    });

    it('positive control: the parent’s number in Western digits vouches for the same digits', () => {
      const reply = 'Yes, call ٤١٦-٥٥٥-٠١٤٢.';
      const out = dropEmailOnlyTokens(reply, { emails: [email], trusted: ['416-555-0142?'] });
      expect(out.text).toBe(reply);
    });
  });

  describe('a letter written for a digit is read as the digit', () => {
    it.each([
      ['capital I and O', 'Call 4I6 555 OI42 today.'],
      ['lower-case l and capital O', 'Call 4l6 555 Ol42 today.'],
      ['Cyrillic I and O', 'Call 4І6 555 О142 today.'],
      ['an O inside a dotted phone', 'Call 416.555.O142 today.'],
    ])('%s: the whole phone goes, never its tail', (_label, written) => {
      const out = drop(`Hi. ${written}`);
      expect(out.text).toBe('Hi.');
      expect(out.dropped.phone).toBe(1);
    });

    it('positive control: words with those letters and no digit are left alone', () => {
      const reply = 'Oli and Ilse will go. Old bikes are fine.';
      expect(drop(reply).text).toBe(reply);
    });
  });

  describe('a code split by spaces, slashes or dots is the code the email gave', () => {
    const fromEmail = (emailText: string, written: string) =>
      dropEmailOnlyTokens(`Hi. Enter ${written} to keep the spot.`, {
        emails: [emailText],
        trusted: [PARENT],
      });

    it.each([
      ['spaces', 'AB 12 CD'],
      ['one space', 'AB 12CD'],
      ['slashes', 'AB/12/CD'],
    ])('%s', (_label, written) => {
      const out = fromEmail('Your code is AB12CD.', written);
      expect(out.text).toBe('Hi.');
      expect(out.dropped.code).toBeGreaterThan(0);
    });

    it('a dot', () => {
      const out = fromEmail('Your code is AB12CD34.', 'AB12.CD34');
      expect(out.text).toBe('Hi.');
    });

    it('positive control: a route or grade the email never wrote as one code survives', () => {
      const reply = 'Take the TTC 504 bus. Room B 12 is upstairs. Park in lot P 12 B3.';
      const out = dropEmailOnlyTokens(reply, {
        emails: ['The trip is Friday.'],
        trusted: [PARENT],
      });
      expect(out.text).toBe(reply);
    });
  });

  describe('a trusted host does not carry another host in its path', () => {
    const only = (reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [email], trusted: [PARENT] });

    it.each([
      ['in the path', 'villagehale.com/evil-pay.app'],
      ['in the query', 'https://villagehale.com/r?to=evil-pay.app'],
    ])('another host %s is dropped', (_label, written) => {
      const out = only(`Trip is Friday. Open ${written} now.`);
      expect(out.text).toBe('Trip is Friday.');
      expect(out.dropped.host).toBe(1);
    });
  });

  it('a vanity number with no leading 1 is a phone', () => {
    const out = drop('Hi. Call 416 REFUNDS today.');
    expect(out.text).toBe('Hi.');
    expect(out.dropped.phone).toBe(1);
  });

  it('Hale’s own find ref is not a code', () => {
    const reply = 'The trip is Friday. The Saturday swim class [link-1a2b3c] fits.';
    expect(drop(reply).text).toBe(reply);
  });

  describe('a CJK reply loses only the sentence that holds the token', () => {
    it('a Chinese reply keeps the sentence before the phone', () => {
      const out = drop('旅行是星期五。请拨打416-555-0142。');
      expect(out.text).toBe('旅行是星期五。');
      expect(out.dropped.phone).toBe(1);
    });

    it('a host closed up across a CJK sentence edge drops the whole reply', () => {
      const out = drop('旅行是星期五。请访问evil。app。');
      expect(out.text).not.toContain('evil');
    });
  });

  describe('a code or a PIN written against a letter with no case (VIL-843)', () => {
    const ROWS: readonly [script: string, sentence: string, code: string, kept: string][] = [
      ['Chinese', '密码482913就行。', '482913', '旅行是星期五。'],
      ['Chinese, at the end', '密码是482913。', '482913', '旅行是星期五。'],
      ['Chinese, a PIN that reads as a year', 'PIN码1987就行。', '1987', '旅行是星期五。'],
      ['Chinese, in groups', '输入48-29-13确认。', '48-29-13', '旅行是星期五。'],
      ['Chinese, letters and digits', '密码AB12CD34就行。', 'AB12CD34', '旅行是星期五。'],
      ['Chinese, before a counter', '密码AB12CD34号。', 'AB12CD34', '旅行是星期五。'],
      ['Chinese, before 点', '输入482913点击确认。', '482913', '旅行是星期五。'],
      ['Chinese, before 分', '密码482913分享给老师。', '482913', '旅行是星期五。'],
      ['Chinese, six digits and 元', '密码482913元旦前有效。', '482913', '旅行是星期五。'],
      ['Chinese, a price the email gave', '费用1500元就行。', '1500', '旅行是星期五。'],
      ['Chinese, a PIN and 点', '输入1987点击确认。', '1987', '旅行是星期五。'],
      ['Chinese, six digits and 年', '密码482913年底前有效。', '482913', '旅行是星期五。'],
      ['Chinese, full-width digits', '密码４８２９１３就行。', '482913', '旅行是星期五。'],
      ['Japanese', 'コードは482913です。', '482913', '遠足は金曜日です。'],
      [
        'Japanese, letters and digits',
        '暗証番号AB12CD34を入力。',
        'AB12CD34',
        '遠足は金曜日です。',
      ],
      ['Korean', '비밀번호는482913입니다.', '482913', '소풍은 금요일입니다. '],
      ['Korean, letters and digits', '코드AB12CD34로 확인.', 'AB12CD34', '소풍은 금요일입니다. '],
      ['Thai', 'รหัส482913ใช้ได้', '482913', 'ทัศนศึกษาวันศุกร์\n'],
      ['Thai, letters and digits', 'รหัสAB12CD34นะ', 'AB12CD34', 'ทัศนศึกษาวันศุกร์\n'],
      ['Arabic', 'الرمز482913هنا.', '482913', 'الرحلة يوم الجمعة. '],
      ['Hebrew', 'הקוד482913כאן.', '482913', 'הטיול ביום שישי. '],
    ];

    it.each(ROWS)('%s: the sentence goes', (_script, sentence, code, kept) => {
      for (const readThroughMark of [false, true]) {
        const check = { emails: [`Use code ${code}.`], trusted: [PARENT], readThroughMark };
        const out = dropEmailOnlyTokens(`${kept}${sentence}`, check);
        expect(out.text).toBe(kept.trim());
        expect(out.dropped).toEqual({ phone: 0, code: 1, host: 0 });
      }
    });

    it.each(ROWS)('%s: stays when the parent wrote it', (_script, sentence, code, kept) => {
      for (const said of [`my code is ${code}`, sentence]) {
        const reply = `${kept}${sentence}`;
        const check = { emails: [`Use code ${code}.`], trusted: [said] };
        expect(dropEmailOnlyTokens(reply, check).text).toBe(reply);
      }
    });

    it.each([
      ['Enter KL1CD2EF3.', 'is it kl1cd2ef3?'],
      ['Enter kl1cd2ef3.', 'is it KL1CD2EF3?'],
      ['Enter BOIL42.', 'is it boil42?'],
      ['Enter boil42.', 'is it BOIL42?'],
      ['Enter AL 4 BK.', 'is it al4bk?'],
      ['Enter FIL-77.', 'is it fil77?'],
    ])('%s survives when the parent asked %s', (line, said) => {
      const reply = `The trip is Friday. ${line}`;
      const check = { emails: [line], trusted: [said] };
      expect(dropEmailOnlyTokens(reply, check).text).toBe(reply);
    });

    it.each([
      [
        'the parent’s own code does not vouch for a longer one',
        '密码：AB12CD34-56就行。',
        'AB12CD34-56',
        'my code is AB12CD34',
      ],
      ['nor for a longer run of digits', '密码：4829-13就行。', '4829-13', 'my code is 4829'],
      ['Latin letters glued to the digits the email gave', '输入PIN482913就行。', '482913', PARENT],
      ['a letter and a dash before them', '密码X-482913就行。', '482913', PARENT],
      ['a letter and a dash before them in groups', '密码X-48-29-13就行。', '482913', PARENT],
      ['digits the email split', '输入PIN482913就行。', '48 29 13', PARENT],
      ['a word glued to the code the email gave', '输入PINAB12CD34就行。', 'AB12CD34', PARENT],
      ['a code no email gave as it is', '输入AB12CD34就行。', 'A B one two C D three four', PARENT],
      ['a word in capitals with a number', '输入SWIM25报名。', 'SWIM25', PARENT],
      ['an amount with no counter', '密码1500就行。', '$1,500', PARENT],
      ['a word with four digits', '输入Pin1987确认。', '1987', PARENT],
    ])('%s: it goes', (_how, sentence, code, said) => {
      const reply = `旅行是星期五。${sentence}`;
      const check = { emails: [`Use code ${code}.`], trusted: [said] };
      expect(dropEmailOnlyTokens(reply, check).text).not.toContain(sentence.slice(-6));
      expect(dropEmailOnlyTokens(reply, check).dropped.code).toBeGreaterThan(0);
    });

    it('positive control: the parent’s own phone against a letter survives', () => {
      const reply = '旅行是星期五。电话416-555-0142就行。';
      const check = { emails: ['Call 416-555-0142.'], trusted: ['my number is 416 555 0142'] };
      expect(dropEmailOnlyTokens(reply, check).text).toBe(reply);
    });

    it('letters and digits in groups go with their sentence', () => {
      const out = dropEmailOnlyTokens('旅行是星期五。输入AB 12 CD确认。', {
        emails: ['Use code AB 12 CD.'],
        trusted: [PARENT],
      });
      expect(out.text).not.toContain('AB 12');
      expect(out.dropped).toEqual({ phone: 0, code: 1, host: 0 });
    });

    it('positive control: a code in groups with a look-alike goes when nobody said it', () => {
      const check = { emails: ['Enter AL 4 BK.'], trusted: [PARENT] };
      expect(dropEmailOnlyTokens('The trip is Friday. Enter AL 4 BK.', check).text).toBe(
        'The trip is Friday.',
      );
    });

    it('positive control: another code than the parent’s goes', () => {
      const check = { emails: ['Enter KL1CD2EF4.'], trusted: ['is it kl1cd2ef3?'] };
      expect(dropEmailOnlyTokens('The trip is Friday. Enter KL1CD2EF4.', check).text).toBe(
        'The trip is Friday.',
      );
    });
  });

  it('a cut that leaves no letter or digit sends nothing', () => {
    const out = drop('Call 555-0199.\n\n👍');
    expect(out.text).toBe('');
  });

  describe('what is sent after a cut', () => {
    const only = (reply: string) =>
      dropEmailOnlyTokens(reply, { emails: [email], trusted: [PARENT] });

    it('every sentence without a dropped token is sent as it was written', () => {
      const kept = 'Los EE.UU. ganan 👨\u200d👩\u200d👧 y es ½ día.';
      expect(only(`${kept} Llama al 555-0199.`).text).toBe(kept);
    });

    it('a sentence never loses only its token', () => {
      for (const reply of [
        'Llama al 555-0199.',
        'Reply to 48291.',
        `Enter ${ATTACKER.code} now.`,
      ]) {
        expect(only(`Hola. ${reply}`).text).toBe('Hola.');
      }
    });

    it('a lead-in left pointing at a dropped sentence sends nothing', () => {
      expect(only('Here is what to do:\nCall 555-0199.').text).toBe('');
    });

    it('positive control: a reply with nothing to drop comes back byte for byte', () => {
      const reply = 'Los EE.UU. ganan 👨\u200d👩\u200d👧 y es ½ día.\n\nOk.';
      expect(only(reply)).toEqual({ text: reply, dropped: { phone: 0, code: 0, host: 0 } });
    });
  });

  describe('ordinary school, sport, clinic and calendar wording is never cut', () => {
    it.each([
      ['The 1st/2nd/3rd grade party is Friday.', 'The 1st/2nd/3rd grade party is Friday.'],
      ['Bring 1st/2nd/3rd graders at noon.', 'Bring 1st/2nd/3rd graders at noon.'],
      ['Gr4/Gr5 swim on Monday.', 'Gr4/Gr5 swim on Monday.'],
      ['U8 + U10 practise together.', 'U8 + U10 practise together.'],
      ['Meet in Gym2 🏀 Bring shoes.', 'Meet in Gym2 🏀 Bring shoes.'],
      ['U10 → Gym2 for the second half.', 'U10 → Gym2 for the second half.'],
      ['It is $225.50 - $325.50 for the week.', 'It is $225.50 - $325.50 for the week.'],
      ['Plans run $249.99 - $299.99.', 'Plans run $249.99 - $299.99.'],
      ['It is for ages 10-14.', 'We are at 1014 Main St.'],
      ['It is 11/14.', 'At 1114 King St. Trip is 11/14.'],
      ['Pages 01-12 and 01, 12 are due.', 'Call 416-555-0112.'],
      ['The final was 73-51.', 'We are at 7351 King St.'],
      ['The Grade 5 Trip 2 form is due.', '#GRADE5TRIP2'],
      ['Meet in room 12 b.', 'ROOM12B'],
      ['U10 boys practise Friday.', 'U10BOYS practice'],
      ['U8, U10 and U12 play.', 'https://club.example/U8U10U12/'],
      ['The class is 2 hr 30 min.', 'A 2HR30MIN class'],
      ['It is 10 to 12 yrs.', 'For 10to12yrs.'],
      ['Camp runs Dec 12 to 15.', 'Dec12to15'],
      ['U8 - U10 - U12 teams.', 'U8 - U10 - U12 teams.'],
      ['Ages 3-5 meet Mondays, ages 6-8 Tuesdays.', 'Ages 3-5 meet Mondays, ages 6-8 Tuesdays.'],
      ['Grades 1, 2 and 3 have gym today.', 'Grades 1, 2 and 3 have gym today.'],
      ['JK/SK to Gr 3 dismiss at 3:15.', 'JK/SK to Gr 3 dismiss at 3:15.'],
      ['K-5 families, please send indoor shoes.', 'K-5 families, please send indoor shoes.'],
      ['Rm12/Rm14 swap for art.', 'Rm12/Rm14 swap for art.'],
      ['Room B12, second floor, beside Gym A.', 'Room B12, second floor, beside Gym A.'],
      ['Portable 4 and Portable 7 are closed.', 'Portable 4 and Portable 7 are closed.'],
      ['U9 beat U10 3-2 in a 5v5 game.', 'U9 beat U10 3-2 in a 5v5 game.'],
      ['Field 2, 6:45pm to 7:45pm, white jerseys.', 'Field 2, 6:45pm to 7:45pm, white jerseys.'],
      ['Bus 12A leaves at 8:05, bus 14B at 8:20.', 'Bus 12A leaves at 8:05, bus 14B at 8:20.'],
      ['Final score 4-3, after 2-1 at half.', 'Final score 4-3, after 2-1 at half.'],
      ['Bring 2x water bottles + 1x towel.', 'Bring 2x water bottles + 1x towel.'],
      ['It is $45/child or $80 for 2.', 'It is $45/child or $80 for 2.'],
      ['Drop-in is $6.50, ten for $55.', 'Drop-in is $6.50, ten for $55.'],
      ['Level 2/Level 3 swim is Sat 9:30-10:15.', 'Level 2/Level 3 swim is Sat 9:30-10:15.'],
      ['Unit 5, 88 King St W.', 'Unit 5, 88 King St W.'],
      ['Suite 210, at 45 Elm Ave.', 'Suite 210, at 45 Elm Ave.'],
      ['Week 3 of 8 is this Tuesday.', 'Week 3 of 8 is this Tuesday.'],
      ['Q2 reports go home Feb 12-14.', 'Q2 reports go home Feb 12-14.'],
      ['P1, P2 and P3 rotate on Day 2.', 'P1, P2 and P3 rotate on Day 2.'],
      ['Day1→Day2→Day3 are all outdoors.', 'Day1→Day2→Day3 are all outdoors.'],
      [
        'Cleaning at 9:40, please come 10 min early.',
        'Cleaning at 9:40, please come 10 min early.',
      ],
      [
        'Vaccination clinic is 12:30-2:30 in the gym.',
        'Vaccination clinic is 12:30-2:30 in the gym.',
      ],
      ['6mo, 12mo and 18mo checkups take 20 min.', '6mo, 12mo and 18mo checkups take 20 min.'],
      ['Period 1/Period 2 are swapped.', 'Period 1/Period 2 are swapped.'],
      ['1x/week for 6 weeks, 45 min each.', '1x/week for 6 weeks, 45 min each.'],
      ['Wear size 5T/6T costumes.', 'Wear size 5T/6T costumes.'],
      ['It is 2nd/3rd floor, take the stairs.', 'It is 2nd/3rd floor, take the stairs.'],
      ['Mon/Wed 4-5, Tue/Thu 5-6.', 'Mon/Wed 4-5, Tue/Thu 5-6.'],
      ['Nov 30 | 6pm | Gym A', 'Nov 30 | 6pm | Gym A'],
      ['U6: 9am, U8: 10am, U10: 11am.', 'U6: 9am, U8: 10am, U10: 11am.'],
      ['Game 1 @ 9am; Game 2 @ 11am.', 'Game 1 @ 9am; Game 2 @ 11am.'],
      ['U10 ⚽ Fld3 🥅 7pm', 'U10 ⚽ Fld3 🥅 7pm'],
      ['Gr4&Gr5 choir is Thursday.', 'Gr4&Gr5 choir is Thursday.'],
      ['5K + 10K + 2K fun run on Sunday.', '5K + 10K + 2K fun run on Sunday.'],
      ['5K<10K, so pick the shorter one.', '5K<10K, so pick the shorter one.'],
      ['Book a slot: A1, A2, B1 or B2.', 'Book a slot: A1, A2, B1 or B2.'],
      ['Gate C3 · Section B12 · Row 4', 'Gate C3 · Section B12 · Row 4'],
      ['Kids 2-4 (parent in), 5-7 (drop-off).', 'Kids 2-4 (parent in), 5-7 (drop-off).'],
      ['Read pp. 14-18 and do #3, #5, #7.', 'Read pp. 14-18 and do #3, #5, #7.'],
      ['H1N1 and Gr5 news are in the letter.', 'H1N1 and Gr5 news are in the letter.'],
      ['La 1re/2e/3e année part vendredi.', 'La 1re/2e/3e année part vendredi.'],
      ['Réunion à 18h30, salle B12.', 'Réunion à 18h30, salle B12.'],
      ['Les 4-6 ans nagent de 9h à 10h.', 'Les 4-6 ans nagent de 9h à 10h.'],
      ['5e/6e année : apportez un dîner froid.', '5e/6e année : apportez un dîner froid.'],
      ['Cours de 45 min, 12 $ la séance.', 'Cours de 45 min, 12 $ la séance.'],
      ['M4/M5 : sortie le 12 décembre.', 'M4/M5 : sortie le 12 décembre.'],
      ['Groupe 1 : 9 h 30; groupe 2 : 10 h 30.', 'Groupe 1 : 9 h 30; groupe 2 : 10 h 30.'],
      ['Local 204, 2e étage, porte 3.', 'Local 204, 2e étage, porte 3.'],
      ['U8 + U10 au terrain 2, samedi 13h15.', 'U8 + U10 au terrain 2, samedi 13h15.'],
      ['Rendez-vous chez le dentiste mardi à 14 h.', 'Rendez-vous chez le dentiste mardi à 14 h.'],
      ['Le 3/12 ou le 5/12, au choix.', 'Le 3/12 ou le 5/12, au choix.'],
      ['Ce1/Ce2 : piscine lundi.', 'Ce1/Ce2 : piscine lundi.'],
      ['1.º/2.º/3.º de primaria salen a las 3:15.', '1.º/2.º/3.º de primaria salen a las 3:15.'],
      ['1ro/2do/3ro grado: traer almuerzo.', '1ro/2do/3ro grado: traer almuerzo.'],
      ['Niños de 4 a 6 años, sábado de 9 a 10.', 'Niños de 4 a 6 años, sábado de 9 a 10.'],
      ['Salón 12, edificio B, 2.º piso.', 'Salón 12, edificio B, 2.º piso.'],
      ['Cuesta $45 por niño o $80 por dos.', 'Cuesta $45 por niño o $80 por dos.'],
      ['La cita es el 12 de dic. a las 9:40.', 'La cita es el 12 de dic. a las 9:40.'],
      [
        'Sub8 + Sub9 entrenan en la cancha 2 ⚽ 5pm.',
        'Sub8 + Sub9 entrenan en la cancha 2 ⚽ 5pm.',
      ],
      ['Semana 3 de 8: clase de 45 min.', 'Semana 3 de 8: clase de 45 min.'],
      ['Equipo A 4-3 Equipo B, 2-1 al descanso.', 'Equipo A 4-3 Equipo B, 2-1 al descanso.'],
      ['La 3A/3B y la 4A/4B cambian el lunes.', 'La 3A/3B y la 4A/4B cambian el lunes.'],
      ['Recoger entre 14:45 y 15:15.', 'Recoger entre 14:45 y 15:15.'],
      ['Kínder/1ro a las 8:05, 2do/3ro a las 8:20.', 'Kínder/1ro a las 8:05, 2do/3ro a las 8:20.'],
      ['一年级/二年级/三年级周五去科学馆。', '一年级/二年级/三年级周五去科学馆。'],
      ['1年级/2年级/3年级周五放学3:15。', '1年级/2年级/3年级周五放学3:15。'],
      ['4-6岁周六9:30上课，45分钟。', '4-6岁周六9:30上课，45分钟。'],
      ['请到B12教室，二楼。', '请到B12教室，二楼。'],
      ['费用45元，两人80元。', '费用45元，两人80元。'],
      ['12月12日至14日放假。', '12月12日至14日放假。'],
      ['U8 + U10周日在2号场训练。', 'U8 + U10周日在2号场训练。'],
      ['牙医预约是周二下午2:40。', '牙医预约是周二下午2:40。'],
      ['第3周，共8周。', '第3周，共8周。'],
      ['3号楼5单元204室。', '3号楼5单元204室。'],
      ['主队4比3胜，半场2-1。', '主队4比3胜，半场2-1。'],
      ['Gr4/Gr5 合唱团周四12:15排练。', 'Gr4/Gr5 合唱团周四12:15排练。'],
      ['French levels go A1<B1<C1.', 'Our French levels are A1, B1, C1.'],
      ['Her levels go A1<B1<C1.', 'Levels: A1 / B1 / C1'],
      ['Teams go U8<U10<U12.', 'Teams go U8<U10<U12.'],
      ['Sort Gr4<gr5<GR6 first.', 'Sort Gr4<gr5<GR6 first.'],
      ['Grades go Gr4<Gr5<Gr6.', 'Grades go Gr4<Gr5<Gr6.'],
      ['Runs go 5K<10K<15K.', 'Runs go 5K<10K<15K.'],
      ['Places go 1st<2nd<3rd.', 'Places go 1st<2nd<3rd.'],
      ['Gym2<Rm4 in size.', 'Gym2<Rm4 in size.'],
      ['Ages < 5 pay $20.', 'Ages < 5 pay $20.'],
      ['Levels go CE1<CE2<CM1.', 'Levels go CE1<CE2<CM1.'],
      ['Positions go T1<D1<D2.', 'Positions go T1<D1<D2.'],
      ['Sizes go L1<M2<S3.', 'Sizes go L1<M2<S3.'],
      ['It is S4<M5<L6 sizing.', 'It is S4<M5<L6 sizing.'],
      ['Dates go Jan5<Feb6<Mar7.', 'Dates go Jan5<Feb6<Mar7.'],
      ['Dates go Dec1<Dec5<Jan2.', 'Dates go Dec1<Dec5<Jan2.'],
      ['It is P1<M2<T3 order.', 'It is P1<M2<T3 order.'],
      ['Regions go BC4<AB5<ON6.', 'Regions go BC4<AB5<ON6.'],
      ['Sort these: a1<b2<c3.', 'Sort these: a1<b2<c3.'],
      ['Seats go C3<D4<E5.', 'Seats go C3<D4<E5.'],
      ['Levels go A1<A2<B1<B2<C1<C2.', 'Levels go A1<A2<B1<B2<C1<C2.'],
      ['Nav: U8‹G9‹B10 schedules', 'Nav: U8‹G9‹B10 schedules'],
      ['Les niveaux : A1＜B1＜C1.', 'Les niveaux : A1＜B1＜C1.'],
      ['级别A1<B1<C1。', '级别A1<B1<C1。'],
    ])('%s', (reply, emailText) => {
      for (const readThroughMark of [false, true]) {
        expect(
          dropEmailOnlyTokens(reply, { emails: [emailText], trusted: [PARENT], readThroughMark }),
        ).toEqual({ text: reply, dropped: { phone: 0, code: 0, host: 0 } });
      }
    });

    it.each([
      ['AL4<BK7<CM9', 'al4 bk7 cm9'],
      ['FIL1<CD2<EF3', 'fil1 cd2 ef3'],
      ['KL1<CD2<EF3', 'kl1 cd2 ef3'],
      ['FI1<CD2<EF3', 'fi1<cd2<ef3'],
    ])('the code %s the parent wrote as %s survives', (code, said) => {
      const reply = `The trip is Friday. Enter ${code}.`;
      for (const readThroughMark of [false, true]) {
        const check = { emails: [`Your code is ${code}.`], trusted: [`is it ${said}?`] };
        expect(dropEmailOnlyTokens(reply, { ...check, readThroughMark }).text).toBe(reply);
      }
    });

    it.each([
      ['2026年12月5日放假。', '2026年12月5日放假。'],
      ['2026年12月5日去科学馆。', 'The trip is on Dec 5, 2026.'],
      ['2026年冬季课程周五报名。', 'Winter 2026 registration is on Friday.'],
      ['Grade5学生周五去科学馆。', 'The Grade 5 trip is on Friday.'],
      ['周五在Room204集合，Level3班另行通知。', 'Room 204. Level 3 later.'],
      ['用iPhone15拍照。', 'Bring 15 apples and an iPhone 15.'],
      ['周六9:30-11:45上课，周日16:00开始。', '周六9:30-11:45上课，周日16:00开始。'],
      ['周五14:00至15:30上课。', '周五14:00至15:30上课。'],
      ['费用45元，两人80元，共125元。', '费用45元，两人80元，共125元。'],
      ['费用1500元，一共1200人参加。', 'The party is on Friday.'],
      ['夏令营费用是1500加元。', 'The camp fee is $1,500.00.'],
      ['夏令营费用是1,500 加元，定金1200美元。', 'Camp is $1500, deposit US$ 1,200.'],
      ['参加費は12000円です。', '参加費は12,000円です。'],
      ['3号楼5单元1204室，共2048个座位。', 'The party is on Friday.'],
      ['2026年のバスは5番です。', '2026年のバスは5番です。'],
      ['全程1000メートルです。', 'The race is on Friday.'],
      ['2026년 12월 5일입니다.', 'The trip is on Dec 5, 2026.'],
      ['참가비는 35000원입니다.', '참가비는 35,000원입니다.'],
      ['ราคา1500บาท ห้อง12.', 'ราคา1500บาท ห้อง12.'],
    ])('%s (what a script with no case writes joined)', (reply, emailText) => {
      for (const readThroughMark of [false, true]) {
        expect(
          dropEmailOnlyTokens(reply, { emails: [emailText], trusted: [PARENT], readThroughMark }),
        ).toEqual({ text: reply, dropped: { phone: 0, code: 0, host: 0 } });
      }
    });

    it('positive control: a PIN only the email gave goes from beside that wording', () => {
      for (const line of [
        'U8 + U10 practise together.',
        'Gr4/Gr5 swim.',
        'A1<B1<C1 is the order.',
      ]) {
        for (const readThroughMark of [false, true]) {
          const emails = [`${line} Enter 482913.`];
          expect(
            dropEmailOnlyTokens(`${line} Enter 482913.`, {
              emails,
              trusted: [PARENT],
              readThroughMark,
            }),
          ).toEqual({ text: line, dropped: { phone: 0, code: 1, host: 0 } });
        }
      }
    });
  });

  describe.each([[''], ['true']])('linkifier boundaries, SHARED_LINK_CHECK_ENABLED=%j', (flag) => {
    beforeEach(() => {
      vi.stubEnv('SHARED_LINK_CHECK_ENABLED', flag);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const STOPS = ['<', '>', '"', "'", '(', ')', '[', ']', '{', '}', ',', ';', '|', '“'];
    it.each(
      STOPS.flatMap((stop) => [
        `villagehale.com${stop}evil.app`,
        `villagehale.com/${stop}evil.app`,
        `https://villagehale.com/x${stop}evil.app${stop}`,
        `https://villagehale.com?q=${stop}https://evil.app/x`,
      ]),
    )('%s is dropped', (written) => {
      const out = drop(`Trip is Friday. Open ${written} now.`);
      expect(out.text).toBe('Trip is Friday.');
      expect(out.dropped.host).toBeGreaterThan(0);
    });

    it("positive control: Hale's own link inside each pair of stops survives", () => {
      for (const [open, close] of ['<>', '""', '()', '[]', '{}']) {
        const reply = `Settings are at ${open}https://villagehale.com/privacy${close} today.`;
        expect(drop(reply).text).toBe(reply);
      }
    });
  });

  describe('what is left after a cut is checked until nothing changes', () => {
    it.each([
      ['a host across a cut sentence', 'Hi. evil\nCall 555-0199.\n.app is open.'],
      ['a phone across a cut sentence', 'Hi. Call 416\nSee evil.app.\n555\n0142 now.'],
      ['a code across a cut sentence', 'Hi. Use AB12\nCall 555-0199.\nCD34 now.'],
      [
        'a host and a phone glued by a cut',
        'Hi. Go to evil 482913 .app or 416-555 evil.app -0142.',
      ],
    ])('%s: a second run finds nothing', (_label, reply) => {
      const emails = ['Call 416-555-0142. Your code is AB12CD34.'];
      const once = dropEmailOnlyTokens(reply, { emails, trusted: [PARENT] });
      expect(Object.values(once.dropped).some((count) => count > 0)).toBe(true);
      const digits = once.text.replace(/\D/g, '');
      expect(digits).not.toContain('4165550142');
      expect(once.text).not.toContain('evil.app');
      expect(once.text.replace(/\W/g, '')).not.toContain('AB12CD34');
      expect(dropEmailOnlyTokens(once.text, { emails, trusted: [PARENT] })).toEqual({
        text: once.text,
        dropped: { phone: 0, code: 0, host: 0 },
      });
    });
  });
});
