import type { BillingCurrency } from '@hale/types';
import type { Locale } from '~/i18n/routing';
import { Jan1AboutMain } from './generated/about-main';
import { Jan1ActivitiesMain } from './generated/activities-main';
import { Jan1AnswersMain } from './generated/answers-main';
import { Jan1ContactMain } from './generated/contact-main';
import { Jan1FaqMain } from './generated/faq-main';
import { Jan1HomeMain } from './generated/home-main';
import { Jan1PricingMain } from './generated/pricing-main';
import { Jan1TextMain } from './generated/text-main';
import { Jan1Shell } from './shell';

interface PageProps {
  locale: Locale;
  smsNumber: string;
  prefill: string;
  source?: string | null;
}

export function Jan1Home(props: PageProps & { currency: BillingCurrency }) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} motion>
      <Jan1HomeMain {...props} />
    </Jan1Shell>
  );
}

export function Jan1Pricing(props: PageProps & { currency: BillingCurrency }) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} subpage>
      <Jan1PricingMain {...props} />
    </Jan1Shell>
  );
}

export function Jan1Faq(props: PageProps & { currency: BillingCurrency }) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} subpage>
      <Jan1FaqMain {...props} />
    </Jan1Shell>
  );
}

export function Jan1About(props: PageProps) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} subpage>
      <Jan1AboutMain {...props} />
    </Jan1Shell>
  );
}

export function Jan1Contact(props: PageProps) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} subpage>
      <Jan1ContactMain {...props} />
    </Jan1Shell>
  );
}

export function Jan1Activities(props: PageProps) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} subpage>
      <Jan1ActivitiesMain {...props} />
    </Jan1Shell>
  );
}

export function Jan1Answers(props: PageProps) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} subpage>
      <Jan1AnswersMain {...props} />
    </Jan1Shell>
  );
}

export function Jan1Text(props: PageProps) {
  return (
    <Jan1Shell locale={props.locale} source={props.source} subpage omitPrivacyLink>
      <Jan1TextMain {...props} />
    </Jan1Shell>
  );
}
