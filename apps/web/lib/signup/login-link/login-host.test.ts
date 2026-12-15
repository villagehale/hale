import { afterEach, describe, expect, it, vi } from 'vitest';
import { loginLinkUrl } from './code';

afterEach(() => {
  vi.unstubAllEnvs();
});

function previewFakeDoor() {
  vi.stubEnv('APP_URL', 'https://app.villagehale.com');
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('VERCEL_URL', 'hale-preview-abc-village-hale-project.vercel.app');
  vi.stubEnv('PREVIEW_CAPTURE_TRANSPORT', 'on');
  vi.stubEnv('PREVIEW_FAKE_INBOUND_SECRET', 'test-secret');
  vi.stubEnv('LINQ_API_KEY', '');
  vi.stubEnv('LINQ_FROM_E164', '');
  vi.stubEnv('LINQ_WEBHOOK_SECRET', '');
}

describe('login link host', () => {
  it('on a Preview fake-door deploy, uses the deploy host, like the connect link', () => {
    previewFakeDoor();
    expect(loginLinkUrl('abc123')).toBe(
      'https://hale-preview-abc-village-hale-project.vercel.app/l/abc123',
    );
  });

  it('in production, stays on the app host', () => {
    previewFakeDoor();
    vi.stubEnv('VERCEL_ENV', 'production');
    expect(loginLinkUrl('abc123')).toBe('https://app.villagehale.com/l/abc123');
  });
});
