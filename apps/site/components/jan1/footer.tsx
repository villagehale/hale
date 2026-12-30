import { CookieSettingsButton } from '~/components/cookie-settings-button';
import { LanguageSelect } from '~/components/language-select';
import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { APP_URL } from '~/lib/app-url';
import { jan1Copy } from './copy';

export function Jan1Footer({
  locale,
  omitPrivacyLink = false,
}: {
  locale: Locale;
  omitPrivacyLink?: boolean;
}) {
  const c = (english: string) => jan1Copy(locale, english);
  const h = (path: string) => localeHref(locale, path);
  const footer = getTranslator(locale, 'Footer');
  const lang = getTranslator(locale, 'LanguageSwitcher');
  const year = String(new Date().getFullYear());
  return (
    <footer className="site-footer">
      <div className="wrap">
        <div className="foot-paper">
          <span className="foot-tape" aria-hidden="true" />
          <div className="foot-top">
            <div className="foot-brand">
              <a className="brand" href={h('/')} aria-label={c('Hale home')}>
                <img src="/jan1/assets/hale-logo.jpeg" alt="" width={36} height={36} />
                <img
                  className="brand-wordmark"
                  src="/jan1/assets/hale-wordmark.svg"
                  alt="Hale"
                  width={55}
                  height={36}
                />
              </a>
              <p className="foot-hand hand-note">{c("your family's week, sorted over text")}</p>
              <p className="foot-desc">
                {c(
                  'Hale finds swim, skating, art, and camp spots that fit. You say yes, Hale fills in the registration and puts it on your calendar. You tap to pay.',
                )}
              </p>
              <div className="jan1-foot-tools">
                <LanguageSelect locale={locale} label={lang('label')} />
                <CookieSettingsButton label={footer('cookieSettings')} />
              </div>
            </div>
            <nav className="foot-notes" aria-label={c('Footer')}>
              <div className="foot-note n1">
                <span className="foot-note-title hand-note">{c('explore')}</span>
                <a href={h('/pricing')}>{c('Pricing')}</a>
                <a href={h('/faq')}>{c('FAQ')}</a>
                <a href={h('/activities')}>{c('Activities')}</a>
                <a href={h('/text')}>{c('Text Hale')}</a>
              </div>
              <div className="foot-note n2">
                <span className="foot-note-title hand-note">{c('about us')}</span>
                <a href={h('/answers')}>{c('Parenting guides')}</a>
                <a href={h('/about')}>{c('About')}</a>
                <a href={h('/contact')}>{c('Contact')}</a>
                <a href={`${APP_URL}/sign-in`}>{c('Sign in')}</a>
              </div>
            </nav>
          </div>
          <div className="foot-bottom">
            <span>
              {c(
                '© {year} Village Hale Technologies Inc. · Hale /HAH-leh/, Hawaiian for home.',
              ).replace('{year}', year)}
            </span>
            <span className="foot-legal">
              {omitPrivacyLink ? null : <a href={h('/privacy')}>{c('Privacy policy')}</a>}
              <a href={h('/terms')}>{c('Terms of service')}</a>
            </span>
          </div>
        </div>
      </div>
    </footer>
  );
}
