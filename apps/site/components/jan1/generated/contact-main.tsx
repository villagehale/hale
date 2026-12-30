import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { jan1Copy } from '../copy';
import { TextCta } from '../text-cta';

export function Jan1ContactMain({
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
  const _h = (path: string) => localeHref(locale, path);
  return (
    <main id="main" className="sub-main sub-main-v4">
      <section className="sub-hero sub-hero-v4 band-yellow">
        <div className="wrap sub-hero-grid">
          <div className="sub-hero-copy">
            <p className="hand-note">{c('contact')}</p>
            <h1>{c('Say hello.')}</h1>
            <p className="sub-lead">
              {c(
                'Hale is built by parents, and a real person reads what you send. Email is the fastest way to reach us.',
              )}
            </p>
            <div className="sub-hero-action">
              <a
                className="btn btn-navy btn-lg contact-hero-mail"
                href="mailto:aloha@villagehale.com"
              >
                {c('aloha@villagehale.com')}
              </a>
            </div>
          </div>
          <div className="sub-art sub-art-pair" aria-hidden="true">
            <figure className="sa-photo sa-back">
              <img src="/jan1/assets/photos/library.jpg" alt="" />
              <figcaption>{c('storytime')}</figcaption>
            </figure>
            <figure className="sa-photo sa-main">
              <img src="/jan1/assets/photos/craft.jpg" alt="" />
              <figcaption>{c('art afternoon')}</figcaption>
            </figure>
            <div className="sa-note sa-note-small">{c('We read every note.')}</div>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap two-notes contact-notes">
          <div className="paper-note">
            <p className="hand-note">{c('anything at all')}</p>
            <p>
              {c('Questions, feedback, a class other families should know about.')}
              <span className="mobile-only"> {c('We read every note.')}</span>
            </p>
            <a className="contact-mail" href="mailto:aloha@villagehale.com">
              {c('aloha@villagehale.com')}
            </a>
          </div>
          <div className="paper-note tilt-r">
            <p className="hand-note">{c('privacy and your data')}</p>
            <p>
              {c(
                'Access, correction or deletion requests, and anything about how we handle your family’s data.',
              )}
            </p>
            <a className="contact-mail" href="mailto:privacy@villagehale.com">
              {c('privacy@villagehale.com')}
            </a>
          </div>
        </div>
        <p className="sub-fine center">{c('Hale is built by Village Hale Technologies Inc.')}</p>
      </section>
      <section className="sub-cta">
        <div className="wrap">
          <p className="hand-note">{c('say hi to hale')}</p>
          <h2>{c('Or just text Hale.')}</h2>
          <p>
            {c(
              'Hale is an AI family agent. Hale finds swim, skating, art and camp spots that fit. You say yes, Hale fills in the registration and puts it on your calendar. You just tap to pay.',
            )}
          </p>
          <TextCta
            className="btn btn-navy btn-lg"
            placement="contact"
            locale={locale}
            smsNumber={smsNumber}
            prefill={prefill}
            source={source}
          >
            {c('Text Hale')}
          </TextCta>
        </div>
      </section>
    </main>
  );
}
