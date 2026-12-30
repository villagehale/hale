import type { ReactNode } from 'react';
import { SiteFooter } from '~/components/site-footer';
import { SiteHeader } from '~/components/site-header';
import type { Locale } from '~/i18n/routing';
import { Jan1Motion } from './motion';

export function Jan1Shell({
  locale,
  source = null,
  subpage = false,
  motion = false,
  omitPrivacyLink = false,
  children,
}: {
  locale: Locale;
  source?: string | null;
  subpage?: boolean;
  motion?: boolean;
  omitPrivacyLink?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={subpage ? 'subpage' : undefined}>
      <SiteHeader locale={locale} source={source} />
      {children}
      <SiteFooter locale={locale} omitPrivacyLink={omitPrivacyLink} />
      {motion ? <Jan1Motion /> : null}
    </div>
  );
}
