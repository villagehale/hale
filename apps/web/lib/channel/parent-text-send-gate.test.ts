import { describe, expect, it } from 'vitest';
import { GOOGLE_AUTH_ENDPOINT } from '~/lib/integrations/google-oauth';
import { parentTextBlock } from './parent-text-send-gate';

describe('parent text send gate', () => {
  it('blocks a raw JSON object', () => {
    expect(parentTextBlock('{"experience":{"name":"link"}}')).toBe('json');
  });

  it('blocks a raw JSON array', () => {
    expect(parentTextBlock('[{"name":"link"}]')).toBe('json');
  });

  it('blocks a Google connect link', () => {
    expect(parentTextBlock(`Here's the signup. ${GOOGLE_AUTH_ENDPOINT}?client_id=hale`)).toBe(
      'google_connect',
    );
  });

  it('lets a plain offer through', () => {
    expect(parentTextBlock("I'll fill it in and stop at payment.")).toBeNull();
  });
});
