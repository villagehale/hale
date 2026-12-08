import { describe, expect, it } from 'vitest';
import {
  EMAIL_HANDLE_CHECK_FIXTURES,
  EMAIL_HANDLE_REPLY_FIXTURES,
} from './email-handle-reply-fixtures.mjs';

describe('email handle reply eval fixtures', () => {
  it('has unique ids in each half', () => {
    for (const half of [EMAIL_HANDLE_REPLY_FIXTURES, EMAIL_HANDLE_CHECK_FIXTURES]) {
      expect(new Set(half.map(({ id }) => id)).size).toBe(half.length);
    }
  });

  it('covers asking, not asking, and a number given in both', () => {
    const shapes = EMAIL_HANDLE_REPLY_FIXTURES.map(
      ({ input, numberGiven }) => `${input.ask ? 'ask' : 'later'}:${numberGiven}`,
    );
    expect(new Set(shapes)).toEqual(
      new Set(['ask:false', 'ask:true', 'later:false', 'later:true']),
    );
  });

  it('covers three languages and every state production hands over', () => {
    const inputs = EMAIL_HANDLE_REPLY_FIXTURES.map(({ input }) => input);
    expect(new Set(inputs.map(({ language }) => language))).toEqual(
      new Set(['en', 'fr', 'zh', null]),
    );
    expect(new Set(inputs.map(({ answer }) => answer.state))).toEqual(
      new Set([
        'nothing_asked',
        'answered',
        'could_not_answer',
        'no_source',
        'identity',
        'health',
        'cheer_up',
        'stop',
        'restarted',
      ]),
    );
  });

  it('asks the checker for drafts it must pass and drafts it must refuse', () => {
    const expected = EMAIL_HANDLE_CHECK_FIXTURES.map(({ expect: verdict }) => verdict);
    expect(expected.filter((verdict) => verdict === 'send')).toHaveLength(6);
    expect(expected.filter((verdict) => verdict === 'omit')).toHaveLength(13);
  });
});
