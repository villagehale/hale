import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PaymentStandInPage from '../stand-in/page';
import PaymentPreviewPage from './page';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('/l/preview/:state', () => {
  it('is gone until the page flag is on outside production', async () => {
    vi.stubEnv('PAYMENT_HANDOFF_PAGE_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('NODE_ENV', 'production');
    await expect(
      PaymentPreviewPage({ params: Promise.resolve({ state: 'ready' }) }),
    ).rejects.toThrow();
  });

  it('renders each stub state when the page flag is on in preview', async () => {
    vi.stubEnv('PAYMENT_HANDOFF_PAGE_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('NODE_ENV', 'production');
    const ready = renderToStaticMarkup(
      await PaymentPreviewPage({ params: Promise.resolve({ state: 'ready' }) }),
    );
    expect(ready).toContain('Swim Kids 3');
    expect(ready).toContain('Pay $18.15 on Toronto&#x27;s site');

    const paying = renderToStaticMarkup(
      await PaymentPreviewPage({ params: Promise.resolve({ state: 'paying' }) }),
    );
    expect(paying).toContain('fit=1');
    expect(paying).toContain('ui=false');

    const takeover = renderToStaticMarkup(
      await PaymentPreviewPage({ params: Promise.resolve({ state: 'takeover' }) }),
    );
    expect(takeover).toContain('fit=1');
    expect(takeover).toContain('I&#x27;m done');

    await expect(
      PaymentPreviewPage({ params: Promise.resolve({ state: 'nope' }) }),
    ).rejects.toThrow();
  });

  it('names the stand-in child with the preview placeholder', () => {
    vi.stubEnv('PAYMENT_HANDOFF_PAGE_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('NODE_ENV', 'production');
    const html = renderToStaticMarkup(PaymentStandInPage());
    expect(html).toContain('{kid}');
    expect(html).not.toContain('Ada');
  });
});
