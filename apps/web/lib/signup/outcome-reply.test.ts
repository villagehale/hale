import type { AgentClient } from '@hale/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type SignupOutcomeFacts,
  createSignupOutcomeWriter,
  outcomeBubbleShape,
  outcomeReplies,
  signupOutcomeViolations,
  tidyOutcomeText,
} from './outcome-reply';

const BASE: SignupOutcomeFacts = {
  outcome: 'payment',
  reason: 'payment',
  confirmed: false,
  sessionLabel: 'Tue 4:30',
  link: 'https://example.test/register',
  linkIs: 'registration_page',
  holdMinutes: null,
  audience: 'direct',
  prefilled: ['child_first_name'],
  rush: null,
  question: null,
  language: null,
};

function mockModel(texts: string[]) {
  const requests: string[] = [];
  const client = {
    messages: {
      create: async (request: { messages: { content: unknown }[] }) => {
        requests.push(JSON.stringify(request.messages));
        const text = texts[Math.min(requests.length - 1, texts.length - 1)];
        return {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify({ text }) }],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    },
  } as unknown as AgentClient;
  return { client, requests };
}

beforeEach(() => {
  vi.stubEnv('HALE_LLM_NO_STREAM', '1');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('signup outcome reply (mocked model)', () => {
  it('gives the model the structured outcome, including confirmed', async () => {
    const sample =
      'It got to the payment step, so that part is yours: https://example.test/register — I filled in the first name.';
    const { client, requests } = mockModel([sample]);
    const text = await createSignupOutcomeWriter(() => client).write(BASE);
    expect(text).toBe(sample);
    expect(requests[0]).toContain('\\"confirmed\\":false');
    expect(requests[0]).toContain('\\"outcome\\":\\"payment\\"');
  });

  it('writes a confirmed completion from the facts', async () => {
    const sample = "You're all set for Tue 4:30 — the provider confirmed it.";
    const { client } = mockModel([sample]);
    const text = await createSignupOutcomeWriter(() => client).write({
      ...BASE,
      outcome: 'completed',
      reason: null,
      confirmed: true,
      link: '',
    });
    expect(text).toBe(sample);
  });

  it('retries once when the hand-off link is missing, then sends nothing', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { client, requests } = mockModel(['That part is yours.']);
    await expect(createSignupOutcomeWriter(() => client).write(BASE)).resolves.toBeNull();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain('missing the hand-off link');
  });

  it('writes the assisted handoff from the pack and the page', async () => {
    const sample =
      'This one needs you: https://register.example-rec.test/activity/42 — for Tue 4:30 have parent_first_name Test Parent ready.';
    const { client, requests } = mockModel([sample]);
    const text = await createSignupOutcomeWriter(() => client).write({
      ...BASE,
      outcome: 'assisted_handoff',
      reason: 'assisted_handoff',
      link: 'https://register.example-rec.test/activity/42',
      prefilled: [],
      pack: [{ slot: 'parent_first_name', value: 'Test Parent' }],
    });
    expect(text).toBe(sample);
    expect(requests[0]).toContain('parent_first_name');
  });

  it('no model sends nothing (no fixed fallback)', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(createSignupOutcomeWriter(() => null).write(BASE)).resolves.toBeNull();
  });

  it('flags an extra link and a link where none belongs, naming the word', () => {
    expect(
      signupOutcomeViolations('See https://example.test/register and https://evil.test', BASE),
    ).toContain('contains another link: https://evil.test');
    expect(signupOutcomeViolations('Done: https://x.test', { ...BASE, link: '' })).toContain(
      'contains a link: https://x.test',
    );
  });

  it("passes the parent's own email from the pack, and refuses the same shape from anywhere else", () => {
    const draft = `Sign up here: ${BASE.link}. Have ready: your email sam@example.test.`;
    const packed = { ...BASE, pack: [{ slot: 'parent_email', value: 'sam@example.test' }] };
    expect(signupOutcomeViolations(draft, packed)).toEqual([]);
    expect(signupOutcomeViolations(draft, BASE)).toEqual([
      'contains another link: sam@example.test',
    ]);
  });

  it('trusts the email only in its own slot, and never a link-shaped name', () => {
    const draft = `Sign up here: ${BASE.link}. Have ready: evil.app and sam@example.test.`;
    const pack = [
      { slot: 'parent_email', value: 'sam@example.test' },
      { slot: 'child_first_name', value: 'evil.app' },
    ];
    expect(signupOutcomeViolations(draft, { ...BASE, pack })).toEqual([
      'contains another link: evil.app',
    ]);
    const emailAsName = [{ slot: 'parent_first_name', value: 'sam@example.test' }];
    expect(signupOutcomeViolations(draft, { ...BASE, pack: emailAsName })).toEqual([
      'contains another link: evil.app, sam@example.test',
    ]);
  });

  it('reads Hale or a packed name after a Chinese full stop as a new sentence', () => {
    const draft = `这一场没有空位了。Hale不会自动加入候补,可以在这里自己操作:${BASE.link}`;
    expect(signupOutcomeViolations(draft, BASE)).toEqual([]);
    expect(signupOutcomeViolations(`这一场没有空位了。evil不会:${BASE.link}`, BASE)).not.toEqual(
      [],
    );
  });

  it('names the link to the retry but logs only the code', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { client, requests } = mockModel([`Here: ${BASE.link} or bit.ly/x`]);
    await expect(createSignupOutcomeWriter(() => client).write(BASE)).resolves.toBeNull();
    expect(requests[1]).toContain('contains another link: bit.ly/x');
    expect(JSON.stringify(info.mock.calls)).toContain('contains another link');
    expect(JSON.stringify(info.mock.calls)).not.toContain('bit.ly');
  });

  it('refuses a draft whose accents came out garbled, and sends the same text written right', () => {
    // From a recorded fr draw (apps/worker/evals/cache): é and ê read back in windows-1250.
    const garbled = `Je suis arrivĂ© au paiement, c'est Ă  toi. La fenĂŞtre : ${BASE.link}`;
    expect(signupOutcomeViolations(garbled, BASE)).toEqual([
      'garbled characters: an accented letter came out as two or three other characters',
    ]);
    const written = `Je suis arrivé au paiement, c'est à toi. La fenêtre : ${BASE.link}`;
    expect(signupOutcomeViolations(written, BASE)).toEqual([]);
  });

  it('leaves length to the model: a long draft that carries the link can send', () => {
    const long = `${'Here is what to have ready for the form. '.repeat(14)}${BASE.link}`;
    expect(long.length).toBeGreaterThan(480);
    expect(signupOutcomeViolations(long, BASE)).toEqual([]);
  });

  it('keeps the blank lines that separate bubbles', async () => {
    const sample = [
      'I got as far as the payment step.',
      'You pay them in the open browser. About 12 minutes.',
      BASE.link,
    ].join('\n\n');
    const { client } = mockModel([sample]);
    const text = await createSignupOutcomeWriter(() => client).write({
      ...BASE,
      outcome: 'reached_checkout',
      reason: null,
      linkIs: 'live_browser',
      holdMinutes: 12,
    });
    expect(text).toBe(sample);
    expect(outcomeReplies(text ?? '', BASE.link)).toEqual([
      'I got as far as the payment step.',
      'You pay them in the open browser. About 12 minutes.',
      BASE.link,
    ]);
    expect(outcomeBubbleShape(text ?? '', BASE.link)).toEqual([]);
  });

  it('lifts a link out of a sentence into its own bubble', () => {
    const line = `I got as far as paying. ${BASE.link}`;
    expect(outcomeReplies(line, BASE.link)).toEqual(['I got as far as paying.', BASE.link]);
    expect(outcomeBubbleShape(line, BASE.link)).toEqual([
      'the link is not its own bubble',
      'the link sits inside another bubble',
    ]);
  });

  it('tells the model when the new price could not be read', async () => {
    const sample = `I could not read the new price.\n\n${BASE.link}`;
    const { client, requests } = mockModel([sample]);
    await createSignupOutcomeWriter(() => client).write({
      ...BASE,
      outcome: 'needs_human',
      reason: 'price_change',
      priceUnread: true,
    });
    expect(requests[0]).toContain('\\"priceUnread\\":true');
    expect(tidyOutcomeText(sample)).toBe(sample);
    expect(outcomeBubbleShape(sample, BASE.link)).toEqual([]);
  });

  it('holds a live-browser draft to the live link, not the registration page', () => {
    const live: SignupOutcomeFacts = {
      ...BASE,
      outcome: 'reached_checkout',
      reason: null,
      link: 'https://live.browser-use.com/s/fixture-live-view-token',
      linkIs: 'live_browser',
      holdMinutes: 10,
    };
    const violations = signupOutcomeViolations(`Finish it here: ${BASE.link}`, live);
    expect(violations).toContain('missing the hand-off link');
    expect(violations).toContain(`contains another link: ${BASE.link}`);
    expect(signupOutcomeViolations(`Finish it here: ${live.link}`, live)).toEqual([]);
  });
});
