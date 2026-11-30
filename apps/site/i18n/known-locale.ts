import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { type Locale, routing } from './routing';

/**
 * The `[locale]` segment is whatever the first path part is. Paths the
 * middleware skips (anything with a dot, `/api/...`, `/_vercel/...`) reach it
 * as `meta.json`, `favicon.ico` or `api`. Each page and generateMetadata calls
 * this before reading copy, so those requests 404 instead of throwing on a
 * missing message bundle.
 */
export function assertLocale(value: string): asserts value is Locale {
  if (!hasLocale(routing.locales, value)) notFound();
}
