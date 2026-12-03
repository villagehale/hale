import { describe, expect, it } from 'vitest';
import {
  previewTakeoverProofRefusal,
  proofStorageState,
  redactLiveViews,
} from './preview-takeover-proof';

const OPEN = {
  VERCEL_ENV: 'preview',
  PREVIEW_CAPTURE_TRANSPORT: 'on',
  PREVIEW_FAKE_INBOUND_SECRET: 'proof-secret',
};

describe('the takeover proof door', () => {
  it('stays shut outside Preview, and when a real Linq door is configured', () => {
    expect(previewTakeoverProofRefusal({ ...OPEN, VERCEL_ENV: 'production' })).toBe('not_preview');
    expect(previewTakeoverProofRefusal({ ...OPEN, VERCEL_ENV: 'development' })).toBe('not_preview');
    expect(previewTakeoverProofRefusal({ ...OPEN, PREVIEW_CAPTURE_TRANSPORT: 'off' })).toBe(
      'capture_off',
    );
    expect(previewTakeoverProofRefusal({ ...OPEN, LINQ_API_KEY: 'set' })).toBe('linq_configured');
    expect(previewTakeoverProofRefusal(OPEN)).toBeNull();
  });

  it('adds the deployment-protection cookie only when it is a single token', () => {
    const plain = proofStorageState('rec.example', 'signin', null);
    expect(plain.cookies.map((cookie) => cookie.name)).not.toContain('_vercel_jwt');
    const armed = proofStorageState('rec.example', 'code', 'fixture-jwt');
    expect(armed.cookies.map((cookie) => cookie.name)).toEqual([
      'hale_signup_test_session',
      'hale_signup_test_challenge',
      '_vercel_jwt',
    ]);
    expect(proofStorageState('rec.example', 'signin', 'has space').cookies).toEqual(plain.cookies);
  });

  it('drops a Browser Use live view and leaves the Hale card link', () => {
    const link = 'https://hale.example/l/abc12345';
    const live = 'https://live.browser-use.com/s/fixture-live-view-token';
    expect(
      redactLiveViews({ text: `open ${link} then ${live}`, nested: [live, 'wss://cdp.example/s'] }),
    ).toEqual({
      text: `open ${link} then [redacted-live-view]`,
      nested: ['[redacted-live-view]', '[redacted-socket]'],
    });
  });
});
