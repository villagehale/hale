import type { Metadata } from 'next';
import { Jan1About } from '~/components/jan1/pages';
import { RedesignAbout } from '~/components/redesign/about';
import { assertLocale } from '~/i18n/known-locale';
import { buildAlternates, socialMetadata } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { PAID_PLANS_LINE } from '~/lib/billing/plain-price';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { openSitePlanV2 } from '~/lib/flags/plan-v2';
import { intakePrefill } from '~/lib/intake-prefill';
import { pageSource } from '~/lib/page-source';
import { ONE_LINER } from '~/lib/site/narrative';
import { shareQueryForRequest } from '~/lib/site/share-cards';
import { aboutJsonLd } from '~/lib/site/structured-data';
import { readSmsNumber } from '~/lib/text-entry';

interface PageProps {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<{ s?: string | string[] }>;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'About');
  const plan = await openSitePlanV2();
  const title = plan.hold('site-meta', t('metaTitle'));
  const description = plan.hold('site-copy', t('metaDescription'));
  const share = plan.hold('site-og', description);
  const query = await shareQueryForRequest(locale, await searchParams);
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/about'),
    ...socialMetadata(locale, '/about', title, share, 'about', query),
  };
}

export default async function AboutPage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  assertLocale(locale);
  const plan = await openSitePlanV2();
  const jsonLd = plan.hold('site-json-ld', aboutJsonLd(locale));
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is a serialized in-repo data object (no user input).
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {siteJan1RedesignEnabled() ? (
        <Jan1About
          locale={locale}
          smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
          prefill={intakePrefill(locale)}
          source={await pageSource(searchParams)}
        />
      ) : (
        <RedesignAbout
          locale={locale}
          smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
          prefill={intakePrefill(locale)}
          source={await pageSource(searchParams)}
          oneLiner={plan.hold('site-copy', ONE_LINER)}
          paidPlansLine={plan.hold('checkout-skus', PAID_PLANS_LINE)}
        />
      )}
    </>
  );
}
