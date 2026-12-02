import { describe, expect, it } from 'vitest';
import { previewTakeoverProofRefusal, redactLiveViews } from './preview-takeover-proof';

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

  it('drops a Browser Use live view and leaves the Hale card link', () => {
    const link = 'https://hale.example/l/abc12345';
    const live = 'https://live.browser-use.com/s/fixture-live-view-token';
    expect(redactLiveViews({ text: `open ${link} then ${live}`, nested: [live] })).toEqual({
      text: `open ${link} then [redacted-live-view]`,
      nested: ['[redacted-live-view]'],
    });
  });
});
