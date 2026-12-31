import { analyticsRequestSkipped } from '@hale/types';
import { SpeedInsights } from '@vercel/speed-insights/next';
import type { Metadata, Viewport } from 'next';
import { hasLocale } from 'next-intl';
import localFont from 'next/font/local';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { AttributionCapture } from '~/components/attribution-capture';
import { ConsentBanner } from '~/components/consent-banner';
import { EarlyTapScript } from '~/components/promo/early-tap-script';
import { localeHref } from '~/i18n/navigation';
import { type Locale, routing } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { metaPixelIdsWhenConversionsEnabled } from '~/lib/analytics/meta-pixel';
import { PostHogProvider } from '~/lib/analytics/posthog-provider';
import { clientIpFromHeaders } from '~/lib/billing/ads-context';
import { MESSAGES_NO_FLASH_SCRIPT } from '~/lib/chooser';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { CONSENT_NO_FLASH_SCRIPT } from '~/lib/site/consent';
import { consentDecisionFromHeaders } from '~/lib/site/consent-region';
import { homeMetadata } from '~/lib/site/home-meta';
import { shareQueryForRequest } from '~/lib/site/share-cards';
import { NO_FLASH_SCRIPT, THEME_COLOR } from '~/lib/site/theme';
import '../globals.css';
import '../redesign.css';
import '../redesign-dark.css';
import '../consent.css';
import '../promo.css';
import '../phone-fit.css';
import '../jan1.css';
import { assertLocale } from '~/i18n/known-locale';

// Self-hosted variable fonts (app/fonts/, Fontsource-packaged, OFL). next/font/google
// fetched these from fonts.gstatic.com AT BUILD TIME, and a Google CDN outage failed
// three deploys on 2026-08-12 — including branches that touched no site file. A build
// must not depend on a third party serving a font. The faces the site still
// self-hosts are subset from the upstream google/fonts variable TTFs rather than
// taken from Fontsource: latin + latin-ext, uprights only.

// Figtree (SIL OFL) is the UI face — nav, buttons, fields, bubbles. It is not
// the body and not the headings. Variable 300–900 and registered across the
// whole range, so the 500–600 the buttons, the nav and the chat bubbles ask for
// all come off one master rather than off a synthesizer. Latin + latin-ext, so
// French keeps its diacritics and a European place name keeps its.
const figtree = localFont({
  src: [{ path: '../fonts/figtree-latin-wght-normal.woff2', weight: '300 900', style: 'normal' }],
  variable: '--font-sans',
  display: 'swap',
});

// Body face (--font-serif, which --font-body follows). Variable 400–700, already
// licensed and self-hosted. No italic master is loaded here or anywhere.
const sourceSerif = localFont({
  src: [
    { path: '../fonts/source-serif-4-latin-wght-normal.woff2', weight: '400 700', style: 'normal' },
  ],
  variable: '--font-serif',
  display: 'swap',
});

// Instrument Serif. Same self-hosted OFL discipline as the others. One master
// exists (400), so exactly one thing binds it via --font-serif-display: the
// landing card numerals. Headings do not.
const instrumentSerif = localFont({
  src: [
    { path: '../fonts/instrument-serif-latin-400-normal.woff2', weight: '400', style: 'normal' },
  ],
  variable: '--font-serif-display',
  display: 'swap',
});

// Fraunces stays on disk (app/fonts/, OFL) and is not registered. Headings use
// the system stack on --font-display, so preloading the variable master would
// ship a face the page does not paint.

const jetbrainsMono = localFont({
  // Only the 400 weight renders (the footer pronunciation); the site's other
  // mono spots resolve to the serif accent.
  src: [
    { path: '../fonts/jetbrains-mono-latin-wght-normal.woff2', weight: '400', style: 'normal' },
  ],
  variable: '--font-mono',
  display: 'swap',
});

export function generateStaticParams(): { locale: Locale }[] {
  return routing.locales.map((locale) => ({ locale }));
}

// The banner copy depends on the request's geo headers. A static shell would
// bake one region's notice into every visitor's HTML. Unknown geo stays opt-in
// inside consentDecisionFromHeaders; this export keeps the render on the request.
export const dynamic = 'force-dynamic';

// No title template on this layout. Page titles are already full
// "… · Hale" strings, and a template would suffix them twice.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: Locale }>;
}): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  return homeMetadata(locale, await shareQueryForRequest(locale));
}

export const viewport: Viewport = {
  // Matches the real page canvas in each scheme — warm white in light, deep
  // Prussian navy in dark — so the mobile browser chrome blends with the top of
  // every page. These MUST track globals.css --color-linen; a literal is
  // unavoidable here (Next needs a static value), and lib/site/theme.ts carries
  // the same pair for the toggle's override tag.
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: THEME_COLOR.light },
    { media: '(prefers-color-scheme: dark)', color: THEME_COLOR.dark },
  ],
};

export default async function RootLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const t = getTranslator(locale, 'Common');
  const consent = getTranslator(locale, 'Consent');
  const footer = getTranslator(locale, 'Footer');
  const metaPixelIds = metaPixelIdsWhenConversionsEnabled();
  const requestHeaders = await headers();
  const decision = consentDecisionFromHeaders(requestHeaders);
  const jan1 = siteJan1RedesignEnabled();
  const suppressAnalytics =
    analyticsRequestSkipped({
      userAgent: requestHeaders.get('user-agent'),
      ip: clientIpFromHeaders(requestHeaders),
      city: requestHeaders.get('x-vercel-ip-city'),
    }) !== null;

  return (
    <html
      lang={locale}
      data-consent-mode={decision.mode}
      {...(decision.gpc ? { 'data-gpc': '1' } : {})}
      className={`${figtree.variable} ${sourceSerif.variable} ${instrumentSerif.variable} ${jetbrainsMono.variable}${jan1 ? ' jan1' : ''}`}
      suppressHydrationWarning
    >
      <head>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the pre-paint theme
            script must run before hydration, or the page flashes the wrong theme. */}
        <script dangerouslySetInnerHTML={{ __html: NO_FLASH_SCRIPT }} />
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the messages hint must run before paint, or a Windows desktop flashes a composer button that then disappears. */}
        <script dangerouslySetInnerHTML={{ __html: MESSAGES_NO_FLASH_SCRIPT }} />
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: consent must be known before paint so a returning visitor never sees the banner flash. */}
        <script dangerouslySetInnerHTML={{ __html: CONSENT_NO_FLASH_SCRIPT }} />
        <EarlyTapScript />
      </head>
      <body>
        <a href="#main" className="skip-link">
          {t('skipToContent')}
        </a>
        <ConsentBanner
          privacyHref={localeHref(locale, '/privacy')}
          text={consent('text')}
          notice={consent('notice')}
          privacyLabel={footer('linkPrivacy')}
          shortText={consent('shortText')}
          shortNotice={consent('shortNotice')}
          shortPrivacy={consent('shortPrivacy')}
          rejectLabel={consent('reject')}
          turnOffLabel={consent('turnOff')}
          acceptLabel={consent('accept')}
          regionLabel={consent('region')}
          mode={decision.mode}
          gpc={decision.gpc}
          pixelId={metaPixelIds.length > 0 ? metaPixelIds.join(',') : null}
        />
        <AttributionCapture />
        <PostHogProvider locale={locale} suppress={suppressAnalytics}>
          {children}
        </PostHogProvider>
        <SpeedInsights />
      </body>
    </html>
  );
}
