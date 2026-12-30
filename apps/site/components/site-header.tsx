import { ChooserLink } from '~/components/chooser-link';
import { Jan1Header } from '~/components/jan1/header';
import { LogoMark } from '~/components/logo-mark';
import { Wordmark } from '~/components/wordmark';
import { localeHref } from '~/i18n/navigation';
import { type Locale, routing } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { APP_URL } from '~/lib/app-url';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { intakePrefill } from '~/lib/intake-prefill';
import { CONTACT_EMAIL, readSmsNumber } from '~/lib/text-entry';

/**
 * The marketing header — the v4 liquid-glass nav pill, on every subpage.
 *
 * One design, whole site: this is the same floating glass pill the landing wears
 * over its shore hero, so a reader crossing from / to /pricing never changes
 * products. Every page, landing
 * included, renders THIS component, sticky.
 *
 * The theme control does NOT live here — v4 moved it to the footer switch, which
 * every page ends in. The bar carries the three pages that introduce the product,
 * a quiet sign-in link for the parent who already has an account (the app is the
 * receipts surface, so the link whispers rather than sells), and ONE primary
 * pill: Text Hale. First paint and no-JS go to /text, carrying `?s=` when this
 * page validated one. After hydration, iPhone, iPad, Mac, and Android open
 * Messages with the locked prefill; Windows and Linux stay on /text, where
 * the QR and the number already live. No number provisioned → email, which
 * works everywhere. Every internal link carries the locale prefix.
 */

export function SiteHeader({
  locale = routing.defaultLocale,
  chrome,
  source = null,
}: {
  locale?: Locale;
  /** Legal pages ask for a more opaque bar so body text does not show through. */
  chrome?: 'legal';
  /** A `?s=` code this page already validated. The no-JS pill carries it. */
  source?: string | null;
}) {
  if (siteJan1RedesignEnabled()) {
    return (
      <Jan1Header
        locale={locale}
        smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
        prefill={intakePrefill(locale)}
        source={source}
      />
    );
  }
  const t = getTranslator(locale, 'Header');
  const common = getTranslator(locale, 'Common');
  const copied = getTranslator(locale, 'CheckoutSuccess');
  const smsNumber = readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER);

  const nav = [
    { label: t('navPricing'), href: localeHref(locale, '/pricing') },
    { label: t('navFaq'), href: localeHref(locale, '/faq') },
    { label: t('navAbout'), href: localeHref(locale, '/about') },
  ];

  const cta = smsNumber ? (
    <ChooserLink
      locale={locale}
      placement="header"
      className="v4-btn-solid"
      smsNumber={smsNumber}
      prefill={intakePrefill(locale)}
      source={source}
      copiedLabel={copied('copied')}
    >
      {common('textHale')}
    </ChooserLink>
  ) : (
    <a href={`mailto:${CONTACT_EMAIL}`} className="v4-btn-solid">
      {common('emailHale')}
    </a>
  );

  return (
    <header
      className={
        chrome === 'legal'
          ? 'legal-chrome sticky top-0 z-50 px-4 sm:px-6'
          : 'sticky top-0 z-50 px-4 sm:px-6'
      }
    >
      <nav className="v4-nav v4-glass" aria-label={t('primary')}>
        <a
          href={localeHref(locale, '/')}
          className="flex items-center gap-2.5"
          aria-label={t('home')}
        >
          <LogoMark size={28} />
          <Wordmark className="text-navy" />
        </a>
        <div className="flex items-center gap-6">
          <div className="v4-navlinks">
            {nav.map((item) => (
              <a key={item.label} href={item.href} className="v4-navlink">
                {item.label}
              </a>
            ))}
            {/* Collapses with the nav links on a phone; the footer's sign-in
                covers small screens. */}
            <a href={`${APP_URL}/sign-in`} className="v4-navlink">
              {t('signIn')}
            </a>
          </div>
          {cta}
        </div>
      </nav>
    </header>
  );
}
