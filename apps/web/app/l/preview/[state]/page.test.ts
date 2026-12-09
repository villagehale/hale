import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { paymentPreviewFixture, paymentShareText } from '../../[code]/payment/client';
import PaymentStandInPage, {
  metadata as standInMetadata,
  standInShowsLockup,
} from '../stand-in/page';
import PaymentPreviewPage, { generateMetadata } from './page';

const { fetchDest } = vi.hoisted(() => ({ fetchDest: { value: null as string | null } }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => fetchDest.value }),
}));

const SHARE_STATES = ['ready', 'paying', 'paid', 'expired', 'full', 'failed'] as const;
const PORTAL_DESCRIPTION =
  'Sign in to Hale to see your family, your messages with Hale, and your settings.';

afterEach(() => {
  fetchDest.value = null;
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
    expect(takeover).toContain('viewBox="0 0 905.840370 590.701960"');
    expect(takeover).toContain('Sign in to Toronto');
    expect(takeover).not.toContain('Halton Hills');

    const left = renderToStaticMarkup(
      await PaymentPreviewPage({ params: Promise.resolve({ state: 'left' }) }),
    );
    expect(left).toContain('You left the payment page');
    expect(left).toContain('Text Hale if you still want this spot.');
    expect(left).toContain('Text Hale');

    const opening = renderToStaticMarkup(
      await PaymentPreviewPage({ params: Promise.resolve({ state: 'opening' }) }),
    );
    expect(opening).toContain('Open efun.toronto.ca');
    expect(opening).toContain('Sign in to Toronto');
    expect(opening).not.toContain('Halton Hills');
    expect(opening).toContain('viewBox="0 0 905.840370 590.701960"');

    const done = renderToStaticMarkup(
      await PaymentPreviewPage({ params: Promise.resolve({ state: 'done' }) }),
    );
    expect(done).toContain('thanks');
    expect(done).toContain('Hale is picking it back up.');

    const gone = renderToStaticMarkup(
      await PaymentPreviewPage({ params: Promise.resolve({ state: 'gone' }) }),
    );
    expect(gone).toContain('This link has expired. Text Hale for a fresh one.');
    expect(gone).toContain('>Text Hale<');
    expect(gone).toContain('sms:+14165550100');

    await expect(
      PaymentPreviewPage({ params: Promise.resolve({ state: 'nope' }) }),
    ).rejects.toThrow();
  });

  it('names the stand-in child with the preview placeholder', async () => {
    vi.stubEnv('PAYMENT_HANDOFF_PAGE_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('NODE_ENV', 'production');
    const html = renderToStaticMarkup(await PaymentStandInPage());
    expect(html).toContain('Sam');
    expect(html).not.toMatch(/\{[^{}]*\}/);
    expect(html).toContain('viewBox="0 0 905.840370 590.701960"');
    expect(html).toContain('/connect/hale-logo.jpeg');
    expect(html).toContain('City of Toronto');
    expect(html).toContain('$18.15');
    expect(html).not.toContain('Ada');
    expect(html).not.toContain('Halton Hills');
    expect(html).not.toContain('$98');
    expect(standInMetadata.title).toEqual({ absolute: 'City of Toronto' });
  });

  it('keeps the stand-in lockup off when paying or takeover embed it', async () => {
    vi.stubEnv('PAYMENT_HANDOFF_PAGE_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('NODE_ENV', 'production');
    expect(standInShowsLockup(null)).toBe(true);
    expect(standInShowsLockup('document')).toBe(true);
    expect(standInShowsLockup('iframe')).toBe(false);
    fetchDest.value = 'iframe';
    const html = renderToStaticMarkup(await PaymentStandInPage());
    expect(html).not.toContain('viewBox="0 0 905.840370 590.701960"');
    expect(html).not.toContain('/connect/hale-logo.jpeg');
    expect(html).toContain('City of Toronto');
    expect(html).toContain('Sam');
  });

  it('sets each state share card from the fixture, not the portal sentence', async () => {
    vi.stubEnv('PAYMENT_HANDOFF_PAGE_ENABLED', 'true');
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('NODE_ENV', 'production');
    for (const state of SHARE_STATES) {
      const view = paymentPreviewFixture(state);
      if (!view) throw new Error(state);
      const text = paymentShareText(view);
      const meta = await generateMetadata({ params: Promise.resolve({ state }) });
      expect(text).not.toContain(PORTAL_DESCRIPTION);
      expect(text).not.toContain('Ada');
      expect(text).not.toContain('{kid}');
      expect(meta.title).toEqual({ absolute: text });
      expect(meta.description).toBe(text);
      expect(meta.openGraph).toMatchObject({ title: text, description: text });
      expect(meta.twitter).toMatchObject({ title: text, description: text });
    }
  });
});
