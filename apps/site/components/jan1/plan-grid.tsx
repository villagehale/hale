import type { BillingCurrency } from '@hale/types';
import type { Locale } from '~/i18n/routing';
import { familyPrice, textPriceLabel } from '~/lib/jan1/family-pricing';
import { jan1Copy } from './copy';
import { FamilyCheckoutLink } from './family-checkout-link';
import { TextCta } from './text-cta';

export function Jan1PlanGrid({
  locale,
  currency,
  smsNumber,
  prefill,
  source = null,
  placement,
  featuredClass = 'plan-grid',
}: {
  locale: Locale;
  currency: BillingCurrency;
  smsNumber: string;
  prefill: string;
  source?: string | null;
  placement: string;
  featuredClass?: string;
}) {
  const c = (english: string) => jan1Copy(locale, english);
  const price = familyPrice(currency);
  return (
    <div className={featuredClass}>
      <article className="plan-card featured">
        <div className="plan-head">
          <span className="plan-name">{c('Family')}</span>
        </div>
        <div className="plan-price-row">
          <span className="plan-price">
            {price.annualShort}
            <small>{c('/yr')}</small>
          </span>
        </div>
        <p className="plan-meta">
          {c('{currency}, billed yearly. Or {monthly}, billed monthly.')
            .replace('{currency}', price.currency)
            .replace('{monthly}', price.monthlyLabel)}
        </p>
        <ul className="plan-list">
          <li>{c('Everything in Text')}</li>
          <li>{c('Knows your family, ages, and schedule')}</li>
          <li>{c('Keeps track season to season')}</li>
          <li>{c('Signs them up with your ok')}</li>
        </ul>
        <div className="plan-actions">
          <FamilyCheckoutLink className="btn btn-yellow" placement={placement} currency={currency}>
            {c('Get Family at {price}').replace('{price}', price.annualLabel)}
          </FamilyCheckoutLink>
          <FamilyCheckoutLink
            className="plan-monthly"
            placement={`${placement}_monthly`}
            currency={currency}
            interval="monthly"
          >
            {c('Or pay monthly, {price}').replace('{price}', price.monthlyLabel)}
          </FamilyCheckoutLink>
        </div>
      </article>
      <article className="plan-card">
        <div className="plan-head">
          <span className="plan-name">{c('Text')}</span>
        </div>
        <div className="plan-price-row">
          <span className="plan-price">{textPriceLabel()}</span>
        </div>
        <p className="plan-meta">{c('In the thread you already have')}</p>
        <p className="plan-description">
          {c(
            "Chat on your own or in a group, with a fair-use hourly limit. Hale finds what's on near you.",
          )}
        </p>
        <ul className="plan-list">
          <li>{c('Chat anytime')}</li>
          <li>{c('Live find')}</li>
          <li>{c('Finds what fits')}</li>
          <li>{c('Group chats and your co-parent')}</li>
        </ul>
        <div className="plan-actions">
          <TextCta
            className="btn btn-paper"
            placement={placement}
            locale={locale}
            smsNumber={smsNumber}
            prefill={prefill}
            source={source}
          >
            {c('Text Hale')}
          </TextCta>
          <span className="plan-monthly starter-spacer" aria-hidden="true">
            &nbsp;
          </span>
        </div>
      </article>
    </div>
  );
}
