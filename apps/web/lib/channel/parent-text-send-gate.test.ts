import { describe, expect, it } from 'vitest';
import { connectLinkPrefix } from '~/lib/channel/connect/connect-link';
import { GOOGLE_BUNDLE_LINK } from '~/lib/channel/connect/text-connect';
import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';
import {
  GOOGLE_CONNECT_FALLBACK,
  gateParentText,
  newParentTextTurn,
  parentTextBlock,
  withParentTextTurn,
  withSignupAskSend,
  withSignupRunSend,
  withSignupSendState,
} from './parent-text-send-gate';

const googleLink = () => `${connectLinkPrefix()}t=abc&to=${GOOGLE_BUNDLE_LINK}`;

const OFFER = "No problem! I can help sign Ada up for Smithfield's class, stopping at payment.";
const QUESTION = 'Want Tuesday afternoon reminders before class?';
const FALSE_CLAIM = 'I signed Ada up.';

async function sendTurn(bubbles: readonly string[]): Promise<string[]> {
  const turn = newParentTextTurn(null);
  const sent: string[] = [];
  await withSignupSendState({ started: false, confirmed: false }, () =>
    withParentTextTurn(turn, async () => {
      for (const bubble of bubbles) {
        const gated = await gateParentText(bubble);
        if (gated !== null) sent.push(gated);
      }
    }),
  );
  return sent;
}

describe('parent text send gate', () => {
  it("lets Hale's Google connect link through, including as its own bubble", async () => {
    expect(parentTextBlock(`Connect here: ${googleLink()}`)).toBeNull();
    expect(await gateParentText(googleLink())).toBe(googleLink());
  });

  it('blocks the raw Google consent endpoint', async () => {
    expect(parentTextBlock(`Sign in: ${GOOGLE_AUTH_ENDPOINT}?client_id=hale`)).toBe(
      'google_connect',
    );
    expect(await gateParentText(`Sign in: ${GOOGLE_AUTH_ENDPOINT}?client_id=hale`)).toBe(
      GOOGLE_CONNECT_FALLBACK,
    );
  });

  it('lets a class page that happens to contain /connect through', async () => {
    const page = 'https://classes.example/connect?t=registration-123&view=details';
    expect(await gateParentText(page)).toBe(page);
  });

  it('lets an unmarked reply through unchanged', async () => {
    const text = "I'm on it with Leo's class!";
    expect(await gateParentText(text)).toBe(text);
  });

  it("lets the signup handler's progress send through when a run id backs it", async () => {
    const text = 'Starting the sign-up now.';
    expect(await withSignupRunSend('run_123', async () => gateParentText(text))).toBe(text);
  });

  it("replaces the signup handler's progress send when no run id backs it", async () => {
    const gated = await withSignupRunSend(null, async () => gateParentText('Starting now.'));
    expect(gated).not.toBe('Starting now.');
    expect(gated).not.toBeNull();
    expect(gated).not.toMatch(/Tell me which class/);
    expect(await withSignupRunSend('  ', async () => parentTextBlock('Starting now.'))).toBe(
      'signup_progress',
    );
  });

  it('lets an intake offer through when the model flagged a signup ask and no offer row went out', async () => {
    expect(await withSignupAskSend(async () => gateParentText(OFFER))).toBe(OFFER);
  });

  it('does not leak a mark outside its send', async () => {
    await withSignupAskSend(async () => undefined);
    expect(parentTextBlock('See you Saturday.')).toBeNull();
  });

  describe('VIL-977 signup claims', () => {
    it('lets an offer plus a question through unchanged', async () => {
      expect(await sendTurn([OFFER, QUESTION])).toEqual([OFFER, QUESTION]);
    });

    it('lets that same offer plus question through on a signup-ask send', async () => {
      const sent = await withSignupAskSend(async () => {
        const first = await gateParentText(OFFER);
        const second = await gateParentText(QUESTION);
        return [first, second];
      });
      expect(sent).toEqual([OFFER, QUESTION]);
    });

    it('still catches a false claim that a signup was made', async () => {
      const gated = await withSignupSendState({ started: false, confirmed: false }, () =>
        gateParentText(FALSE_CLAIM),
      );
      expect(gated).not.toBe(FALSE_CLAIM);
      expect(gated).not.toBeNull();
      expect(gated).not.toMatch(/Tell me which class/);
    });

    it('lets a made claim through when a completed signup backs it', async () => {
      expect(
        await withSignupSendState({ started: true, confirmed: true }, () =>
          gateParentText(FALSE_CLAIM),
        ),
      ).toBe(FALSE_CLAIM);
    });

    it('sends at most one correction and never duplicates bubbles', async () => {
      const sent = await sendTurn([FALSE_CLAIM, 'Ada is signed up.']);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toBe(FALSE_CLAIM);
      expect(new Set(sent).size).toBe(sent.length);
    });

    it('does not rewrite both signup-ask bubbles into the same fallback', async () => {
      const sent = await withSignupAskSend(async () => {
        const first = await gateParentText(OFFER);
        const second = await gateParentText(QUESTION);
        return [first, second].filter((bubble) => bubble !== null);
      });
      expect(sent).toEqual([OFFER, QUESTION]);
      expect(new Set(sent).size).toBe(2);
    });
  });
});
