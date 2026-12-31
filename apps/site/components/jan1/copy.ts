import { tx } from '~/components/redesign/tx';
import type { Locale } from '~/i18n/routing';

/** English mockup copy is the key. French and Chinese live in messages Rd. */
export function jan1Copy(locale: Locale, english: string): string {
  return tx(locale, english);
}
