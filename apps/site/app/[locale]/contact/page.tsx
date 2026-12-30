import type { Metadata } from 'next';
import { Jan1Contact } from '~/components/jan1/pages';
import { RedesignContact } from '~/components/redesign/contact';
import { assertLocale } from '~/i18n/known-locale';
import { buildAlternates, socialMetadata } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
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
  const t = getTranslator(locale, 'Contact');
  const title = t('metaTitle');
  const description = t('metaDescription');
  const query = await shareQueryForRequest(locale, await searchParams);
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/contact'),
    ...socialMetadata(locale, '/contact', title, description, 'contact', query),
  };
}

export default async function ContactPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  return siteJan1RedesignEnabled() ? (
    <Jan1Contact
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={await pageSource(searchParams)}
    />
  ) : (
    <RedesignContact
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={await pageSource(searchParams)}
    />
  );
}
