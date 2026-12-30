import type { Metadata } from 'next';
import { Jan1Faq } from '~/components/jan1/pages';
import { RedesignFaq } from '~/components/redesign/faq';
import { tx } from '~/components/redesign/tx';
import { assertLocale } from '~/i18n/known-locale';
import { absolutePageUrl, buildAlternates, ogLocale } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { FAMILY_PLANS_LINE, familySaleCopyOpen, paidPlansYearlyAnswer } from '~/lib/billing/plain-price';
import { visitorCurrency } from '~/lib/billing/visitor-currency';
import { FAQ, faqJsonLd } from '~/lib/faq/index';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { intakePrefill } from '~/lib/intake-prefill';
import { pageSource } from '~/lib/page-source';
import { requestHolidayPromo } from '~/lib/promo/server';
import { shareCardImage, shareQueryForRequest } from '~/lib/site/share-cards';
import { readSmsNumber } from '~/lib/text-entry';

interface PageProps {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<{ s?: string | string[] }>;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'Faq');
  const title = t('metaTitle');
  const description = t('metaDescription');
  const image = shareCardImage('faq', await shareQueryForRequest(locale, await searchParams));
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/faq'),
    openGraph: {
      type: 'website',
      title,
      description,
      url: absolutePageUrl(locale, '/faq'),
      siteName: 'Hale',
      locale: ogLocale(locale),
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}

export default async function FaqPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  const source = await pageSource(searchParams);
  const currency = await visitorCurrency();
  // French and Chinese stay on the list yearly price. That sentence is a
  // dictionary key, and the sale sentence is not in those files. JSON-LD below
  // is this request's sentence: the visitor's currency, and the sale price
  // while the English promo runs.
  const promo = locale === 'en' ? await requestHolidayPromo(locale, searchParams) : null;
  const costAnswer = paidPlansYearlyAnswer(currency, promo);
  const family = familySaleCopyOpen();
  const items = FAQ.map((item) => ({
    question: tx(locale, item.question),
    answer: tx(
      locale,
      item.id === 'what-do-paid-plans-cost'
        ? costAnswer
        : item.id === 'is-it-free' && family
          ? FAMILY_PLANS_LINE
          : item.answer,
    ),
  }));
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is a serialized in-repo data object (no user input).
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd(items, locale)) }}
      />
      {siteJan1RedesignEnabled() ? (
        <Jan1Faq
          locale={locale}
          smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
          prefill={intakePrefill(locale)}
          source={source}
          currency={currency}
        />
      ) : (
        <RedesignFaq
          locale={locale}
          smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
          prefill={intakePrefill(locale)}
          source={source}
          currency={currency}
          promo={promo}
        />
      )}
    </>
  );
}
