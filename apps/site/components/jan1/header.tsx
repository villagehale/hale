import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { APP_URL } from '~/lib/app-url';
import { jan1Copy } from './copy';
import { TextCta } from './text-cta';

export function Jan1Header({
  locale,
  smsNumber,
  prefill,
  source = null,
}: {
  locale: Locale;
  smsNumber: string;
  prefill: string;
  source?: string | null;
}) {
  const c = (english: string) => jan1Copy(locale, english);
  const h = (path: string) => localeHref(locale, path);
  return (
    <header className="site-header">
      <div className="wrap">
        <nav className="nav-pill" aria-label={c('Main')}>
          <a className="brand" href={h('/')} aria-label={c('Hale home')}>
            <img src="/jan1/assets/hale-logo.jpeg" alt="" width={34} height={34} />
            <img
              className="brand-wordmark"
              src="/jan1/assets/hale-wordmark.svg"
              alt="Hale"
              width={52}
              height={34}
            />
          </a>
          <div className="nav-links">
            <a className="hide-mob" href={`${h('/')}#how`}>
              {c('How it works')}
            </a>
            <a className="hide-mob" href={h('/pricing')}>
              {c('Pricing')}
            </a>
            <a className="hide-mob" href={h('/faq')}>
              {c('FAQ')}
            </a>
            <a className="hide-mob" href={`${APP_URL}/sign-in`}>
              {c('Sign in')}
            </a>
          </div>
          <div className="nav-actions">
            <TextCta
              className="btn btn-yellow btn-sm"
              placement="header"
              locale={locale}
              smsNumber={smsNumber}
              prefill={prefill}
              source={source}
            >
              {c('Text Hale')}
            </TextCta>
          </div>
        </nav>
      </div>
    </header>
  );
}
