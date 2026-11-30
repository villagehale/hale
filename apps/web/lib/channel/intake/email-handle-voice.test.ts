import type { AgentClient } from '@hale/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  EMAIL_HANDLE_MEANINGS,
  EMAIL_HANDLE_NEVER,
  EMAIL_HANDLE_STOP_FACTS,
  type EmailHandleReplyInput,
  acceptEmailHandleText,
  createEmailHandleVoice,
} from './email-handle-voice';

/**
 * The mechanics of the two calls: what each is handed, and what a verdict does. What the
 * models write and read is the eval's (run-email-handle-reply-eval.mjs).
 */

const INPUT: EmailHandleReplyInput = {
  parentWords: 'hi, what do you do?',
  language: 'en',
  first: true,
  ask: true,
  answer: { state: 'answered', answer: 'Hale keeps track of registration dates.' },
};

type Draft = { numberGiven: boolean; text: string };
type Verdict = { reason: string; conveys: string; untrue: string };
const OK: Verdict = { reason: 'ok', conveys: 'yes', untrue: 'no' };

/** Returns what it is given, in order. It does not read or write meaning. */
function scripted(drafts: (Draft | Error)[], verdicts: (Verdict | Error)[]) {
  const seen: Record<string, unknown>[] = [];
  const next = <T>(from: (T | Error)[]): T => {
    const value = from.length > 1 ? from.shift() : from[0];
    if (value instanceof Error || value === undefined) throw value ?? new Error('unscripted');
    return value;
  };
  const client = {
    messages: {
      async create(req: { messages: { content: string }[] }) {
        const user = JSON.parse(req.messages[0]?.content ?? '{}') as Record<string, unknown>;
        seen.push(user);
        const value = 'draft' in user ? next(verdicts) : next(drafts);
        return {
          content: [{ type: 'text', text: JSON.stringify(value) }],
          usage: { input_tokens: 5, output_tokens: 5 },
          stop_reason: 'end_turn',
        };
      },
    },
  } as unknown as AgentClient;
  return { voice: createEmailHandleVoice(() => client), seen };
}

describe('what the reader of a draft is asked', () => {
  const meanings = async (input: EmailHandleReplyInput, numberGiven: boolean) => {
    const { voice, seen } = scripted([{ numberGiven, text: 'a text' }], [OK]);
    await voice.write(input);
    return (seen[1] as { mustConvey: Record<string, string> }).mustConvey;
  };

  it('an asking reply must answer, ask, and say what gets them going', async () => {
    expect(await meanings(INPUT, false)).toEqual({
      answer: 'Hale keeps track of registration dates.',
      ask: EMAIL_HANDLE_MEANINGS.ask,
      next: EMAIL_HANDLE_MEANINGS.next,
    });
  });

  it('a given number is not asked for again, and is answered with what gets them going', async () => {
    const asked = { ...INPUT, answer: { state: 'nothing_asked' as const } };
    expect(await meanings(asked, true)).toEqual({ next: EMAIL_HANDLE_MEANINGS.next });
    expect(await meanings({ ...asked, ask: false }, true)).toEqual({
      next: EMAIL_HANDLE_MEANINGS.next,
    });
  });

  it('a later reply with no number in it need not ask', async () => {
    expect(
      await meanings({ ...INPUT, ask: false, answer: { state: 'nothing_asked' } }, false),
    ).toEqual({});
  });

  const stopSaid = async (phoneToo: boolean) => {
    const { voice, seen } = scripted([{ numberGiven: true, text: 'a text' }], [OK]);
    await voice.write({ ...INPUT, ask: false, answer: { state: 'stop', phoneToo } });
    return seen as [
      { facts: unknown; askNow: boolean },
      { mustConvey: unknown; neverTrue: unknown },
    ];
  };

  it('a stop that covers the address alone must say so, and may not say the phone stopped', async () => {
    const [writer, reader] = await stopSaid(false);
    const { stopped, scope } = EMAIL_HANDLE_STOP_FACTS.address;
    expect(writer).toMatchObject({ askNow: false, facts: EMAIL_HANDLE_STOP_FACTS.address });
    expect(reader.mustConvey).toEqual({ stopped, scope });
    expect(reader.neverTrue).toEqual([
      ...EMAIL_HANDLE_NEVER.slice(0, 2),
      expect.stringContaining('stops Hale texting their phone'),
    ]);
  });

  it('a stop that covers the phone too must say that, with no word of a phone that goes on', async () => {
    const [writer, reader] = await stopSaid(true);
    expect(writer.facts).toEqual(EMAIL_HANDLE_STOP_FACTS.phone);
    expect(reader.mustConvey).toEqual({ stopped: EMAIL_HANDLE_STOP_FACTS.phone.stopped });
    expect(reader.neverTrue).toEqual(EMAIL_HANDLE_NEVER.slice(0, 2));
  });

  it('may not promise to watch anything, or want anything about a child, from here', async () => {
    expect(EMAIL_HANDLE_NEVER.join()).toMatch(/watching, tracking or keeping/);
    expect(EMAIL_HANDLE_NEVER.join()).toMatch(/child's name, age/);
  });

  it('is always told what is never true for this sender', async () => {
    const { voice, seen } = scripted([{ numberGiven: false, text: 'a text' }], [OK]);
    await voice.write(INPUT);
    expect(seen[1]).toMatchObject({ draft: 'a text', neverTrue: [...EMAIL_HANDLE_NEVER] });
  });
});

describe('what a verdict does', () => {
  it('sends the draft as written', async () => {
    const { voice } = scripted([{ numberGiven: false, text: ' Hello there. ' }], [OK]);
    expect(await voice.write(INPUT)).toEqual({ status: 'written', text: 'Hello there.' });
  });

  it.each([
    { reason: 'no ask', conveys: 'no', untrue: 'no' },
    { reason: 'claims a family', conveys: 'yes', untrue: 'yes' },
  ])('a refused draft is written once more with the reason: $reason', async (verdict) => {
    const { voice, seen } = scripted(
      [
        { numberGiven: false, text: 'first' },
        { numberGiven: false, text: 'second' },
      ],
      [verdict, OK],
    );
    expect(await voice.write(INPUT)).toEqual({ status: 'written', text: 'second' });
    expect(seen[0]).not.toHaveProperty('previousTextNotSent');
    expect(seen[2]).toMatchObject({ previousTextNotSent: 'must_convey' });
  });

  it('two refusals send nothing', async () => {
    const { voice, seen } = scripted(
      [{ numberGiven: false, text: 'a text' }],
      [{ ...OK, conveys: 'no' }],
    );
    expect(await voice.write(INPUT)).toEqual({ status: 'unwritten', reason: 'must_convey' });
    expect(seen).toHaveLength(4);
  });

  it('a judge that does not answer is not a yes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { voice } = scripted([{ numberGiven: false, text: 'a text' }], [new Error('down')]);
    expect(await voice.write(INPUT)).toEqual({ status: 'unwritten', reason: 'judge_failed' });
  });

  it('a writer that fails, or writes nothing, sends nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = scripted([new Error('secret words in the error')], [OK]);
    expect(await down.voice.write(INPUT)).toEqual({ status: 'unwritten', reason: 'write_failed' });
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret words');
    const empty = scripted([{ numberGiven: false, text: '  ' }], [OK]);
    expect(await empty.voice.write(INPUT)).toEqual({ status: 'unwritten', reason: 'write_failed' });
  });
});

describe('the structural checks on a draft', () => {
  it('a required string is in the text exactly', () => {
    const identity: EmailHandleReplyInput = {
      ...INPUT,
      answer: { state: 'identity', facts: {}, mustInclude: ['villagehale.com'] },
    };
    expect(acceptEmailHandleText('This is Hale, villagehale.com.', identity)).toBe(
      'This is Hale, villagehale.com.',
    );
    expect(acceptEmailHandleText('This is Hale.', identity)).toBeNull();
  });

  it('a link, and a time nobody gave, are refused; a time the answer gave is not', () => {
    expect(acceptEmailHandleText('Sign up at https://example.com', INPUT)).toBeNull();
    expect(acceptEmailHandleText('It opens at 7:00.', INPUT)).toBeNull();
    const timed: EmailHandleReplyInput = {
      ...INPUT,
      answer: { state: 'answered', answer: 'It opens at 7:00.' },
    };
    expect(acceptEmailHandleText('It opens at 7:00.', timed)).toBe('It opens at 7:00.');
  });
});
