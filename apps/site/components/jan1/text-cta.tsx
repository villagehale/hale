import type { ReactNode } from 'react';
import { TextDoor } from '~/components/redesign/text-door';
import type { Locale } from '~/i18n/routing';

/** Text Hale door. First paint is /text; the client upgrades to sms: where that works. */
export function TextCta({
  className,
  placement,
  locale,
  smsNumber,
  prefill,
  source = null,
  children,
}: {
  className?: string;
  placement: string;
  locale: Locale;
  smsNumber: string;
  prefill: string;
  source?: string | null;
  children: ReactNode;
}) {
  return (
    <TextDoor
      className={className}
      placement={placement}
      locale={locale}
      smsNumber={smsNumber}
      prefill={prefill}
      mode="chooser"
      source={source}
    >
      {children}
    </TextDoor>
  );
}
