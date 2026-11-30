import type { Metadata } from 'next';
import { RedesignAbout } from '~/components/redesign/about';
import { buildAlternates, socialMetadata } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { intakePrefill } from '~/lib/intake-prefill';
import { pageSource } from '~/lib/page-source';
import { shareQueryForRequest } from '~/lib/site/share-cards';
import { aboutJsonLd } from '~/lib/site/structured-data';
import { readSmsNumber } from '~/lib/text-entry';
import { assertLocale } from '~/i18n/known-locale';

interface PageProps {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<{ s?: string | string[] }>;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'About');
  const title = t('metaTitle');
  const description = t('metaDescription');
  const query = await shareQueryForRequest(locale, await searchParams);
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/about'),
    ...socialMetadata(locale, '/about', title, description, 'about', query),
  };
}

export default async function AboutPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is a serialized in-repo data object (no user input).
        dangerouslySetInnerHTML={{ __html: JSON.stringify(aboutJsonLd(locale)) }}
      />
      <RedesignAbout
        locale={locale}
        smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
        prefill={intakePrefill(locale)}
        source={await pageSource(searchParams)}
      />
    </>
  );
}
