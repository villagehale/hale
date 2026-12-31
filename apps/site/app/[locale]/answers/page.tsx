import type { Metadata } from 'next';
import { Jan1Answers } from '~/components/jan1/pages';
import { RedesignAnswers } from '~/components/redesign/answers';
import { assertLocale } from '~/i18n/known-locale';
import { buildAlternates, socialMetadata } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { publishedAnswers } from '~/lib/answers/index';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { intakePrefill } from '~/lib/intake-prefill';
import { pageSource } from '~/lib/page-source';
import { shareQueryForRequest } from '~/lib/site/share-cards';
import { readSmsNumber } from '~/lib/text-entry';

interface PageProps {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<{ s?: string | string[] }>;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'Answers');
  const title = t('metaTitle');
  const description = t('metaDescription');
  const query = await shareQueryForRequest(locale, await searchParams);
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/answers'),
    ...socialMetadata(locale, '/answers', title, description, 'answers', query),
    robots: publishedAnswers.length > 0 ? undefined : { index: false, follow: true },
  };
}

export default async function AnswersIndexPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  return siteJan1RedesignEnabled() ? (
    <Jan1Answers
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={await pageSource(searchParams)}
    />
  ) : (
    <RedesignAnswers
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={await pageSource(searchParams)}
    />
  );
}
