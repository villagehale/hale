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

const googleLink = () => connectLinkPrefix() + 't=abc&to=' + GOOGLE_BUNDLE_LINK;

describe('parent text send gate', () => {
  it("blocks Hale's Google connect link inside a text and as its own bubble", () => {
    expect(parentTextBlock('Connect here: ' + googleLink())).toBe('google_connect');
    expect(gateParentText(googleLink())).toBe(GOOGLE_CONNECT_FALLBACK);
  });

  it('blocks the raw Google consent endpoint', () => {
    expect(parentTextBlock('Sign in: ' + GOOGLE_AUTH_ENDPOINT + '?client_id=hale')).toBe(
      'google_connect',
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
    expect(parentTextBlock('I have the page open.')).toBeNull();
  });
});
