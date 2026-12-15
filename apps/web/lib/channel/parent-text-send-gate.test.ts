import { describe, expect, it } from 'vitest';
import { connectLinkPrefix } from '~/lib/channel/connect/connect-link';
import { GOOGLE_BUNDLE_LINK } from '~/lib/channel/connect/text-connect';
import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';
import { parentTextBlock } from './parent-text-send-gate';

describe('parent text send gate', () => {
  it('blocks a raw JSON object', () => {
    expect(parentTextBlock('{"experience":{"name":"link"}}')).toBe('json');
  });

  it('blocks a raw JSON array', () => {
    expect(parentTextBlock('[{"name":"link"}]')).toBe('json');
  });

  it('blocks the raw Google consent endpoint', () => {
    expect(parentTextBlock(`Here's the signup. ${GOOGLE_AUTH_ENDPOINT}?client_id=hale`)).toBe(
      'google_connect',
    );
  });

  it("blocks Hale's own /connect link for Google inside another text", () => {
    const link = `${connectLinkPrefix()}t=abc&to=${GOOGLE_BUNDLE_LINK}`;
    expect(link).toMatch(/\/connect\?t=[^&]+&to=google$/);
    expect(parentTextBlock(`Yes, I can help sign Leo up. ${link}`)).toBe('google_connect');
  });

  it('lets the connect card send that same link as its own bubble', () => {
    const link = `${connectLinkPrefix()}t=abc&to=${GOOGLE_BUNDLE_LINK}`;
    expect(parentTextBlock(link)).toBeNull();
  });

  it('lets a class page that happens to contain /connect through', () => {
    expect(
      parentTextBlock('https://classes.example/connect?t=registration-123&view=details'),
    ).toBeNull();
  });

  it('lets a plain offer through', () => {
    expect(parentTextBlock("I'll fill it in and stop at payment.")).toBeNull();
  });
});
