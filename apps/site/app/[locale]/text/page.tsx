import type { Metadata } from 'next';
import { Jan1Text } from '~/components/jan1/pages';
import { RedesignText } from '~/components/redesign/text';
import { assertLocale } from '~/i18n/known-locale';
import { buildAlternates, socialMetadata } from '~/i18n/metadata';
import type { Locale } from '~/i18n/routing';
import { getTranslator } from '~/i18n/server';
import { siteJan1RedesignEnabled } from '~/lib/flags/jan1-redesign';
import { intakePrefill } from '~/lib/intake-prefill';
import { shareQueryForRequest } from '~/lib/site/share-cards';
import { readSmsNumber, textStartSource } from '~/lib/text-entry';

/**
 * villagehale.com/text — the QR cards' landing surface, and the destination of
 * the site's "Text Hale" CTAs. Still noindex and absent from the sitemap: it is
 * a handoff, not a page to rank.
 *
 * Dynamic because the number, the composer prefill, and a `?s=` on this URL
 * are request-time. The QR is painted on the server, so the code has to be in
 * the body before first paint. The redesign does not read the user-agent;
 * every locale renders the same door.
 */
export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const { locale } = await params;
  assertLocale(locale);
  const t = getTranslator(locale, 'Text');
  const title = t('metaTitle');
  const description = t('metaDescription');
  const query = await shareQueryForRequest(locale, await searchParams);
  return {
    title,
    description,
    alternates: buildAlternates(locale, '/text'),
    ...socialMetadata(locale, '/text', title, description, 'text', query),
    robots: { index: false, follow: false },
  };
}

export default async function TextEntryPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: Locale }>;
  searchParams?: Promise<{ s?: string | string[]; code?: string | string[] }>;
}) {
  const { locale } = await params;
  assertLocale(locale);
  // `?s=` then `?code=`, folded to lowercase. Absent, repeated, or not a
  // source code → null, and the door stays the bare hello.
  const source = textStartSource(await searchParams);
  return siteJan1RedesignEnabled() ? (
    <Jan1Text
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={source}
    />
  ) : (
    <RedesignText
      locale={locale}
      smsNumber={readSmsNumber(process.env.NEXT_PUBLIC_HALE_SMS_NUMBER)}
      prefill={intakePrefill(locale)}
      source={source}
    />
  );
}
