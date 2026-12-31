import type { Metadata } from 'next';
import { Jan1Activities } from '~/components/jan1/pages';
import { RedesignActivities } from '~/components/redesign/activities';
import { assertLocale } from '~/i18n/known-locale';
import { absolutePageUrl, buildAlternates, ogLocale } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { intakePrefill } from '~/lib/intake-prefill';
import { pageSource } from '~/lib/page-source';
import { shareCardImage, shareQueryForRequest } from '~/lib/site/share-cards';
import { readSmsNumber } from '~/lib/text-entry';

interface PageProps {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<{ s?: string | string[] }>;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'Activities');
  const title = t('metaTitle');
  const description = t('metaDescription');
  const image = shareCardImage(
    'activities',
    await shareQueryForRequest(locale, await searchParams),
  );
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/activities'),
    openGraph: {
      type: 'website',
      title,
      description,
      url: absolutePageUrl(locale, '/activities'),
      siteName: 'Hale',
      locale: ogLocale(locale),
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}

export default async function ActivitiesHub({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  return siteJan1RedesignEnabled() ? (
    <Jan1Activities
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={await pageSource(searchParams)}
    />
  ) : (
    <RedesignActivities
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={await pageSource(searchParams)}
    />
  );
}
