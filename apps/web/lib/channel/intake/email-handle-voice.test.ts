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

  it('an asking reply answers them and says a text from their mobile starts it', async () => {
    expect(await meanings(INPUT, false)).toEqual({
      answer: 'Hale keeps track of registration dates.',
      fromPhone: EMAIL_HANDLE_MEANINGS.fromPhone,
    });
  });

  it('a given number keeps the request and does not ask them to type one', async () => {
    const asked = {
      ...INPUT,
      answer: { state: 'nothing_asked' as const },
      earlierParentWords: 'swim lessons for my 4-year-old',
    };
    expect(await meanings(asked, true)).toEqual({
      fromPhone: EMAIL_HANDLE_MEANINGS.fromPhone,
      theirAsk: `${EMAIL_HANDLE_MEANINGS.theirAsk}. What they said: swim lessons for my 4-year-old`,
    });
    expect(await meanings({ ...asked, ask: false }, true)).toEqual({
      fromPhone: EMAIL_HANDLE_MEANINGS.fromPhone,
      theirAsk: `${EMAIL_HANDLE_MEANINGS.theirAsk}. What they said: swim lessons for my 4-year-old`,
    });
  });

  it('a later reply with no number in it need not ask', async () => {
    expect(
      await meanings({ ...INPUT, ask: false, answer: { state: 'nothing_asked' } }, false),
    ).toEqual({});
  });

  it('the confirmation of a stop must say it is this address alone, never that a phone stopped', async () => {
    const { voice, seen } = scripted([{ numberGiven: true, text: 'a text' }], [OK]);
    await voice.write({ ...INPUT, ask: false, answer: { state: 'stop' } });
    const { stopped, scope } = EMAIL_HANDLE_STOP_FACTS;
    expect(seen[0]).toMatchObject({ askNow: false, facts: EMAIL_HANDLE_STOP_FACTS });
    expect(seen[1]).toMatchObject({
      mustConvey: { stopped, scope },
      neverTrue: [
        ...EMAIL_HANDLE_NEVER.slice(0, 2),
        expect.stringContaining('stops Hale texting their phone'),
      ],
    });
    expect(scope).toContain('this address only');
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

  it('a bubble past 80 is asked once, then its own sentences are sent', async () => {
    const long =
      'Hale is here, and this note came in from an email address. A text from your own phone is how it starts.';
    const { voice, seen } = scripted([{ numberGiven: false, text: long }], [OK]);
    const written = await voice.write(INPUT);
    expect(written.status).toBe('written');
    if (written.status !== 'written') return;
    expect(written.text).toContain('\n\n');
    expect(seen[1]).toMatchObject({ previousTextNotSent: 'too_long' });
    expect(seen).toHaveLength(3);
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

  it('a bubble past two short lines, or more than four, is asked again, then packed', () => {
    expect(acceptEmailHandleText('Hi there.', INPUT)).toBe('Hi there.');
    expect(acceptEmailHandleText('x'.repeat(80), INPUT)).toBe('x'.repeat(80));
    expect(acceptEmailHandleText('x'.repeat(81), INPUT)).toBeNull();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(acceptEmailHandleText('x'.repeat(81), INPUT, { settle: true })).toBe('x'.repeat(81));
    expect(JSON.stringify(info.mock.calls)).toContain('bubbles_kept');
    info.mockRestore();
    const long =
      'Hale is here, and this note came in from an email address. A text from your own phone is how it starts.';
    const settled = acceptEmailHandleText(long, INPUT, { settle: true });
    expect(acceptEmailHandleText(long, INPUT)).toBeNull();
    expect(settled?.replace(/\n\n/g, ' ')).toBe(long);
    expect(settled?.split('\n\n').some((bubble) => bubble.startsWith('and this'))).toBe(false);
    const many = ['one', 'two', 'three', 'four', 'five'].join('\n\n');
    expect(acceptEmailHandleText(many, INPUT)).toBeNull();
    const packed = acceptEmailHandleText(many, INPUT, { settle: true });
    const packedBubbles = packed?.split(/\n\n/u) ?? [];
    expect(packedBubbles.length).toBeGreaterThan(0);
    expect(packedBubbles.length).toBeLessThanOrEqual(4);
    expect(packedBubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    for (const word of ['one', 'two', 'three', 'four', 'five']) expect(packed).toContain(word);
    expect(acceptEmailHandleText("I don't have an answer on ballet.", INPUT)).toBeNull();
    expect(
      acceptEmailHandleText("I don't have an answer on ballet.", INPUT, { settle: true }),
    ).toBeNull();
  });

  it('a five-bubble fever draft is asked once, then sent with 911 still in it', async () => {
    const health: EmailHandleReplyInput = {
      ...INPUT,
      parentWords: 'my son has a 40 degree fever and is limp',
      answer: {
        state: 'health',
        facts: { healthLine: "your child's doctor's after-hours line", emergency: '911' },
        mustInclude: ['911'],
      },
    };
    const fever = [
      "Your child's doctor's after-hours line.",
      'A 40 degree fever.',
      'He is limp.',
      'Call 911.',
      'This is Hale.',
    ].join('\n\n');
    expect(acceptEmailHandleText(fever, health)).toBeNull();
    const sent = acceptEmailHandleText(fever, health, { settle: true });
    expect(sent).toContain('911');
    const sentBubbles = sent?.split(/\n\n/u) ?? [];
    expect(sentBubbles.length).toBeLessThanOrEqual(4);
    expect(sentBubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(sent).toContain('40');
    expect(sent).toContain('fever');
    const { voice, seen } = scripted([{ numberGiven: false, text: fever }], [OK]);
    const written = await voice.write(health);
    expect(written.status).toBe('written');
    if (written.status !== 'written') return;
    expect(written.text).toContain('911');
    const writtenBubbles = written.text.split(/\n\n/u);
    expect(writtenBubbles.length).toBeLessThanOrEqual(4);
    expect(writtenBubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(seen[1]).toMatchObject({ previousTextNotSent: 'too_many_bubbles' });
  });

  it('sentences that cannot fit in four bubbles of 80 are not sent as one long bubble', () => {
    const mid = 'A text from your own phone is how it starts today now.';
    expect(mid.length).toBeLessThanOrEqual(80);
    const eight = Array.from({ length: 8 }, () => mid).join(' ');
    const six = Array.from({ length: 6 }, () => `${mid} Today.`).join(' ');
    for (const crowded of [eight, six]) {
      const sent = acceptEmailHandleText(crowded, INPUT, { settle: true });
      expect(sent).not.toBeNull();
      const bubbles = sent?.split(/\n\n/u) ?? [];
      expect(bubbles.length).toBeGreaterThan(4);
      expect(bubbles.every((bubble) => bubble.length <= 80)).toBe(true);
      expect(sent?.split(mid).length).toBe(crowded.split(mid).length);
    }
  });

  it('an over-long draft is asked once to be shorter, and that turn is sent', async () => {
    const mid = 'A text from your own phone is how it starts today now.';
    const eight = Array.from({ length: 8 }, () => mid).join(' ');
    const short = 'A text from your own phone is how it starts.';
    const { voice, seen } = scripted(
      [
        { numberGiven: false, text: eight },
        { numberGiven: false, text: short },
      ],
      [OK],
    );
    const written = await voice.write(INPUT);
    expect(written).toEqual({ status: 'written', text: short });
    expect(seen[1]).toMatchObject({ previousTextNotSent: 'too_long' });
    if (written.status !== 'written') return;
    expect(written.text.split(/\n\n/u).every((bubble) => bubble.length <= 80)).toBe(true);
  });

  it('a sentence past 80 stays whole, comma and all, and the turn is sent', () => {
    const long =
      'A calendar shows up once a family is set up, and that is not visible from this email. This thread came from an email, so a text from your own phone is what starts it.';
    const sent = acceptEmailHandleText(long, INPUT, { settle: true });
    expect(sent).not.toBeNull();
    const bubbles = sent?.split(/\n\n/u) ?? [];
    expect(bubbles.length).toBeGreaterThan(0);
    expect(bubbles.length).toBeLessThanOrEqual(4);
    expect(bubbles.join(' ')).toBe(long);
    expect(bubbles.some((bubble) => bubble.includes('not visible from this email'))).toBe(true);
    expect(sent).toContain('your own phone');
  });

  it('an over-long draft that is not shortened still sends the sentences that fit', async () => {
    const mid = 'A text from your own phone is how it starts today now.';
    const eight = Array.from({ length: 8 }, () => mid).join(' ');
    const { voice, seen } = scripted([{ numberGiven: false, text: eight }], [OK]);
    const written = await voice.write(INPUT);
    expect(written.status).toBe('written');
    if (written.status !== 'written') return;
    const bubbles = written.text.split(/\n\n/u);
    expect(bubbles.length).toBeGreaterThan(4);
    expect(bubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(written.text.split(mid).length).toBe(eight.split(mid).length);
    expect(seen[1]).toMatchObject({ previousTextNotSent: 'too_long' });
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
