import { describe, expect, it } from 'vitest';
import { connectLinkPrefix } from '~/lib/channel/connect/connect-link';
import { GOOGLE_BUNDLE_LINK } from '~/lib/channel/connect/text-connect';
import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';
import {
  GOOGLE_CONNECT_FALLBACK,
  SIGNUP_PROGRESS_FALLBACK,
  gateParentText,
  parentTextBlock,
  withSignupAskSend,
  withSignupRunSend,
} from './parent-text-send-gate';

const googleLink = () => `${connectLinkPrefix()}t=abc&to=${GOOGLE_BUNDLE_LINK}`;

describe('parent text send gate', () => {
  it("lets Hale's Google connect link through, including as its own bubble", () => {
    expect(parentTextBlock(`Connect here: ${googleLink()}`)).toBeNull();
    expect(gateParentText(googleLink())).toBe(googleLink());
  });

  it('blocks the raw Google consent endpoint', () => {
    expect(parentTextBlock(`Sign in: ${GOOGLE_AUTH_ENDPOINT}?client_id=hale`)).toBe(
      'google_connect',
    );
    expect(gateParentText(`Sign in: ${GOOGLE_AUTH_ENDPOINT}?client_id=hale`)).toBe(
      GOOGLE_CONNECT_FALLBACK,
    );
  });

  it('lets a class page that happens to contain /connect through', () => {
    const page = 'https://classes.example/connect?t=registration-123&view=details';
    expect(gateParentText(page)).toBe(page);
  });

  it('lets an unmarked reply through unchanged', async () => {
    const text = "I'm on it with Leo's class!";
    expect(gateParentText(text)).toBe(text);
  });

  it("lets the signup handler's progress send through when a run id backs it", async () => {
    const text = 'Starting the sign-up now.';
    expect(await withSignupRunSend('run_123', async () => gateParentText(text))).toBe(text);
  });

  it("replaces the signup handler's progress send when no run id backs it", async () => {
    expect(await withSignupRunSend(null, async () => gateParentText('Starting now.'))).toBe(
      SIGNUP_PROGRESS_FALLBACK,
    );
    expect(await withSignupRunSend('  ', async () => parentTextBlock('Starting now.'))).toBe(
      'signup_progress',
    );
  });

  it('replaces an intake reply the model flagged as a signup ask with no offer', async () => {
    expect(await withSignupAskSend(async () => gateParentText('I have the page open.'))).toBe(
      SIGNUP_PROGRESS_FALLBACK,
    );
  });

  it('does not leak a mark outside its send', async () => {
    await withSignupAskSend(async () => undefined);
    expect(parentTextBlock('See you Saturday.')).toBeNull();
  });

  describe('signup claim phrases (Sloane-approved exception)', () => {
    const toronto = 'I have the page open and ready to go';

    it('replaces the Toronto wording when no signup run id backs it', () => {
      expect(parentTextBlock(toronto)).toBe('signup_progress');
      expect(gateParentText(toronto)).toBe(SIGNUP_PROGRESS_FALLBACK);
    });

    it('lets the Toronto wording through when a signup run id backs it', async () => {
      expect(await withSignupRunSend('run_123', async () => gateParentText(toronto))).toBe(toronto);
    });

    it('replaces claims that a sign-up is underway, signing up, or done', () => {
      for (const text of [
        'Your sign-up is underway.',
        "I'm signing Leo up for the swim class now.",
        'The sign-up is complete.',
        "You're all signed up for Saturday.",
      ]) {
        expect(gateParentText(text), text).toBe(SIGNUP_PROGRESS_FALLBACK);
      }
    });

    it('replaces a signup claim inside a signup-ask reply even when marked', async () => {
      expect(await withSignupAskSend(async () => parentTextBlock('Signing up now.'))).toBe(
        'signup_progress',
      );
    });

    it('lets ordinary replies that do not claim signup progress through', () => {
      for (const text of [
        'Want me to send you the registration page?',
        'Swim lessons are open for registration on Monday.',
      ]) {
        expect(gateParentText(text), text).toBe(text);
      }
    });
  });
});
