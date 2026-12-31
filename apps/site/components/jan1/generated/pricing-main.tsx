import { localeHref } from '~/i18n/navigation';
import type { Locale } from '~/i18n/routing';
import { familyPrice } from '~/lib/jan1/family-pricing';
import { jan1Copy } from '../copy';
import { Jan1PlanGrid } from '../plan-grid';
import { TextCta } from '../text-cta';

export function Jan1PricingMain({
  locale,
  smsNumber,
  prefill,
  source = null,
  currency,
}: {
  locale: Locale;
  smsNumber: string;
  prefill: string;
  source?: string | null;
  currency: import('@hale/types').BillingCurrency;
}) {
  const c = (english: string) => jan1Copy(locale, english);
  const _h = (path: string) => localeHref(locale, path);
  return (
    <main id="main" className="sub-main sub-main-v4">
      <section className="sub-hero sub-hero-v4 band-yellow">
        <div className="wrap sub-hero-grid">
          <div className="sub-hero-copy">
            <p className="hand-note">{c('pricing')}</p>
            <h1>{c('One plan for your family.')}</h1>
            <p className="sub-lead">
              {c(
                'Start by texting Hale, or choose Family to have Hale know your family and sign your kids up with your ok. Full refund anytime if it’s not for you.',
              )}
            </p>
          </div>
          <div className="sub-art " aria-hidden="true">
            <figure className="sa-photo sa-main">
              <img src="/jan1/assets/photos/swim-boy.jpg" alt="" />
              <figcaption>{c('Leo · Sat 10am swim')}</figcaption>
            </figure>
            <div className="pricing-year-note">
              <b>{c('You say yes.')}</b>
              <span>{c('Hale fills in the registration and puts it on your calendar.')}</span>
            </div>
          </div>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap">
          <Jan1PlanGrid
            locale={locale}
            currency={currency}
            smsNumber={smsNumber}
            prefill={prefill}
            source={source}
            placement="pricing"
            featuredClass="plan-grid sub-plans"
          />
          <p className="sub-fine">
            {c('Family is available yearly or monthly. Prices shown in {currency}.').replace(
              '{currency}',
              currency,
            )}
          </p>
        </div>
      </section>
      <section className="sub-section">
        <div className="wrap two-notes">
          <div className="paper-note">
            <p className="hand-note">{c('refund anytime')}</p>
            <p>
              {c('Changed your mind? Email ')}
              <a href="mailto:aloha@villagehale.com">{c('aloha@villagehale.com')}</a>
              {c(' and we’ll refund you, any time.')}
            </p>
          </div>
          <div className="paper-note tilt-r">
            <p className="hand-note">{c('what hale does')}</p>
            <p>
              {c(
                'Hale finds real classes and plans near you, by text. Send a flyer or a screenshot and it keeps the dates. With your ok, it signs them up, and then the plan stays with everyone in the chat for good.',
              )}
            </p>
          </div>
        </div>
      </section>
      <section className="sub-section" id="faq">
        <div className="wrap faq-wrap sub-faq">
          <div className="faq-intro">
            <p className="hand-note">{c('about pricing')}</p>
            <h2 className="sec-title">{c('Fair questions.')}</h2>
          </div>
          <div className="faq-list">
            <details className="faq-item" open>
              <summary>{c('Can I get a refund?')}</summary>
              <p>
                {c('Yes, any time. Email ')}
                <a href="mailto:aloha@villagehale.com">{c('aloha@villagehale.com')}</a>
                {c(' and we’ll refund you and end the membership.')}
              </p>
            </details>
            <details className="faq-item">
              <summary>{c('What does Hale do?')}</summary>
              <p>
                {c(
                  'Hale is an AI family agent. Hale finds swim, skating, art and camp spots that fit. You say yes, Hale fills in the registration and puts it on your calendar. You just tap to pay. No app to download.',
                )}
              </p>
            </details>
            <details className="faq-item">
              <summary>{c('Why do I see this currency?')}</summary>
              <p>
                {c(
                  'Prices follow where you are: Canadian dollars in Canada, US dollars in the US. Checkout charges the same currency.',
                )}
              </p>
            </details>
            <details className="faq-item">
              <summary>{c('What’s included in Family?')}</summary>
              <p>
                {c(
                  'Family knows your family, their ages, and your schedule. Hale keeps track season to season and signs your kids up with your ok. Family is {annual} or {monthly}, in {currency}.',
                )
                  .replace('{annual}', familyPrice(currency).annualLabel)
                  .replace('{monthly}', familyPrice(currency).monthlyLabel)
                  .replace('{currency}', currency)}
              </p>
            </details>
          </div>
        </div>
      </section>
      <section className="sub-cta">
        <div className="wrap">
          <p className="hand-note">{c('say hi to hale')}</p>
          <h2>{c('Start with one text.')}</h2>
          <p>{c('Text Hale about your kids. Hale finds classes and plans near you.')}</p>
          <TextCta
            className="btn btn-navy btn-lg"
            placement="pricing"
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
